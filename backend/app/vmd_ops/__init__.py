"""VMD 轨道合并（纯本地、零外部依赖）。

从旧的内嵌表情引擎 `app/expressiongen/` 中抽出的**合并**能力：
把「动作 VMD 字节（仅骨骼）」与「morph 关键帧记录」合成一份 VMD。

★ 为什么留在本项目
    远端 text2motion 的 `/api/expression_vmd` 只回 `tracks`
    （形如 {"にこり": [[frame, weight], ...]}），不带任何本地拼装能力；
    而 `blink` / `seed` / `frames` 三个控制项必须留在我们手里。
    因此远端只做「文本 → morph 记录」，VMD 拼装由本模块完成。

模块
----
    vmd_lib      VMD 二进制解析（仅 struct）
    vmd_export   VMD 二进制写出（仅 struct）
    merge        merge_vmd()：骨骼 VMD + morph 记录 → 最终 VMD
"""

from .merge import merge_vmd

__all__ = ["merge_vmd"]
