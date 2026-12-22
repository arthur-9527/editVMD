import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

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
        with patch('app.ai.video_input.describe_preview', return_value='第一帧'):
            info = await call('view_image', reference=ref, path=preview['frames'][0]['path'])
            self.assertEqual(info['observation'], '第一帧')
        comparison = self.ws.compare(dict(reference=ref, original_reference=ref, frames=27))
        self.assertEqual(comparison['frames'], [0, 9, 17, 26])
        with patch('app.ai.video_input.describe_preview', return_value='对照'):
            await call('view_image', reference=ref, path=comparison['path'])
        self.scope.begin('', '其他问题')
        self.assertTrue((await forward('inspect_video', {'reference': ref}))['is_error'])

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
        def stop_after_first(path):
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
