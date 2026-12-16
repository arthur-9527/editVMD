"""Summarize paired motion trials as JSON. Does not call a model or upload data."""
import argparse
from collections import Counter, defaultdict
import json
import math
import sys

GROUPS = ('A', 'B', 'C', 'D')
VARIANTS = ('direct', 'casual', 'followup')
ERRORS = ('target', 'timing', 'route', 'capability', 'solver', 'viewport', 'vision', 'preference')
COUNTS = ('calls', 'images', 'generations')


def template(model, fixture, case):
    for variant in VARIANTS:
        for group in GROUPS:
            yield dict(model=model, fixture=fixture, case=case, variant=variant, group=group,
                       firstTarget=None, errors=None, ms=None, cost=None, calls=None, images=None, generations=None)


def summarize(rows):
    trials = defaultdict(dict)
    models = set()
    examples = set()
    for index, row in enumerate(rows, 1):
        if not isinstance(row, dict) or any(not isinstance(row.get(k), str) or not row[k].strip()
                                            for k in ('model', 'fixture', 'case', 'variant', 'group')):
            raise ValueError(f'第 {index} 行缺少样本标识')
        model, group, variant = row['model'], row['group'], row['variant']
        if group not in GROUPS or variant not in VARIANTS:
            raise ValueError(f'第 {index} 行分组或指令类型无效')
        key = (row['fixture'], row['case'], variant)
        bucket = trials[model, group]
        if key in bucket:
            raise ValueError(f'第 {index} 行重复测量 {key}')
        models.add(model)
        examples.update((key[0], key[1], v) for v in VARIANTS)
        errors = row.get('errors')
        if errors is None:
            bucket[key] = None
            continue
        if not isinstance(errors, list) or any(e not in ERRORS for e in errors):
            raise ValueError(f'第 {index} 行错误类别无效')
        if row.get('firstTarget') is not None and type(row['firstTarget']) is not bool:
            raise ValueError(f'第 {index} 行 firstTarget 应为布尔值或 null')
        for field in (*COUNTS, 'cost', 'ms'):
            value = row.get(field)
            if value is None and field == 'cost':
                continue
            if (type(value) not in (float, int) or not math.isfinite(value) or value < 0
                    or field in COUNTS and type(value) is not int):
                raise ValueError(f'第 {index} 行 {field} 无效')
        bucket[key] = row
    if not models:
        raise ValueError('缺少样本')
    groups = [(m, g) for m in sorted(models) for g in GROUPS]
    paired = [key for key in sorted(examples) if all(trials[g].get(key) for g in groups)]
    reports = []
    for model, group in groups:
        bucket = trials[model, group]
        batch = [bucket[key] for key in paired]
        explicit = [r['firstTarget'] for r in batch if r.get('firstTarget') is not None]
        errors = Counter(e for r in batch for e in set(r['errors']))
        times = sorted(r['ms'] for r in batch)
        reports.append(dict(model=model, group=group,
                            missing=[k for k in sorted(examples) if not bucket.get(k)],
                            passed=sum(not r['errors'] for r in batch), errors=dict(errors),
                            explicit=len(explicit), firstTargetRate=sum(explicit)/len(explicit) if explicit else None,
                            p95ms=times[math.ceil(len(times)*0.95)-1] if times else None,
                            cost=sum(r['cost'] for r in batch) if batch and all(r.get('cost') is not None for r in batch) else None,
                            **{field: sum(r[field] for r in batch) for field in COUNTS}))
    return dict(expected=len(examples), paired=len(paired), reports=reports)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--template', nargs=3, metavar=('MODEL', 'FIXTURE', 'CASE'))
    args = parser.parse_args()
    if args.template:
        for item in template(*args.template):
            print(json.dumps(item, ensure_ascii=False))
    else:
        try:
            result = summarize(json.loads(line) for line in sys.stdin if line.strip())
        except ValueError as exc:
            parser.error(str(exc))
        print(json.dumps(result, indent=2, ensure_ascii=False))
        sys.exit(0 if result['paired'] == result['expected'] else 1)
