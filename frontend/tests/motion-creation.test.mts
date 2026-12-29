import assert from 'node:assert/strict';
import test from 'node:test';
import { skeleton } from './motion-codec-fixture.mts';
import { oneStep } from '../src/doc/motion-codec/examples.ts';
import { createExpressionTracks, createGeneratedMotion, describeExpressionReference } from '../src/ai/motion-creation.ts';
import { parseVmd, writeVmd } from '../src/io/vmd.ts';
import { emptyClip } from '../src/doc/types.ts';

const rig = { bones: skeleton(), ikEnabled: true };

test('纯表情：校验并构造原生键，弱峰值原样保留', () => {
  const expression = createExpressionTracks({ smile: [[0, 0], [10, 1], [20, 0.35], [30, 0]] }, ['smile'], 30);
  assert.equal(expression.frameCount, 30);
  const track = expression.morphTracks.smile!;
  assert.equal(track.length, 4);
  assert.equal(track[2]!.weight, 0.35);
  assert.equal(track[2]!.morphName, 'smile');
  // 缺省 lastFrame 取最大表情键帧
  const implicit = createExpressionTracks({ smile: [[0, 0], [7, 0.5]] }, ['smile']);
  assert.equal(implicit.frameCount, 7);
  // 模型未加载（names=null）跳过名字过滤
  assert.doesNotThrow(() => createExpressionTracks({ anything: [[0, 1]] }, null));
});

test('纯身体：解码后骨轨被保守精简，时间长度不变', () => {
  const { clip, slimming } = createGeneratedMotion(oneStep, rig);
  assert.equal(clip.frameCount, oneStep.lastFrame);
  assert.ok(Object.keys(clip.boneTracks).length > 0);
  assert.equal(Object.keys(clip.morphTracks).length, 0);
  assert.ok(slimming.keysAfter <= slimming.keysBefore);
  // 密集解码轨至少有一条被压成稀疏
  assert.ok(Object.values(clip.boneTracks).some(track => track.length < clip.frameCount + 1));
});

test('混合：身体与表情共用时间轴，frameCount 覆盖两侧', () => {
  const { clip } = createGeneratedMotion(oneStep, rig);
  const expression = createExpressionTracks({ smile: [[0, 0], [15, 1], [30, 0]] }, null);
  const merged = { ...clip, morphTracks: expression.morphTracks, frameCount: Math.max(clip.frameCount, expression.frameCount) };
  assert.equal(merged.frameCount, 30);
  assert.equal(merged.morphTracks.smile!.length, 3);
  assert.ok(Object.keys(merged.boneTracks).length > 0);
});

test('VMD 写出重读：弱权重与帧号保留', () => {
  const expression = createExpressionTracks({ smile: [[0, 0], [10, 1], [20, 0.35], [30, 0]] }, null, 30);
  const clip = { ...emptyClip(), morphTracks: expression.morphTracks, frameCount: expression.frameCount };
  const parsed = parseVmd(writeVmd(clip, { tracks: 'morphs', modelName: 'test' }));
  assert.equal(parsed.clip.frameCount, 30);
  const track = parsed.clip.morphTracks.smile!;
  assert.equal(track.length, 4);
  assert.equal(track[1]!.weight, 1);
  assert.ok(Math.abs(track[2]!.weight - 0.35) < 1e-6);
});

test('expression 引用：kind/lastFrame/morphTracks 转换，不入库', () => {
  const expression = createExpressionTracks({ smile: [[0, 0], [10, 0.35]] }, null, 10);
  const clip = { ...emptyClip(), morphTracks: expression.morphTracks, frameCount: expression.frameCount };
  const reference = describeExpressionReference(clip);
  assert.equal(reference.kind, 'expression');
  assert.equal(reference.lastFrame, 10);
  assert.deepEqual(reference.morphTracks.smile, [[0, 0], [10, 0.35]]);
  assert.deepEqual(reference.warnings, []);
});

test('非法输入拒绝', () => {
  const names = ['smile'];
  assert.throws(() => createExpressionTracks({ blink: [[0, 1]] }, names), /未知表情/);
  assert.throws(() => createExpressionTracks({ smile: [] }, names), /为空/);
  assert.throws(() => createExpressionTracks({}, names), /不能为空/);
  assert.throws(() => createExpressionTracks(null, names), /对象/);
  assert.throws(() => createExpressionTracks({ smile: [[10, 1], [5, 1]] }, names), /递增/);
  assert.throws(() => createExpressionTracks({ smile: [[601, 1]] }, names), /递增/);
  assert.throws(() => createExpressionTracks({ smile: [[0, 1], [10, 1]] }, names, 5), /超过 lastFrame/);
  assert.throws(() => createExpressionTracks({ smile: [[0, 1.5]] }, names), /权重/);
  assert.throws(() => createExpressionTracks({ smile: [[0, -0.1]] }, names), /权重/);
  assert.throws(() => createExpressionTracks({ smile: [[0, NaN]] }, names), /权重/);
  assert.throws(() => createExpressionTracks({ smile: [[0, '1']] }, names), /权重/);
  assert.throws(() => createExpressionTracks({ smile: [[0, 1, 2]] }, names), /\[frame, weight\]/);
  assert.throws(() => createExpressionTracks({ smile: [[0, 1]] }, names, 601), /lastFrame/);
  assert.throws(() => createExpressionTracks({ smile: [[0, 1]] }, names, -1), /lastFrame/);
  assert.throws(() => createExpressionTracks({ smile: [[0, 1]] }, names, 1.5), /lastFrame/);
});