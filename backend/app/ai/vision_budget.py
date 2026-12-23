"""Anthropic 兼容视觉请求的输出预算（含思考与正文）。"""


def vision_budget(base_url: str, model: str, *, preview: bool = False) -> dict:
    # 部分兼容接口不接受 thinking，只对已验证的 DeepSeek 官方接口显式指定。
    deepseek = (base_url.rstrip('/').lower() == 'https://api.deepseek.com/anthropic'
                and model.lower() == 'deepseek-flash')
    if not deepseek:
        return {'max_tokens': 4096 if preview else 2048}
    return {
        'max_tokens': 8192 if preview else 4096,
        'thinking': {'type': 'enabled', 'budget_tokens': 4096 if preview else 2048},
    }
