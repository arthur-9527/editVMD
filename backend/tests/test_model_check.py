"""模型视觉自检的离线测试：requests.post 全部打桩，不触真实网络。

运行（仓库根目录）：backend/.venv/bin/python -m unittest backend.tests.test_model_check
"""

from __future__ import annotations

import base64
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import requests

from backend.app import system_config
from backend.app.ai import model_check
from backend.app.ai.vision_budget import vision_budget
from backend.app.routers import system as system_router

# 固定探针：答案集合只认「红」，便于断言「正确答案而非任意文本」。
PROBE = {'image_b64': 'iVBORw0KGgoAAAANSUhEUg==', 'question': '它是什么颜色？',
         'answers': ('红', '红色', 'red'), 'char': '红'}
OK_PAYLOAD = {'content': [{'type': 'text', 'text': '红色'}]}


class FakeResponse:
    def __init__(self, status_code: int = 200, payload=None):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        if self._payload is None:
            raise ValueError('no body')
        return self._payload


class FakeRequest:
    """只满足 put_system_config 对 request.json() 的使用。"""

    def __init__(self, body):
        self._body = body

    async def json(self):
        return self._body


def reply(text: str) -> FakeResponse:
    return FakeResponse(200, {'content': [{'type': 'text', 'text': text}]})


class ModelCheckTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        # 每个用例的 url/model/key 都不同 → 指纹互不相同，模块级状态不会串扰。
        tag = f'{self.__class__.__name__}-{self._testMethodName}'
        self.settings = SimpleNamespace(
            storage_root=self.root,
            ai_base_url=f'https://{tag}.gateway.example',
            ai_model=f'model-{tag}',
            ai_api_key=f'sk-{tag}-secret',
            metaso_api_key='',
            animchar_api_key='',
        )

    # ------------------------------------------------------------ 成功路径

    def test_success_persists_public_result_without_secrets(self):
        with patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post', return_value=reply('红色')) as post:
            result = model_check.perform_check(self.settings)

        self.assertEqual(result['status'], 'ok')
        self.assertIsNone(result['error'])
        self.assertIsNone(result['error_code'])
        self.assertIsInstance(result['duration_ms'], int)
        self.assertGreaterEqual(result['duration_ms'], 0)
        self.assertEqual(sorted(result), ['checked_at', 'duration_ms', 'error', 'error_code', 'status'])

        # 请求形状：Anthropic /v1/messages + Bearer + 短超时 + 不重定向。
        args, kwargs = post.call_args
        self.assertEqual(args[0], self.settings.ai_base_url + '/v1/messages')
        self.assertEqual(kwargs['headers']['Authorization'], 'Bearer ' + self.settings.ai_api_key)
        self.assertFalse(kwargs['allow_redirects'])
        connect, read = kwargs['timeout']
        self.assertLessEqual(connect, 10)
        self.assertLessEqual(read, 45)
        payload = kwargs['json']
        self.assertEqual(payload['model'], self.settings.ai_model)
        self.assertEqual(payload['max_tokens'], 2048)
        self.assertNotIn('thinking', payload)
        content = payload['messages'][0]['content']
        image = next(b for b in content if b['type'] == 'image')
        self.assertEqual(image['source']['media_type'], 'image/png')
        self.assertEqual(image['source']['data'], PROBE['image_b64'])
        self.assertEqual(next(b for b in content if b['type'] == 'text')['text'], PROBE['question'])

        # 落盘文件只含指纹与结果，不含密钥 / 地址 / 模型原文。
        path = model_check.result_path(self.settings)
        self.assertTrue(path.is_file())
        text = path.read_text(encoding='utf-8')
        record = json.loads(text)
        self.assertEqual(record['status'], 'ok')
        self.assertRegex(record['fingerprint'], r'^[0-9a-f]{64}$')
        self.assertNotIn(self.settings.ai_api_key, text)
        self.assertNotIn(self.settings.ai_base_url, text)
        self.assertNotIn(self.settings.ai_model, text)

        # 公开状态：ok，且不暴露指纹。
        state = model_check.state(self.settings)
        self.assertEqual(state['status'], 'ok')
        self.assertNotIn('fingerprint', json.dumps(state))
        self.assertNotIn(self.settings.ai_api_key, json.dumps(state))

    def test_make_probe_is_random_valid_png(self):
        images = set()
        for _ in range(10):
            probe = model_check.make_probe()
            self.assertIsInstance(probe['question'], str)
            self.assertTrue(probe['question'])
            self.assertTrue(probe['answers'])
            raw = base64.b64decode(probe['image_b64'])
            self.assertTrue(raw.startswith(b'\x89PNG'))
            images.add(probe['image_b64'])
        # 随机色块 / 形状 / 位置：多次生成不应全部相同。
        self.assertGreater(len(images), 1)

    def test_vision_budget_is_generous_and_provider_safe(self):
        # DeepSeek 官方兼容接口：显式给出思考预算，且总预算大于思考预算。
        deepseek = vision_budget('https://api.deepseek.com/anthropic', 'deepseek-flash')
        self.assertEqual(deepseek['max_tokens'], 4096)
        self.assertEqual(deepseek['thinking'], {'type': 'enabled', 'budget_tokens': 2048})
        preview = vision_budget('https://api.deepseek.com/anthropic/', 'DeepSeek-Flash', preview=True)
        self.assertEqual(preview['max_tokens'], 8192)
        self.assertGreater(preview['max_tokens'], preview['thinking']['budget_tokens'])
        # 其它兼容服务：只放宽总输出预算，不强行发送可能不被支持的 thinking。
        for url, model in (('https://gw.example', 'gpt-6.3-astra'), ('https://api.deepseek.com', 'deepseek-chat')):
            budget = vision_budget(url, model)
            self.assertNotIn('thinking', budget)
            self.assertGreaterEqual(budget['max_tokens'], 2048)

    def test_thinking_block_before_text_is_accepted(self):
        response = FakeResponse(200, {'content': [
            {'type': 'thinking', 'thinking': '先分析图片内容……'},
            {'type': 'text', 'text': '红色'},
        ]})
        with patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post', return_value=response) as post:
            result = model_check.perform_check(self.settings)
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(post.call_args.kwargs['json']['max_tokens'], 2048)

    def test_answer_must_match_probe_color(self):
        cases = [('红色', 'ok', None), ('red', 'ok', None), ('蓝色', 'failed', 'unverified'),
                 ('完全无关的文字说明', 'failed', 'unverified'), ('', 'failed', 'unverified'),
                 ('不是红色', 'failed', 'unverified'), ('我无法查看图片', 'failed', 'vision')]
        for text, status, code in cases:
            with self.subTest(text=text), \
                    patch.object(model_check, 'make_probe', return_value=PROBE), \
                    patch.object(model_check.requests, 'post', return_value=reply(text)):
                result = model_check.perform_check(self.settings)
                self.assertEqual(result['status'], status, text)
                self.assertEqual(result['error_code'], code, text)
                if status == 'failed':
                    self.assertEqual(result['error'], model_check._ERRORS[code])

    # ------------------------------------------------------------ 失败归类

    def test_timeout_message_is_fixed_and_secret_free(self):
        with patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post',
                             side_effect=requests.exceptions.ReadTimeout('leak sk-secret upstream')):
            result = model_check.perform_check(self.settings)
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(result['error_code'], 'timeout')
        self.assertEqual(result['error'], model_check._ERRORS['timeout'])
        self.assertNotIn('sk-', json.dumps(result))
        self.assertNotIn('leak', json.dumps(result))
        text = model_check.result_path(self.settings).read_text(encoding='utf-8')
        self.assertNotIn(self.settings.ai_api_key, text)

    def test_status_codes_map_to_safe_categories(self):
        cases = [(401, 'auth'), (403, 'auth'), (404, 'path'), (405, 'path'), (302, 'path'),
                 (429, 'quota'), (500, 'network'), (502, 'network'), (503, 'network'),
                 # 非 400/422 的其它 4xx 不做文本探测，直接归为未验证。
                 (413, 'unverified')]
        for status, code in cases:
            with self.subTest(status=status), \
                    patch.object(model_check, 'make_probe', return_value=PROBE), \
                    patch.object(model_check.requests, 'post', return_value=FakeResponse(status)) as post:
                result = model_check.perform_check(self.settings)
                self.assertEqual(result['error_code'], code)
                self.assertEqual(result['error'], model_check._ERRORS[code])
                # 只有 400/422 才允许追加极小文本探测请求。
                self.assertEqual(post.call_count, 1)

    def test_connection_error_is_network(self):
        with patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post',
                             side_effect=requests.exceptions.ConnectionError('boom')):
            result = model_check.perform_check(self.settings)
        self.assertEqual(result['error_code'], 'network')

    def test_bad_request_uses_tiny_text_probe_to_clarify(self):
        # 图片请求 400/422，文本探测成功 → 模型拒图（vision）。
        with patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post',
                             side_effect=[FakeResponse(400, {'error': {'message': 'no vision'}}),
                                          reply('好')]) as post:
            result = model_check.perform_check(self.settings)
        self.assertEqual(result['error_code'], 'vision')
        probe_payload = post.call_args_list[1].kwargs['json']
        content = probe_payload['messages'][0]['content']
        self.assertTrue(all(b.get('type') != 'image' for b in content))
        self.assertLessEqual(probe_payload['max_tokens'], 16)

        # 图片请求 422，文本探测也失败 → 按探测状态归类（模型问题）。
        with self.subTest(case='422+400'), \
                patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post',
                             side_effect=[FakeResponse(422), FakeResponse(400)]):
            result = model_check.perform_check(self.settings)
        self.assertEqual(result['error_code'], 'model')

        # 图片请求 400，文本探测 401 → 鉴权问题。
        with self.subTest(case='400+401'), \
                patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post',
                             side_effect=[FakeResponse(400), FakeResponse(401)]):
            result = model_check.perform_check(self.settings)
        self.assertEqual(result['error_code'], 'auth')

    # ------------------------------------------------------------ 作废与失效

    def test_invalidate_on_ai_change_but_not_unrelated_keys(self):
        with patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post', return_value=reply('红色')):
            model_check.perform_check(self.settings)
        path = model_check.result_path(self.settings)
        self.assertTrue(path.is_file())
        self.assertEqual(model_check.state(self.settings)['status'], 'ok')

        # AI 模型变化 → 作废。
        snapshot, changed = system_config.apply_updates_ex(self.settings, {'ai_model': 'other'})
        self.assertTrue(changed)
        self.assertEqual(snapshot['ai_model'], 'other')
        self.assertFalse(path.exists())
        self.assertEqual(model_check.state(self.settings)['status'], 'unchecked')

        # 重新自检后，只改无关 Key → 保留结果。
        with patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post', return_value=reply('红色')):
            model_check.perform_check(self.settings)
        _, changed = system_config.apply_updates_ex(self.settings, {'metaso_api_key': 'mk'})
        self.assertFalse(changed)
        self.assertTrue(path.is_file())
        self.assertEqual(model_check.state(self.settings)['status'], 'ok')

        # 提交与当前相同的 AI 值 → 不算变化。
        _, changed = system_config.apply_updates_ex(self.settings, {'ai_model': 'other'})
        self.assertFalse(changed)
        self.assertEqual(model_check.state(self.settings)['status'], 'ok')

    def test_apply_updates_never_calls_network(self):
        with patch.object(model_check.requests, 'post') as post:
            system_config.apply_updates_ex(self.settings, {'ai_model': 'x'})
            post.assert_not_called()

    def test_stale_check_is_not_persisted_and_network_holds_no_config_lock(self):
        def mutate_and_reply(*args, **kwargs):
            # 网络阶段配置锁必须空闲（否则这里会死锁）。
            acquired = system_config._lock.acquire(blocking=False)
            self.assertTrue(acquired, 'network must not hold the config lock')
            if acquired:
                system_config._lock.release()
            # 请求进行中配置被改 → 本次结果必须被丢弃（stale write 防护）。
            system_config.apply_updates_ex(self.settings, {'ai_model': 'mid-check'})
            return reply('红色')

        with patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post', side_effect=mutate_and_reply):
            result = model_check.perform_check(self.settings)

        self.assertEqual(result['status'], 'ok')  # 本次检查本身通过
        self.assertEqual(self.settings.ai_model, 'mid-check')
        self.assertFalse(model_check.result_path(self.settings).exists())
        self.assertEqual(model_check.state(self.settings)['status'], 'unchecked')

    def test_state_reports_checking_while_running(self):
        gate = threading.Event()

        def slow_post(*args, **kwargs):
            gate.wait(5)
            return reply('红色')

        with patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post', side_effect=slow_post):
            thread = model_check.start_check(self.settings)
            self.assertIsNotNone(thread)
            deadline = time.time() + 3
            status = model_check.state(self.settings)['status']
            while status != 'checking' and time.time() < deadline:
                time.sleep(0.02)
                status = model_check.state(self.settings)['status']
            self.assertEqual(status, 'checking')
            gate.set()
            thread.join(5)
            self.assertFalse(thread.is_alive())
        self.assertEqual(model_check.state(self.settings)['status'], 'ok')

    def test_incomplete_config_skips_network(self):
        self.settings.ai_api_key = ''
        with patch.object(model_check.requests, 'post') as post:
            self.assertIsNone(model_check.start_check(self.settings))
            post.assert_not_called()
            result = model_check.perform_check(self.settings)
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(result['error_code'], 'incomplete')
        self.assertEqual(result['error'], model_check._ERRORS['incomplete'])
        self.assertFalse(model_check.result_path(self.settings).exists())
        self.assertEqual(model_check.state(self.settings)['status'], 'unchecked')

    # ------------------------------------------------------------ 路由与可用性

    async def test_put_triggers_check_only_for_ai_changes(self):
        with patch.object(system_router, 'settings', self.settings), \
                patch.object(model_check, 'start_check') as start:
            snapshot = await system_router.put_system_config(FakeRequest({'ai_model': 'router-model'}))
            start.assert_called_once_with(self.settings)
            self.assertEqual(snapshot['ai_model'], 'router-model')

            await system_router.put_system_config(FakeRequest({'metaso_api_key': 'mk'}))
            self.assertEqual(start.call_count, 1)

    async def test_manual_check_endpoint_returns_public_result(self):
        with patch.object(system_router, 'settings', self.settings), \
                patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post', return_value=reply('红色')):
            result = await system_router.post_check_system_config()
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(sorted(result), ['checked_at', 'duration_ms', 'error', 'error_code', 'status'])

        with patch.object(system_router, 'settings', self.settings), \
                patch.object(model_check, 'make_probe', return_value=PROBE), \
                patch.object(model_check.requests, 'post',
                             side_effect=requests.exceptions.ReadTimeout('x')):
            failed = await system_router.post_check_system_config()
        self.assertEqual(failed['status'], 'failed')
        self.assertEqual(failed['error_code'], 'timeout')

    def test_availability_includes_model_check(self):
        from backend.app.ai import router as ai_router

        fake = SimpleNamespace(
            storage_root=self.root, ai_enabled=True,
            ai_base_url=self.settings.ai_base_url, ai_model=self.settings.ai_model,
            ai_api_key=self.settings.ai_api_key, ai_workdir=self.root,
            ai_permission_mode='bypassPermissions', ai_max_turns=5,
            metaso_api_key='', animchar_api_key='')
        with patch.object(ai_router, 'settings', fake):
            info = ai_router.availability()
        self.assertIn('model_check', info)
        self.assertEqual(info['model_check']['status'], 'unchecked')
        self.assertNotIn('fingerprint', json.dumps(info['model_check']))


if __name__ == '__main__':
    unittest.main()