"""双路创作（get_motion_reference source=local）与 L1 存盘索引参考离线单测。

全部离线：临时目录 + 临时 SQLite + 合成 VMD（复用 vmd_export.write_vmd）；
小模型 / AI / 编辑器一律 mock，worker 发布走真实 worker.process_next 管线
（semantic.analyze mocked）。不读用户配置或素材，不触生产数据库。

覆盖：
* 真实 L1 检索与参考：合成 VMD → worker 发布 → 中文检索命中、无关查询无结果、
  停用 / 版本变化后检索与 recheck 拒绝；
* 双路并发（事件同步证明两路同时在跑）、小模型失败 → 仅 L1 回执、
  L1 异常 / 无命中 → 小模型路原样、双路命中合并回执、两种 referenceId 混用创作；
* 停用 / 版本变化的存盘参考在 generate_motion 复核时被拒；
* 长回执分页凭证（小模型与存盘索引）读完全部页才生效，短回执即时生效；
* worker.available 门槛与真实 start/stop 一致。
"""
import asyncio
import hashlib
import json
import math
import re
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from app import storage
from app.ai.motion_scope import MotionScope
from app.ai.tools import server
from app.config import settings
from app.db import Base as OrmBase
from app.models import (MotionAnalysisJob, MotionAssetIndex, MotionMetadataOverride,
                        VmdAsset)
from app.motion_index import catalog, references, semantic, service, worker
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


def analysis(source='text', quality=80):
    """一条语义合规（_parse 可通过）的分析结果；category 行走 / tags 走路 供中文检索命中。"""
    return {'source': source, 'title': '测试标题', 'description': '测试描述',
            'category': '行走', 'tags': ['走路'], 'style_tags': [], 'emotion_tags': [],
            'search_terms': [], 'quality': quality, 'confidence': 80,
            'naturalness': 80, 'expressiveness': 70, 'reusability': 60, 'credibility': 75}


def payload(result):
    if result.get('is_error'):
        raise AssertionError(result['content'])
    return json.loads(result['content'][0]['text'])


def ref_id_of(result):
    """从回执文本提取 referenceId（分页结果先解出 jsonPart 再匹配）。"""
    text = result['content'][0]['text']
    try:
        data = json.loads(text)
        if isinstance(data, dict) and isinstance(data.get('jsonPart'), str):
            text = data['jsonPart']
    except ValueError:
        pass
    match = re.search(r'"referenceId":"([0-9a-f]+)"', text)
    return match.group(1) if match else None


class Base(unittest.TestCase):
    """临时 storage_root + 临时 SQLite；patch service/worker/references 的 SessionLocal。"""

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

    # ------------------------------------------------------------ L1 管线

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

    async def publish(self, aid=AID):
        """合成 VMD → 真实 worker 发布（full 模式，semantic mocked）→ ready 索引。"""
        self.write_vmd(aid, [('頭', 0, (0, 0, 0), IDENT), ('頭', 10, (0, 0, 0), yaw(45))])
        self.index(aid, state='pending')
        job, idx = await self.run_job(aid, 'full', analyze=analysis())
        self.assertEqual(job.status, 'ready')
        self.assertEqual(idx.state, 'ready')
        self.assertEqual(idx.segment_count, 1)
        return idx

    def enable_l1(self):
        """离线哨兵：available() 认为 worker 任务在跑。真实启动门槛见 AvailabilityGate。"""
        patcher = patch.object(worker, '_task', object())
        patcher.start()
        self.addCleanup(patcher.stop)

    @staticmethod
    def binding(cand):
        return {k: cand[k] for k in ('asset_id', 'segment_id', 'generation', 'revision', 'source_sha256')}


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


class L1Lookup(Base, unittest.IsolatedAsyncioTestCase):
    """真实 L1 检索：worker 发布 → 中文命中 / 无关无结果 / 停用与版本变化拒绝。"""

    async def test_worker_publish_then_chinese_search_hits(self):
        idx = await self.publish()
        self.enable_l1()
        cands = references.find('走路')  # 行走 的同义词命中语料 tags
        self.assertEqual(len(cands), 1)
        cand = cands[0]
        self.assertEqual(cand['asset_id'], AID)
        self.assertEqual(cand['segment_id'], 's0001')
        self.assertEqual(cand['generation'], idx.generation)
        self.assertEqual(cand['revision'], idx.revision)
        self.assertEqual(cand['source_sha256'], idx.source_sha256)
        self.assertEqual(cand['kind'], 'rotation_only')  # 合成 VMD 无足 IK 控制轨
        motion = cand['motion']
        self.assertTrue(motion['keys'])  # 真实提取出头部旋转权重
        self.assertTrue(any(k.get('weights') for k in motion['keys']))
        self.assertNotIn('swingRange', motion)  # worker 发布前已移除
        self.assertIsNone(references.recheck(self.binding(cand)))
        self.assertEqual(references.find('走路', None, 1), cands[:1])

    async def test_irrelevant_query_returns_nothing(self):
        await self.publish()
        self.enable_l1()
        self.assertEqual(references.find('量子力学'), [])
        self.assertEqual(references.find(''), [])

    async def test_disabled_reference_excluded_and_recheck_rejects(self):
        await self.publish()
        self.enable_l1()
        cand = references.find('走路')[0]
        binding = self.binding(cand)
        self.override(AID, {'reference_enabled': False})  # 资产级停用
        self.assertEqual(references.find('走路'), [])
        self.assertEqual(references.recheck(binding), '该存盘参考已停用，请重新检索')

    async def test_version_change_invalidates_lookup_and_recheck(self):
        await self.publish()
        self.enable_l1()
        binding = self.binding(references.find('走路')[0])
        new_sha = hashlib.sha256(b'new-bytes').hexdigest()
        with self.Session() as db:
            db.get(VmdAsset, AID).sha256 = new_sha
            job = catalog.mark_changed(db, AID)  # 真实内容变化钩子
            db.commit()
        self.assertEqual(job.generation, binding['generation'] + 1)
        self.assertEqual(references.find('走路'), [])  # 旧片段失效、state=stale（新任务待跑）
        self.assertEqual(references.recheck(binding), '存盘参考暂不可用，请重新检索')

    async def test_recheck_binding_branches(self):
        sha = self.write_vmd(BID, [('頭', 0, (0, 0, 0), IDENT)])
        self.index(BID, state='ready', revision=1, segment_count=1, source_sha256=sha)
        self.segment(BID, 0, 's0001', analysis_=analysis())
        good = {'asset_id': BID, 'segment_id': 's0001', 'generation': 0,
                'revision': 1, 'source_sha256': sha}
        self.assertIsNone(references.recheck(good))
        self.assertEqual(references.recheck({**good, 'generation': 1}), '存盘参考内容已更新，请重新检索')
        self.assertEqual(references.recheck({**good, 'source_sha256': 'f' * 64}), '存盘参考内容已更新，请重新检索')
        self.assertEqual(references.recheck({**good, 'revision': 2}), '存盘参考条目已修订，请重新检索')
        self.assertEqual(references.recheck({'asset_id': BID}), '存盘参考绑定不完整，请重新检索')


class DualPath(Base, unittest.IsolatedAsyncioTestCase):
    """双路创作回执：并发、错误隔离、合并凭证、创作复核与分页门槛。"""

    def setUp(self):
        super().setUp()
        self.bridge = AsyncMock()
        self.bridge.scope = MotionScope()
        self.bridge.call = AsyncMock(return_value={'ok': True, 'data': {}})
        self.forward = server.make_forward(self.bridge)

    async def grant_l1(self, text='走路'):
        """小模型路失败 + L1 命中 → 仅 L1 回执，返回本轮有效的存盘 referenceId。"""
        self.bridge.scope.begin('', text)
        with patch.object(server, '_gen_local',
                          AsyncMock(return_value={'ok': False, 'reason': '动作模型未启用'})):
            data = payload(await self.forward('get_motion_reference', {'text': text}))
        self.assertEqual(data['sources'], ['storage_index'])
        self.assertIn('小模型路不可用', data['note'])
        return data['storageReferences'][0]['referenceId']

    def small_model_reference(self, last_frame=30, warnings=None):
        self.bridge.call.return_value = {'ok': True, 'data': {
            'kind': 'reference',
            'motion': {'version': 1, 'lastFrame': last_frame,
                       'keys': [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}}}],
                       'support': []},
            'landings': [], 'warnings': warnings or [],
        }}

    async def test_dual_paths_run_concurrently(self):
        # 事件同步：L1 检索先发起到线程，小模型路等待其发起后才返回失败。
        # 若实现改为串行（先小模型后 L1），等待超时 → 断言失败。
        await self.publish()
        self.enable_l1()
        l1_started = threading.Event()
        calls = []
        waits = []
        real_find = references.find

        def spy_find(text, duration=None, limit=3):
            calls.append((text, duration, limit))
            l1_started.set()
            return real_find(text, duration, limit)

        patcher = patch.object(references, 'find', spy_find)
        patcher.start()
        self.addCleanup(patcher.stop)

        async def slow_local(args):
            # 小模型路等待 L1 检索发起（并发实现：立即满足；串行实现：超时 False）。
            waits.append(await asyncio.to_thread(l1_started.wait, 5))
            return {'ok': False, 'reason': '动作模型未启用'}

        patcher = patch.object(server, '_gen_local', AsyncMock(side_effect=slow_local))
        patcher.start()
        self.addCleanup(patcher.stop)

        self.bridge.scope.begin('', '走路')
        data = payload(await self.forward('get_motion_reference', {'text': '走路'}))
        self.assertEqual(waits, [True])  # 两路同时在跑：L1 先发起，小模型路才返回
        self.assertTrue(l1_started.is_set())
        self.assertEqual(calls, [('走路', None, 3)])
        self.assertEqual(data['sources'], ['storage_index'])
        self.assertEqual(len(self.bridge.scope.motion_refs), len(data['storageReferences']))
        self.assertTrue(all(c['valid'] for c in self.bridge.scope.motion_refs.values()))

    async def test_small_model_failure_falls_back_to_l1_only(self):
        await self.publish()
        self.enable_l1()
        ref_id = await self.grant_l1()
        creds = self.bridge.scope.motion_refs
        self.assertEqual(list(creds), [ref_id])  # 只发存盘凭证，无小模型凭证
        self.assertTrue(creds[ref_id]['valid'])
        self.assertEqual(creds[ref_id]['kind'], 'rotation_only')
        self.assertFalse(creds[ref_id]['foot'])

    async def test_l1_exception_falls_back_to_small_model(self):
        self.enable_l1()
        patcher = patch.object(references, 'find', side_effect=RuntimeError('索引库故障'))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.small_model_reference()
        with patch.object(server, '_gen_local',
                          AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm',
                                                 'name': '走路', 'text': '走路'})):
            data = payload(await self.forward('get_motion_reference', {'text': '走路'}))
        self.assertIn('referenceId', data)
        self.assertNotIn('storageReferences', data)  # L1 异常不改小模型路回执
        self.assertEqual(len(self.bridge.scope.motion_refs), 1)
        self.assertTrue(next(iter(self.bridge.scope.motion_refs.values()))['valid'])

    async def test_l1_no_results_falls_back_to_small_model(self):
        await self.publish()
        self.enable_l1()
        self.small_model_reference()
        with patch.object(server, '_gen_local',
                          AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm',
                                                 'name': '走路', 'text': '走路'})):
            # 无关查询：L1 无命中，小模型路原样回执。
            data = payload(await self.forward('get_motion_reference', {'text': '量子力学'}))
        self.assertIn('referenceId', data)
        self.assertNotIn('storageReferences', data)

    async def test_empty_index_no_hits_falls_back_to_small_model(self):
        # L1 门槛打开但索引表为空：检索无候选，小模型路回执原样、凭证即时生效。
        self.enable_l1()
        self.assertEqual(references.find('走路'), [])
        self.small_model_reference()
        with patch.object(server, '_gen_local',
                          AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm',
                                                  'name': '走路', 'text': '走路'})):
            data = payload(await self.forward('get_motion_reference', {'text': '走路'}))
        self.assertIn('referenceId', data)
        self.assertNotIn('storageReferences', data)
        self.assertEqual(len(self.bridge.scope.motion_refs), 1)
        self.assertTrue(next(iter(self.bridge.scope.motion_refs.values()))['valid'])

    async def test_merged_receipt_and_mixed_reference_ids(self):
        await self.publish()
        self.enable_l1()
        self.small_model_reference()
        with patch.object(server, '_gen_local',
                          AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm',
                                                 'name': '走路', 'text': '走路'})):
            data = payload(await self.forward('get_motion_reference', {'text': '走路'}))
        self.assertEqual(data['sources'], ['small_model', 'storage_index'])
        small_id = data['referenceId']
        l1_id = data['storageReferences'][0]['referenceId']
        creds = self.bridge.scope.motion_refs
        self.assertEqual(set(creds), {small_id, l1_id})
        self.assertTrue(creds[small_id]['valid'])
        self.assertTrue(creds[l1_id]['valid'])
        self.assertIsInstance(creds[l1_id].get('storage'), dict)  # 存盘绑定供创作复核
        self.assertNotIn('storage', creds[small_id])

        # 两种 referenceId 混用：区间按成品时间线声明，参考长度与成品解耦。
        result = await self.forward('generate_motion', {
            'motion': {'version': 1, 'lastFrame': 60},
            'referenceSegments': [
                {'action': '走路', 'referenceId': small_id, 'from': 0, 'to': 31},
                {'action': '走路', 'referenceId': l1_id, 'from': 31, 'to': 61},
            ],
        })
        self.assertFalse(result.get('is_error'))
        _, forwarded = self.bridge.call.call_args[0]
        self.assertNotIn('referenceSegments', forwarded)  # 仅后端校验，不转发前端

    async def test_generate_motion_rejects_disabled_storage_reference(self):
        await self.publish()
        self.enable_l1()
        ref_id = await self.grant_l1()
        self.override(AID, {'reference_enabled': False})
        result = await self.forward('generate_motion', {
            'motion': {'version': 1},
            'referenceSegments': [{'action': '走路', 'referenceId': ref_id, 'from': 0, 'to': 30}],
        })
        self.assertTrue(result['is_error'])
        text = result['content'][0]['text']
        self.assertIn('存盘参考复核失败', text)
        self.assertIn('停用', text)

    async def test_generate_motion_rejects_stale_storage_reference(self):
        await self.publish()
        self.enable_l1()
        ref_id = await self.grant_l1()
        with self.Session() as db:
            db.get(VmdAsset, AID).sha256 = hashlib.sha256(b'new-bytes').hexdigest()
            catalog.mark_changed(db, AID)
            db.commit()
        result = await self.forward('generate_motion', {
            'motion': {'version': 1},
            'referenceSegments': [{'action': '走路', 'referenceId': ref_id, 'from': 0, 'to': 30}],
        })
        self.assertTrue(result['is_error'])
        self.assertIn('存盘参考复核失败', result['content'][0]['text'])

    async def test_pagination_credential_valid_only_after_last_page(self):
        await self.publish()
        self.enable_l1()
        self.small_model_reference(warnings=['w' * 20] * 3000)  # 回执超 20000 字符进入分页
        with patch.object(server, '_gen_local',
                          AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm',
                                                 'name': '走路', 'text': '走路'})):
            result = await self.forward('get_motion_reference', {'text': '走路'})
        page_data = payload(result)
        self.assertIsNotNone(page_data.get('cursor'))
        small_id = ref_id_of(result)
        self.assertTrue(small_id)
        creds = self.bridge.scope.motion_refs
        l1_id = next(k for k, c in creds.items() if isinstance(c.get('storage'), dict))
        # 长回执：小模型与存盘索引凭证都保持无效，直到分页读完。
        self.assertFalse(creds[small_id]['valid'])
        self.assertFalse(creds[l1_id]['valid'])

        # 分页未读完：两种凭证的创作都被拒。
        for ref_id in (small_id, l1_id):
            gated = await self.forward('generate_motion', {
                'motion': {'version': 1},
                'referenceSegments': [{'action': '走路', 'referenceId': ref_id, 'from': 0, 'to': 30}],
            })
            self.assertTrue(gated['is_error'])
            self.assertIn('分页尚未读完', gated['content'][0]['text'])

        while payload(result).get('cursor'):
            result = await self.forward('motion_page', {'cursor': payload(result)['cursor']})
        self.assertIsNone(payload(result).get('cursor'))
        # 最后一页读完：两种凭证才生效。
        self.assertTrue(creds[small_id]['valid'])
        self.assertTrue(creds[l1_id]['valid'])

        passed = await self.forward('generate_motion', {
            'motion': {'version': 1, 'lastFrame': 60},
            'referenceSegments': [
                {'action': '走路', 'referenceId': small_id, 'from': 0, 'to': 31},
                {'action': '走路', 'referenceId': l1_id, 'from': 31, 'to': 61},
            ],
        })
        self.assertFalse(passed.get('is_error'))

    async def test_gate_offline_l1_silent_without_worker(self):
        # 离线默认（worker 未启动）：L1 路完全不触库，回执与小模型路一致。
        self.assertFalse(references.available())
        await self.publish()  # 有 ready 索引，但门槛关闭
        self.small_model_reference()
        with patch.object(server, '_gen_local',
                          AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm',
                                                 'name': '走路', 'text': '走路'})):
            data = payload(await self.forward('get_motion_reference', {'text': '走路'}))
        self.assertIn('referenceId', data)
        self.assertNotIn('storageReferences', data)
        self.assertEqual(len(self.bridge.scope.motion_refs), 1)


class AvailabilityGate(Base, unittest.IsolatedAsyncioTestCase):
    """worker.available 门槛与真实 start/stop 一致。"""

    async def test_gate_follows_real_worker_startup(self):
        await self.publish()
        self.assertFalse(references.available())  # 离线默认：无任务
        self.assertEqual(references.find('走路'), [])  # 门槛关闭 → 不触库
        await worker.start()
        try:
            self.assertTrue(references.available())
            self.assertIsNotNone(worker._task)
            self.assertEqual(len(references.find('走路')), 1)  # 门槛打开 → 真实检索
        finally:
            await worker.stop()
        self.assertFalse(references.available())
        self.assertIsNone(worker._task)
        self.assertEqual(references.find('走路'), [])


if __name__ == '__main__':
    unittest.main()