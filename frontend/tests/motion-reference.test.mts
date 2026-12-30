import test from 'node:test';
import assert from 'node:assert/strict';
import { readMotionReference } from '../src/doc/motion-reference.ts';
import { composeMotionPatch } from '../src/doc/motion-patch.ts';
import { rig, reference, walk, wave, window } from './motion-reference-fixture.mts';

test('V3 / 快照隔离、指纹稳定且可识别原地改动', async () => {
  const clip = walk();
  const a = await reference(clip), b = await reference(clip);
  assert.deepEqual(a.summary, b.summary);
  assert.equal(a.summary.end - a.summary.start + 1, 61);
  assert.equal(a.summary.lastFrame, 180);
  assert.ok(a.summary.sourceVersion);
  clip.boneTracks['センター'][90].translation.z++;
  const c = await reference(clip);
  assert.notEqual(a.summary.sourceVersion, c.summary.sourceVersion);
  assert.deepEqual(a.base, b.base);
  assert.notDeepEqual(a.base, clip);
});

test('V3 / 闭区间边界、空窗口、超长窗口与非法模型版本', async () => {
  const source = walk();
  for (const [start, end] of [[-1,90],[0,1],[90.1,150],[100,90],[150,181]]) {
    await assert.rejects(readMotionReference(source, rig, { start, end }, 'm'), /reference_scope_invalid/);
  }
  await assert.rejects(readMotionReference(source, rig, window, ''), /reference_scope_invalid/);
  assert.equal((await readMotionReference(source, rig, { start: 178, end: 180 }, 'm')).kind, 'ready');
  source.frameCount = 700;
  assert.equal((await readMotionReference(source, rig, { start: 101, end: 700 }, 'm')).kind, 'ready');
  await assert.rejects(readMotionReference(source, rig, { start: 100, end: 700 }, 'm'), /600/);
});

test('V3 / 缺足 IK、禁用 IK 或缺中心只给部分参考，不伪造足锁', async () => {
  for (const missing of ['左足ＩＫ','右足ＩＫ','センター']) {
    const c = walk();
    delete c.boneTracks[missing];
    const r = await readMotionReference(c, rig, window, 'm');
    assert.equal(r.kind, 'partial');
    assert.ok(r.missing.includes(missing));
    assert.ok(!('base' in r));
  }
  const clip = walk();
  clip.ikTracks['左足ＩＫ'].push({ frame: 92, ikName: '左足ＩＫ', enabled: false });
  assert.equal((await readMotionReference(clip, rig, window, 'm')).kind, 'partial');
  assert.equal((await readMotionReference(walk(), { ...rig, ikEnabled: false }, window, 'm')).kind, 'partial');
});

test('V3 / 解析真实骨名，拒绝缺失、别名合并、左右冲突以及原轨别名', async () => {
  const source = walk();
  const realNames = rig.bones.map(b => b.name === '右腕' ? 'arm.R' : b.name);
  const mapping = { '右腕': 'arm.R' };
  const ref = await reference(source, { ...rig, realNames, mapping });
  assert.deepEqual(composeMotionPatch(ref, wave).modifiedBones, wave.include);
  for (const override of [{ '右腕': null }, { '右腕': 'missing' }, { '右腕': '左腕' }, { '左腕': 'arm.R' }]) {
    const r = await reference(source, { ...rig, realNames, mapping: { ...mapping, ...override } });
    assert.throws(() => composeMotionPatch(r, wave), /unsupported_body_part/);
  }
  source.boneTracks['arm.R'] = source.boneTracks['右腕'].map(k => ({ ...k, boneName: 'arm.R' }));
  const collision = await reference(source, { ...rig, realNames, mapping });
  assert.throws(() => composeMotionPatch(collision, wave), /共享/);
});

test('V3 / 拒绝非有限的源动作', async () => {
  const source = walk();
  source.boneTracks['右腕'][99].translation.y = Infinity;
  await assert.rejects(reference(source), /non_finite_motion.*右腕.*99/);
});
