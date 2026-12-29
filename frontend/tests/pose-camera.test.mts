/**
 * 多角度截图姿态计算（pose-camera.ts）回归测试。
 *
 * 钉住四条不变式：
 *   1. rotateAroundTarget 只改 yaw（rotation.y），target/distance/fov 不变 —— 取景不跑偏；
 *   2. 不 mutation 基姿态：同一基姿态可反复派生（quad 四格、连续调用）；
 *   3. quadPoses 恰好覆盖 0°/90°/180°/270°，带标签；
 *   4. withCameraPose 成功与抛错都还原覆盖前的相机（null = 释放，orbit/VMD 接管）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  anglePose,
  focusPose,
  isCaptureAngle,
  quadPoses,
  rotateAroundTarget,
  withCameraPose,
  QUAD_LABELS,
  QUAD_OFFSETS,
  TOP_PITCH,
  type CameraPoseLike,
} from "../src/ai/pose-camera.ts";

const RAD = Math.PI / 180;

function basePose(): CameraPoseLike {
  return { target: { x: 0, y: 8, z: 0 }, rotation: { x: 0.1, y: 0.2, z: 0 }, distance: -30, fov: Math.PI / 4 };
}

test("rotateAroundTarget：只加 yaw，取景通道不变", () => {
  const base = basePose();
  const turned = rotateAroundTarget(base, 45);
  assert.equal(turned.rotation.y, base.rotation.y + 45 * RAD);
  assert.equal(turned.rotation.x, base.rotation.x);
  assert.equal(turned.rotation.z, base.rotation.z);
  assert.deepEqual(turned.target, base.target);
  assert.equal(turned.distance, base.distance);
  assert.equal(turned.fov, base.fov);
});

test("rotateAroundTarget：不改基姿态（可复用派生）", () => {
  const base = basePose();
  const a = rotateAroundTarget(base, 45);
  const b = rotateAroundTarget(base, 90);
  assert.equal(base.rotation.y, 0.2);
  assert.equal(a.rotation.y, 0.2 + 45 * RAD);
  assert.equal(b.rotation.y, 0.2 + 90 * RAD);
  assert.notEqual(a.target, base.target);
});

test("quadPoses：四格覆盖 0/90/180/270，标签一一对应", () => {
  const base = basePose();
  const cells = quadPoses(base);
  assert.equal(cells.length, 4);
  cells.forEach((cell, i) => {
    assert.equal(cell.label, QUAD_LABELS[i]);
    assert.equal(cell.pose.rotation.y, base.rotation.y + QUAD_OFFSETS[i] * RAD);
    assert.equal(cell.pose.distance, base.distance);
  });
});

test("anglePose：current 不覆盖，angle45 转 45°", () => {
  const base = basePose();
  assert.equal(anglePose(base, "current"), null);
  const p45 = anglePose(base, "angle45");
  assert.ok(p45);
  assert.equal(p45!.rotation.y, base.rotation.y + 45 * RAD);
});

test("anglePose：front 正视、side +90°、top 顶视，三个固定视角互不相同", () => {
  const base = basePose();
  assert.equal(anglePose(base, "front"), null); // front = 当前正视，不覆盖
  const side = anglePose(base, "side")!;
  assert.equal(side.rotation.y, base.rotation.y + 90 * RAD);
  assert.equal(side.rotation.x, base.rotation.x);
  const top = anglePose(base, "top")!;
  assert.equal(top.rotation.x, TOP_PITCH); // 自顶向下：rotation.x = -π/2
  assert.equal(top.rotation.y, base.rotation.y);
  assert.equal(top.distance, base.distance);
  assert.notDeepEqual(side.rotation, top.rotation); // side 与 top 参数不同
  assert.notDeepEqual(side.rotation, base.rotation); // side 与正视不同
});

test("focusPose：target 对准骨点，distance 按骨架尺度缩短且保留符号", () => {
  const base = basePose(); // distance = -30（负号 = 相机在目标后方）
  const focus = { x: 1, y: 9, z: -2 };
  const p = focusPose(base, focus, 4); // 4 × 1.5 = 6 < 30 → 缩到 6
  assert.deepEqual(p.target, focus);
  assert.equal(p.distance, -6); // 保留负号，绝对值缩短
  assert.deepEqual(p.rotation, base.rotation);
  assert.equal(p.fov, base.fov);
  // 原距离已小于骨架尺度 → 保持原距离，永不拉远；正号距离保留正号。
  assert.equal(focusPose({ ...base, distance: -2 }, focus, 4).distance, -2);
  assert.equal(focusPose({ ...base, distance: 30 }, focus, 4).distance, 6);
});

test("quad 四格：同一 focus 近景相机，四个实际相机参数互不相同", () => {
  const close = focusPose(basePose(), { x: 1, y: 9, z: -2 }, 4);
  const cells = quadPoses(close);
  assert.equal(cells.length, 4);
  for (const cell of cells) {
    assert.deepEqual(cell.pose.target, close.target); // 四格共用同一 focus 骨点
    assert.equal(cell.pose.distance, close.distance);
    assert.equal(cell.pose.fov, close.fov);
  }
  const yaws = cells.map((c) => c.pose.rotation.y);
  assert.equal(new Set(yaws).size, 4); // 0°/90°/180°/270° 实际参数互不相同
});

test("isCaptureAngle：六个角度全部认，其余拒绝", () => {
  for (const a of ["current", "angle45", "quad", "front", "side", "top"]) {
    assert.ok(isCaptureAngle(a));
  }
  assert.ok(!isCaptureAngle("diagonal"));
  assert.ok(!isCaptureAngle(undefined));
  assert.ok(!isCaptureAngle(45));
});

test("withCameraPose：成功也还原覆盖前的相机", () => {
  const calls: (CameraPoseLike | null)[] = [];
  const driver = {
    getCameraPoseOverride: () => null,
    setCameraPose: (p: CameraPoseLike | null) => { calls.push(p); },
  };
  const out = withCameraPose(driver, basePose(), () => "ok");
  assert.equal(out, "ok");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.rotation.y, basePose().rotation.y); // 覆盖生效
  assert.equal(calls[1], null); // 还原为 null：释放，orbit/VMD 接管
});

test("withCameraPose：抛错也还原，且错误向外传播", () => {
  const calls: (CameraPoseLike | null)[] = [];
  const existing = basePose();
  const driver = {
    getCameraPoseOverride: () => existing,
    setCameraPose: (p: CameraPoseLike | null) => { calls.push(p); },
  };
  assert.throws(() => withCameraPose(driver, rotateAroundTarget(existing, 45), () => { throw Error("截图失败"); }), /截图失败/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], existing); // 还原为调用前的覆盖，不留残相机
});

test("withCameraPose：返回值透传", () => {
  const driver = { getCameraPoseOverride: () => null, setCameraPose: () => {} };
  assert.equal(withCameraPose(driver, basePose(), () => 42), 42);
});