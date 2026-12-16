"""Offline paired evaluation checks. Works from either repository or backend root."""
import runpy
import unittest
from pathlib import Path

module = runpy.run_path(str(Path(__file__).resolve().parents[2] / 'scripts' / 'motion_eval.py'))
summarize = module['summarize']
template = module['template']


class MotionEval(unittest.TestCase):
    def setUp(self):
        self.rows = [row for model in ('first', 'second') for row in template(model, 'frozen-v1', 'T05')]
        for i, row in enumerate(self.rows):
            row.update(errors=[], ms=i+1, calls=2, images=1, generations=0, firstTarget=True)

    def test_model_pairs(self):
        self.rows[0].update(firstTarget=False, errors=['target', 'route'])
        result = summarize(self.rows)
        self.assertEqual(result['paired'], 3)
        self.assertEqual(len(result['reports']), 8)
        first = result['reports'][0]
        self.assertEqual(first['errors'], {'target': 1, 'route': 1})
        self.assertEqual(first['passed'], 2)
        self.assertEqual(first['firstTargetRate'], 2/3)
        self.assertEqual(first['p95ms'], 9)
        self.assertIsNone(first['cost'])

    def test_unpaired_not_counted(self):
        self.rows[-1]['errors'] = None
        result = summarize(self.rows)
        self.assertEqual(result['paired'], 2)
        self.assertTrue(all(report['calls'] == 4 for report in result['reports']))
        self.assertEqual(result['reports'][-1]['missing'], [('frozen-v1', 'T05', 'followup')])
        self.assertEqual(summarize(template('m', 'f', 'T01'))['paired'], 0)

    def test_duplicates_rejected(self):
        with self.assertRaises(ValueError):
            summarize(self.rows + self.rows)

    def test_invalid_results_rejected(self):
        for change in [dict(errors=['unknown']), dict(ms=float('nan')), dict(calls=-1), dict(images=0.5)]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                summarize([{**self.rows[0], **change}])
