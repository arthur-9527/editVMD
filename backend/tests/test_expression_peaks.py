import struct
import unittest
from unittest.mock import AsyncMock, patch

from app import gen_client
from app.ai.tools import expression_model, server
from app.ai.tools.expression_peaks import normalize_records
from app.vmd_ops.merge import merge_vmd


class ExpressionPeaks(unittest.IsolatedAsyncioTestCase):
    def test_repeated_smile(self):
        weights = [0, .35, .5, .5, .25, 0, .35, .1, .2, 0]
        records = [('口角上げ', i, w) for i, w in enumerate(weights)]
        records.insert(3, ('涙', 0, 0))
        result = normalize_records(records[::-1], '微笑')[::-1]
        self.assertEqual(result.pop(3), records.pop(3))
        for i, expected in enumerate([0, .7, 1, 1, .5, 0, 1, .1/.35, 1, 0]):
            self.assertEqual(result[i][:2], records[i][:2])
            self.assertAlmostEqual(result[i][2], expected)

    def test_output_bytes_and_combined_motion(self):
        records = [('口角上げ', 0, 0), ('笑い', 4, .35), ('口角上げ', 4, .5),
                   ('にこり', 4, .3), ('口角上げ', 8, 0)]
        original, _ = merge_vmd(b'', records)
        expected, _ = merge_vmd(b'', [(n, f, w) for (n, f, _), w in zip(records, [0, .5, 1, 1, 0])])
        with patch.object(expression_model.settings, 'gen_enabled', True), \
             patch.object(gen_client, 'generate_expression_vmd', return_value={'vmd_bytes': original}), \
             patch.object(gen_client, 'generate_morph_records', return_value={'records': records}):
            standalone = expression_model.generate('半睁眼微笑')['vmd_bytes']
            combined = expression_model.render_records('半睁眼微笑', 9)['records']
            self.assertEqual(standalone, expected)
            self.assertEqual(merge_vmd(original, combined)[0], expected)
            explicit = expression_model.generate('嘴角上扬四成', peaks={'smile': .4})['vmd_bytes']
            self.assertAlmostEqual(struct.unpack_from('<f', explicit, 58 + 2*23 + 19)[0], .4)

    async def test_preview_weights(self):
        bridge = AsyncMock()
        bridge.call.return_value = {'ok': True, 'data': {}}
        ops = [{'op': 'morph', 'morphs': ['口角上げ'], 'weight': .35},
               {'op': 'morph', 'morphs': ['笑い'], 'weight': .5, 'weightReason': '半睁眼'},
               {'op': 'morph', 'morphs': ['にこり']},
               {'op': 'morph', 'morphs': ['涙'], 'weight': 0}]
        await server.make_forward(bridge)('preview_motion', {'operations': ops})
        sent = bridge.call.call_args.args[1]['operations']
        self.assertEqual([op['weight'] for op in sent], [1, .5, 1, 0])
        self.assertNotIn('weightReason', sent[1])
