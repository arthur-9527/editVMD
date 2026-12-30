"""会话内的不可变片段清单和可恢复的串行任务。仅使用服务端生成的标识。"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import shutil
import time
from pathlib import Path
from uuid import uuid4

from ...db import SessionLocal
from ...media import MediaError, minimax, video_capture as media
from ...storage import ai_session_root, capture_video_path
from ..adaptation import from_bridge
from . import uploaded_video

log = logging.getLogger(__name__)
_running: dict[Path, asyncio.Task] = {}
TOOLS = {'prepare_video', 'segment_video', 'regenerate_video_for_capture', 'capture_video_segments', 'get_capture_job',
         'scan_video_people', 'mask_video_person', 'detect_video_cuts', 'measure_video_quality',
         'suggest_capture_segments', 'list_video_assets', 'inspect_capture_quality'}


def _save(path, data):
    temp = path.with_suffix('.tmp')
    temp.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False), encoding='utf8')
    temp.replace(path)


def _id(value):
    if not isinstance(value, str) or not re.fullmatch('[0-9a-f]{32}', value):
        raise MediaError('无效的会话引用')
    return value


def cleanup(root):
    for folder in root.glob('*/capture_work'):
        try:
            if (not folder.parent.is_symlink() and not folder.is_symlink() and
                    folder.stat().st_mtime < time.time() - 7 * 86400 and not any(folder in p.parents for p in _running)):
                shutil.rmtree(folder)
        except OSError:
            log.warning('清理过期视频工作区失败', exc_info=True)

def _capture(path, warnings=None):
    from ...media import pipeline
    with SessionLocal() as db:
        if warnings is None:
            return pipeline._video_to_vmd_bytes(db, path)
        return pipeline._video_to_vmd_bytes(db, path, warnings=warnings)


def _spec(part):
    if part['frames'] % 30 or not 120 <= part['frames'] <= 300:
        raise MediaError('H3 仅支持整秒且至少 4 秒，请重新选择区间；未改变原动作速度')
    for ratio in sorted(minimax.RATIOS - {'adaptive'}):
        a, b = map(int, ratio.split(':'))
        if abs(part['width'] / part['height'] - a / b) < .005:
            return dict(duration=part['frames'] // 30, resolution='768P', ratio=ratio)
    raise MediaError('H3 不支持此画幅，未强行裁剪')


def _instructions(items, total):
    result = {}
    for item in items:
        n, text = item['segment'], item['instruction']
        if type(n) is not int or not 1 <= n <= total or str(n) in result or not text.strip():
            raise MediaError('分段说明序号重复、越界或说明为空')
        result[str(n)] = text.strip()
    return result


class Workspace:
    def __init__(self, bridge):
        if not bridge.session_id:
            raise MediaError('缺少会话')
        self.bridge = bridge
        self.root = ai_session_root(bridge.session_id) / 'capture_work'
        self.root.mkdir(parents=True, exist_ok=True)
        os.utime(self.root, None)
        self.allowed = frozenset(bridge.scope.videos)
        context = bridge.scope.video_context or {}
        self.source = str(context.get('id') or next(iter(self.allowed), ''))
        self.video_id = _id(self.source) if self.source else ''
        self.fixed_root = capture_video_path(self.video_id).parent / self.video_id if self.video_id else self.root
        self.fixed_root.mkdir(parents=True, exist_ok=True)
        self.images = bridge.scope.images
        self.turn_epoch = getattr(bridge.scope, 'turn_epoch', 0)

    def read(self, ref, kind):
        path = self.root / (_id(ref) + '.json')
        if path.is_file():
            data = json.loads(path.read_text(encoding='utf8'))
            if data['kind'] == kind and data['source'] in self.allowed:
                return data
        raise MediaError('引用已失效或未授权，请 @ 原视频继续')

    def video(self, ref):
        file = Path(self.read(ref, 'video')['file'])
        if not file.is_absolute():
            file = self.root / file
        if not file.is_file() or file.is_symlink():
            raise MediaError('视频处理文件已丢失，请重新准备视频')
        return file

    def register(self, source, path, facts, role):
        ref = uuid4().hex
        data = dict(reference=ref, **facts)
        # 视频片段必须落在固定的视频级目录；manifest 只保存服务端产生的绝对路径。
        # 不接受任何来自模型的路径，读取时仍校验为普通文件。
        _save(self.root / (ref + '.json'), dict(kind='video', source=source, role=role,
              file=str(Path(path).resolve()), **data))
        return data

    def prepare(self, ref):
        if ref not in self.allowed:
            raise MediaError('请 @ 上传视频')
        with SessionLocal() as db:
            _, path = uploaded_video._upload(db, ref)
        cached = self.fixed_root / 'meta.json'
        if cached.is_file():
            try:
                meta = json.loads(cached.read_text(encoding='utf8'))
                normalized = self.fixed_root / 'normalized' / 'normalized.mp4'
                if meta.get('source') == ref and normalized.is_file():
                    facts = media.verify(normalized, meta['frames'], (meta['width'], meta['height']))
                    return self.register(ref, normalized, facts, 'prepared')
            except (OSError, ValueError, KeyError, TypeError, MediaError):
                pass
        path, facts = media.normalize_video(path, self.fixed_root / 'normalized')
        # meta.json 同时承载视频事实和会话评分/备注；标准化重跑时只替换媒体事实，
        # 保留已确认的 assessment_history、operation_notes 等上下文。
        preserved = {}
        if cached.is_file():
            try:
                old = json.loads(cached.read_text(encoding='utf8'))
                if isinstance(old, dict) and old.get('source') == ref:
                    preserved = {key: value for key, value in old.items()
                                 if key not in {'source', 'width', 'height', 'fps', 'frames', 'seconds'}}
            except (OSError, ValueError, TypeError, AttributeError):
                preserved = {}
        _save(cached, {'source': ref, **facts, **preserved})
        return self.register(ref, path, facts, 'prepared')

    def scan_people(self, ref):
        from ...media import person_mask
        video = self.video(ref)
        return person_mask.scan(video, lambda image: self.images.save(ref, image))

    def mask_person(self, args):
        from ...media import person_mask
        ref = args['reference']
        video = self.read(ref, 'video')
        if video['role'] != 'prepared':
            raise MediaError('请传 prepare_video 返回的引用；不要重复遮罩')
        track_id = args.get('track_id')
        if type(track_id) is not int or track_id < 1:
            raise MediaError('track_id 必须是 scan_video_people 返回的正整数')
        bg_style = args.get('bg_style', 'blur')
        key = hashlib.sha256(f'{ref}:{track_id}:{bg_style}'.encode()).hexdigest()[:32]
        folder = self.fixed_root / 'masked' / key
        output = folder / 'masked.mp4'
        if output.is_file():
            facts = media.verify(output, video['frames'], (video['width'], video['height']))
            result = dict(facts, masked_file=str(output), track_id=track_id, background=bg_style,
                          cached=True)
        else:
            result = person_mask.mask(self.video(ref), output, track_id, bg_style,
                                      lambda image: self.images.save(ref, image))
        facts = {k: result[k] for k in ('width', 'height', 'fps', 'frames', 'seconds')}
        return self.register(video['source'], output, facts, 'masked') | {
            k: result[k] for k in ('track_id', 'background', 'target_coverage_ratio',
                                   'removed_area_ratio_estimate', 'quality_hint', 'preview_path')
            if k in result
        }

    def split(self, args):
        ref = args['reference']
        video = self.read(ref, 'video')
        if video['role'] not in ('prepared', 'masked'):
            raise MediaError('请传 prepare_video 或 mask_video_person 返回的引用')
        start = args.get('start_frame', 0)
        end = args.get('end_frame', video['frames'])
        paths = media.split_video(self.video(ref), self.fixed_root / 'segments', start, end)
        # 片段角色与清单角色必须一致：prepare_video 的切片是 original，遮罩片的切片是 masked；
        # validate() 与重生入口都按 manifest['role'] 校验，不能写成来源视频的 'prepared'。
        role = 'masked' if video['role'] == 'masked' else 'original'
        parts = []
        for i, (path, duration) in enumerate(paths, 1):
            frames = round(duration * 30)
            facts = dict(width=video['width'], height=video['height'], fps=30, seconds=duration, frames=frames)
            item = self.register(video['source'], path, facts, role)
            parts.append(dict(segment=i, start_frame=start, end_frame=start + frames, **item))
            start += frames
        return self.publish(video['source'], ref, parts, role)

    def publish(self, source, prepared, parts, role):
        ref = uuid4().hex
        result = dict(segment_set_id=ref, prepared=prepared, segments=parts, role=role)
        _save(self.root / (ref + '.json'), dict(kind='set', source=source, **result))
        return result

    def validate(self, manifest):
        parts = manifest['segments']
        start = parts[0]['start_frame']
        for i, part in enumerate(parts, 1):
            item = self.read(part['reference'], 'video')
            if (item['source'] != manifest['source'] or item['role'] != manifest['role'] or
                    part['segment'] != i or part['start_frame'] != start or item['frames'] != part['frames'] or
                    part['end_frame'] != start + item['frames'] or not self.video(part['reference']).is_file()):
                raise MediaError(f'第 {i} 段缺失、来源或时间轴不一致')
            start = part['end_frame']

    def note(self, text):
        """成功操作写入会话视频上下文的有界操作笔记；只含服务端标识与事实。"""
        record = getattr(self.bridge.scope, 'record_operation', None)
        if callable(record):
            record(text)

    def compare(self, part):
        import cv2
        import numpy as np
        frames = [round((part['frames'] - 1) * i / 3) for i in range(4)]
        rows = []
        for ref in (part['original_reference'], part['reference']):
            with uploaded_video.open_video(self.video(ref)) as (cap, info):
                size = (320, round(320 * info['height'] / info['width']))
                images = []
                for frame in frames:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, frame)
                    ok, image = cap.read()
                    if not ok:
                        raise MediaError('对照取帧失败')
                    images.append(cv2.resize(image, size))
                rows.append(np.hstack(images))
        ref = part['reference']
        return dict(reference=ref, path=self.images.save(ref, np.vstack(rows)), frames=frames,
                    layout='上排原片，下排重生，按相同帧号对照；用 view_image 查看')

    async def dispatch(self, tool, args, importer):
        if tool == 'prepare_video':
            data = await asyncio.to_thread(self.prepare, args['reference'])
            self.note(f"prepare_video：{data['width']}x{data['height']}@{data['fps']:g}fps {data['frames']}帧"
                      f" reference={data['reference']}")
            return data
        if tool == 'segment_video':
            data = await asyncio.to_thread(self.split, args)
            self.note(f"segment_video：切为 {len(data['segments'])} 段 segment_set_id={data['segment_set_id']}")
            return data
        if tool == 'get_capture_job':
            jid = _id(args['job_id'])
            job = self.read(jid, 'job')
            path = self.root / (jid + '.json')
            if path in _running and args.get('wait'):
                await asyncio.shield(_running[path])
                job = self.read(jid, 'job')
            if path not in _running and job['status'] == 'running':
                job['status'] = 'interrupted'
            if 'compare_segment' in args:
                n = args['compare_segment']
                if not job['plan'] or job['status'] != 'succeeded' or not 1 <= n <= job['total']:
                    raise MediaError('仅可对照已完成的重生片段，序号从 1 开始')
                return await asyncio.to_thread(self.compare, job['result']['segments'][n-1])
            if args.get('resume') and job['status'] in ('failed', 'interrupted'):
                manifest = self.read(job['input'], 'set')
                self.validate(manifest)
                self.launch(path, job, manifest, importer)
            # 只在最终状态记笔记；重复轮询同一状态会被去重，续跑重启后状态变为 running 不记录。
            if job['status'] in ('succeeded', 'failed', 'interrupted'):
                self.note(f"视频任务 {jid}（{job['stage']}）{job['status']}")
            return self.public(job)

        if tool == 'scan_video_people':
            ref = args.get('reference', '')
            video = self.read(ref, 'video')
            if video['role'] not in ('prepared', 'masked'):
                raise MediaError('请传 prepare_video 或 mask_video_person 返回的视频引用')
            data = await asyncio.to_thread(self.scan_people, ref)
            self.note(f"scan_video_people：检测到 {data['people_count']} 人（{data['detector']}）reference={ref}")
            return data
        if tool == 'mask_video_person':
            data = await asyncio.to_thread(self.mask_person, args)
            coverage = data.get('target_coverage_ratio')
            suffix = f" 覆盖 {coverage:.2f}" if isinstance(coverage, (int, float)) else ''
            self.note(f"mask_video_person：保留 track {data['track_id']}（{data['background']}）"
                      f"reference={data['reference']}{suffix}")
            return data
        if tool in {'detect_video_cuts', 'measure_video_quality'}:
            ref = args.get('reference', '')
            video = self.read(ref, 'video')
            if video['role'] not in ('prepared', 'masked'):
                raise MediaError('请传 prepare_video 或 mask_video_person 返回的视频引用')
            from ...media import video_diagnostics
            keys = ('start_frame', 'end_frame', 'threshold', 'max_samples') if tool == 'detect_video_cuts' \
                else ('start_frame', 'end_frame', 'max_samples')
            kwargs = {key: args[key] for key in keys if key in args}
            fn = video_diagnostics.detect_cuts if tool == 'detect_video_cuts' else video_diagnostics.measure_quality
            data = await asyncio.to_thread(fn, self.video(ref), **kwargs)
            self.note(f"{tool}：分析 reference={ref}")
            return data
        if tool == 'suggest_capture_segments':
            ref = args.get('reference', '')
            video = self.read(ref, 'video')
            if video['role'] not in ('prepared', 'masked'):
                raise MediaError('请传 prepare_video 或 mask_video_person 返回的视频引用')
            from ...media import video_diagnostics
            data = video_diagnostics.plan_segments(video['frames'],
                                                   start_frame=args.get('start_frame', 0),
                                                   end_frame=args.get('end_frame'), fps=video['fps'])
            data['reference'] = ref
            self.note(f"suggest_capture_segments：规划 {len(data['segments'])} 段 reference={ref}")
            return data
        if tool == 'list_video_assets':
            requested = args.get('reference')
            if requested:
                if requested not in self.allowed:
                    raise MediaError('请传本轮 @ 选择的视频引用')
                sources = [requested]
            else:
                # 未指定引用时枚举本轮全部 allowed 来源，不能只取任意一个。
                sources = sorted(self.allowed)
            wanted = set(sources)
            assets = []
            for path in self.root.glob('*.json'):
                try:
                    item = json.loads(path.read_text(encoding='utf8'))
                except (OSError, ValueError, TypeError):
                    continue
                source = item.get('source')
                if source not in wanted:
                    continue
                if item.get('kind') == 'video':
                    # 派生视频文件已删除时不得作为有效引用返回。
                    file = item.get('file')
                    if not isinstance(file, str):
                        continue
                    target = Path(file)
                    if not target.is_absolute():
                        target = self.root / target
                    if not target.is_file() or target.is_symlink():
                        continue
                    assets.append({'source': source, **{key: item[key] for key in
                               ('reference', 'role', 'width', 'height', 'fps', 'frames', 'seconds',
                                'track_id', 'background', 'target_coverage_ratio', 'quality_hint')
                               if key in item}})
                elif item.get('kind') == 'set':
                    assets.append({'source': source, 'segment_set_id': item.get('segment_set_id'),
                                   'role': item.get('role'), 'segments': len(item.get('segments', [])),
                                   'prepared': item.get('prepared')})
            assets.sort(key=lambda entry: (entry.get('source', ''),
                                           str(entry.get('reference') or entry.get('segment_set_id'))))
            return {'sources': sources, 'assets': assets, 'count': len(assets)}
        if tool == 'inspect_capture_quality':
            jid = _id(args['job_id'])
            job = self.read(jid, 'job')
            result = {'job_id': jid, 'stage': job.get('stage'), 'status': job.get('status'),
                      'warning': job.get('warning'), 'error': job.get('error'), 'segments': []}
            if job.get('status') not in ('succeeded', 'failed', 'interrupted'):
                result['checks'] = ['任务尚未完成，暂不评价 VMD 轨道']
                return result
            if job.get('plan'):
                result['checks'] = ['重生片仍需用 compare_segment 对照原片',
                                    '重生通过复查后才能进入动捕']
                if job.get('result'):
                    result['segments'] = [{'segment': item.get('segment'), 'frames': item.get('frames'),
                                           'seconds': item.get('seconds'), 'reference': item.get('reference')}
                                          for item in job['result'].get('segments', [])]
                return result
            for index in range(1, int(job.get('total') or 0) + 1):
                path = self.root / jid / str(index) / 'part.vmd'
                item = {'segment': index, 'path': str(path), 'valid': False}
                result['segments'].append(item)
                if not path.is_file():
                    item['error'] = '缺少分段 VMD'
                    continue
                try:
                    from ...vmd_meta import parse_vmd_meta
                    meta = parse_vmd_meta(path.read_bytes())
                except (OSError, ValueError, TypeError, KeyError):
                    item['error'] = 'VMD 无法解析，分段文件可能已损坏'
                    continue
                # 统计只用 parse_vmd_meta 真实提供的字段；frame_count 是 VMD 内最大帧号
                # （帧号从 0 起），不是帧总数，不能直接当作覆盖帧数使用。
                item.update({key: meta.get(key) for key in ('frame_count', 'bone_count', 'morph_count')})
                try:
                    manifest = self.read(job.get('input'), 'set')
                    expected_frames = manifest['segments'][index - 1]['frames']
                    if type(expected_frames) is not int or expected_frames <= 0:
                        raise MediaError('分段清单帧数无效')
                except (MediaError, OSError, ValueError, TypeError, KeyError, IndexError):
                    # 清单解析失败只影响该段，给出可读错误，不让整个工具抛异常。
                    item['error'] = '分段清单缺失或损坏，无法核对时间轴'
                    continue
                item['expected_frames'] = expected_frames
                # 合理的帧覆盖检查：完整段应覆盖 expected_frames 帧（最大帧号应到
                # expected_frames - 1）；覆盖率低于 90% 视为严重截断，不能 valid；
                # 帧号超出段长同样按时间轴不一致处理。
                covered = meta.get('frame_count', 0) + 1
                item['valid'] = (meta.get('bone_count', 0) > 0 and
                                 meta.get('frame_count', 0) <= expected_frames and
                                 covered * 10 >= (expected_frames - 1) * 9)
            result['all_valid'] = bool(result['segments']) and all(item['valid'] for item in result['segments'])
            result['checks'] = ['已回读每段 VMD 的骨骼/表情轨道和时间轴',
                                '仍建议用 find_motion_artifacts 检查旋转突跳',
                                '仍建议用 find_support_intervals 检查支撑与脚滑']
            return result

        manifest = self.read(args['segment_set_id'], 'set')
        self.validate(manifest)
        total = len(manifest['segments'])
        regen = tool == 'regenerate_video_for_capture'
        plan = {}
        if regen:
            if manifest['role'] not in ('original', 'masked') or not args['instruction'].strip():
                raise MediaError('需提供原片或遮罩片清单和全局约束')
            for part in manifest['segments']:
                _spec(part)
            plan = dict(target=args.get('target', ''), instruction=args['instruction'],
                        overrides=_instructions(args.get('overrides', []), total),
                        image=args.get('image', ''), previous=args.get('previous_job_id', ''))
        key = json.dumps([tool, manifest['segment_set_id'], plan], sort_keys=True)
        jid = hashlib.sha256(key.encode()).hexdigest()[:32]
        path = self.root / (jid + '.json')
        if path.exists():
            return self.public(self.read(jid, 'job'))
        job = dict(kind='job', source=manifest['source'], job_id=jid, input=manifest['segment_set_id'],
                   plan=plan, name=args.get('name') or '视频分段动作', total=total, current=0,
                   completed={}, external={}, stage='重生' if regen else '动捕')
        if regen and plan['previous']:
            old = self.read(plan['previous'], 'job')
            if (old['input'] != job['input'] or not old['plan'] or old['status'] == 'running' or old.get('pending') or
                    not plan['overrides'] or any(plan[k] != old['plan'][k] for k in ('target', 'instruction', 'image'))):
                raise MediaError('局部重做需保持原任务全局条件并指定重做段说明')
            job['completed'] = {k: v for k, v in old['completed'].items() if k not in plan['overrides']}
            plan['overrides'] = {**old['plan']['overrides'], **plan['overrides']}
        if regen and plan['image'] not in ('', 'pose.png'):
            dest = self.root / (jid + '.jpg')
            if plan['previous']:
                shutil.copyfile(self.root / (plan['previous'] + '.jpg'), dest)
            else:
                image = self.images.lookup(manifest['prepared'], plan['image'])
                if not image:
                    raise MediaError('请使用标准化视频的本轮截图')
                dest.write_bytes(image)
        self.launch(path, job, manifest, importer)
        self.note(f"regenerate_video_for_capture：付费重生任务 {jid} 已提交（{total} 段）" if regen
                  else f"capture_video_segments：动捕任务 {jid} 已提交（{total} 段）")
        return self.public(job)

    @staticmethod
    def public(job):
        return {k: v for k, v in job.items() if k not in ('kind', 'source', 'plan', 'completed', 'external', 'pending')}

    def launch(self, path, job, manifest, importer):
        if any(p.parent == self.root for p in _running):
            raise MediaError('本会话已有视频任务运行中')
        if job.get('pending'):
            raise MediaError('提交回执不明，请核实外部任务或动作库，禁止自动重复提交')
        self.bridge.capture_paused = False
        job.update(status='running', error=None)
        _save(path, job)
        task = asyncio.create_task(self.run(path, job, manifest, importer))
        _running[path] = task
        task.add_done_callback(lambda _: _running.pop(path, None))

    def generate(self, path, job, part, folder):
        k = str(part['segment'])
        plan = job['plan']
        images = ()
        if plan['image']:
            images = (Path(minimax.__file__).with_name('pose.png') if plan['image'] == 'pose.png'
                      else path.with_suffix('.jpg'),)
        prompt = (f"视频1中只保留目标人物：{plan['target']}。固定机位，全身及双脚入镜，服装不遮挡关节。"
                  f"按原速保留姿势、方向、位移、落脚、停顿，不镜像，不增删动作。{plan['instruction']}\n"
                  + plan['overrides'].get(k, ''))
        def submitted(task_id):
            job['external'][k] = task_id
            job.pop('pending', None)
            _save(path, job)

        remote = job['external'].get(k)
        if not remote:
            minimax._check_key()
            job['pending'] = 'submit'
            _save(path, job)
        raw = folder / 'generated.mp4'
        raw.write_bytes(minimax.generate_ref2v(self.video(part['reference']), prompt, **_spec(part),
                        reference_images=images, resume_id=remote, on_submit=submitted))
        video, facts = media.normalize_video(raw, folder)
        if any(facts[key] != part[key] for key in ('width', 'height', 'frames')):
            raise MediaError('生成视频画幅或时长不匹配，需复核或重做')
        item = self.register(job['source'], video, facts, 'generated')
        return {**part, **item, 'original_reference': part['reference']}

    async def run(self, path, job, manifest, importer):
        parts = manifest['segments']
        done = job['completed']
        try:
            for part in parts:
                i = part['segment']
                k = str(i)
                if k in done:
                    continue
                if self.bridge.capture_paused or getattr(self.bridge.scope, 'turn_epoch', 0) != self.turn_epoch:
                    job.update(status='interrupted', error='任务已暂停，可续跑')
                    return
                job['current'] = i
                _save(path, job)
                notify = getattr(self.bridge, 'capture_progress', None)
                if notify:
                    await notify(f"视频{job['stage']} {i}/{len(parts)}")
                # AI 生成片段按视频归档到 regenerated/，与原始分割 segments/ 分开；
                # 会话目录只保留任务状态与 VMD 中间结果。
                folder = (self.fixed_root / 'regenerated' / job['job_id'] / k
                          if job['plan'] else self.root / job['job_id'] / k)
                folder.mkdir(parents=True, exist_ok=True)
                if job['plan']:
                    done[k] = await asyncio.to_thread(self.generate, path, job, part, folder)
                else:
                    warnings = []
                    data = await asyncio.to_thread(_capture, self.video(part['reference']), warnings)
                    await asyncio.to_thread(media.merge_segment_vmds, [data], [part['frames']], folder)
                    (folder / 'part.vmd').write_bytes(data)
                    if warnings:
                        job.setdefault('warnings', []).extend(warnings)
                        job['warning'] = '；'.join(dict.fromkeys(job['warnings']))
                    done[k] = True
                _save(path, job)
            if job['plan']:
                job['result'] = self.publish(job['source'], manifest['prepared'],
                                             [done[str(i+1)] for i in range(len(parts))], 'generated')
                job['warning'] = '须对照原片复查身份、动作节拍和接缝；遮挡部分为推测。尚未动捕。'
            else:
                data = [(self.root / job['job_id'] / str(i+1) / 'part.vmd').read_bytes() for i in range(len(parts))]
                merged, stats = await asyncio.to_thread(media.merge_segment_vmds, data,
                                                        [p['frames'] for p in parts], self.root)
                if self.bridge.capture_paused or getattr(self.bridge.scope, 'turn_epoch', 0) != self.turn_epoch:
                    raise MediaError('会话轮次已改变，请重新 @ 素材并续跑入库')
                job['pending'] = 'import'
                _save(path, job)
                # ★ 视频动捕按当前模型产出 → adaptation.source='target'（已适配）。
                ok, note, receipt = await importer(
                    self.bridge, job['name'], merged,
                    extra={'adaptation': from_bridge(self.bridge, 'target')},
                )
                if not ok:
                    raise MediaError(note)
                job.pop('pending')
                job.update(importReceipt=receipt, 已加入动作片段库=True, **stats)
            job['status'] = 'succeeded'
        except Exception as exc:
            log.exception('视频任务失败 %s', job['job_id'])
            reason = str(exc)[:400] if isinstance(exc, (MediaError, ValueError)) else type(exc).__name__
            job.update(status='failed', error=f"第 {job['current']} 段：{reason}")
        finally:
            _save(path, job)
