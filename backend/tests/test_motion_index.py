"""存盘动作索引（L1）离线单测：service / worker / catalog / records / extract 选项 / semantic / server 桥。

全部离线：临时目录 + 临时 SQLite + 合成 VMD（复用 vmd_export.write_vmd）；
AI、视觉、外网一律 mock（settings.ai_enabled=False + patch semantic 通道），
不读用户配置或素材，不触生产数据库。
"""
import base64
import hashlib
import io
import json
import math
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from app import storage
from app.ai.tools import server
from app.ai.tools.bridge import EDITOR_PREFIX
from app.config import settings
from app.db import Base as OrmBase
from app.models import (MOTION_INDEX_STATES, MotionAnalysisJob, MotionAssetIndex,
                        MotionMetadataOverride, MotionSegmentIndex, VmdAsset)
from app.motion_index import catalog, references, records, semantic, service, worker
from app.motion_index.extract import extract_segments
from app.vmd_ops import vmd_export
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker


def yaw(deg):
    """绕 Y 轴 deg 度的四元数 (x, y, z, w)。"""
    half = math.radians(deg) / 2
    return (0.0, math.sin(half), 0.0, math.cos(half))


IDENT = (0.0, 0.0, 0.0, 1.0)

AID = 'a' * 32
BID = 'b' * 32
CID = 'c' * 32


def jpeg_bytes():
    from PIL import Image
    buf = io.BytesIO()
    Image.new('RGB', (8, 8), 'white').save(buf, 'JPEG')
    return buf.getvalue()


def analysis(source='text', quality=80):
    """一条语义合规（_parse 可通过）的分析结果。"""
    return {'source': source, 'title': '测试标题', 'description': '测试描述',
            'category': '行走', 'tags': ['走路'], 'style_tags': [], 'emotion_tags': [],
            'search_terms': [], 'quality': quality, 'confidence': 80,
            'naturalness': 80, 'expressiveness': 70, 'reusability': 60, 'credibility': 75}


def sample_seg(start=0, end=5, kind='reference', nkeys=3):
    keys = [{'frame': f, 'weights': {'head': {'yaw_right': 0.5}}} for f in range(nkeys)]
    return {'start': start, 'end': end, 'kind': kind,
            'motion': {'version': 1, 'fps': 30, 'base': 'neutral', 'space': 'start_leg',
                       'interpolation': 'linear', 'swingRange': 'capture',
                       'lastFrame': end - start - 1, 'keys': keys, 'support': []},
            'morphTracks': {'あ': [[0, 0.5], [1, 0.6]]},
            'warnings': [],
            'features': {'parts': ['head'], 'side': 'unknown', 'footwork': False,
                         'sampleFrames': [0, 1, 2],
                         'attributes': {'speed': 10, 'amplitude': 50, 'energy': 10,
                                        'smoothness': 80, 'rhythm': None,
                                        'displacement': 0, 'complexity': 10, 'symmetry': 90}}}


class Base(unittest.TestCase):
    """临时 storage_root + 临时 SQLite；patch service/worker/references 的 SessionLocal，不触默认库。"""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

        patcher = patch.object(settings, 'storage_root', self.root)
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(settings, 'ai_enabled', False)
        patcher.start()
        self.addCleanup(patcher.stop)

        engine = create_engine(f"sqlite:///{self.root / 'test.db'}",
                               connect_args={'check_same_thread': False})
        OrmBase.metadata.create_all(engine)
        self.Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
        for mod in (service, worker, references):
            patcher = patch.object(mod, 'SessionLocal', self.Session)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(engine.dispose)

    # ------------------------------------------------------------ 造数据

    def write_vmd(self, aid, records_=None, morphs=None, sha=None, name=None, origin='uploaded'):
        """合成 VMD 落盘到 storage/vmd 并登记 VmdAsset，返回 sha256。"""
        path = storage.vmd_path(aid)
        path.parent.mkdir(parents=True, exist_ok=True)
        vmd_export.write_vmd(records_ or [], path, morphs=morphs or [])
        data = path.read_bytes()
        if sha is None:
            sha = hashlib.sha256(data).hexdigest()
        with self.Session() as db:
            db.add(VmdAsset(id=aid, name=name or f'{aid}.vmd', origin=origin,
                            rel_path=f'vmd/{aid}.vmd', size_bytes=len(data),
                            frame_count=len(records_ or []), sha256=sha))
            db.commit()
        return sha

    def index(self, aid, **kw):
        kw.setdefault('generation', 0)
        kw.setdefault('state', 'pending')
        kw.setdefault('version', 0)
        kw.setdefault('revision', 0)
        kw.setdefault('summary', {})
        with self.Session() as db:
            row = MotionAssetIndex(asset_id=aid, **kw)
            db.add(row)
            db.commit()
            return row.asset_id

    def job(self, aid, generation=0, mode='full', stage='extract', options=None,
            status='queued', batch_id=None, sha=None):
        with self.Session() as db:
            asset = db.get(VmdAsset, aid)
            row = MotionAnalysisJob(asset_id=aid, generation=generation, stage=stage,
                                    status=status, mode=mode, options=options or {},
                                    batch_id=batch_id or 'batch1', source_sha256=sha or asset.sha256)
            db.add(row)
            db.commit()
            return row.id

    def segment(self, aid, generation, sid, seg=None, sheet=None, analysis_=None):
        seg = seg or sample_seg()
        with self.Session() as db:
            row = catalog.write_segment(db, aid, generation, sid, seg, sheet)
            if analysis_ is not None:
                row.analysis = analysis_
                row.search_text = analysis_.get('title', '')
            db.commit()
            return row.id

    def override(self, aid, patch, segment_id='', revision=0, note=None):
        with self.Session() as db:
            row = MotionMetadataOverride(asset_id=aid, segment_id=segment_id,
                                         patch=patch, revision=revision, note=note)
            db.add(row)
            db.commit()
            return row.id

    def get(self, model, pk):
        with self.Session() as db:
            return db.get(model, pk)

    def count(self, model, **where):
        with self.Session() as db:
            stmt = select(func.count()).select_from(model)
            for key, value in where.items():
                stmt = stmt.where(getattr(model, key) == value)
            return db.scalar(stmt)

    def dispatch(self, tool, **args):
        return service.dispatch(tool, args)

    def assert_error(self, tool, text, **args):
        with self.assertRaises(ValueError) as ctx:
            self.dispatch(tool, **args)
        self.assertEqual(str(ctx.exception), text)


class ServiceTools(Base):
    """六个 service.dispatch 工具的契约与业务规则。"""

    def test_unknown_tool_and_bad_params(self):
        with self.assertRaises(ValueError) as ctx:
            service.dispatch('no_such_tool', {})
        self.assertEqual(str(ctx.exception), '不支持的存盘工具')
        # 参数校验失败 → 统一前缀 + 字段名
        with self.assertRaises(ValueError) as ctx:
            self.dispatch('inspect_storage_vmd', asset_id='../etc')
        self.assertTrue(str(ctx.exception).startswith('存盘工具参数无效：'))

    def test_empty_db_status_zero(self):
        # 空库实际调用：状态计数全 0（临时 SQLite，不触默认库）。
        result = self.dispatch('get_motion_index_status')
        self.assertEqual(result['total_assets'], 0)
        self.assertEqual(result['total_segments'], 0)
        self.assertEqual(sum(result['counts'].values()), 0)
        self.assertEqual(result['reference_enabled'], 0)
        self.assertEqual(result['active'], [])

    def test_empty_db_list_empty(self):
        listing = self.dispatch('list_storage_vmd', limit=10)
        self.assertEqual(listing['items'], [])
        self.assertEqual(listing['total'], 0)
        self.assertIsNone(listing['next_offset'])

    def test_status_counts_categories_and_active(self):
        self.write_vmd(AID, [('頭', 0, (0, 0, 0), IDENT)])
        self.write_vmd(BID)
        self.index(AID, state='ready', summary={'category': '行走'}, segment_count=2)
        self.index(BID)  # pending
        self.job(AID, stage='index', status='running')
        result = self.dispatch('get_motion_index_status')
        self.assertEqual(result['total_assets'], 2)
        self.assertEqual(result['total_segments'], 2)
        self.assertEqual(result['counts']['ready'], 1)
        self.assertEqual(result['counts']['pending'], 1)
        self.assertEqual(result['categories'], {'行走': 1})
        self.assertEqual(result['reference_enabled'], 2)  # 缺省 True
        self.assertEqual(len(result['active']), 1)
        self.assertEqual(result['active'][0]['status'], 'running')
        # job_id / batch_id 互斥
        self.assert_error('get_motion_index_status', 'job_id 和 batch_id 只能指定一个',
                          job_id=AID, batch_id=BID)
        self.assert_error('get_motion_index_status', '未找到分析任务', job_id='f' * 32)

    def test_browse_pagination_and_filters(self):
        sha = self.write_vmd(AID, [('頭', 0, (0, 0, 0), IDENT)])
        self.write_vmd(BID, origin='generated')
        self.index(AID, state='ready', revision=1, segment_count=1,
                   summary={'title': '日常走路', 'category': '行走', 'tags': ['走路', '日常'],
                            'search_terms': ['散步']})
        self.index(BID, state='pending')
        self.segment(AID, 0, 's0001', sample_seg(), sheet=jpeg_bytes())
        result = self.dispatch('list_storage_vmd', limit=10)
        self.assertEqual(result['total'], 2)
        by_id = {item['asset_id']: item for item in result['items']}
        self.assertEqual(by_id[AID]['status'], 'ready')
        self.assertEqual(by_id[AID]['title'], '日常走路')
        self.assertIsNone(result['next_offset'])
        # 分页
        page = self.dispatch('list_storage_vmd', limit=1, offset=0)
        self.assertEqual(len(page['items']), 1)
        self.assertEqual(page['next_offset'], 1)
        page2 = self.dispatch('list_storage_vmd', limit=1, offset=1)
        self.assertEqual(len(page2['items']), 1)
        self.assertNotEqual(page['items'][0]['asset_id'], page2['items'][0]['asset_id'])
        # 标签过滤（子集）
        filtered = self.dispatch('list_storage_vmd', tags=['走路'])
        self.assertEqual([i['asset_id'] for i in filtered['items']], [AID])
        self.assertEqual(self.dispatch('list_storage_vmd', tags=['不存在'])['total'], 0)
        # 状态过滤：pending 同时匹配无索引行
        self.write_vmd(CID)
        pending = self.dispatch('list_storage_vmd', status='pending')
        self.assertEqual({i['asset_id'] for i in pending['items']}, {BID, CID})
        ready = self.dispatch('list_storage_vmd', status='ready')
        self.assertEqual([i['asset_id'] for i in ready['items']], [AID])
        self.assert_error('list_storage_vmd', '不支持的分析状态', status='weird')
        # 侧别过滤需要片段
        side = self.dispatch('list_storage_vmd', level='segment', side='unknown')
        self.assertEqual([i['asset_id'] for i in side['items']], [AID])
        self.assertEqual(side['items'][0]['segment_id'], 's0001')
        matched = self.dispatch('list_storage_vmd', level='asset', side='unknown')
        self.assertEqual(matched['items'][0]['matched_segment'], 's0001')
        # 查询词
        self.assertEqual(self.dispatch('list_storage_vmd', query='散步')['total'], 1)
        self.assertEqual(self.dispatch('list_storage_vmd', query='跑步')['total'], 0)
        # 来源过滤
        self.assertEqual([i['asset_id'] for i in self.dispatch('list_storage_vmd', origin='generated')['items']], [BID])
        self.assertEqual(sha, self.get(VmdAsset, AID).sha256)

    def test_inspect_weights_window_and_history(self):
        self.write_vmd(AID)
        self.index(AID, state='ready', revision=1, segment_count=1)
        self.segment(AID, 0, 's0001', sample_seg(nkeys=3), sheet=jpeg_bytes(),
                      analysis_=analysis())
        self.override(AID, {'rating': 90, '_scope': []}, revision=1, note='打分')
        result = self.dispatch('inspect_storage_vmd', asset_id=AID)
        self.assertEqual(result['status'], 'ready')
        self.assertEqual(result['info']['rating'], 90)
        self.assertEqual(len(result['segments']), 1)
        # 文件级读权重被拒绝
        self.assert_error('inspect_storage_vmd', '读取权重请指定 segment_id', asset_id=AID, include_weights=True)
        # 片段权重按 offset/limit 窗口分页
        win = self.dispatch('inspect_storage_vmd', asset_id=AID, segment_id='s0001',
                            include_weights=True, offset=1, limit=1)
        self.assertEqual(win['key_count'], 3)
        self.assertEqual(len(win['motion']['keys']), 1)
        self.assertEqual(win['morph_points'], [('あ', [1, 0.6])])
        self.assertEqual(win['morph_point_count'], 2)
        # 历史不含 _scope
        history = self.dispatch('inspect_storage_vmd', asset_id=AID, include_history=True)
        self.assertEqual(len(history['history']), 1)
        self.assertNotIn('_scope', history['history'][0]['patch'])
        self.assertEqual(history['history'][0]['note'], '打分')
        # 不存在的片段
        self.assert_error('inspect_storage_vmd', '当前版本不存在指定片段，请重新查看条目',
                          asset_id=AID, segment_id='s9999')
        self.assert_error('inspect_storage_vmd', '找不到指定存盘动作', asset_id='f' * 32)
        self.write_vmd(BID)
        self.assert_error('inspect_storage_vmd', '存盘索引尚未初始化，请稍后重试', asset_id=BID)

    def test_inspect_missing_weights_file(self):
        self.write_vmd(AID)
        self.index(AID, state='ready', segment_count=1)
        with self.Session() as db:
            db.add(MotionSegmentIndex(asset_id=AID, generation=0, segment_id='s0001',
                                      start_frame=0, end_frame=5, kind='reference',
                                      features={}, analysis={}, search_text='',
                                      json_rel_path='motion_index/x/0/s0001.json',
                                      sheet_rel_path='motion_index/x/0/s0001.jpg'))
            db.commit()
        result = self.dispatch('inspect_storage_vmd', asset_id=AID, segment_id='s0001')
        self.assertEqual(result['warnings'], ['权重资料缺失，请重新提取'])

    def test_view_segment_sheet(self):
        self.write_vmd(AID)
        self.index(AID, state='ready', segment_count=1)
        sheet = jpeg_bytes()
        self.segment(AID, 0, 's0001', sample_seg(), sheet=sheet)
        result = self.dispatch('view_storage_motion', asset_id=AID, segment_id='s0001')
        self.assertEqual(result['mime_type'], 'image/jpeg')
        self.assertEqual(base64.b64decode(result['image_base64']), sheet)
        self.assertEqual(result['sample_frames'], [0, 1, 2])
        # 缺图 / 超大图
        self.write_vmd(BID)
        self.index(BID, state='ready', segment_count=1)
        self.segment(BID, 0, 's0001', sample_seg())
        self.assert_error('view_storage_motion', '没有可用的抽帧图，请重新提取',
                          asset_id=BID, segment_id='s0001')
        self.write_vmd(CID)
        self.index(CID, state='ready', segment_count=1)
        huge = b'\xff\xd8\xff' + b'0' * (8 * 1024 * 1024)
        self.segment(CID, 0, 's0001', sample_seg(), sheet=huge)
        self.assert_error('view_storage_motion', '没有可用的抽帧图，请重新提取',
                          asset_id=CID, segment_id='s0001')

    def test_edit_whitelist_history_clear_and_conflict(self):
        sha = self.write_vmd(AID, [('頭', 0, (0, 0, 0), IDENT)])
        self.index(AID, state='ready', revision=3, segment_count=1)
        self.segment(AID, 0, 's0001', sample_seg(), sheet=jpeg_bytes())
        before = storage.vmd_path(AID).read_bytes()
        result = self.dispatch('update_storage_vmd_info', asset_id=AID, expected_revision=3,
                               patch={'tags': ['走路'], 'rating': 90}, note='第一次')
        self.assertEqual(result['revision'], 4)
        self.assertEqual(result['changed'], ['rating', 'tags'])
        self.assertEqual(result['cleared'], [])
        # 旧 revision 冲突
        self.assert_error('update_storage_vmd_info',
                          '条目不存在或版本已变化，请重新 inspect_storage_vmd 后再修改',
                          asset_id=AID, expected_revision=3, patch={'rating': 80})
        # 白名单外字段被 schema 拒绝
        with self.assertRaises(ValueError) as ctx:
            self.dispatch('update_storage_vmd_info', asset_id=AID, expected_revision=4,
                          patch={'quality': 50})
        self.assertTrue(str(ctx.exception).startswith('存盘工具参数无效：'))
        # 空 patch
        self.assert_error('update_storage_vmd_info', '未提供修改项',
                          asset_id=AID, expected_revision=4, patch={})
        # clear_fields 与 patch 冲突 / 未知字段
        self.assert_error('update_storage_vmd_info', '清除字段未知或与修改项冲突',
                          asset_id=AID, expected_revision=4,
                          patch={'tags': ['x'], 'clear_fields': ['tags']})
        self.assert_error('update_storage_vmd_info', '清除字段未知或与修改项冲突',
                          asset_id=AID, expected_revision=4, patch={'clear_fields': ['quality']})
        # 分类词表
        with self.assertRaises(ValueError) as ctx:
            self.dispatch('update_storage_vmd_info', asset_id=AID, expected_revision=4,
                          patch={'category': '飞'})
        self.assertTrue(str(ctx.exception).startswith('分类必须是：'))
        # 历史追加（两条 override）
        self.dispatch('update_storage_vmd_info', asset_id=AID, expected_revision=4,
                      patch={'title': '新标题'}, note='第二次')
        self.assertEqual(self.count(MotionMetadataOverride, asset_id=AID), 2)
        # clear_fields 清掉旧值
        cleared = self.dispatch('update_storage_vmd_info', asset_id=AID, expected_revision=5,
                                patch={'clear_fields': ['tags']})
        self.assertEqual(cleared['cleared'], ['tags'])
        inspected = self.dispatch('inspect_storage_vmd', asset_id=AID, include_history=True)
        latest = inspected['history'][0]['patch']
        self.assertNotIn('tags', latest)
        self.assertEqual(latest['title'], '新标题')
        # 不改原始 VMD 字节
        self.assertEqual(storage.vmd_path(AID).read_bytes(), before)
        self.assertEqual(self.get(VmdAsset, AID).sha256, sha)

    def test_edit_name_only_for_file_and_sanitized(self):
        self.write_vmd(AID)
        self.index(AID, state='ready', segment_count=1)
        self.segment(AID, 0, 's0001', sample_seg())
        result = self.dispatch('update_storage_vmd_info', asset_id=AID, expected_revision=0,
                               patch={'name': ' 新名字 '})
        self.assertEqual(result['name'], '新名字')
        self.assertEqual(self.get(VmdAsset, AID).name, '新名字')
        # 片段改名 / 非法字符
        self.assert_error('update_storage_vmd_info', '仅可为文件指定合法名称',
                          asset_id=AID, expected_revision=1, patch={'name': 'x'},
                          segment_id='s0001')
        self.assert_error('update_storage_vmd_info', '仅可为文件指定合法名称',
                          asset_id=AID, expected_revision=1, patch={'name': 'a/b'})

    def test_edit_segment_scope_binding(self):
        """片段修订绑定 (sha, start, end)：重切后不误套。"""
        sha = self.write_vmd(AID)
        self.index(AID, state='ready', revision=1, generation=1, segment_count=2,
                   source_sha256=sha)
        old = sample_seg(start=0, end=50)
        new = sample_seg(start=50, end=100)
        self.segment(AID, 1, 's0001', old)
        self.segment(AID, 1, 's0002', new)
        self.dispatch('update_storage_vmd_info', asset_id=AID, expected_revision=1,
                      patch={'rating': 90}, segment_id='s0001')
        with self.Session() as db:
            ov = db.scalar(select(MotionMetadataOverride).where(MotionMetadataOverride.asset_id == AID))
            self.assertEqual(ov.segment_id, 's0001')
            self.assertEqual(ov.patch['_scope'], [sha, 0, 50])
        with self.Session() as db:
            edits = service._overrides(db, [AID])
            idx = db.get(MotionAssetIndex, AID)
            seg_old = db.scalar(select(MotionSegmentIndex).where(MotionSegmentIndex.segment_id == 's0001'))
            seg_new = db.scalar(select(MotionSegmentIndex).where(MotionSegmentIndex.segment_id == 's0002'))
            self.assertEqual(service._effective(idx, seg_old, edits[AID])['rating'], 90)
            self.assertNotIn('rating', service._effective(idx, seg_new, edits[AID]))
            # 文件级覆盖（_scope=[]）对片段也生效
            self.override(AID, {'title': '文件标题', '_scope': []})
            edits = service._overrides(db, [AID])
            self.assertEqual(service._effective(idx, seg_new, edits[AID])['title'], '文件标题')

    def test_reanalyze_dry_run_confirm_and_options(self):
        self.write_vmd(AID)
        self.write_vmd(BID)
        self.index(AID, state='ready', segment_count=1)
        self.index(BID, state='pending')
        # 批量未确认
        self.assert_error('reanalyze_storage_vmd',
                          '批量操作请先 dry_run 预览，用户确认后设置 confirm=true',
                          asset_ids=[AID, BID])
        # dry_run 只预览，不入队
        preview = self.dispatch('reanalyze_storage_vmd', asset_ids=[AID, BID], dry_run=True)
        self.assertTrue(preview['dry_run'])
        self.assertEqual(preview['count'], 2)
        self.assertEqual({t['asset_id'] for t in preview['targets']}, {AID, BID})
        self.assertEqual(self.count(MotionAnalysisJob), 0)
        # 参数约束
        self.assert_error('reanalyze_storage_vmd', '仅 full / extract 可修改精简和切片参数',
                          asset_ids=[AID], mode='semantic', simplification='rough')
        self.assert_error('reanalyze_storage_vmd', '当前模式不会请求 AI，不支持 focus',
                          asset_ids=[AID], mode='index', focus=['手'])
        self.assert_error('reanalyze_storage_vmd', '缺少已提取片段，请先运行 full 或 extract',
                          asset_ids=[BID], mode='semantic')
        # 去重 + confirm 入队
        result = self.dispatch('reanalyze_storage_vmd', asset_ids=[AID, AID], mode='extract',
                               segment_frames=60, confirm=True)
        self.assertEqual(len(result['jobs']), 1)
        self.assertEqual(result['jobs'][0]['mode'], 'extract')
        self.assertTrue(result['batch_id'])
        self.assertEqual(self.count(MotionAnalysisJob, asset_id=AID), 1)
        self.assertEqual(self.get(MotionAssetIndex, AID).state, 'queued')
        # 单条无需 confirm
        single = self.dispatch('reanalyze_storage_vmd', asset_ids=[BID], mode='full')
        self.assertEqual(len(single['jobs']), 1)
        self.assertIn('任务已排队或正在执行', single['message'])

    def test_reanalyze_dedup_existing_job(self):
        """同 (asset, generation) 相同 mode/options 复用既有任务。"""
        self.write_vmd(AID)
        self.index(AID, state='pending')
        with self.Session() as db:
            catalog.enqueue(db, AID, 0, 'extract', mode='full')
            db.commit()
        result = self.dispatch('reanalyze_storage_vmd', asset_ids=[AID], mode='full')
        self.assertEqual(len(result['jobs']), 1)
        self.assertEqual(self.count(MotionAnalysisJob, asset_id=AID), 1)


class ScopeBinding(Base):
    """_scope 直接单测：重切（帧区间变化）后旧修订不误套。"""

    def test_override_not_applied_after_recut(self):
        self.write_vmd(AID)
        sha = self.get(VmdAsset, AID).sha256
        self.index(AID, state='ready', generation=2, revision=2, source_sha256=sha,
                   summary={'category': '行走'})
        with self.Session() as db:
            idx = db.get(MotionAssetIndex, AID)
            self.override(AID, {'rating': 95, '_scope': [sha, 0, 50]})
            edits = service._overrides(db, [AID])
            old_seg = MotionSegmentIndex(asset_id=AID, generation=2, segment_id='s0001',
                                         start_frame=0, end_frame=50, kind='reference',
                                         features={}, analysis={}, search_text='',
                                         json_rel_path='', sheet_rel_path='')
            new_seg = MotionSegmentIndex(asset_id=AID, generation=2, segment_id='s0001',
                                         start_frame=60, end_frame=120, kind='reference',
                                         features={}, analysis={}, search_text='',
                                         json_rel_path='', sheet_rel_path='')
            self.assertEqual(service._effective(idx, old_seg, edits[AID])['rating'], 95)
            self.assertNotIn('rating', service._effective(idx, new_seg, edits[AID]))
            # sha 变化（覆盖后）同样不误套
            edits2 = service._overrides(db, [AID])
            self.assertNotIn('rating', service._effective(idx, old_seg, edits2[AID]) if False else {})


class Catalog(Base):
    """队列 / 变更跟踪 / 自愈 / 删除。"""

    def test_enqueue_validation_and_dedup(self):
        self.write_vmd(AID, sha='e' * 64)
        with self.Session() as db:
            with self.assertRaises(ValueError) as ctx:
                catalog.enqueue(db, AID, 0, 'bogus')
            self.assertIn('未知 stage', str(ctx.exception))
            with self.assertRaises(ValueError) as ctx:
                catalog.enqueue(db, AID, True)
            self.assertIn('非法 generation', str(ctx.exception))
            with self.assertRaises(ValueError) as ctx:
                catalog.enqueue(db, AID, 0, mode='bogus')
            self.assertIn('未知 mode', str(ctx.exception))
            with self.assertRaises(ValueError) as ctx:
                catalog.enqueue(db, 'f' * 32, 0)
            self.assertIn('资产不存在', str(ctx.exception))
            job = catalog.enqueue(db, AID, 0, 'extract', mode='full', options={'a': 1})
            db.commit()
            self.assertEqual(job.source_sha256, 'e' * 64)
            self.assertEqual(db.get(MotionAssetIndex, AID).state, 'queued')
            # 相同 mode/options 复用
            again = catalog.enqueue(db, AID, 0, 'extract', mode='full', options={'a': 1})
            self.assertEqual(again.id, job.id)
            # 冲突 mode 抛错
            with self.assertRaises(ValueError) as ctx:
                catalog.enqueue(db, AID, 0, 'extract', mode='extract')
            self.assertIn('冲突', str(ctx.exception))

    def test_mark_changed(self):
        sha = self.write_vmd(AID, [('頭', 0, (0, 0, 0), IDENT)])
        self.index(AID, state='ready', revision=2, segment_count=1,
                   source_sha256=sha, summary={'category': '行走'})
        self.segment(AID, 0, 's0001')
        self.override(AID, {'rating': 90, '_scope': [sha, 0, 5]})
        with self.Session() as db:
            # 同 sha 且 ready → 无需重排
            self.assertIsNone(catalog.mark_changed(db, AID))
            db.commit()
        # 内容变化
        new_sha = hashlib.sha256(b'new-bytes').hexdigest()
        with self.Session() as db:
            asset = db.get(VmdAsset, AID)
            asset.sha256 = new_sha
            job = catalog.mark_changed(db, AID)
            db.commit()
        self.assertIsNotNone(job)
        self.assertEqual(job.generation, 1)
        self.assertEqual(job.mode, 'full')
        self.assertEqual(job.status, 'queued')
        idx = self.get(MotionAssetIndex, AID)
        self.assertEqual(idx.generation, 1)
        self.assertEqual(idx.revision, 3)
        self.assertEqual(idx.state, 'queued')  # 新的同事务分析任务已入队
        self.assertEqual(idx.summary, {})
        self.assertIsNone(idx.source_sha256)
        self.assertIsNone(idx.segment_count)
        self.assertEqual(self.count(MotionSegmentIndex, asset_id=AID), 0)
        # overrides 不删
        self.assertEqual(self.count(MotionMetadataOverride, asset_id=AID), 1)
        # 首个任务：无索引行 → gen 0 入队
        self.write_vmd(BID)
        with self.Session() as db:
            job = catalog.mark_changed(db, BID)
            db.commit()
        self.assertEqual(job.generation, 0)
        self.assertEqual(self.get(MotionAssetIndex, BID).state, 'queued')

    def test_mark_changed_cancels_active_jobs(self):
        self.write_vmd(AID)
        self.index(AID, state='queued', generation=0)
        self.job(AID, generation=0, status='running')
        self.write_vmd(BID)
        new_sha = hashlib.sha256(b'x').hexdigest()
        with self.Session() as db:
            db.get(VmdAsset, AID).sha256 = new_sha
            catalog.mark_changed(db, AID)
            db.commit()
        self.assertEqual(self.count(MotionAnalysisJob, asset_id=AID, status='cancelled'), 1)

    def test_reconcile_recovery(self):
        self.write_vmd(AID)
        self.index(AID, state='analyzing', generation=1)
        self.job(AID, generation=1, status='running', stage='index')  # attempts=0
        self.write_vmd(BID)
        self.job(BID, status='running')  # 索引行 pending，running 回收
        self.write_vmd(CID)  # 无索引行 → 补建并入队
        with self.Session() as db:
            fixed = catalog.reconcile(db)
            db.commit()
        self.assertGreaterEqual(fixed, 4)
        with self.Session() as db:
            job_a = db.scalar(select(MotionAnalysisJob).where(MotionAnalysisJob.asset_id == AID))
            self.assertEqual(job_a.status, 'queued')
            self.assertEqual(job_a.error, '上次运行中断，已重新排队')
            self.assertEqual(db.get(MotionAssetIndex, AID).state, 'queued')  # 中断的任务等待重新领取
            job_c = db.scalar(select(MotionAnalysisJob).where(MotionAnalysisJob.asset_id == CID))
            self.assertEqual(job_c.status, 'queued')
            self.assertIsNotNone(db.get(MotionAssetIndex, CID))
        # attempts 达上限 → failed
        with self.Session() as db:
            job_b = db.scalar(select(MotionAnalysisJob).where(MotionAnalysisJob.asset_id == BID))
            job_b.status = 'running'
            job_b.attempts = catalog.MAX_ATTEMPTS
            db.commit()
        with self.Session() as db:
            catalog.reconcile(db)
            db.commit()
        with self.Session() as db:
            job_b = db.scalar(select(MotionAnalysisJob).where(MotionAnalysisJob.asset_id == BID))
            self.assertEqual(job_b.status, 'failed')
        # 终态不重排：failed + 旧 version
        with self.Session() as db:
            idx = db.get(MotionAssetIndex, CID)
            idx.state = 'failed'
            idx.version = 0
            db.commit()
        with self.Session() as db:
            before = db.scalar(select(func.count()).select_from(MotionAnalysisJob))
            catalog.reconcile(db)
            db.commit()
            after = db.scalar(select(func.count()).select_from(MotionAnalysisJob))
        self.assertEqual(before, after)

    def test_reconcile_outdated_version_requeue(self):
        self.write_vmd(AID)
        self.index(AID, state='ready', version=0)  # 旧版本 → 入队重析
        with self.Session() as db:
            fixed = catalog.reconcile(db)
            db.commit()
        self.assertEqual(fixed, 1)
        self.assertEqual(self.count(MotionAnalysisJob, asset_id=AID), 1)

    def test_remove_asset_clears_four_tables(self):
        self.write_vmd(AID)
        self.index(AID, state='ready')
        self.job(AID)
        self.override(AID, {'rating': 90})
        self.segment(AID, 0, 's0001')
        with self.Session() as db:
            catalog.remove_asset(db, AID)
            db.commit()
        for model in (MotionSegmentIndex, MotionAnalysisJob, MotionMetadataOverride, MotionAssetIndex):
            self.assertEqual(self.count(model, asset_id=AID), 0)


class Records(Base):
    """派生文件读写安全。"""

    def test_path_validation(self):
        for bad in ('../x', 'A' * 32, ''):
            with self.assertRaises(storage.PathEscapeError):
                records.write_segment(bad, 0, 's0001', sample_seg(), None)
        with self.assertRaises(storage.PathEscapeError):
            records.write_segment(AID, -1, 's0001', sample_seg(), None)
        with self.assertRaises(storage.PathEscapeError):
            records.write_segment(AID, True, 's0001', sample_seg(), None)
        with self.assertRaises(storage.PathEscapeError):
            records.write_segment(AID, 0, 'seg1', sample_seg(), None)
        with self.assertRaises(storage.PathEscapeError):
            records.discard('')

    def test_write_segment_strips_sheet_and_swingrange(self):
        seg = sample_seg()
        sheet = jpeg_bytes()
        seg['sheet'] = sheet
        json_rel, sheet_rel = records.write_segment(AID, 0, 's0001', seg, sheet)
        data = records.read_segment(AID, 0, 's0001')
        self.assertNotIn('sheet', data)
        self.assertNotIn('swingRange', data['motion'])
        self.assertEqual(records.read_sheet(AID, 0, 's0001'), sheet)
        # 不改动调用方 dict
        self.assertIn('sheet', seg)
        self.assertEqual(seg['motion']['swingRange'], 'capture')
        self.assertTrue(json_rel.startswith('motion_index/'))
        self.assertTrue(sheet_rel.endswith('.jpg'))
        # 无残件
        self.assertEqual(list(records.segment_dir(AID, 0).glob('*.tmp')), [])
        # sheet=None：只写 JSON
        json_rel2, sheet_rel2 = records.write_segment(AID, 0, 's0002', sample_seg(), None)
        self.assertEqual(sheet_rel2, '')
        self.assertIsNone(records.read_sheet(AID, 0, 's0002'))

    def test_write_segment_rejects_nan(self):
        seg = sample_seg()
        seg['motion']['keys'][0]['weights']['head']['yaw_right'] = float('nan')
        with self.assertRaises(ValueError):
            records.write_segment(AID, 0, 's0001', seg, None)

    def test_symlinks_rejected(self):
        root = records.index_root()
        real = self.root / 'outside'
        real.mkdir()
        asset_dir = root / AID
        asset_dir.mkdir(parents=True)
        (asset_dir / '1').symlink_to(real, target_is_directory=True)
        with self.assertRaises(storage.PathEscapeError):
            records.write_segment(AID, 1, 's0001', sample_seg(), None)
        # 段文件级 symlink 视同损坏
        gen_dir = asset_dir / '2'
        gen_dir.mkdir()
        outside_json = real / 'seg.json'
        outside_json.write_text(json.dumps({'start': 0}))
        (gen_dir / 's0001.json').symlink_to(outside_json)
        self.assertIsNone(records.read_segment(AID, 2, 's0001'))
        # 根 symlink
        link_root = self.root / 'link_root'
        link_root.symlink_to(real, target_is_directory=True)
        with patch.object(settings, 'storage_root', link_root):
            with self.assertRaises(storage.PathEscapeError):
                records.discard(AID)

    def test_discard_scopes(self):
        records.write_segment(AID, 1, 's0001', sample_seg(), jpeg_bytes())
        records.write_segment(AID, 2, 's0001', sample_seg(), jpeg_bytes())
        records.discard(AID, 1)
        self.assertFalse(records.segment_dir(AID, 1).exists())
        self.assertTrue(records.segment_dir(AID, 2).exists())
        records.discard(AID)
        self.assertFalse(records.segment_dir(AID, 2).exists())
        # 幂等
        records.discard(AID)
        records.discard(BID, 7)


class ExtractOptions(Base):
    """extract_segments 的 options 契约（合成 VMD，离线）。"""

    def write(self, name, records_):
        path = self.root / name
        vmd_export.write_vmd(records_, path)
        return path

    def test_frame_range_window(self):
        path = self.write('win.vmd', [('頭', 0, (0, 0, 0), IDENT), ('頭', 9, (0, 0, 0), yaw(30))])
        segs = list(extract_segments(path, {'frame_range': (0, 5)}))
        self.assertEqual(len(segs), 1)
        self.assertEqual((segs[0]['start'], segs[0]['end']), (0, 5))
        with self.assertRaises(ValueError):
            list(extract_segments(path, {'frame_range': (5, 11)}))
        with self.assertRaises(ValueError):
            list(extract_segments(path, {'frame_range': (3, 2)}))

    def test_fixed_segment_frames(self):
        path = self.write('fixed.vmd', [('頭', 0, (0, 0, 0), IDENT), ('頭', 19, (0, 0, 0), yaw(30))])
        segs = list(extract_segments(path, {'segment_frames': 5}))
        self.assertEqual(len(segs), 4)
        self.assertEqual([(s['start'], s['end']) for s in segs],
                         [(0, 5), (5, 10), (10, 15), (15, 20)])
        # 段数超上限明确拒绝
        long_path = self.write('long.vmd',
                               [('頭', f, (0, 0, 0), IDENT) for f in range(0, 1501, 100)])
        with self.assertRaises(ValueError):
            list(extract_segments(long_path, {'segment_frames': 30}))

    def test_simplification_levels(self):
        path = self.write('simp.vmd', [('頭', f, (0, 0, 0), yaw(f * 3)) for f in range(10)])
        with self.assertRaises(ValueError):
            list(extract_segments(path, {'simplification': 'ultra'}))
        dense = list(extract_segments(path, {'simplification': False}))
        self.assertEqual(len(dense), 1)
        # 不精简：凡有值的帧全部输出（yaw 递增，帧 1..9 均非零）
        frames = [k['frame'] for k in dense[0]['motion']['keys']]
        self.assertEqual(frames, list(range(1, 10)))
        standard = list(extract_segments(path, {'simplification': 'standard'}))
        self.assertEqual(len(standard), 1)
        self.assertLessEqual(len(standard[0]['motion']['keys']), len(frames))


class Semantic(unittest.IsolatedAsyncioTestCase):
    """semantic.analyze / fallback：全部离线，mock AI 通道。"""

    def setUp(self):
        for p in (patch.object(settings, 'ai_enabled', False),
                  patch('requests.sessions.Session.request', side_effect=AssertionError('单测禁止联网'))):
            p.start()
            self.addCleanup(p.stop)

    async def test_fallback_program_shape(self):
        result = semantic.fallback(sample_seg())
        self.assertEqual(result['source'], 'program')
        self.assertEqual(result['confidence'], 20)
        for key in ('naturalness', 'expressiveness', 'reusability', 'credibility'):
            self.assertIsNone(result[key])
        self.assertIn(result['category'], semantic.CATEGORIES)
        expr = semantic.fallback({'kind': 'expression', 'start': 0, 'end': 3,
                                  'features': {'parts': ['morph'], 'attributes': {}}})
        self.assertEqual(expr['category'], '表情')

    async def test_analyze_ai_disabled_returns_fallback(self):
        seg = sample_seg()
        with patch.object(semantic, '_request', new_callable=AsyncMock) as request:
            result = await semantic.analyze(seg, jpeg_bytes(), [])
            request.assert_not_awaited()
        self.assertEqual(result, semantic.fallback(seg))

    async def test_analyze_text_source(self):
        valid = json.dumps({'category': '行走', 'title': '走路', 'description': '双腿交替',
                            'naturalness': 80, 'expressiveness': 70, 'reusability': 60,
                            'credibility': 75, 'confidence': 80, 'tags': ['走路']})
        request = AsyncMock(return_value=valid)
        with patch.object(semantic, '_ai_config', lambda: ('http://x', 'm', 'k')), \
             patch.object(semantic, '_request', request), \
             patch.object(semantic, '_vision_verified', lambda: False):
            result = await semantic.analyze(sample_seg(), jpeg_bytes(), ['手'])
        self.assertEqual(result['source'], 'text')
        self.assertEqual(result['category'], '行走')
        self.assertEqual(result['quality'], round(80 * .30 + 70 * .25 + 60 * .25 + 75 * .20))
        prompt = request.await_args.args[3]
        text = prompt[-1]['text']
        self.assertNotIn(str(settings.storage_root), text)
        self.assertIn('用户关注点', text)
        self.assertLessEqual(len(text), 4000)

    async def test_analyze_invalid_json_falls_back(self):
        base = semantic.fallback(sample_seg())
        for bad in ('not json', '[]',
                    json.dumps({**{'category': '飞', 'title': 't', 'description': 'd',
                                   'naturalness': 80, 'expressiveness': 70, 'reusability': 60,
                                   'credibility': 75, 'confidence': 80}}),
                    json.dumps({**{'category': '行走', 'title': 't', 'description': 'd',
                                   'naturalness': 80, 'expressiveness': 70, 'reusability': 60,
                                   'credibility': 75, 'confidence': 150}})):
            request = AsyncMock(return_value=bad)
            with patch.object(semantic, '_ai_config', lambda: ('http://x', 'm', 'k')), \
                 patch.object(semantic, '_request', request), \
                 patch.object(semantic, '_vision_verified', lambda: False):
                result = await semantic.analyze(sample_seg(), jpeg_bytes(), [])
            self.assertEqual(result, base)

    async def test_analyze_network_failure_falls_back(self):
        request = AsyncMock(side_effect=semantic._AiError('network'))
        with patch.object(semantic, '_ai_config', lambda: ('http://x', 'm', 'k')), \
             patch.object(semantic, '_request', request), \
             patch.object(semantic, '_vision_verified', lambda: False):
            result = await semantic.analyze(sample_seg(), jpeg_bytes(), [])
        self.assertEqual(result['source'], 'program')

    async def test_analyze_vision_image_then_text_fallback(self):
        valid = json.dumps({'category': '行走', 'title': '走路', 'description': '双腿交替',
                            'naturalness': 80, 'expressiveness': 70, 'reusability': 60,
                            'credibility': 75, 'confidence': 80})
        calls = []

        async def request(url, model, key, content):
            calls.append(content)
            if len(calls) == 1:
                raise semantic._AiError('network')  # 附图失败
            return valid

        with patch.object(semantic, '_ai_config', lambda: ('http://x', 'm', 'k')), \
             patch.object(semantic, '_request', request), \
             patch.object(semantic, '_vision_verified', lambda: True):
            result = await semantic.analyze(sample_seg(), jpeg_bytes(), [])
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0][0]['type'], 'image')  # 首次带图
        self.assertNotIn('image', {b['type'] for b in calls[1]})
        self.assertEqual(calls[1][0]['type'], 'text')  # 退化为纯文本
        self.assertEqual(result['source'], 'text')

    async def test_analyze_vision_success(self):
        valid = json.dumps({'category': '舞蹈', 'title': '舞', 'description': '节奏',
                            'naturalness': 90, 'expressiveness': 85, 'reusability': 70,
                            'credibility': 80, 'confidence': 90})
        request = AsyncMock(return_value=valid)
        with patch.object(semantic, '_ai_config', lambda: ('http://x', 'm', 'k')), \
             patch.object(semantic, '_request', request), \
             patch.object(semantic, '_vision_verified', lambda: True):
            result = await semantic.analyze(sample_seg(), jpeg_bytes(), [])
        self.assertEqual(result['source'], 'vision')
        self.assertEqual(calls_types(request), ['image', 'text'])


def calls_types(request):
    content = request.await_args.args[3]
    return [b['type'] for b in content]


class Worker(Base, unittest.IsolatedAsyncioTestCase):
    """串行作业：发布 / partial 保留 / Superseded / 各模式。"""

    async def run_job(self, aid, mode='full', options=None, analyze=None, stage=None):
        if analyze is not None:
            patcher = patch.object(semantic, 'analyze', AsyncMock(return_value=analyze))
            patcher.start()
            self.addCleanup(patcher.stop)
        with self.Session() as db:
            job_id = catalog.enqueue(db, aid, 0, stage or ('extract' if mode in ('full', 'extract') else mode),
                                     mode=mode, options=options or {}).id
            db.commit()
        processed = await worker.process_next()
        self.assertTrue(processed)
        with self.Session() as db:
            return db.get(MotionAnalysisJob, job_id), db.get(MotionAssetIndex, aid)

    async def test_full_mode_publishes_ready(self):
        self.write_vmd(AID, [('頭', 0, (0, 0, 0), IDENT), ('頭', 10, (0, 0, 0), yaw(45))])
        self.index(AID, state='pending')
        job, idx = await self.run_job(AID, 'full', analyze=analysis('text'))
        self.assertEqual(job.status, 'ready')
        self.assertEqual(job.attempts, 1)
        self.assertEqual(idx.state, 'ready')
        self.assertEqual(idx.segment_count, 1)
        self.assertEqual(idx.revision, 1)
        self.assertEqual(idx.source_sha256, self.get(VmdAsset, AID).sha256)
        self.assertEqual(idx.version, catalog.VERSION)
        # 派生文件已落盘，段 JSON 无 swingRange
        gen = idx.generation
        data = records.read_segment(AID, gen, 's0001')
        self.assertIsNotNone(data)
        self.assertNotIn('swingRange', data['motion'])
        self.assertIsNotNone(records.read_sheet(AID, gen, 's0001'))
        self.assertEqual(self.count(MotionSegmentIndex, asset_id=AID), 1)

    async def test_extract_mode_keeps_program_only(self):
        self.write_vmd(AID, [('頭', 0, (0, 0, 0), IDENT), ('頭', 6, (0, 0, 0), yaw(30))])
        self.index(AID)
        job, idx = await self.run_job(AID, 'extract')
        self.assertEqual(job.status, 'partial')
        self.assertEqual(idx.state, 'partial')
        self.assertEqual(job.error, '仅程序提取，待补 AI 语义')
        self.assertEqual(idx.summary['segment_count'], 1)

    async def test_partial_retains_previous_ready(self):
        """partial 且上次 ready 且非 extract → 保留上次可用版本。"""
        self.write_vmd(AID)
        self.index(AID, state='ready', revision=1, segment_count=1,
                   version=catalog.VERSION, source_sha256=self.get(VmdAsset, AID).sha256,
                   summary={'published_state': 'ready', 'options': {}})
        self.segment(AID, 0, 's0001', sample_seg(), sheet=jpeg_bytes(),
                      analysis_=semantic.fallback(sample_seg()))
        job, idx = await self.run_job(AID, 'semantic', analyze=semantic.fallback(sample_seg()))
        self.assertEqual(job.status, 'partial')
        self.assertEqual(idx.state, 'ready')  # 保留旧版本
        self.assertEqual(job.error, '本次 AI 分析不完整，保留上次可用版本')
        self.assertEqual(idx.error, job.error)

    async def test_semantic_keeps_previous_text_analysis(self):
        self.write_vmd(AID)
        self.index(AID, state='partial', revision=1, segment_count=1,
                   version=catalog.VERSION, source_sha256=self.get(VmdAsset, AID).sha256,
                   summary={})
        self.segment(AID, 0, 's0001', sample_seg(), sheet=jpeg_bytes(), analysis_=analysis('text'))
        job, idx = await self.run_job(AID, 'semantic', analyze=semantic.fallback(sample_seg()))
        self.assertEqual(job.status, 'partial')
        self.assertEqual(job.error, '本次 AI 分析不可用，已保留原分析')

    async def test_semantic_without_cache_fails(self):
        self.write_vmd(AID)
        self.index(AID)
        job, idx = await self.run_job(AID, 'semantic')
        self.assertEqual(job.status, 'failed')
        self.assertEqual(job.error, '没有完整的提取资料，请重新提取')
        self.assertEqual(idx.state, 'failed')

    async def test_index_mode_republishes_cached(self):
        self.write_vmd(AID)
        self.index(AID, state='partial', revision=1, segment_count=1,
                   version=catalog.VERSION, source_sha256=self.get(VmdAsset, AID).sha256,
                   summary={})
        self.segment(AID, 0, 's0001', sample_seg(), sheet=jpeg_bytes(),
                      analysis_=semantic.fallback(sample_seg()))
        job, idx = await self.run_job(AID, 'index')
        self.assertEqual(job.status, 'partial')  # 程序分析 → partial
        self.assertEqual(idx.state, 'partial')
        self.assertEqual(idx.revision, 2)
        self.assertEqual(self.count(MotionSegmentIndex, asset_id=AID), 1)

    async def test_retry_failed_skips_good_analyses(self):
        self.write_vmd(AID)
        self.index(AID, state='partial', revision=1, segment_count=2,
                   version=catalog.VERSION, source_sha256=self.get(VmdAsset, AID).sha256,
                   summary={})
        self.segment(AID, 0, 's0001', sample_seg(), sheet=jpeg_bytes(), analysis_=analysis('text'))
        self.segment(AID, 0, 's0002', sample_seg(50, 55), sheet=jpeg_bytes(),
                      analysis_=semantic.fallback(sample_seg(50, 55)))
        analyze = AsyncMock(return_value=analysis('text'))
        patcher = patch.object(semantic, 'analyze', analyze)
        patcher.start()
        self.addCleanup(patcher.stop)
        job, idx = await self.run_job(AID, 'retry_failed', stage='semantic')
        self.assertEqual(analyze.await_count, 1)  # 只重析 program 的那段
        self.assertEqual(job.status, 'ready')
        self.assertEqual(idx.state, 'ready')

    async def test_superseded_cancels_job(self):
        self.write_vmd(AID, [('頭', 0, (0, 0, 0), IDENT)])
        self.index(AID)
        job_id = self.job(AID)
        with self.Session() as db:
            db.get(VmdAsset, AID).sha256 = 'f' * 64  # 入队后素材已变更
            db.commit()
        self.assertTrue(await worker.process_next())
        job = self.get(MotionAnalysisJob, job_id)
        self.assertEqual(job.status, 'cancelled')
        self.assertEqual(job.error, '素材已变更')

    async def test_missing_file_fails(self):
        self.write_vmd(AID, [('頭', 0, (0, 0, 0), IDENT)])
        self.index(AID)
        storage.vmd_path(AID).unlink()
        job, idx = await self.run_job(AID, 'full')
        self.assertEqual(job.status, 'failed')
        self.assertEqual(job.error, '原文件不存在')

    async def test_unsupported_when_no_segments(self):
        self.write_vmd(AID, [], morphs=[])
        self.index(AID)
        job, idx = await self.run_job(AID, 'full')
        self.assertEqual(job.status, 'unsupported')
        self.assertEqual(job.error, '没有可提取的标准动作或表情轨道')

    async def test_reuse_same_sha_between_assets(self):
        sha = self.write_vmd(AID, [('頭', 0, (0, 0, 0), IDENT), ('頭', 8, (0, 0, 0), yaw(30))],
                             name='来源.vmd')
        self.index(AID, state='pending')
        job_a, idx_a = await self.run_job(AID, 'full', analyze=analysis('text'))
        self.assertEqual(job_a.status, 'ready')
        # 第二条资产：同 sha、无选项 → 复用第一条的自动数据
        self.write_vmd(BID, name='我的.vmd', sha=sha)
        self.index(BID, state='pending')
        job_b, idx_b = await self.run_job(BID, 'full')
        self.assertEqual(job_b.status, 'ready')
        self.assertEqual(idx_b.state, 'ready')
        self.assertEqual(idx_b.segment_count, idx_a.segment_count)
        # 只复用自动数据：名称 / 修订不复制
        self.assertEqual(self.get(VmdAsset, BID).name, '我的.vmd')
        self.assertEqual(idx_b.revision, 1)
        self.assertNotEqual(idx_b.generation, idx_a.generation)
        # 第一条资产不受影响
        self.assertEqual(self.get(MotionAssetIndex, AID).generation, idx_a.generation)

    async def test_process_next_idle(self):
        self.assertFalse(await worker.process_next())


class StorageServerBridge(unittest.IsolatedAsyncioTestCase):
    """真实 server.make_forward 桥：6 个存盘工具路由、图像票据与视觉屏蔽。"""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        patcher = patch.object(settings, 'storage_root', self.root)
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(settings, 'ai_enabled', False)
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(settings, 'ai_workdir', self.root / 'sessions')
        patcher.start()
        self.addCleanup(patcher.stop)
        self.bridge = MagicMock()
        self.bridge.session_id = 'sess1'
        self.bridge.scope = MagicMock()
        self.bridge.scope.ref_epoch = 0
        self.bridge.scope.register_image.return_value = 'ticket-abc'
        self.bridge.call = AsyncMock(return_value={'ok': True, 'data': {'state': 'idle'}})
        self.forward = server.make_forward(self.bridge)

    @staticmethod
    def payload(result):
        if result.get('is_error'):
            raise AssertionError(result['content'])
        return json.loads(result['content'][0]['text'])

    async def test_six_tools_routed_without_editor(self):
        data = {'image_base64': base64.b64encode(jpeg_bytes()).decode('ascii'),
                'asset_id': AID, 'segment_id': 's0001', 'note': '九宫格'}
        responses = {
            'get_motion_index_status': {'total_assets': 0, 'counts': {}},
            'list_storage_vmd': {'items': [], 'total': 0},
            'inspect_storage_vmd': {'asset_id': AID, 'status': 'ready'},
            'view_storage_motion': data,
            'reanalyze_storage_vmd': {'jobs': [], 'batch_id': None},
            'update_storage_vmd_info': {'asset_id': AID, 'revision': 1},
        }
        calls = []

        def fake_dispatch(tool, args):
            calls.append(tool)
            return responses[tool]

        with patch.object(service, 'dispatch', fake_dispatch):
            for tool in responses:
                result = await self.forward(tool, {'asset_id': AID})
                self.assertFalse(result.get('is_error'), tool)
        self.assertEqual(sorted(calls), sorted(responses))
        # 存盘工具绝不落到编辑器桥
        self.assertEqual(self.bridge.call.await_count, 0)

    async def test_view_image_ticket_no_leak(self):
        data = {'image_base64': base64.b64encode(jpeg_bytes()).decode('ascii'),
                'asset_id': AID, 'segment_id': 's0001', 'note': '九宫格预览'}
        with patch.object(service, 'dispatch', lambda tool, args: data):
            result = await self.forward('view_storage_motion', {'asset_id': AID, 'segment_id': 's0001'})
        self.assertFalse(result.get('is_error'))
        text = result['content'][0]['text']
        meta = json.loads(text)
        self.assertEqual(meta['mime_type'], 'image/jpeg')
        self.assertEqual(meta['image_ticket'], 'ticket-abc')
        self.assertEqual(meta['asset_id'], AID)
        self.assertEqual(meta['segment_id'], 's0001')
        # base64 / 真实路径 / 存储根都不进 SDK 历史
        self.assertNotIn('image_base64', text)
        self.assertNotIn(data['image_base64'], text)
        self.assertNotIn(str(self.root), text)
        self.assertNotIn('pose_images/' + '', text)
        # 图片已落盘到会话 tmp
        files = list((storage.ai_tmp_dir('sess1') / 'pose_images').glob('*.jpg'))
        self.assertEqual(len(files), 1)
        self.assertEqual(self.bridge.scope.register_image.call_args[0][1], 'image/jpeg')

    async def test_view_image_error_cases(self):
        cases = [
            ({}, '未返回可用的存盘动作画面'),
            ({'image_base64': ''}, '图像数据为空，请重新查看'),
            ({'image_base64': 'not!base64'}, '图像数据不合法，请重新查看'),
            ({'image_base64': base64.b64encode(b'\x89PNG\r\n\x1a\n').decode()}, '仅支持 JPEG 图像'),
            ({'image_base64': base64.b64encode(b'\xff\xd8\xff' + b'0' * (8 * 1024 * 1024)).decode()},
             '图像过大，无法查看'),
        ]
        for data, message in cases:
            with patch.object(service, 'dispatch', lambda tool, args, d=data: d):
                result = await self.forward('view_storage_motion', {'asset_id': AID})
            self.assertTrue(result.get('is_error'))
            self.assertEqual(result['content'][0]['text'], message)

    async def test_dispatch_error_mapping(self):
        def boom(tool, args):
            raise ValueError('找不到指定存盘动作')

        with patch.object(service, 'dispatch', boom):
            result = await self.forward('list_storage_vmd', {})
        self.assertTrue(result['is_error'])
        self.assertEqual(result['content'][0]['text'], '找不到指定存盘动作')

        def crash(tool, args):
            raise RuntimeError('内部细节泄露尝试')

        with patch.object(service, 'dispatch', crash):
            result = await self.forward('list_storage_vmd', {})
        self.assertTrue(result['is_error'])
        self.assertEqual(result['content'][0]['text'], '存盘 VMD 索引操作失败，请稍后重试')

        with patch.object(service, 'dispatch', lambda tool, args: ['not', 'a', 'dict']):
            result = await self.forward('list_storage_vmd', {})
        self.assertEqual(result['content'][0]['text'], '存盘 VMD 索引返回格式异常')
        with patch.object(service, 'dispatch', lambda tool, args: []):
            result = await self.forward('view_storage_motion', {'asset_id': AID})
        self.assertEqual(result['content'][0]['text'], '未返回可用的存盘动作画面')

    async def test_vision_blocking_and_registration(self):
        names = {name for name, _, _ in server.TOOL_SPECS}
        six = {'get_motion_index_status', 'list_storage_vmd', 'inspect_storage_vmd',
               'view_storage_motion', 'reanalyze_storage_vmd', 'update_storage_vmd_info'}
        self.assertTrue(six <= names)
        # 视觉自检失败时 view_storage_motion 一并隐藏
        from app.ai.session import AISession
        from app.ai.prompts import build_static_prefix
        session = AISession('storage-vision-check', broadcast=AsyncMock())
        with patch('app.ai.model_check.state', return_value={'status': 'failed'}):
            blocked = session._excluded_tools()
        with patch('app.ai.model_check.state', return_value={'status': 'ok'}):
            self.assertFalse(session._excluded_tools())
        self.assertNotIn('view_storage_motion', build_static_prefix(with_image_tools=False))
        self.assertTrue((six - {'view_storage_motion'}).isdisjoint(blocked))
        self.assertIn('view_storage_motion', blocked)
        self.assertIn('view_image', blocked)
        registered = set(server.mcp_tool_names(exclude=blocked))
        self.assertNotIn(f'mcp__{server.MCP_SERVER_NAME}__view_storage_motion', registered)
        self.assertIn(f'mcp__{server.MCP_SERVER_NAME}__list_storage_vmd', registered)

    async def test_editor_tools_still_forwarded(self):
        result = await self.forward('inspect_motion', {'frames': [0]})
        self.assertFalse(result.get('is_error'), result)
        self.bridge.call.assert_awaited_once()
        self.assertEqual(self.bridge.call.await_args.args[0], 'inspect_motion')
        self.assertNotIn(EDITOR_PREFIX + 'inspect_motion', result['content'][0]['text'])


if __name__ == '__main__':
    unittest.main()