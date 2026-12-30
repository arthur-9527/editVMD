/**
 * MotionPatchSession 回归测试。
 *
 * 使用 motion-reference-fixture 的 walk/rig/window/wave、真实的 composeMotionPatch 与
 * 同步/异步质量检查。引擎采样用确定性绑定绝对位置 stub 代替：足首恒在静止高度，
 * 仅用于让会话状态机跑通（稳定支撑），不评估动作自然度，也不使用真实资产。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { RigContext } from '../src/doc/motion-codec/decoder.ts';
import type { SampleFrame } from '../src/doc/motion-codec/experiment.ts';
import { MotionPatchSession, type PatchContext } from '../src/doc/motion-patch-session.ts';
import { checkMotionCandidate, type QualityProgress } from '../src/doc/motion-quality.ts';
import type { Clip } from '../src/doc/types.ts';
import { rig, walk, wave, window } from './motion-reference-fixture.mts';

const text = JSON.stringify(wave);

/** 绑定绝对位置对任何 clip 恒定；四遍 measure 各采每帧一次，足首全程贴近静止高度。 */
function bindSample(model: RigContext = rig) {
  const absolute: number[][] = [];
  model.bones.forEach((b, i) => absolute.push(b.bindTranslation.map((v, k) => v + (absolute[b.parentIndex]?.[k] ?? 0))));
  const positions = new Float32Array(model.bones.length * 3);
  for (let i = 0; i < model.bones.length; i++) {
    positions[i*3] = absolute[i][0], positions[i*3+1] = absolute[i][1], positions[i*3+2] = absolute[i][2];
  }
  const stats = { calls: 0, perFrame: new Map<number, number>() };
  const sample: SampleFrame = (_clip, frame) => {
    stats.calls++;
    stats.perFrame.set(frame, (stats.perFrame.get(frame) ?? 0) + 1);
    return { positions, evaluatedFrame: frame };
  };
  return { sample, stats };
}

function harness() {
  const state: { context: PatchContext | null } = {
    context: { sourceId: 'src-1', source: walk(), modelVersion: 'fixture-v1', mappingVersion: '{}', ikEnabled: true },
  };
  return { state, read: () => state.context };
}

test('V3 / session / 成功报告与同步结果一致、四遍每帧采样、源内容不变', async () => {
  const { state, read } = harness();
  const before = structuredClone(state.context!.source);
  const { sample, stats } = bindSample();
  const progress: QualityProgress[] = [];
  const session = new MotionPatchSession();
  const candidate = await session.generate(read, rig, window, text, sample, p => progress.push(p));
  assert.equal(session.isCurrent(), true);
  assert.deepEqual(candidate.patch.modifiedBones, wave.include);
  assert.deepEqual(candidate.quality,
    checkMotionCandidate(candidate.ref, candidate.patch.clip, candidate.patch.modifiedBones, bindSample().sample));
  const lastFrame = candidate.ref.summary.lastFrame;
  assert.equal(stats.calls, 4 * (lastFrame + 1));
  assert.equal(stats.perFrame.size, lastFrame + 1);
  for (const count of stats.perFrame.values()) assert.equal(count, 4);
  assert.ok(progress.length > 0);
  assert.deepEqual(state.context!.source, before);
  assert.deepEqual(candidate.ref.base, before);
  const added: Clip[] = [];
  await session.confirm(candidate, c => added.push(c));
  assert.equal(added.length, 1);
  assert.equal(added[0], candidate.patch.clip);
  assert.deepEqual(state.context!.source, before);
  assert.equal(session.isCurrent(), false);
});

test('V3 / session / 取消与重试丢弃旧任务，旧结果不进入候选', async () => {
  const { read } = harness();
  const { sample } = bindSample();
  const session = new MotionPatchSession();
  const first = session.generate(read, rig, window, text, sample, () => {});
  session.discard();
  await assert.rejects(first);
  assert.equal(session.isCurrent(), false);

  const retry = session.generate(read, rig, window, text, sample, () => {});
  const second = session.generate(read, rig, window, text, sample, () => {});
  await assert.rejects(retry);
  const candidate = await second;
  assert.equal(session.isCurrent(), true);
  session.discard();
  await assert.rejects(session.confirm(candidate, c => {}), /没有可确认的候选/);
  assert.equal(session.isCurrent(), false);
});

test('V3 / session / 质量检查失败不进入候选，也不能提交', async () => {
  const { read } = harness();
  const session = new MotionPatchSession();
  await assert.rejects(session.generate(read, rig, window, text,
    () => { throw Error('engine_sampling_failed: 注入的采样失败'); }, () => {}), /engine_sampling_failed/);
  assert.equal(session.isCurrent(), false);
});

test('V3 / session / 模型、映射、IK、源删除或替换都使候选失效', async () => {
  const apply: ((state: { context: PatchContext | null }) => void)[] = [
    state => { state.context!.modelVersion = 'fixture-v2'; },
    state => { state.context!.mappingVersion = '{"右腕":"arm.R"}'; },
    state => { state.context!.ikEnabled = false; },
    state => { state.context = null; },
    state => { state.context = { ...state.context!, source: walk() }; },
  ];
  for (const change of apply) {
    const { state, read } = harness();
    const session = new MotionPatchSession();
    const candidate = await session.generate(read, rig, window, text, bindSample().sample, () => {});
    change(state);
    assert.equal(session.isCurrent(), false);
    const added: Clip[] = [];
    await assert.rejects(session.confirm(candidate, c => added.push(c)), /已变化/);
    assert.equal(added.length, 0);
    assert.equal(session.isCurrent(), false);
  }
});

test('V3 / session / 源原地修改引用未变，提交时被指纹复核拒绝', async () => {
  const { state, read } = harness();
  const session = new MotionPatchSession();
  const candidate = await session.generate(read, rig, window, text, bindSample().sample, () => {});
  assert.equal(session.isCurrent(), true);
  state.context!.source.boneTracks['右腕'][91].translation.x++;
  const added: Clip[] = [];
  await assert.rejects(session.confirm(candidate, c => added.push(c)), /已变化/);
  assert.equal(added.length, 0);
  assert.equal(session.isCurrent(), false);
});

test('V3 / session / 重复或并发确认至多提交一次，提交期间取消阻止写入', async () => {
  const { read } = harness();
  const session = new MotionPatchSession();
  const candidate = await session.generate(read, rig, window, text, bindSample().sample, () => {});
  const added: Clip[] = [];
  const results = await Promise.allSettled([session.confirm(candidate, c => added.push(c)),
    session.confirm(candidate, c => added.push(c))]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(added.length, 1);

  const { read: next } = harness();
  const other = new MotionPatchSession();
  const otherCandidate = await other.generate(next, rig, window, text, bindSample().sample, () => {});
  const committed: Clip[] = [];
  const commit = other.confirm(otherCandidate, c => committed.push(c));
  other.discard();
  await assert.rejects(commit);
  assert.equal(committed.length, 0);
  assert.equal(other.isCurrent(), false);
});

test('V3 / session / 缺 IK、IK 未全程启用或 partial 参考不进入候选', async () => {
  const disabled = harness();
  disabled.state.context!.ikEnabled = false;
  await assert.rejects(new MotionPatchSession().generate(disabled.read, rig, window, text,
    bindSample().sample, () => {}), /请先启用双足 IK/);

  const noRigIk = harness();
  await assert.rejects(new MotionPatchSession().generate(noRigIk.read, { ...rig, ikEnabled: false }, window, text,
    bindSample().sample, () => {}), /请先启用双足 IK/);

  const partial = harness();
  partial.state.context!.source.ikTracks['左足ＩＫ'].push({ frame: 92, ikName: '左足ＩＫ', enabled: false });
  await assert.rejects(new MotionPatchSession().generate(partial.read, rig, window, text,
    bindSample().sample, () => {}), /参考不可用：左足ＩＫ 未全程启用/);
});