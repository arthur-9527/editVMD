"""模型尺寸的离线单测：纯计算、参照值、editor_context 解析、有界缓存、比值注入。"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.ai import dimensions
from app.ai.prompts import build_static_prefix
from app.ai.tools import standard_skeleton as std

# 测试用坐标（与参照值算法同构的比例，仅喂给纯函数）。
_POS = {
    "センター": (0.0, 9.5, 0.0),
    "左足ＩＫ": (0.75, 0.0, 0.0),
    "右足ＩＫ": (-0.75, 0.0, 0.0),
    "左足": (1.0, 12.0, -0.5),
    "左ひざ": (0.9, 7.0, -0.6),
    "左足首": (0.9, 1.0, -0.6),
    "右足": (-1.0, 12.0, -0.5),
    "右ひざ": (-0.9, 7.0, -0.6),
    "右足首": (-0.9, 1.0, -0.6),
}


class ComputeValues(unittest.TestCase):
    def test_all_three_dimensions(self):
        values = dimensions.compute_values(_POS)
        self.assertAlmostEqual(values["centerHeight"], 9.5)
        self.assertAlmostEqual(values["footIkWidth"], 1.5)
        left = dimensions._dist(_POS["左足"], _POS["左ひざ"]) + \
            dimensions._dist(_POS["左ひざ"], _POS["左足首"])
        right = dimensions._dist(_POS["右足"], _POS["右ひざ"]) + \
            dimensions._dist(_POS["右ひざ"], _POS["右足首"])
        self.assertAlmostEqual(values["legLength"], (left + right) / 2)

    def test_missing_zero_and_invalid_are_never_guessed(self):
        # 缺右足ＩＫ与整条右腿；センター Y=0、双足ＩＫ同点 → 相应维度缺席，不编造。
        pos = {k: v for k, v in _POS.items() if k not in ("右足", "右ひざ", "右足首")}
        pos["センター"] = (0.0, 0.0, 0.0)
        pos["左足ＩＫ"] = (0.0, 0.0, 0.0)
        pos["右足ＩＫ"] = (0.0, 0.0, 0.0)
        values = dimensions.compute_values(pos)
        self.assertNotIn("centerHeight", values)  # Y=0 跳过
        self.assertNotIn("footIkWidth", values)   # 宽度为 0 跳过
        self.assertIn("legLength", values)        # 只剩左腿，仍有效
        # 非法坐标 / 非数字一律跳过。
        bad = dimensions.compute_values({"センター": (0.0, float("nan"), 0.0), "左足ＩＫ": "x"})
        self.assertEqual(bad, {})

    def test_degenerate_segments_are_skipped(self):
        #  thigh==knee 的零长度段不计入；另一条完整腿仍给出均值。
        pos = dict(_POS)
        pos["左ひざ"] = pos["左足"]          # 左大腿段退化为 0
        pos["右ひざ"] = pos["右足"]
        values = dimensions.compute_values(pos)
        self.assertIn("legLength", values)
        # 两条腿都只剩 knee(=左足/右足)→ankle 一段：均值 = 单段长。
        self.assertAlmostEqual(
            values["legLength"],
            dimensions._dist(_POS["左足"], _POS["左足首"]),
        )


class Mapping(unittest.TestCase):
    def test_standard_and_empty_fall_back_to_identity(self):
        identity = dimensions.effective_mapping(None)
        self.assertEqual(identity, {key: key for key in dimensions._DIM_KEYS})
        self.assertEqual(dimensions.effective_mapping({}), identity)
        self.assertEqual(dimensions.effective_mapping({k: None for k in dimensions._DIM_KEYS}), identity)

    def test_partial_mapping_keeps_non_null_values_only(self):
        mapping = {"センター": "c1", "左足": None, "无关": "x"}
        self.assertEqual(dimensions.effective_mapping(mapping), {"センター": "c1"})


class ReferenceValues(unittest.TestCase):
    def test_reference_from_standard_skeleton(self):
        # 参照值与目标模型同一算法：从 standard_skeleton.json 的关键骨位置现算。
        expected = dimensions.compute_values(dimensions._reference_positions())
        self.assertEqual(dimensions.YOULA, expected)
        for key in ("centerHeight", "footIkWidth", "legLength"):
            self.assertIn(key, dimensions.YOULA)
            self.assertGreater(dimensions.YOULA[key], 0.0)
        # 参照骨位置确实来自 standard_skeleton.json（非硬编码）。
        positions = dimensions._reference_positions()
        self.assertIn("センター", positions)
        self.assertEqual(len(positions), len(std.key_bones()))


class ScopeContext(unittest.TestCase):
    def test_model_entries_are_stripped_for_motion_scope(self):
        context = json.dumps([
            {"kind": "clip", "id": "c1", "from": 0, "to": 10},
            {"kind": "model", "assetId": "asset1", "boneMap": {"センター": "c1"}},
            {"kind": "video", "id": "v1"},
        ])
        stripped = json.loads(dimensions.scope_context(context))
        self.assertEqual([item["kind"] for item in stripped], ["clip", "video"])

    def test_context_without_model_is_untouched(self):
        # 老客户端：原样返回（零行为变化）。
        context = json.dumps([{"kind": "clip", "id": "c1"}])
        self.assertEqual(dimensions.scope_context(context), context)
        self.assertEqual(dimensions.scope_context(""), "")
        self.assertEqual(dimensions.scope_context("not json"), "not json")


class ModelContext(unittest.TestCase):
    def test_model_entry_from_editor_context(self):
        context = json.dumps([
            {"kind": "video", "id": "v1", "label": "视频:a"},
            {"kind": "model", "assetId": "asset1", "boneMap": {"センター": "c1"}},
        ])
        self.assertEqual(dimensions.model_context(context), ("asset1", {"センター": "c1"}, True))

    def test_bad_or_missing_entries_fall_through(self):
        # 无 model 条目 / 解析失败 → found=False（调用方回落工作区，老客户端）。
        self.assertEqual(dimensions.model_context(""), (None, None, False))
        self.assertEqual(dimensions.model_context("not json"), (None, None, False))
        self.assertEqual(dimensions.model_context('{"kind":"model"}'), (None, None, False))
        # 有 model 条目但 assetId 空 → found=True（显式空模型，不回落工作区）。
        self.assertEqual(dimensions.model_context('[{"kind":"model","assetId":""}]'), (None, None, True))
        self.assertEqual(dimensions.model_context('[{"kind":"model"}]'), (None, None, True))
        # boneMap 非 dict → 视为无映射（标准模型恒等兜底）。
        self.assertEqual(dimensions.model_context('[{"kind":"model","assetId":"a","boneMap":"x"}]'),
                         ("a", None, True))


class ValuesAndCache(unittest.TestCase):
    def setUp(self):
        dimensions._values_cached.cache_clear()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.pmx = Path(self.tmp.name) / "m.pmx"
        self.pmx.write_bytes(b"")

    def _patch_asset(self, sha="sha-1"):
        return patch.object(dimensions, "_asset_info", return_value=(sha, self.pmx))

    def test_live_compute_on_miss_and_cache_keying(self):
        with self._patch_asset(), \
             patch.object(dimensions, "pmx_positions", return_value=dict(_POS)) as positions:
            values = dimensions.values_for_model("asset1", None)
            self.assertIsNotNone(values)
            self.assertAlmostEqual(values["centerHeight"], 9.5)
            # 同键再取 → 命中缓存，不再读 PMX。
            again = dimensions.values_for_model("asset1", None)
            self.assertEqual(again, values)
            self.assertEqual(positions.call_count, 1)
            # 映射变了 → 键变 → 重算。
            dimensions.values_for_model("asset1", {"センター": "c1"})
            self.assertEqual(positions.call_count, 2)

    def test_standard_identity_mapping_is_used(self):
        captured = {}

        def capture(pmx_path, mapping):
            captured["mapping"] = mapping
            return dict(_POS)

        with self._patch_asset(), patch.object(dimensions, "pmx_positions", side_effect=capture):
            values = dimensions.values_for_model("asset1", None)
        self.assertIsNotNone(values)
        self.assertEqual(captured["mapping"], {key: key for key in dimensions._DIM_KEYS})

    def test_missing_asset_or_pmx_is_silent(self):
        with patch.object(dimensions, "_asset_info", return_value=(None, None)):
            self.assertIsNone(dimensions.values_for_model("gone", None))
        with self._patch_asset():
            missing = Path(self.tmp.name) / "no.pmx"
            with patch.object(dimensions, "_asset_info", return_value=("sha", missing)):
                self.assertIsNone(dimensions.values_for_model("asset1", None))
        self.assertIsNone(dimensions.values_for_model(None, None))

    def test_no_disk_writes(self):
        # 不再写任何落盘缓存：models 目录下不产生 dimensions.json。
        with self._patch_asset(), patch.object(dimensions, "pmx_positions", return_value=dict(_POS)):
            dimensions.values_for_model("asset1", None)
        self.assertEqual(list(Path(self.tmp.name).iterdir()), [self.pmx])


class Injection(unittest.TestCase):
    def setUp(self):
        dimensions._values_cached.cache_clear()

    def test_prompt_block_numbers_ratios_and_reference(self):
        values = {"centerHeight": 9.5, "footIkWidth": 1.5, "legLength": 11.0}
        context = json.dumps([{"kind": "model", "assetId": "asset1"}])
        with patch.object(dimensions, "values_for_model", return_value=values):
            block = dimensions.prompt_block_sync(context)
        self.assertTrue(block.startswith("[模型尺寸] "))
        payload = json.loads(block[len("[模型尺寸] "):])
        self.assertEqual(set(payload) - {"youla", "ratios"}, set(values))
        self.assertEqual(payload["youla"], dimensions.YOULA)
        ratios = payload["ratios"]
        self.assertEqual(set(ratios), set(values))
        for key, value in values.items():
            self.assertAlmostEqual(ratios[key], round(value / dimensions.YOULA[key], 4))
        for key, value in payload.items():
            if key in ("youla", "ratios"):
                continue
            self.assertIsInstance(value, (int, float))
            self.assertNotIsInstance(value, bool)

    def test_ratios_omitted_when_reference_missing(self):
        with patch.object(dimensions, "YOULA", {}), \
             patch.object(dimensions, "values_for_model", return_value={"centerHeight": 9.5}), \
             patch.object(dimensions, "resolve_current_model", return_value=("asset1", None)):
            block = dimensions.prompt_block_sync("")
        payload = json.loads(block[len("[模型尺寸] "):])
        self.assertNotIn("ratios", payload)
        self.assertEqual(payload["youla"], {})

    def test_workspace_fallback_for_old_clients(self):
        with patch.object(dimensions, "resolve_current_model", return_value=("asset1", {"センター": "c1"})), \
             patch.object(dimensions, "values_for_model", return_value={"centerHeight": 9.5}) as vfm:
            block = dimensions.prompt_block_sync("")
        self.assertTrue(block)
        vfm.assert_called_once_with("asset1", {"センター": "c1"})

    def test_no_model_inject_nothing(self):
        with patch.object(dimensions, "resolve_current_model", return_value=(None, None)):
            self.assertEqual(dimensions.prompt_block_sync(""), "")
        with patch.object(dimensions, "resolve_current_model", return_value=("missing", None)), \
             patch.object(dimensions, "_asset_info", return_value=(None, None)):
            self.assertEqual(dimensions.prompt_block_sync(""), "")

    def test_explicit_null_model_does_not_fall_back(self):
        # 前端显式发 kind:model assetId:null（空模型）→ 不回退工作区、不注入。
        context = json.dumps([{"kind": "model", "assetId": None}])
        with patch.object(dimensions, "resolve_current_model") as rcm, \
             patch.object(dimensions, "values_for_model") as vfm:
            self.assertEqual(dimensions.prompt_block_sync(context), "")
        rcm.assert_not_called()
        vfm.assert_not_called()


class PromptRules(unittest.TestCase):
    def test_fixed_dimension_rules_in_static_prefix(self):
        prefix = build_static_prefix()
        for rule in ("位移只写 センター 与 左右足ＩＫ", "身体整体旋转经 センター，不写 腰",
                     "轨道值 0 表示保持绑定姿势", "旋转永远不产生缩放",
                     "水平步幅按 legLength", "来源未知的尺寸默认不换算"):
            self.assertIn(rule, prefix)


if __name__ == "__main__":
    unittest.main()