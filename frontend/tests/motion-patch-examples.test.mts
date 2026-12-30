import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMotionPatch, wave, waveForWindow } from '../src/doc/motion-patch-examples.ts';

const scope = { start: 90, end: 150 };

test('wave 基准数据逐值保留，waveForWindow 恒等映射且不共享可变对象', () => {
  assert.deepEqual(wave, {
    include: ['右腕', '右ひじ', '右手首'],
    lock: ['センター','左足','右足','左ひざ','右ひざ','左足ＩＫ','右足ＩＫ'],
    fadeIn: 12, fadeOut: 12,
    keys: [
      { frame: 90, weights: { right: { arm_up: 0, arm_forward: 0, arm_out: 0, elbow_flex: 0, pronation: 0, radial: 0 } } },
      { frame: 102, weights: { right: { arm_up: .73, arm_forward: .25, arm_out: .82, elbow_flex: .55, pronation: .5 } } },
      { frame: 112, weights: { right: { arm_up: .86, arm_forward: .24, arm_out: .97, elbow_flex: .43, pronation: .68, radial: .65 } } },
      { frame: 120, weights: { right: { elbow_flex: .75, ulnar: .62 } } },
      { frame: 128, weights: { right: { arm_up: .86, arm_forward: .24, arm_out: .97, elbow_flex: .43, pronation: .68, radial: .65 } } },
      { frame: 138, weights: { right: { arm_up: .64, arm_forward: .19, arm_out: .66, elbow_flex: .55, pronation: .4, ulnar: .18 } } },
      { frame: 150, weights: { right: { arm_up: 0, arm_forward: 0, arm_out: 0, elbow_flex: 0, pronation: 0, radial: 0 } } },
    ],
  });
  const identity = waveForWindow(scope);
  assert.deepEqual(identity, wave);
  assert.notStrictEqual(identity.keys, wave.keys);
  assert.notStrictEqual(identity.keys[1], wave.keys[1]);
  identity.keys[1].weights.right.arm_up = .01;
  assert.equal(wave.keys[1].weights.right.arm_up, .73);
  assert.equal(identity.keys[1].weights.right.arm_up, .01);
});

test('waveForWindow 按比例映射绝对帧并缩放淡化，不超过窗口一半', () => {
  const doubled = waveForWindow({ start: 10, end: 130 });
  assert.deepEqual(doubled.keys.map(k => k.frame), [10, 34, 54, 70, 86, 106, 130]);
  assert.equal(doubled.fadeIn, 24);
  assert.equal(doubled.fadeOut, 24);
  const ninth = waveForWindow({ start: 0, end: 8 });
  assert.deepEqual(ninth.keys.map(k => k.frame), [0, 2, 3, 4, 5, 6, 8]);
  assert.equal(ninth.fadeIn, 2);
  assert.equal(ninth.fadeOut, 2);
  const longest = waveForWindow({ start: 0, end: 599 });
  assert.deepEqual(longest.keys.map(k => k.frame), [0, 120, 220, 300, 379, 479, 599]);
  assert.equal(longest.fadeIn, 120);
  assert.ok(longest.fadeIn! <= Math.floor(600 / 2));
});

test('waveForWindow 拒绝短窗口键重叠与无效区间', () => {
  assert.throws(() => waveForWindow({ start: 0, end: 2 }), /重叠/);
  assert.throws(() => waveForWindow({ start: 0, end: 7 }), /重叠/);
  assert.throws(() => waveForWindow({ start: 0, end: 1 }), /reference_scope_invalid/);
  assert.throws(() => waveForWindow({ start: 0, end: 600 }), /reference_scope_invalid/);
  assert.throws(() => waveForWindow({ start: 0, end: 2.5 }), /reference_scope_invalid/);
});

test('parseMotionPatch 解析合法 JSON 并保留可选淡化字段', () => {
  const parsed = parseMotionPatch(JSON.stringify(wave), scope);
  assert.deepEqual(parsed, wave);
  assert.notStrictEqual(parsed.keys, wave.keys);
  const noFade = parseMotionPatch(JSON.stringify({
    include: wave.include, lock: wave.lock, keys: structuredClone(wave.keys.slice(0, 2)),
  }), scope);
  assert.deepEqual(noFade, { include: wave.include, lock: wave.lock, keys: structuredClone(wave.keys.slice(0, 2)) });
  assert.equal('fadeIn' in noFade, false);
});

test('parseMotionPatch 拒绝坏 JSON、非对象与未知字段', () => {
  assert.throws(() => parseMotionPatch('{', scope), /JSON/);
  assert.throws(() => parseMotionPatch('null', scope), /对象/);
  assert.throws(() => parseMotionPatch('[]', scope), /对象/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keyposes: [] }), scope), /patch\.keyposes 不支持/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keys: [{ ...wave.keys[0], center: { up: 1 } }] }), scope),
    /keys\[0\]\.center 不支持/);
  assert.throws(() => parseMotionPatch(JSON.stringify(wave), { start: 0, end: 1 }), /reference_scope_invalid/);
});

test('parseMotionPatch 校验 include/lock 字符串、白名单与互斥', () => {
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, include: '右腕' }), scope), /patch\.include 需要字符串数组/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, include: [5] }), scope), /patch\.include 需要字符串数组/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, include: [] }), scope), /unsupported_body_part/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, include: ['左腕'] }), scope), /unsupported_body_part/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, lock: ['右腕'] }), scope), /unsupported_body_part/);
});

test('parseMotionPatch 校验淡化整数与上界', () => {
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, fadeIn: 1.5 }), scope), /patch\.fadeIn/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, fadeIn: 31 }), scope), /patch\.fadeIn/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, fadeOut: -1 }), scope), /patch\.fadeOut/);
});

test('parseMotionPatch 校验绝对帧范围、严格升序与非空 keys', () => {
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keys: [] }), scope), /patch\.keys/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keys: 'x' }), scope), /patch\.keys/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keys: [5] }), scope), /keys\[0\] 需要对象/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keys: [{ ...wave.keys[0], frame: 89 }] }), scope),
    /keys\[0\]\.frame 需要 90–150 的整数/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keys: [{ ...wave.keys[0], frame: 151 }] }), scope),
    /keys\[0\]\.frame 需要 90–150 的整数/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keys: [wave.keys[0], wave.keys[1], wave.keys[0]] }), scope),
    /keys\[2\]\.frame 需要严格递增/);
});

test('parseMotionPatch 校验 weights 形状、通道、区间与互斥', () => {
  const patch = (right: unknown, include: string[] = [...wave.include]) =>
    JSON.stringify({ ...wave, include, keys: [{ frame: 102, weights: { right } }] });
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keys: [{ frame: 102 }] }), scope), /keys\[0\]\.weights 只支持 right 组/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keys: [{ frame: 102, weights: { left: { arm_up: .3 } } }] }), scope),
    /keys\[0\]\.weights 只支持 right 组/);
  assert.throws(() => parseMotionPatch(JSON.stringify({ ...wave, keys: [{ frame: 102, weights: { right: {} } }] }), scope),
    /keys\[0\]\.weights\.right 需要非空对象/);
  assert.throws(() => parseMotionPatch(patch({ arm_up: 1.01 }), scope), /keys\[0\]\.weights\.right\.arm_up 需要 0–1 的有限数/);
  assert.throws(() => parseMotionPatch(patch({ arm_up: 'x' }), scope), /keys\[0\]\.weights\.right\.arm_up 需要 0–1 的有限数/);
  assert.throws(() => parseMotionPatch(patch({ arm_up: .5, arm_down: .5 }), scope), /arm_up 与 arm_down 互斥/);
  assert.throws(() => parseMotionPatch(patch({ foo: .5 }), scope), /keys\[0\]\.weights\.right\.foo 未知旋转通道/);
  assert.throws(() => parseMotionPatch(patch({ elbow_swing_up: .2 }), scope), /unsupported_body_part/);
  assert.throws(() => parseMotionPatch(patch({ arm_up: .5 }, ['右ひじ']), scope), /keys\[0\]: unsupported_body_part: arm_up 不在 include 内/);
});