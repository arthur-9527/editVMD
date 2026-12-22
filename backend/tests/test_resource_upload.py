import base64
import hashlib
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.config import settings
from app.db import Base
from app.models import VideoAsset, ModelAsset
from app.routers import assets, media
from app.schemas import ModelUploadIn, VideoUploadIn, VmdUploadIn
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
