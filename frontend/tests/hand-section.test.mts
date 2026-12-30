import test from 'node:test';
import assert from 'node:assert/strict';
import { handLabels, handSections, sectionOptions } from '../src/doc/hand-section.ts';
import { sectionMesh, type SectionModel } from '../src/engine/section-mesh.ts';

const approx = (a: number, b: number, t = 1e-6) => assert.ok(Math.abs(a - b) < t, `${a} ≈ ${b}`);
const xy = (lines: { x1: number; y1: number; x2: number; y2: number }[]) => lines.flatMap(l => [l.x1, l.y1, l.x2, l.y2]);

/** 左手掌轴：腕(0,0,0)、中指根(2,0,0)、人指根(0,-.5,0)、小指根(0,.5,0) → 掌向 N=(0,0,1)、纵向 F=(1,0,0)、横向 W=(0,1,0)。 */
function palm() {
  const names = ['左手首', '左中指１', '左人指１', '左小指１'];
  const bones = Float32Array.from([0, 0, 0, 2, 0, 0, 0, -0.5, 0, 0, 0.5, 0]);
  return { bones, index: (name: string) => names.indexOf(name) };
}

/**
 * 共面四边形（局部 N,F,W：A(-1,0,0) B(-1,2,0) C(1,2,0) D(1,0,0)）加一个两视角都离面的三角形。
 * 纵向：共面四边形只画外边界 4 条（内对角线 AC faces=2 排除），权重 1/1→左、1/-1→other、-1/-1→右；
 * 横向 F=0：只有 DA 整条在平面上，BC 位于 F=2 不应投影到截面。
 */
function quadMesh() {
  return {
    positions: Float32Array.from([1, 0, -1, 3, 0, -1, 3, 0, 1, 1, 0, 1, 2, 1, 0, 3, 1, 0, 4, 1, 0]),
    indices: Uint32Array.from([0, 1, 2, 0, 2, 3, 4, 5, 6]),
    ranges: [{ start: 0, end: 9 }],
    hand: Float32Array.from([1, 1, -1, -1, 0, 0, 0]),
  };
}

type Morph = {
  type: number;
  vertexOffsets?: { vertexIndex: number; positionOffset: [number, number, number] }[];
  materialOffsets?: { materialIndex: number; offsetType: number; diffuse: [number, number, number, number] }[];
};

function fakeModel(f: {
  positions: Float32Array; indices: Uint32Array;
  materials: { diffuse: number[]; vertexCount: number }[];
  joints: Uint16Array; weights: Uint8Array; skin: Float32Array;
  morphs: Morph[]; effective: number[];
}): SectionModel {
  return {
    getGeometry: () => ({ positions: Float32Array.from(f.positions), uvs: [], indices: f.indices }),
    getMaterials: () => f.materials,
    getSkinning: () => ({ joints: f.joints, weights: f.weights }),
    getSkinMatrices: () => f.skin,
    getMorphing: () => ({ morphs: f.morphs }),
    getEffectiveMorphWeights: () => Float32Array.from(f.effective),
  } as unknown as SectionModel;
}

test('sectionOptions / 默认值与各 scale 比例', () => {
  assert.deepEqual(sectionOptions({ frame: 3, side: '左' }), { frame: 3, side: '左', view: 'both', scale: 'normal', pixelsPerUnit: 200 });
  assert.deepEqual(sectionOptions({ frame: 0, side: '右', view: 'transverse', scale: 'detail' }), { frame: 0, side: '右', view: 'transverse', scale: 'detail', pixelsPerUnit: 400 });
  assert.equal(sectionOptions({ frame: 0, side: '左', scale: 'overview' }).pixelsPerUnit, 100);
  assert.throws(() => sectionOptions({ side: '左' }), /非负整数帧/);
  assert.throws(() => sectionOptions({ frame: -1, side: '左' }), /非负整数帧/);
  assert.throws(() => sectionOptions({ frame: 1.5, side: '左' }), /非负整数帧/);
  assert.throws(() => sectionOptions({ frame: '3', side: '左' }), /非负整数帧/);
  assert.throws(() => sectionOptions({ frame: 0 }), /左或右手/);
  assert.throws(() => sectionOptions({ frame: 0, side: '上' }), /左或右手/);
  assert.throws(() => sectionOptions({ frame: 0, side: '左', view: 'up' }), /view 仅支持/);
  assert.throws(() => sectionOptions({ frame: 0, side: '左', scale: 'huge' }), /scale 仅支持/);
});

test('handLabels / 种子 ±1、后代继承、重复名跳过、前臂归零', () => {
  const rig = [
    { name: '左腕', parentIndex: -1, bindTranslation: [0, 0, 0] },
    { name: '左ひじ', parentIndex: 0, bindTranslation: [0, 0, 0] },
    { name: '左手首', parentIndex: 1, bindTranslation: [0, 0, 0] },
    { name: '左中指１', parentIndex: 2, bindTranslation: [0, 0, 0] },
    { name: '左親指０', parentIndex: 2, bindTranslation: [0, 0, 0] },
    { name: '左掌補助', parentIndex: 2, bindTranslation: [0, 0, 0] },
    { name: '左掌補助２', parentIndex: 5, bindTranslation: [0, 0, 0] },
    { name: '左ひざ', parentIndex: -1, bindTranslation: [0, 0, 0] },
    { name: '右腕', parentIndex: -1, bindTranslation: [0, 0, 0] },
    { name: '右手首', parentIndex: 8, bindTranslation: [0, 0, 0] },
    { name: '右中指１', parentIndex: 9, bindTranslation: [0, 0, 0] },
    { name: '左腕', parentIndex: -1, bindTranslation: [0, 0, 0] },
    { name: '左人指１', parentIndex: 2, bindTranslation: [0, 0, 0] },
    { name: '左人指１', parentIndex: 2, bindTranslation: [0, 0, 0] },
  ];
  const names = rig.map(b => b.name);
  const index = (name: string) => {
    const i = names.indexOf(name);
    return i < 0 || names.lastIndexOf(name) !== i ? -1 : i;
  };
  const labels = handLabels({ rig, index });
  // 0,1 前臂→0；2..6 手部 +1；7 腿→0；8 右前臂→0；9,10 右手 -1；11 重复根→0；12,13 重复指根跳过种子但继承 +1。
  assert.deepEqual(Array.from(labels), [0, 0, 1, 1, 1, 1, 1, 0, 0, -1, -1, 0, 1, 1]);
});

test('sectionMesh / 蒙皮、形态、材质量程与输入不变', () => {
  const positions = Float32Array.from([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const handBones = Int8Array.from([1, -1, 0]);
  const joints = Uint16Array.from([0, 1, 1, 1, 2, 2, 2, 2, 0, 0, 0, 0]);
  const weights = Uint8Array.from([170, 85, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0]);
  const model = fakeModel({
    positions,
    indices: Uint32Array.from([0, 1, 2, 2, 1, 0]),
    // bone0 = R_y(90°) + 平移(2,0,0)（列主序）；bone1、bone2 单位矩阵。
    skin: Float32Array.from([
      0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 2, 0, 0, 1,
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]),
    materials: [{ diffuse: [1, 1, 1, 1], vertexCount: 3 }, { diffuse: [0, 0, 0, 0], vertexCount: 3 }],
    joints, weights,
    // 权重 0.5 的 type-1 形变：v1 偏移 0.5×0.5=0.25；越界索引与 1e-5 小偏移跳过；权重 0 的形变整体跳过。
    morphs: [
      { type: 1, vertexOffsets: [{ vertexIndex: 1, positionOffset: [0, 0.5, 0] }, { vertexIndex: 99, positionOffset: [0, 1, 0] }, { vertexIndex: 2, positionOffset: [0, 0, 1e-5] }] },
      { type: 8, materialOffsets: [{ materialIndex: -1, offsetType: 1, diffuse: [0, 0, 0, 0.5] }] },
      { type: 1, vertexOffsets: [{ vertexIndex: 0, positionOffset: [0, 10, 0] }] },
    ],
    effective: [0.5, 1, 0],
  });
  const mesh = sectionMesh(model, handBones);
  // v0: 2/3·(2,0,-1) + 1/3·(1,0,0) = (5/3,0,-2/3)；v1: (0,1.25,0)；v2: bone0 → (3,0,0)。
  assert.deepEqual(Array.from(mesh.positions, v => Math.round(v * 1e6) / 1e6), [1.666667, 0, -0.666667, 0, 1.25, 0, 3, 0, 0]);
  // hand 影响 = Σ w·handBones[b]：v0 = 2/3 - 1/3 = 1/3；v1 = 0；v2 = 1。
  assert.deepEqual(Array.from(mesh.hand, v => Math.round(v * 1e6) / 1e6), [0.333333, 0, 1]);
  // type-8 形变把两个材质的 alpha 都抬到 ≥1e-4 → 两段量程都保留。
  assert.deepEqual(mesh.ranges, [{ start: 0, end: 3 }, { start: 3, end: 6 }]);
  assert.deepEqual(Array.from(mesh.indices), [0, 1, 2, 2, 1, 0]);
  // 输入不被修改：getGeometry 的副本就地蒙皮，原始 positions/handBones/权重不动。
  assert.deepEqual(Array.from(positions), [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  assert.deepEqual(Array.from(handBones), [1, -1, 0]);
  assert.deepEqual(Array.from(joints), [0, 1, 1, 1, 2, 2, 2, 2, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(weights), [170, 85, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0]);
});

test('sectionMesh / 无材质时整网格一段量程', () => {
  const mesh = sectionMesh(fakeModel({
    positions: Float32Array.from([0, 0, 0]),
    indices: Uint32Array.from([0, 0, 0]),
    materials: [],
    joints: Uint16Array.from([0, 0, 0, 0]),
    weights: Uint8Array.from([255, 0, 0, 0]),
    skin: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    morphs: [], effective: [],
  }), Int8Array.from([1]));
  assert.deepEqual(mesh.ranges, [{ start: 0, end: 3 }]);
  assert.deepEqual(Array.from(mesh.hand), [1]);
});

test('sectionMesh / 数据不一致与材质量程校验', () => {
  const base = {
    positions: Float32Array.from([0, 0, 0]),
    indices: Uint32Array.from([0, 0, 0]),
    materials: [{ diffuse: [1, 1, 1, 1], vertexCount: 3 }],
    joints: Uint16Array.from([0, 0, 0, 0]),
    weights: Uint8Array.from([255, 0, 0, 0]),
    skin: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    morphs: [], effective: [],
  };
  assert.throws(() => sectionMesh(fakeModel({ ...base, positions: new Float32Array(0), indices: new Uint32Array(0) }), Int8Array.from([1])), /无法取得一致/);
  assert.throws(() => sectionMesh(fakeModel({ ...base, indices: Uint32Array.from([0, 0]) }), Int8Array.from([1])), /无法取得一致/);
  assert.throws(() => sectionMesh(fakeModel({ ...base, joints: Uint16Array.from([0, 0]) }), Int8Array.from([1])), /无法取得一致/);
  assert.throws(() => sectionMesh(fakeModel({ ...base, weights: Uint8Array.from([255, 0]) }), Int8Array.from([1])), /无法取得一致/);
  assert.throws(() => sectionMesh(fakeModel(base), Int8Array.from([1, -1])), /无法取得一致/);
  assert.throws(() => sectionMesh(fakeModel({ ...base, materials: [{ diffuse: [1, 1, 1, 1], vertexCount: 6 }] }), Int8Array.from([1])), /模型材质索引范围无效/);
  assert.throws(() => sectionMesh(fakeModel({ ...base, indices: Uint32Array.from([0, 0, 0, 0, 0, 0]) }), Int8Array.from([1])), /模型材质与网格索引不匹配/);
  assert.throws(() => sectionMesh(fakeModel({ ...base, skin: Float32Array.from([NaN, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) }), Int8Array.from([1])), /无效顶点/);
});

test('handSections / 掌轴、正交等比轴、共面边界与共享边', () => {
  const { bones, index } = palm();
  // overview 裁剪框 ±3.2 不触及 F=±2 的边界，避免裁剪干扰坐标断言。
  const sections = handSections(quadMesh(), bones, index, sectionOptions({ frame: 0, side: '左', scale: 'overview' }));
  approx(sections.origin.x, 1); approx(sections.origin.y, 0); approx(sections.origin.z, 0);
  approx(sections.right.x, 0); approx(sections.right.y, 0); approx(sections.right.z, 1);
  assert.equal(sections.panels.length, 2);
  const [long, tr] = sections.panels;
  assert.equal(long.view, 'longitudinal'); approx(long.up.x, 1); approx(long.up.y, 0); approx(long.up.z, 0);
  assert.equal(tr.view, 'transverse'); approx(tr.up.x, 0); approx(tr.up.y, 1); approx(tr.up.z, 0);
  // 纵向：外边界 4 条（AB、BC、CD、DA），内对角线 AC（faces=2）不画；坐标等比（单位轴）。
  assert.deepEqual(long.lines.map(l => l.part), ['左', 'other', '右', 'other']);
  assert.deepEqual(xy(long.lines), [-1, 0, -1, 2, -1, 2, 1, 2, 1, 2, 1, 0, 1, 0, -1, 0]);
  assert.deepEqual(tr.lines.map(l => l.part), ['other']);
  assert.deepEqual(xy(tr.lines), [1, 0, -1, 0]);
});

test('handSections / view 过滤', () => {
  const { bones, index } = palm();
  const long = handSections(quadMesh(), bones, index, sectionOptions({ frame: 0, side: '左', view: 'longitudinal' }));
  assert.equal(long.panels.length, 1); assert.equal(long.panels[0].view, 'longitudinal');
  const tr = handSections(quadMesh(), bones, index, sectionOptions({ frame: 0, side: '左', view: 'transverse' }));
  assert.equal(tr.panels.length, 1); assert.equal(tr.panels[0].view, 'transverse');
});

test('handSections / 范围裁剪不改比例，scale 决定裁剪框', () => {
  const { bones, index } = palm();
  // 共面三角形，长边 local y 从 -3 到 3；normal 裁剪到 ±1.6，overview ±3.2 不裁，detail ±0.8。
  const mesh = {
    positions: Float32Array.from([-2, 0, 0, 4, 0, 0, 1, 0, 1]),
    indices: Uint32Array.from([0, 1, 2]),
    ranges: [{ start: 0, end: 3 }],
    hand: Float32Array.from([1, 1, 1]),
  };
  const normal = handSections(mesh, bones, index, sectionOptions({ frame: 0, side: '左' }));
  const longEdge = (s: ReturnType<typeof handSections>) => s.panels[0].lines.find(l => Math.abs(l.x1) < 1e-9 && Math.abs(l.x2) < 1e-9)!;
  assert.equal(normal.panels[0].clipped, true);
  assert.equal(normal.panels[0].lines.length, 3);
  approx(longEdge(normal).y1, -1.6); approx(longEdge(normal).y2, 1.6);
  const overview = handSections(mesh, bones, index, sectionOptions({ frame: 0, side: '左', scale: 'overview' }));
  assert.equal(overview.panels[0].clipped, false);
  approx(longEdge(overview).y1, -3); approx(longEdge(overview).y2, 3);
  const detail = handSections(mesh, bones, index, sectionOptions({ frame: 0, side: '左', scale: 'detail' }));
  assert.equal(detail.panels[0].clipped, true);
  approx(longEdge(detail).y1, -0.8); approx(longEdge(detail).y2, 0.8);
});

test('handSections / 退化线段跳过、part 阈值 ±0.5', () => {
  const { bones, index } = palm();
  // 长度 1e-7 的边（< eps）跳过，其余两条边界照常画出。
  const tiny = handSections({
    positions: Float32Array.from([1, 0, 0, 1 + 1e-7, 0, 0, 1, 0, 1]),
    indices: Uint32Array.from([0, 1, 2]),
    ranges: [{ start: 0, end: 3 }],
    hand: Float32Array.from([1, 1, 1]),
  }, bones, index, sectionOptions({ frame: 0, side: '左' }));
  assert.equal(tiny.panels[0].lines.length, 2);
  // B 在正侧，A/C 在负侧。交点是 AB、BC 中点，交线权重为 (A+2B+C)/4。
  const half = handSections({
    positions: Float32Array.from([0, -1, 0, 0, 1, 0, 0, -1, 2]),
    indices: Uint32Array.from([0, 1, 2]),
    ranges: [{ start: 0, end: 3 }],
    hand: Float32Array.from([1, 0, 1]),
  }, bones, index, sectionOptions({ frame: 0, side: '左' }));
  assert.equal(half.panels[0].lines.length, 1);
  assert.equal(half.panels[0].lines[0].part, 'other');
  const above = handSections({
    positions: Float32Array.from([0, -1, 0, 0, 1, 0, 0, -1, 2]),
    indices: Uint32Array.from([0, 1, 2]),
    ranges: [{ start: 0, end: 3 }],
    hand: Float32Array.from([1, 0.5, 1]),
  }, bones, index, sectionOptions({ frame: 0, side: '左' }));
  assert.equal(above.panels[0].lines[0].part, '左');
});

test('handSections / 掌轴不可靠、退化方向、索引越界、无轮廓', () => {
  const { bones } = palm();
  const mesh = { positions: Float32Array.from([0, 0, 0]), indices: Uint32Array.from([0, 0, 0]), ranges: [{ start: 0, end: 3 }], hand: Float32Array.from([1]) };
  const base = sectionOptions({ frame: 0, side: '左' });
  const missing = (name: string) => name === '左中指１' ? -1 : ['左手首', '左人指１', '左小指１'].indexOf(name);
  assert.throws(() => handSections(mesh, bones, missing, base), /手掌轴不可靠/);
  // 中指根与腕相距 1e-8：掌向仍可由指根差确定，但 forward 退化。
  const degenerate = Float32Array.from([0, 0, 0, 1e-8, 0, 0, 0, 0, 50, 0, 0, -50]);
  const degIndex = (name: string) => ['左手首', '左中指１', '左人指１', '左小指１'].indexOf(name);
  assert.throws(() => handSections(mesh, degenerate, degIndex, base), /关节方向不明确/);
  const wide = palm();
  assert.throws(() => handSections({
    positions: Float32Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0]),
    indices: Uint32Array.from([0, 1, 5]),
    ranges: [{ start: 0, end: 3 }],
    hand: Float32Array.from([1, 1, 1]),
  }, wide.bones, wide.index, base), /剖面三角形索引越界/);
  // 两视角深度都 >0 → 无交线。
  assert.throws(() => handSections({
    positions: Float32Array.from([2, 1, 0, 3, 1, 0, 4, 1, 0]),
    indices: Uint32Array.from([0, 1, 2]),
    ranges: [{ start: 0, end: 3 }],
    hand: Float32Array.from([1, 1, 1]),
  }, wide.bones, wide.index, base), /没有轮廓/);
});