import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from app.ai.motion_scope import MotionScope, public_reply
from app.ai.tools import capture_jobs as jobs, server
from app.media import MediaError, video_capture as media
from app.vmd_ops import vmd_export, vmd_lib


class VideoJobs(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        sandbox = patch.object(jobs, 'ai_session_root', side_effect=lambda sid: self.root / sid)
        sandbox.start()
        self.addCleanup(sandbox.stop)
        self.scope = MotionScope()
        self.ref = 'a' * 32
        self.context = json.dumps([{'kind': 'video', 'id': self.ref}])
        self.scope.begin(self.context, '动捕')
        self.bridge = SimpleNamespace(scope=self.scope, session_id='session')
        self.ws = jobs.Workspace(self.bridge)
        self.importer = AsyncMock(return_value=(True, '', {'target': {'kind': 'clip', 'id': 'clip'}}))

    def motion(self):
        path = self.root / 'sample.vmd'
        vmd_export.write_vmd([('センター', n, (0, 0, 0), (0, 0, 0, 1), vmd_export.default_interp())
                              for n in (0, 15)], path, morphs=[('あ', 1, .5)])
        return path.read_bytes()

    def test_plan(self):
        for seconds, expected in [(10,[10]), (12,[6,6]), (15,[8,7]), (19.5,[10,9.5]), (20,[10,10]),
                                  (25,[10,8,7]), (30,[10]*3), (35,[10,10,8,7])]:
            self.assertEqual(media.segment_durations(seconds), expected)
        for count in range(1, 9001):
            parts = media.segment_frames(count)
            self.assertEqual(sum(parts), count)
            self.assertTrue(0 < min(parts) <= max(parts) <= 300)

    def test_choice_once(self):
        text = public_reply('选谁？\n## options\n```json\n{"choices":["黑衣","取消"]}\n```')
        self.scope.bind_video_choices(text)
        self.scope.begin('', '黑衣')
        self.assertIn(self.ref, self.scope.videos)
        self.scope.bind_video_choices(text)
        self.scope.begin('', '取消')
        self.assertFalse(self.scope.videos)
        self.scope.begin('', '黑衣')
        self.assertFalse(self.scope.videos)

    async def test_real_mp4_and_preview(self):
        import cv2
        import numpy as np
        source = self.root / 'source.mp4'
        writer = cv2.VideoWriter(str(source), cv2.VideoWriter_fourcc(*'mp4v'), 24, (128, 72))
        for i in range(24):
            writer.write(np.full((72, 128, 3), i * 10, np.uint8))
        writer.release()
        forward = server.make_forward(self.bridge)
        async def call(tool, **args):
            response = await forward(tool, args)
            self.assertFalse(response.get('is_error'), response)
            return json.loads(response['content'][0]['text'])
        with patch.object(jobs.uploaded_video, '_upload', return_value=(None, source)):
            prepared = await call('prepare_video', reference=self.ref)
        self.assertEqual((prepared['width'], prepared['height'], prepared['frames']), (1280,720,30))
        parts = await call('segment_video', reference=prepared['reference'], start_frame=2, end_frame=29)
        ref = parts['segments'][0]['reference']
        facts = await call('inspect_video', reference=ref)
        self.assertEqual(facts['media']['frame_count'], 27)
        preview = await call('extract_video_frames', reference=ref, frames=[0])
        # view_image 回执只含路径与看图凭证；凭证由 relay 在最新工具结果上换成图片块。
        info = await call('view_image', reference=ref, path=preview['frames'][0]['path'])
        self.assertEqual(info['path'], preview['frames'][0]['path'])
        self.assertIn(info['image_ticket'], self.scope.image_tickets)
        self.assertEqual([b['source']['media_type'] for b in self.scope.image_blocks([info['image_ticket']])],
                         ['image/jpeg'])
        comparison = self.ws.compare(dict(reference=ref, original_reference=ref, frames=27))
        self.assertEqual(comparison['frames'], [0, 9, 17, 26])
        shot = await call('view_image', reference=ref, path=comparison['path'])
        self.assertIn(shot['image_ticket'], self.scope.image_tickets)
        self.scope.begin('', '其他问题')
        continued = await call('inspect_video', reference=ref)
        self.assertEqual(continued['media']['frame_count'], 27)

    async def test_operation_notes_record_successes(self):
        import cv2
        import numpy as np
        source = self.root / 'notes-source.mp4'
        writer = cv2.VideoWriter(str(source), cv2.VideoWriter_fourcc(*'mp4v'), 24, (128, 72))
        for i in range(24):
            writer.write(np.full((72, 128, 3), i * 10, np.uint8))
        writer.release()
        forward = server.make_forward(self.bridge)

        async def call(tool, **args):
            response = await forward(tool, args)
            self.assertFalse(response.get('is_error'), response)
            return json.loads(response['content'][0]['text'])

        def notes():
            return self.scope.video_context.get('operation_notes', [])

        scan_result = {'people_count': 2, 'detector': 'yolov8n_seg_onnx', 'preview_path': None,
                       'people': [{'track_id': 1}, {'track_id': 2}]}
        mask_result = {'width': 1280, 'height': 720, 'fps': 30.0, 'frames': 30, 'seconds': 1.0,
                       'track_id': 2, 'background': 'blur', 'target_coverage_ratio': 0.9,
                       'quality_hint': '遮罩完成', 'preview_path': None}
        with patch.object(jobs.uploaded_video, '_upload', return_value=(None, source)):
            prepared = await call('prepare_video', reference=self.ref)
        with patch('app.media.person_mask.scan', return_value=scan_result):
            await call('scan_video_people', reference=prepared['reference'])
        with patch('app.media.person_mask.mask', return_value=mask_result) as mask:
            masked = await call('mask_video_person', reference=prepared['reference'], track_id=2)
        self.assertEqual(mask.call_args.args[0], self.ws.video(prepared['reference']))
        parts = await call('segment_video', reference=prepared['reference'], start_frame=0, end_frame=29)
        # 成功操作自动记笔记：含选定 track 与遮罩片引用；不含画面路径等敏感内容。
        self.assertTrue(any('prepare_video' in n and prepared['reference'] in n for n in notes()))
        self.assertTrue(any('scan_video_people' in n and '2 人' in n for n in notes()))
        self.assertTrue(any('track 2' in n and 'blur' in n and masked['reference'] in n for n in notes()))
        self.assertTrue(any('segment_video' in n and parts['segment_set_id'] in n for n in notes()))
        self.assertFalse(any(str(source) in n for n in notes()))
        # 操作工具本身不产生评估历史；评估笔记只来自显式 score 回填。
        self.assertNotIn('assessment_history', self.scope.video_context)

        # 动捕任务：提交与完成各记一条；重复轮询同一最终状态去重。
        # forward 走 server._import_vmd_bytes 入库，这里模拟动作库保存成功回执。
        with patch.object(jobs, '_capture', side_effect=lambda path, warnings=None: self.motion()), \
             patch.object(server, '_import_vmd_bytes',
                          AsyncMock(return_value=(True, '', {'target': {'kind': 'clip', 'id': 'clip'}}))):
            job = await call('capture_video_segments', segment_set_id=parts['segment_set_id'])
            self.assertTrue(any('动捕任务' in n and job['job_id'] in n for n in notes()))
            done = await call('get_capture_job', job_id=job['job_id'], wait=True)
            self.assertEqual(done['status'], 'succeeded', done)
        finals = lambda: [n for n in notes() if job['job_id'] in n and 'succeeded' in n]
        self.assertEqual(len(finals()), 1)
        await call('get_capture_job', job_id=job['job_id'])
        self.assertEqual(len(finals()), 1)

    def manifest(self):
        items = []
        start = 0
        for i, length in enumerate([300,300,240,210], 1):
            path = self.ws.root / f'{i}.mp4'
            path.write_bytes(b'video')
            item = self.ws.register(self.ref, path, dict(frames=length, width=1280, height=720), 'original')
            items.append(dict(segment=i, start_frame=start, end_frame=start+length, **item))
            start += length
        return self.ws.publish(self.ref, 'prepared', items, 'original')['segment_set_id']

    async def wait(self, job):
        return await self.ws.dispatch('get_capture_job', dict(job_id=job['job_id'], wait=True), self.importer)

    async def test_pause_between_segments(self):
        args = dict(segment_set_id=self.manifest())
        def stop_after_first(path, warnings=None):
            self.bridge.capture_paused = True
            return self.motion()
        with patch.object(jobs, '_capture', side_effect=stop_after_first) as capture:
            result = await self.wait(await self.ws.dispatch('capture_video_segments', args, self.importer))
        self.assertEqual(result['status'], 'interrupted')
        capture.assert_called_once()
        self.importer.assert_not_awaited()

    async def test_resume_and_merge(self):
        args = dict(segment_set_id=self.manifest())
        data = self.motion()
        with patch.object(jobs, '_capture', side_effect=[data,data,MediaError('模拟失败'),data,data]) as capture:
            with self.assertLogs(jobs.log, 'ERROR'):
                failed = await self.wait(await self.ws.dispatch('capture_video_segments', args, self.importer))
            self.assertEqual((failed['status'], failed['current']), ('failed', 3))
            self.importer.assert_not_awaited()
            resume = dict(job_id=failed['job_id'], resume=True)
            result = await self.wait(await self.ws.dispatch('get_capture_job', resume, self.importer))
            self.assertEqual(result['status'], 'succeeded', result)
            self.assertEqual(capture.call_count, 5)
            await self.ws.dispatch('capture_video_segments', args, self.importer)
            self.importer.assert_awaited_once()
        path = self.root / 'merged.vmd'
        path.write_bytes(self.importer.await_args.args[2])
        parsed = vmd_lib.parse_vmd(path)
        self.assertEqual(parsed.max_frame, 1049)
        self.assertEqual([f for f, w in parsed.morphs['あ']], [1,301,601,841])
        self.assertEqual([k.frame for k in parsed.bones['センター']][::2][:4], [0,300,600,840])

    async def test_regenerate_all_then_retry_one(self):
        args = dict(segment_set_id=self.manifest(), instruction='固定镜头', target='黑衣', image='pose.png',
                    overrides=[dict(segment=2, instruction='换位')])
        durations = []
        events = []
        def submit(body, key):
            events.append('submit')
            durations.append(body['duration'])
            self.assertEqual(body['content'][-1]['role'], 'reference_image')
            self.assertEqual(body['ratio'], '16:9')
            return 'task'
        def normalize(raw, folder):
            self.assertEqual(raw.read_bytes(), b'video')
            events.append('verify')
            return raw, dict(width=1280, height=720, frames=durations[-1]*30)
        with patch.object(jobs.minimax, '_check_key', return_value='test'), \
             patch.object(jobs.minimax, '_post_task', side_effect=submit), \
             patch.object(jobs.minimax, '_poll', side_effect=lambda *_: events.append('poll') or 'url'), \
             patch.object(jobs.minimax, '_download', side_effect=lambda *_: events.append('download') or b'video'), \
             patch.object(media, 'normalize_video', side_effect=normalize):
            result = await self.wait(await self.ws.dispatch('regenerate_video_for_capture', args, self.importer))
            self.assertEqual(result['status'], 'succeeded', result)
            self.assertEqual(durations, [10,10,8,7])
            self.assertEqual(events, ['submit', 'poll', 'download', 'verify'] * 4)
            args.update(previous_job_id=result['job_id'], overrides=[dict(segment=3, instruction='不镜像')])
            retry = await self.wait(await self.ws.dispatch('regenerate_video_for_capture', args, self.importer))
            self.assertEqual(retry['status'], 'succeeded', retry)
            self.assertEqual(durations, [10,10,8,7,8])
            self.importer.assert_not_awaited()
            self.ws.validate(self.ws.read(retry['result']['segment_set_id'], 'set'))

    async def test_capture_warnings_reach_job(self):
        # _capture(path, warnings) 收集的降级警告应汇入任务回执，且不中断入库。
        path = self.ws.root / 'single.mp4'
        path.write_bytes(b'video')
        item = self.ws.register(self.ref, path, dict(frames=300, width=1280, height=720), 'original')
        set_id = self.ws.publish(self.ref, 'prepared',
                                 [dict(segment=1, start_frame=0, end_frame=300, **item)], 'original')['segment_set_id']
        def capture_with_warnings(path, warnings):
            warnings.append('视频表情分析失败，已保留骨骼动捕结果')
            return self.motion()
        with patch.object(jobs, '_capture', side_effect=capture_with_warnings) as capture:
            job = await self.ws.dispatch('capture_video_segments', dict(segment_set_id=set_id), self.importer)
            done = await self.wait(job)
        self.assertEqual(done['status'], 'succeeded', done)
        self.assertEqual(done['warning'], '视频表情分析失败，已保留骨骼动捕结果')
        capture.assert_called_once()
        self.importer.assert_awaited_once()

    def two_source_workspace(self, second):
        scope = MotionScope()
        scope.begin(json.dumps([{'kind': 'video', 'id': self.ref}, {'kind': 'video', 'id': second}]), '动捕')
        bridge = SimpleNamespace(scope=scope, session_id='session')
        return jobs.Workspace(bridge)

    async def test_list_video_assets_enumerates_all_allowed_sources(self):
        # 无 reference 时枚举本轮全部 allowed 来源，而不是任意一个。
        second = 'b' * 32
        ws = self.two_source_workspace(second)
        for i, source in enumerate((self.ref, second), 1):
            video = ws.root / f'source{i}.mp4'
            video.write_bytes(b'video')
            ws.register(source, video, dict(frames=120 * i, width=1280, height=720), 'prepared')
        data = await ws.dispatch('list_video_assets', {}, self.importer)
        self.assertEqual(data['sources'], [self.ref, second])
        self.assertEqual(data['count'], 2)
        self.assertEqual({(entry['source'], entry['frames']) for entry in data['assets']},
                         {(self.ref, 120), (second, 240)})

    async def test_list_video_assets_reference_must_be_authorized(self):
        second = 'b' * 32
        ws = self.two_source_workspace(second)
        for i, source in enumerate((self.ref, second), 1):
            video = ws.root / f'source{i}.mp4'
            video.write_bytes(b'video')
            ws.register(source, video, dict(frames=120 * i, width=1280, height=720), 'prepared')
        # 传授权 reference 时只列该来源。
        data = await ws.dispatch('list_video_assets', {'reference': second}, self.importer)
        self.assertEqual(data['sources'], [second])
        self.assertEqual(data['count'], 1)
        self.assertEqual({entry['source'] for entry in data['assets']}, {second})
        # 未授权引用仍拒绝。
        with self.assertRaises(MediaError):
            await ws.dispatch('list_video_assets', {'reference': 'c' * 32}, self.importer)

    async def test_list_video_assets_skips_missing_files(self):
        # 派生视频文件已删除时不得作为失效引用返回。
        gone = self.ws.root / 'gone.mp4'
        self.ws.register(self.ref, gone, dict(frames=120, width=1280, height=720), 'prepared')
        kept = self.ws.root / 'kept.mp4'
        kept.write_bytes(b'video')
        self.ws.register(self.ref, kept, dict(frames=240, width=1280, height=720), 'prepared')
        data = await self.ws.dispatch('list_video_assets', {}, self.importer)
        self.assertEqual(data['count'], 1)
        self.assertEqual(data['assets'][0]['frames'], 240)

    def capture_job(self, lengths, status='succeeded', plan=None):
        """直接写入动捕任务回执与片段清单，供 inspect_capture_quality 回读。"""
        parts = []
        start = 0
        for i, length in enumerate(lengths, 1):
            video = self.ws.root / f'capture-{i}.mp4'
            video.write_bytes(b'video')
            item = self.ws.register(self.ref, video, dict(frames=length, width=1280, height=720), 'original')
            parts.append(dict(segment=i, start_frame=start, end_frame=start + length, **item))
            start += length
        set_id = self.ws.publish(self.ref, 'prepared', parts, 'original')['segment_set_id']
        job_id = uuid4().hex
        job = dict(kind='job', source=self.ref, job_id=job_id, input=set_id, plan=plan or {},
                   name='视频分段动作', total=len(lengths), current=0, completed={}, external={},
                   stage='动捕', status=status)
        jobs._save(self.ws.root / (job_id + '.json'), job)
        return job_id, set_id

    def part_vmd(self, frames, morphs=None):
        path = self.root / 'part-tmp.vmd'
        vmd_export.write_vmd([('センター', n, (0, 0, 0), (0, 0, 0, 1), vmd_export.default_interp())
                              for n in frames], path, morphs=morphs)
        return path.read_bytes()

    def write_part(self, job_id, index, data):
        folder = self.ws.root / job_id / str(index)
        folder.mkdir(parents=True, exist_ok=True)
        (folder / 'part.vmd').write_bytes(data)

    async def test_inspect_capture_quality_pending_not_evaluated(self):
        # 任务未完成时保持“不评价”：不逐段回读，也不给 all_valid。
        job_id, _ = self.capture_job((300,), status='running')
        data = await self.ws.dispatch('inspect_capture_quality', {'job_id': job_id}, self.importer)
        self.assertEqual(data['status'], 'running')
        self.assertEqual(data['segments'], [])
        self.assertEqual(data['checks'], ['任务尚未完成，暂不评价 VMD 轨道'])
        self.assertNotIn('all_valid', data)

    async def test_inspect_capture_quality_reads_back_vmd_stats(self):
        # 统计只用 parse_vmd_meta 真实提供的字段；frame_count 是最大帧号（0 起）。
        job_id, _ = self.capture_job((300, 240))
        self.write_part(job_id, 1, self.part_vmd([0, 299], morphs=[('あ', 1, .5)]))
        self.write_part(job_id, 2, self.part_vmd([0, 239], morphs=[('あ', 1, .5)]))
        data = await self.ws.dispatch('inspect_capture_quality', {'job_id': job_id}, self.importer)
        self.assertTrue(data['all_valid'], data)
        first = data['segments'][0]
        self.assertEqual((first['frame_count'], first['bone_count'], first['morph_count']), (299, 2, 1))
        self.assertEqual(first['expected_frames'], 300)
        self.assertTrue(first['valid'])
        self.assertEqual(data['segments'][1]['frame_count'], 239)
        self.assertEqual(data['segments'][1]['expected_frames'], 240)
        # 不虚构 parse_vmd_meta 之外的统计字段。
        self.assertEqual(set(first), {'segment', 'path', 'valid', 'frame_count', 'bone_count',
                                      'morph_count', 'expected_frames'})

    async def test_inspect_capture_quality_severe_truncation_invalid(self):
        # 严重截断段不能 valid；帧号超出段长按时间轴不一致处理。
        job_id, _ = self.capture_job((300, 300))
        self.write_part(job_id, 1, self.part_vmd([0, 50]))
        self.write_part(job_id, 2, self.part_vmd([0, 350]))
        data = await self.ws.dispatch('inspect_capture_quality', {'job_id': job_id}, self.importer)
        self.assertFalse(data['all_valid'])
        self.assertEqual(data['segments'][0]['frame_count'], 50)
        self.assertFalse(data['segments'][0]['valid'])
        self.assertEqual(data['segments'][1]['frame_count'], 350)
        self.assertFalse(data['segments'][1]['valid'])

    async def test_inspect_capture_quality_missing_or_corrupt(self):
        # 缺少分段 VMD 与损坏文件都只影响该段，给出可读错误。
        job_id, _ = self.capture_job((300, 300, 300))
        self.write_part(job_id, 1, self.part_vmd([0, 299]))
        self.write_part(job_id, 3, b'not-a-vmd')
        data = await self.ws.dispatch('inspect_capture_quality', {'job_id': job_id}, self.importer)
        self.assertFalse(data['all_valid'])
        self.assertTrue(data['segments'][0]['valid'])
        self.assertEqual(data['segments'][1]['error'], '缺少分段 VMD')
        self.assertFalse(data['segments'][1]['valid'])
        self.assertEqual(data['segments'][2]['frame_count'], 0)
        self.assertFalse(data['segments'][2]['valid'])

    async def test_inspect_capture_quality_manifest_failure_readable(self):
        # 解析 manifest 失败时给该段可读错误，而非整工具异常。
        job_id, set_id = self.capture_job((300,))
        self.write_part(job_id, 1, self.part_vmd([0, 299]))
        (self.ws.root / (set_id + '.json')).unlink()
        data = await self.ws.dispatch('inspect_capture_quality', {'job_id': job_id}, self.importer)
        segment = data['segments'][0]
        self.assertFalse(segment['valid'])
        self.assertEqual(segment['error'], '分段清单缺失或损坏，无法核对时间轴')
        self.assertFalse(data['all_valid'])

    async def test_inspect_capture_quality_regen_plan(self):
        # 重生任务只给对照复查建议，不回读 VMD。
        job_id, _ = self.capture_job((300,), plan={'target': '黑衣', 'instruction': '固定机位'})
        data = await self.ws.dispatch('inspect_capture_quality', {'job_id': job_id}, self.importer)
        self.assertEqual(data['checks'], ['重生片仍需用 compare_segment 对照原片',
                                          '重生通过复查后才能进入动捕'])
        self.assertEqual(data['segments'], [])


class VideoDiagnostics(unittest.TestCase):
    def test_module_import_smoke(self):
        # 模块导入冒烟：video_diagnostics 仅依赖标准库与项目内模块，cv2 延迟加载。
        import importlib
        module = importlib.import_module('app.media.video_diagnostics')
        for name in ('detect_cuts', 'measure_quality', 'plan_segments'):
            self.assertTrue(callable(getattr(module, name, None)), name)

    def test_plan_segments_four_seconds(self):
        from app.media import video_diagnostics
        data = video_diagnostics.plan_segments(120)
        self.assertEqual(data['seconds'], 4.0)
        self.assertEqual([part['frames'] for part in data['segments']], [120])
        self.assertEqual([part['seconds'] for part in data['segments']], [4.0])
        self.assertTrue(data['h3_compatible'])

    def test_plan_segments_balanced_eleven_seconds(self):
        # 11 秒均衡拆成 6+5，长段在前，总帧数不变。
        from app.media import video_diagnostics
        data = video_diagnostics.plan_segments(330)
        self.assertEqual([part['frames'] for part in data['segments']], [180, 150])
        self.assertEqual([part['seconds'] for part in data['segments']], [6.0, 5.0])
        self.assertEqual(sum(part['frames'] for part in data['segments']), 330)

    def test_plan_segments_boundaries(self):
        # 4-10 秒边界：4 秒与 10 秒均为单段；20/30 秒均分；每段满足 H3 整秒 4-10 秒。
        from app.media import video_diagnostics
        self.assertEqual([part['frames'] for part in video_diagnostics.plan_segments(300)['segments']], [300])
        self.assertEqual([part['frames'] for part in video_diagnostics.plan_segments(600)['segments']], [300, 300])
        self.assertEqual([part['frames'] for part in video_diagnostics.plan_segments(900)['segments']], [300, 300, 300])
        for seconds in (4, 7, 10, 11, 14, 20, 29, 30):
            data = video_diagnostics.plan_segments(seconds * 30)
            for part in data['segments']:
                self.assertTrue(120 <= part['frames'] <= 300)
                self.assertEqual(part['frames'] % 30, 0)
            self.assertEqual(sum(part['frames'] for part in data['segments']), seconds * 30)

    def test_plan_segments_rejects_short_or_non_integer(self):
        # 短于 4 秒、非整秒区间、非 30fps 与非法帧数都拒绝，不取整伪装兼容。
        from app.media import video_diagnostics
        for args, kwargs in [((119,), {}), ((135,), {}), ((330,), dict(start_frame=0, end_frame=329)),
                             ((120,), dict(fps=25)), ((0,), {}), ((-30,), {})]:
            with self.assertRaises(MediaError, msg=f'{args} {kwargs}'):
                video_diagnostics.plan_segments(*args, **kwargs)

    def test_plan_segments_interval(self):
        # 索引区间 [start_frame, end_frame)：左闭右开，分段首尾相接且不越界。
        from app.media import video_diagnostics
        data = video_diagnostics.plan_segments(600, start_frame=120, end_frame=360)
        self.assertEqual((data['start_frame'], data['end_frame'], data['frames']), (120, 360, 240))
        self.assertEqual([part['seconds'] for part in data['segments']], [8.0])
        part = data['segments'][0]
        self.assertEqual((part['start_frame'], part['end_frame'], part['frames']), (120, 360, 240))
        data = video_diagnostics.plan_segments(660, start_frame=60, end_frame=660)
        parts = data['segments']
        self.assertEqual([part['seconds'] for part in parts], [10.0, 10.0])
        self.assertEqual([part['start_frame'] for part in parts], [60, 360])
        self.assertEqual(parts[-1]['end_frame'], 660)
        for kwargs in (dict(start_frame=360, end_frame=360), dict(start_frame=-1, end_frame=360),
                       dict(start_frame=0, end_frame=700)):
            with self.assertRaises(MediaError, msg=str(kwargs)):
                video_diagnostics.plan_segments(600, **kwargs)
