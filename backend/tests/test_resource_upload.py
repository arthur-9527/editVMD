import base64
import hashlib
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app import migrations
from app.config import settings
from app.db import Base
from app.models import VideoAsset, ModelAsset
from app.routers import assets, media
from app.schemas import ModelUploadIn, VideoAssetOut, VideoUploadIn, VmdUploadIn
from app.upload_identity import package_digest


def encode(data):
    return base64.b64encode(data).decode()


class ResourceUpload(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        storage = patch.object(settings, 'storage_root', self.root)
        storage.start()
        self.addCleanup(storage.stop)
        self.engine = create_engine(f'sqlite:///{self.root}/test.db')
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)

    def test_video_concurrency_and_action(self):
        def upload(name):
            with Session(self.engine) as db:
                return media.upload_video(VideoUploadIn(name=str(name), data_base64=encode(b'video')), db)
        with ThreadPoolExecutor(4) as pool:
            rows = list(pool.map(upload, range(4)))
        self.assertEqual(len({r.id for r in rows}), 1)
        self.assertEqual(sum(r.reused for r in rows), 3)
        self.assertEqual(len(list(self.root.rglob('*.mp4'))), 1)
        key = rows[0].id
        with Session(self.engine) as db:
            asset = db.get(VideoAsset, key)
            asset.status = 'converting'
            db.commit()
            with self.assertRaises(HTTPException) as error:
                media.delete_video_asset(key, db)
            self.assertEqual(error.exception.status_code, 409)
            action = media.capture_action_path(key)
            action.parent.mkdir(parents=True, exist_ok=True)
            action.write_bytes(b'action')
            asset.status = 'ready'
            db.commit()
            self.assertEqual(upload('renamed').status, 'ready')
            self.assertTrue(media.delete_video_asset(key, db)['removed_vmd'])
            self.assertFalse(action.exists())
            self.assertFalse(list(self.root.rglob('*.mp4')))

    def test_model_legacy_and_texture(self):
        def upload(folder, texture):
            files = [{'rel_path': folder + '/' + name, 'data_base64': encode(data)}
                     for name, data in [('贴图.png', texture), ('a.pmx', b'p')]]
            with Session(self.engine) as db:
                return assets.upload_model(ModelUploadIn(files=files), db)
        row = upload('old', b'a')
        with Session(self.engine) as db:
            model = db.get(ModelAsset, row.id)
            model.manifest = [dict(rel_path=i['rel_path'], size=i['size']) for i in model.manifest]
            db.commit()
            digest = package_digest('a.pmx', [('a.pmx', model.sha256), ('贴图.png', hashlib.sha256(b'a').hexdigest())])
            self.assertEqual(assets.lookup_model(digest, model.sha256, db).id, row.id)
        self.assertEqual(upload('new', b'a').id, row.id)
        self.assertNotEqual(upload('old', b'b').id, row.id)
        (assets.model_dir(row.id) / 'old/贴图.png').unlink()
        self.assertNotEqual(upload('old', b'a').id, row.id)

    def test_vmd_content_not_client_hash(self):
        def upload(data):
            with Session(self.engine) as db:
                return assets.upload_vmd(VmdUploadIn(data_base64=encode(data), sha256='0'*64), db)
        row = upload(b'vmd')
        self.assertEqual(row.id, upload(b'vmd').id)
        self.assertNotEqual(row.id, upload(b'other').id)


class VideoWarning(unittest.TestCase):
    """warning 闭环：v6 补列 → ORM 序列化 → 转换写回 / 各重置路径清空。"""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        storage = patch.object(settings, 'storage_root', self.root)
        storage.start()
        self.addCleanup(storage.stop)
        self.engine = create_engine(f'sqlite:///{self.root}/test.db')
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)

    def test_sqlite_migration_backfills_warning_column(self):
        # 老库：create_all 时代建出的 video_assets 没有 warning 列
        legacy = create_engine(f'sqlite:///{self.root}/legacy.db')
        self.addCleanup(legacy.dispose)
        with legacy.begin() as conn:
            conn.execute(text(
                "CREATE TABLE video_assets (id VARCHAR(32) PRIMARY KEY,"
                " name VARCHAR(255) NOT NULL, status VARCHAR(16) NOT NULL,"
                " created_at DATETIME NOT NULL)"))
            conn.execute(text("INSERT INTO video_assets VALUES ('a', 'old', 'ready', 'now')"))
        with patch.object(migrations, 'engine', legacy):
            self.assertEqual(migrations.migrate(), migrations.CURRENT_SCHEMA_VERSION)
            # 幂等：重跑不再补列、也不报错
            self.assertEqual(migrations.migrate(), migrations.CURRENT_SCHEMA_VERSION)
        with legacy.connect() as conn:
            columns = {row[1] for row in conn.execute(text('PRAGMA table_info(video_assets)'))}
            self.assertIn('warning', columns)
            self.assertEqual(
                conn.execute(text("SELECT name FROM video_assets WHERE id='a'")).scalar(), 'old')

    def test_sqlite_migration_tolerates_missing_table(self):
        # 空库：表还不存在，PRAGMA 查无此表 → 跳过补列，版本照常推进
        empty = create_engine(f'sqlite:///{self.root}/empty.db')
        self.addCleanup(empty.dispose)
        with patch.object(migrations, 'engine', empty):
            self.assertEqual(migrations.migrate(), migrations.CURRENT_SCHEMA_VERSION)

    def test_video_asset_out_serializes_warning(self):
        asset = VideoAsset(id='b' * 32, name='v', origin='uploaded',
                           rel_path='media/capture/videos/b.mp4', size_bytes=1,
                           status='ready', created_at=datetime.now(timezone.utc))
        self.assertIsNone(VideoAssetOut.model_validate(asset).warning)
        asset.warning = '表情合并降级'
        self.assertEqual(VideoAssetOut.model_validate(asset).warning, '表情合并降级')

    def test_convert_writes_warning_and_reset_clears(self):
        video_id = 'c' * 32
        with Session(self.engine) as db:
            db.add(VideoAsset(id=video_id, name='v', origin='uploaded',
                              rel_path=media.capture_video_rel_path(video_id),
                              size_bytes=1, status='converting',
                              created_at=datetime.now(timezone.utc), warning='旧提示'))
            db.commit()
        video = media.capture_video_path(video_id)
        video.parent.mkdir(parents=True, exist_ok=True)
        video.write_bytes(b'video')

        # 转换成功：pipeline 的 warning 随产物落库
        with patch.object(media, 'SessionLocal', lambda: Session(self.engine)), \
                patch.object(media.pipeline, 'video_file_to_vmd',
                             return_value={'frame_count': 7, 'warning': '表情合并跳过'}):
            media._run_convert(video_id)
        with Session(self.engine) as db:
            asset = db.get(VideoAsset, video_id)
            self.assertEqual((asset.status, asset.frame_count), ('ready', 7))
            self.assertEqual(asset.warning, '表情合并跳过')

        # 转换失败：warning 清空
        with patch.object(media, 'SessionLocal', lambda: Session(self.engine)), \
                patch.object(media.pipeline, 'video_file_to_vmd',
                             side_effect=media.MediaError('boom')):
            media._run_convert(video_id)
        with Session(self.engine) as db:
            asset = db.get(VideoAsset, video_id)
            self.assertEqual((asset.status, asset.error), ('failed', 'boom'))
            self.assertIsNone(asset.warning)

        # 重新转换：进入 converting 时清 warning
        with Session(self.engine) as db:
            asset = db.get(VideoAsset, video_id)
            asset.status = 'queued'
            asset.warning = '残留提示'
            db.commit()
        with patch('threading.Thread'):
            media.convert_video(video_id, db)
        with Session(self.engine) as db:
            self.assertIsNone(db.get(VideoAsset, video_id).warning)

        # 丢弃生成物：退回 queued 时清 warning
        with Session(self.engine) as db:
            asset = db.get(VideoAsset, video_id)
            asset.status = 'ready'
            asset.warning = '残留提示'
            db.commit()
        media.discard_generated_action(video_id, db)
        with Session(self.engine) as db:
            asset = db.get(VideoAsset, video_id)
            self.assertEqual((asset.status, asset.warning), ('queued', None))

        # 自愈重置：动作文件丢失退回 queued，warning 一并清
        with Session(self.engine) as db:
            asset = db.get(VideoAsset, video_id)
            asset.status = 'ready'
            asset.warning = '残留提示'
            db.commit()
        rows = media.list_videos(db)
        self.assertEqual([(row.status, row.warning) for row in rows], [('queued', None)])
