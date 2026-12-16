/**
 * P0-07 存储 / 导出回归（T29、T30 与旧档兼容）。
 *
 * 覆盖计划文档 §10.2 的：
 *   T29  末键 90、声明末帧 120：工程正文、引用版 + 历史 blob、导出副本
 *        三条路径都保留原键与 120；导出副本补末键后回读到 120。
 *   T30  `smile_expression_L/R` 截断重名：工程保留两条完整轨道，
 *        导出前报可读冲突，别名映射后分别回读。
 *
 * 另覆盖：
 *   · 素材库 VMD 字节哈希与工程 JSON 正文哈希分别计算。
 *   · 旧 VMD blob 与旧内嵌工程可加载。
 *   · `Clip.provenance` 在内嵌和引用两种格式中均可往返。
 *
 * 后端 blob 区用 fetch 桩模拟（本测试不发真实请求）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { emptyClip, linearInterpolation, type Clip } from "../src/doc/types.ts";
import { addClip, emptyProject } from "../src/doc/project.ts";
import {
  decodeClip,
  decodeProject,
  decodeProjectRefs,
  encodeProject,
  encodeProjectRefs,
  resolveProjectClips,
} from "../src/io/serialize.ts";
import { ensureMany, pushMissing, remember, resetBlobs } from "../src/io/blobs.ts";
import { parseVmd, writeVmd } from "../src/io/vmd.ts";
import { exportVmd, withConfirmedAliases } from "../src/io/export-vmd.ts";
import { exportMotion } from "../src/doc/motion-target.ts";
import { resetLibrarySync, syncLibraryEntries } from "../src/io/library-sync.ts";
import { clipFingerprint } from "../src/lib/clip-hash.ts";
import { appendHistory, loadWorkspace, resetHistoryDelta, saveWorkspace, WorkspaceBodyError } from "../src/io/workspace.ts";

// ---------------------------------------------------------------- fetch 桩：模拟后端 blob 区

const blobStore = new Map<string, Uint8Array>();
const libraryWrites: string[] = [];
let workspaceBody = "null";
let lastPut = "null";
let uploads = 0;
let downloads = 0;

function jsonResponse(obj: unknown, status = 200) {
  const text = JSON.stringify(obj);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  };
}

function bytesResponse(bytes: Uint8Array) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return {
    ok: true,
    status: 200,
    json: async () => JSON.parse(new TextDecoder().decode(buffer)),
    text: async () => new TextDecoder().decode(buffer),
    arrayBuffer: async () => buffer,
  };
}

globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  if (url === "/api/workspace" && (method === "PUT" || method === "GET")) {
    if (method === "PUT") {
      lastPut = init!.body!;
      const incoming = JSON.parse(lastPut);
      const previous = JSON.parse(workspaceBody)?.history ?? [];
      const kept = previous.filter((step: { kind: string; seq: number }) =>
        step.seq < (incoming.replace_from[step.kind] ?? Infinity));
      workspaceBody = JSON.stringify({ ...incoming, history: [...kept, ...incoming.history] });
    }
    return jsonResponse(JSON.parse(workspaceBody));
  }
  if (url.startsWith("/api/library/") && method === "PUT") {
    const body = JSON.parse(init!.body!);
    const bytes = Uint8Array.from(atob(body.data_base64), c => c.charCodeAt(0));
    assert.equal(await sha256Hex(bytes), body.sha256);
    assert.ok(parseVmd(arrayBufferOf(bytes)).clip);
    libraryWrites.push(url);
    return jsonResponse({ sha256: body.sha256 });
  }
  if (url === "/api/library/blob" && method === "POST") {
    uploads++;
    const body = JSON.parse(init!.body!) as { sha256: string; data_base64: string };
    const bytes = Uint8Array.from(atob(body.data_base64), (c) => c.charCodeAt(0));
    assert.equal(await sha256Hex(bytes), body.sha256);
    blobStore.set(body.sha256, bytes);
    return jsonResponse({ ok: true, sha256: body.sha256, existed: false });
  }
  if (url.startsWith("/api/library/blob/") && method === "GET") {
    const key = decodeURIComponent(url.slice("/api/library/blob/".length));
    downloads++;
    if (!/^[a-f0-9]{64}$/.test(key)) return jsonResponse({ detail: "invalid key" }, 400);
    const hit = blobStore.get(key);
    if (!hit) return jsonResponse({ detail: "not found" }, 404);
    return bytesResponse(hit);
  }
  return jsonResponse({ detail: `unexpected ${method} ${url}` }, 404);
}) as unknown as typeof fetch;

// ---------------------------------------------------------------- 样本构造

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", arrayBufferOf(bytes));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** T29 样本：骨骼末键 90，声明保持到 120 */
function clipHoldTo120(): Clip {
  const clip = emptyClip();
  clip.boneTracks["センター"] = [
    {
      boneName: "センター",
      frame: 0,
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      translation: { x: 0, y: 0, z: 0 },
      interpolation: linearInterpolation(),
    },
    {
      boneName: "センター",
      frame: 90,
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      translation: { x: 1, y: 2, z: 3 },
      interpolation: linearInterpolation(),
    },
  ];
  clip.frameCount = 120;
  return clip;
}

/** T30 样本：两条表情名截断到 15 字节后重名（18 字节 ASCII） */
function clipNameCollision(): Clip {
  const clip = emptyClip();
  const L = "smile_expression_L";
  const R = "smile_expression_R";
  clip.morphTracks[L] = [{ morphName: L, frame: 0, weight: 0.8 }];
  clip.morphTracks[R] = [{ morphName: R, frame: 0, weight: 0.5 }];
  clip.frameCount = 30;
  return clip;
}

function freshStore(): void {
  blobStore.clear();
  libraryWrites.length = 0;
  resetLibrarySync();
  resetBlobs();
  resetHistoryDelta();
  workspaceBody = lastPut = "null";
  uploads = downloads = 0;
}

function workspaceFixture() {
  const clip = clipHoldTo120();
  clip.morphTracks = clipNameCollision().morphTracks;
  clip.ikTracks.foot = [{ frame: 5, ikName: "foot", enabled: false }];
  clip.visibility = [{ frame: 12, visible: false }];
  clip.camera = [{
    frame: 4, distance: -42, target: { x: 0, y: 9, z: 2 }, rotation: { x: 0.1, y: 0, z: 0 },
    fov: 45, interpolation: Uint8Array.from({ length: 24 }, (_, i) => i * 5),
  }];
  clip.light = [{ frame: 2, color: { x: 0.8, y: 0.6, z: 1 }, direction: { x: 0, y: 1, z: 0 } }];
  clip.selfShadow = [{ frame: 8, mode: 1, distance: 0.123456789 }];
  clip.provenance = { sourceId: "walk", version: "1", requestId: "req", operations: ["smile"] };
  const { project, clipId } = addClip(emptyProject(), "走路", clip);
  const step = (frameCount: number) => {
    const version = { ...clip, frameCount };
    return {
      clip: version,
      project: { ...project, library: [{ ...project.library[0], clip: version }] },
      label: `保持到 ${frameCount}`,
    };
  };
  return {
    project, activeClipId: clipId, currentFrame: 15, cameraSelected: false,
    selection: { kind: "none" } as const, timelineMode: "keys" as const,
    past: [step(100), step(110)], future: [step(130)],
  };
}

test("工作区清缓存重载分别恢复当前工程与两栈，重复引用只上传下载一次", async () => {
  freshStore();
  const input = workspaceFixture();
  await saveWorkspace(input);
  assert.equal(uploads, 4);
  assert.equal(blobStore.size, 4);
  assert.doesNotMatch(workspaceBody, /boneTracks|smile_expression/);
  for (const [hash, bytes] of blobStore) {
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(hash, await sha256Hex(bytes));
  }
  resetBlobs();
  resetHistoryDelta();
  const restored = await loadWorkspace();
  assert.ok(restored);
  assert.equal(downloads, 4);
  assert.deepEqual(restored.project.library[0].clip, input.project.library[0].clip);
  for (const kind of ["past", "future"] as const) {
    assert.deepEqual(restored[kind].map(s => s.clip), input[kind].map(s => s.clip));
    for (const step of restored[kind]) assert.equal(step.clip, step.project.library[0].clip);
  }
  assert.equal(await appendHistory(restored), null);
  assert.equal(uploads, 4);
  await loadWorkspace();
  assert.equal(downloads, 4);
});

test("连续保存保留未改动的两栈，裁剪后再次引用已回收版本时补传正文", async () => {
  freshStore();
  const input = workspaceFixture();
  await saveWorkspace(input);
  const oldHash = JSON.parse(lastPut).history.find((s: { kind: string }) => s.kind === "future").snapshot.clipHash;
  await saveWorkspace({ ...input, currentFrame: 29 });
  assert.deepEqual(JSON.parse(lastPut).history, []);
  assert.deepEqual(JSON.parse(lastPut).replace_from, {});
  assert.equal(JSON.parse(workspaceBody).history.length, 3);
  assert.equal(uploads, 4);
  await saveWorkspace({ ...input, future: [] });
  assert.deepEqual(JSON.parse(lastPut).replace_from, { past: 2, future: 0 });
  assert.equal(JSON.parse(workspaceBody).history.length, 2);
  // 后端按当前工程和剩余历史的引用并集回收孤立正文。
  blobStore.delete(oldHash);
  await saveWorkspace(input);
  assert.equal(uploads, 5);
  assert.ok(blobStore.has(oldHash));
  resetBlobs();
  const loaded = await loadWorkspace();
  assert.deepEqual(loaded?.past.map(s => s.clip.frameCount), [100, 110]);
  assert.deepEqual(loaded?.future.map(s => s.clip.frameCount), [130]);
});

test("正文上传中断时不提交引用，下一次排队保存补齐正文并恢复两栈", async (t) => {
  freshStore();
  const input = workspaceFixture();
  const fetchStub = globalThis.fetch;
  const commits: number[] = [];
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/library/blob" && init?.method === "POST" && ++attempts === 2) {
      throw new Error("模拟正文上传中断");
    }
    if (url === "/api/workspace" && init?.method === "PUT") {
      commits.push(JSON.parse(String(init.body)).current_frame);
      assert.equal(blobStore.size, 4);
    }
    return fetchStub(url, init);
  });
  const first = saveWorkspace(input);
  const next = saveWorkspace({ ...input, currentFrame: 38 });
  await assert.rejects(first, /模拟正文上传中断/);
  await next;
  assert.deepEqual(commits, [38]);
  assert.equal(attempts, 5);
  assert.equal(uploads, 4);
  resetBlobs();
  resetHistoryDelta();
  const restored = await loadWorkspace();
  assert.equal(restored?.currentFrame, 38);
  assert.deepEqual(restored?.project.library[0].clip, input.project.library[0].clip);
  assert.deepEqual(restored?.past.map(s => s.clip), input.past.map(s => s.clip));
  assert.deepEqual(restored?.future.map(s => s.clip), input.future.map(s => s.clip));
});

test("无 crypto.subtle 时历史复用库正文，独立编辑目标内嵌恢复", async () => {
  freshStore();
  const input = workspaceFixture();
  input.past[0].project.library = [];
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
  try {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
    await saveWorkspace(input);
    assert.equal(uploads, 0);
    const wire = JSON.parse(workspaceBody);
    assert.ok(wire.history[0].snapshot.inlineClip);
    assert.equal(wire.history[1].snapshot.inlineClip, undefined);
    resetBlobs();
    const restored = await loadWorkspace();
    assert.ok(restored);
    assert.deepEqual(restored.project.library[0].clip, input.project.library[0].clip);
    assert.deepEqual(restored.past.map(s => s.clip), input.past.map(s => s.clip));
    assert.equal(restored.future[0].clip, restored.future[0].project.library[0].clip);
    assert.equal(downloads, 0);
  } finally {
    Object.defineProperty(globalThis, "crypto", descriptor);
  }
});

test("正文被替换时拒绝错误版本，修复后允许再次获取", async (t) => {
  freshStore();
  const input = workspaceFixture();
  await saveWorkspace(input);
  const wire = JSON.parse(workspaceBody);
  const hash = wire.history[0].snapshot.clipHash;
  const original = blobStore.get(hash)!;
  blobStore.set(hash, blobStore.get(wire.data.library[0].clipHash)!);
  resetBlobs();
  const warning = t.mock.method(console, "warn", () => {});
  const restored = await loadWorkspace();
  assert.deepEqual(restored?.past.map(s => s.clip.frameCount), [110]);
  assert.equal(warning.mock.callCount(), 1);
  blobStore.set(hash, original);
  assert.deepEqual((await loadWorkspace())?.past.map(s => s.clip.frameCount), [100, 110]);
});

test("当前工程缺失正文时拒绝加载，补回后按原引用恢复", async (t) => {
  freshStore();
  t.mock.method(console, "warn", () => {});
  const input = workspaceFixture();
  await saveWorkspace(input);
  const saved = workspaceBody;
  const hash = JSON.parse(saved).data.library[0].clipHash;
  const bytes = blobStore.get(hash)!;
  blobStore.delete(hash);
  resetBlobs();
  await assert.rejects(loadWorkspace(), WorkspaceBodyError);
  assert.equal(workspaceBody, saved);
  blobStore.set(hash, bytes);
  const restored = await loadWorkspace();
  assert.deepEqual(restored?.project.library[0].clip, input.project.library[0].clip);
});

test("仅历史步的非活动片段缺失时跳过整步，其他快照不受影响", async (t) => {
  freshStore();
  t.mock.method(console, "warn", () => {});
  const input = workspaceFixture();
  const first = input.past[0];
  first.project = addClip(first.project, "第二条", clipNameCollision()).project;
  await saveWorkspace(input);
  const snap = JSON.parse(workspaceBody).history[0].snapshot;
  const other = snap.project.library.find((e: { id: string }) => e.id !== snap.activeClipId);
  blobStore.delete(other.clipHash);
  resetBlobs();
  const restored = await loadWorkspace();
  assert.deepEqual(restored?.past.map(s => s.clip.frameCount), [110]);
  assert.deepEqual(restored?.future.map(s => s.clip.frameCount), [130]);
  assert.deepEqual(restored?.project.library[0].clip, input.project.library[0].clip);
});

// ---------------------------------------------------------------- T29 · 工程正文（内嵌线格式）

test("T29 内嵌工程保存：原始键与声明末帧 120 完整保留", () => {
  const clip = clipHoldTo120();
  const { project } = addClip(emptyProject(), "走路", clip);

  // 模拟「保存 → 刷新 → 恢复」：JSON 线格式往返
  const wire = JSON.parse(JSON.stringify(encodeProject(project)));
  const back = decodeProject(wire).library[0]!;
  assert.equal(back.clip.frameCount, 120, "声明末帧必须保留");
  assert.deepEqual(
    back.clip.boneTracks["センター"]!.map((k) => k.frame),
    [0, 90],
    "原始键一个不多一个不少",
  );
});

// ---------------------------------------------------------------- T29 · 引用版 + 历史 blob 恢复

test("T29 引用版保存 + blob 恢复：末帧与轨道名不丢，历史步不内嵌大对象", async () => {
  freshStore();
  const clip = clipHoldTo120();
  const { project } = addClip(emptyProject(), "走路", clip);
  const hash = await remember(clip);
  assert.equal(hash.length, 64);

  const sent = await pushMissing([{ hash, clip }]);
  assert.equal(sent, 1);
  assert.ok(blobStore.has(hash));
  assert.equal(blobStore.size, 1);

  // 引用版线格式里只有 hash，没有正文（30 步历史不重复内嵌大对象）
  const wire = JSON.stringify(encodeProjectRefs(project, () => hash));
  assert.ok(!wire.includes("boneTracks"), "引用版不得内嵌关键帧正文");

  // 模拟刷新：缓存清空后按 hash 补拉（历史恢复与工程恢复共用 ensureMany）
  resetBlobs();
  const { project: skeleton, pending } = decodeProjectRefs(JSON.parse(wire));
  assert.deepEqual(pending, [{ id: skeleton.library[0]!.id, hash }]);
  const resolved = await ensureMany(pending.map((p) => p.hash));
  const restored = resolveProjectClips(skeleton, resolved).library[0]!;
  assert.equal(restored.clip.frameCount, 120);
  assert.deepEqual(restored.clip.boneTracks["センター"]!.map((k) => k.frame), [0, 90]);
});

test("T29 VMD 字节相同但声明末帧不同的两个历史版本可分别恢复", async () => {
  freshStore();
  const clip = clipHoldTo120();
  const hash = await remember(clip);
  await pushMissing([{ hash, clip }]);

  const other = {...clip, frameCount: 130};
  assert.equal(await clipFingerprint(other), await clipFingerprint(clip));
  const second = await remember(other);
  assert.notEqual(hash, second);
  await pushMissing([{ hash: second, clip: other }]);
  resetBlobs();
  const restored = await ensureMany([hash, second]);
  assert.equal(restored.get(hash)?.frameCount, 120);
  assert.equal(restored.get(second)?.frameCount, 130);
});

// ---------------------------------------------------------------- T29 · 导出副本

test("T29 导出副本补等值末键，回读到 120，原件不被修改", () => {
  const clip = clipHoldTo120();
  const bytes = exportVmd(clip);
  const parsed = parseVmd(arrayBufferOf(bytes));
  assert.equal(parsed.clip.frameCount, 120, "导出副本回读末帧必须是声明值");

  const held = parsed.clip.boneTracks["センター"]!;
  assert.deepEqual(held.map((k) => k.frame), [0, 90, 120], "补的是等值末键");
  assert.equal(held[2]!.translation.z, 3, "末键与第 90 帧等值");

  // 原件：没有多出 120 帧的键，声明末帧原样
  assert.deepEqual(clip.boneTracks["センター"]!.map((k) => k.frame), [0, 90]);
  assert.equal(clip.frameCount, 120);
});

test("T29 历史 blob 恢复后的 clip 再导出，末帧仍是 120", async () => {
  freshStore();
  const clip = clipHoldTo120();
  const hash = await remember(clip);
  await pushMissing([{ hash, clip }]);
  resetBlobs();
  const restored = (await ensureMany([hash])).get(hash)!;
  const parsed = parseVmd(arrayBufferOf(exportVmd(restored)));
  assert.equal(parsed.clip.frameCount, 120);
});

// ---------------------------------------------------------------- T30 · 名称截断冲突

test("T30 工程保存保留两条完整表情轨道（内嵌与 blob 两条路径）", async () => {
  freshStore();
  const clip = clipNameCollision();
  const { project } = addClip(emptyProject(), "微笑", clip);

  // 内嵌线格式：名字原样（JSON 不经过 Shift-JIS 名称格）
  const embedded = decodeProject(JSON.parse(JSON.stringify(encodeProject(project)))).library[0]!;
  assert.deepEqual(Object.keys(embedded.clip.morphTracks).sort(), [
    "smile_expression_L",
    "smile_expression_R",
  ]);

  // 完整 JSON 正文必须保留两条轨道。
  const hash = await remember(clip);
  await pushMissing([{ hash, clip }]);

  // 先证明「只靠 VMD 字节」确实丢一条（预检要拦的就是这个）
  const lossy = parseVmd(writeVmd(clip, { tracks: "all", modelName: "" }));
  assert.equal(Object.keys(lossy.clip.morphTracks).length, 1, "VMD 字节层面重名合并是真实存在的");

  resetBlobs();
  const restored = (await ensureMany([hash])).get(hash)!;
  assert.deepEqual(Object.keys(restored.morphTracks).sort(), [
    "smile_expression_L",
    "smile_expression_R",
  ]);
  assert.equal(restored.morphTracks["smile_expression_L"]![0]!.weight, 0.8);
  assert.equal(restored.morphTracks["smile_expression_R"]![0]!.weight, 0.5);
});

test("T30 导出预检：截断重名 throw 可读提示；显式别名后分别回读", () => {
  const clip = clipNameCollision();

  assert.throws(() => exportVmd(clip), (err: unknown) => {
    const msg = String((err as Error).message);
    assert.match(msg, /smile_expression_L/, "错误必须点名原始轨道");
    assert.match(msg, /截断|别名/, "错误必须说明原因与出路");
    return true;
  });

  const bytes = exportVmd(clip, {
    smile_expression_L: "smile_L",
    smile_expression_R: "smile_R",
  });
  const parsed = parseVmd(arrayBufferOf(bytes));
  assert.deepEqual(Object.keys(parsed.clip.morphTracks).sort(), ["smile_L", "smile_R"]);
  assert.equal(parsed.clip.morphTracks["smile_L"]![0]!.weight, Math.fround(0.8));
  assert.equal(parsed.clip.morphTracks["smile_R"]![0]!.weight, 0.5);

  // 别名只作用于导出副本，原件仍是完整原名
  assert.deepEqual(Object.keys(clip.morphTracks).sort(), [
    "smile_expression_L",
    "smile_expression_R",
  ]);
});

test("导出预检：超长骨名拒绝导出，别名到 15 字节满格后通过", () => {
  const clip = emptyClip();
  clip.boneTracks["ABCDEFGHIJKLMNOP"] = [
    {
      boneName: "ABCDEFGHIJKLMNOP",
      frame: 0,
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      translation: { x: 0, y: 0, z: 0 },
      interpolation: linearInterpolation(),
    },
  ];
  clip.frameCount = 0;

  assert.throws(() => exportVmd(clip), /截断|上限/);
  const bytes = exportVmd(clip, { ABCDEFGHIJKLMNOP: "ABCDEFGHIJKLMNO" });
  const parsed = parseVmd(arrayBufferOf(bytes));
  assert.deepEqual(Object.keys(parsed.clip.boneTracks), ["ABCDEFGHIJKLMNO"]);
});

test("导出预检：别名键匹配不到任何轨道时报错", () => {
  const clip = clipNameCollision();
  assert.throws(() => exportVmd(clip, { 不存在的名: "x" }), /没有匹配到任何/);
});

test("导出预检：别名把两条轨道映射到同一名字时报冲突", () => {
  const clip = emptyClip();
  for (const name of ["leftArm", "rightArm"]) {
    clip.boneTracks[name] = [
      {
        boneName: name,
        frame: 0,
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        translation: { x: 0, y: 0, z: 0 },
        interpolation: linearInterpolation(),
      },
    ];
  }
  clip.frameCount = 0;
  assert.throws(() => exportVmd(clip, { rightArm: "leftArm" }), /冲突|合并/);
});

test("导出预检：Shift-JIS 无法编码的字符被拒绝", () => {
  const clip = emptyClip();
  clip.boneTracks["腕😀"] = [
    {
      boneName: "腕😀",
      frame: 0,
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      translation: { x: 0, y: 0, z: 0 },
      interpolation: linearInterpolation(),
    },
  ];
  clip.frameCount = 0;
  assert.throws(() => exportVmd(clip), /无法编码/);
});

test("T30 手动取消不生成文件，重复别名拒绝写出，确认后仅修改导出副本", () => {
  const clip = clipNameCollision();
  const render = (aliases: Record<string, string>) => exportVmd(clip, aliases);
  assert.equal(withConfirmedAliases(render, (_, n) => n.endsWith("_L") ? "left" : null), null);
  assert.throws(() => withConfirmedAliases(render, () => "same"), /冲突/);
  const bytes = withConfirmedAliases(render, (reason, name) => {
    assert.match(reason, /smile_expression_L.*smile_expression_R/);
    return name.endsWith("_L") ? "left" : "right";
  });
  assert.ok(bytes);
  assert.deepEqual(Object.keys(parseVmd(arrayBufferOf(bytes)).clip.morphTracks).sort(), ["left", "right"]);
  assert.deepEqual(clip, clipNameCollision());
});

test("T30 动作库批量同步仅跳过名称冲突条目，VMD 同步不替代工程正文上传", async () => {
  freshStore();
  const bad = { id: "smile", name: "微笑", clip: clipNameCollision() };
  const good = { id: "walk", name: "走路", clip: clipHoldTo120() };
  await assert.rejects(syncLibraryEntries([bad, good]), /微笑.*冲突/);
  assert.deepEqual(libraryWrites, ["/api/library/walk"]);
  assert.equal(await syncLibraryEntries([good]), 0);
  const hash = await remember(good.clip);
  assert.notEqual(hash, await clipFingerprint(good.clip));
  assert.equal(await pushMissing([{ hash, clip: good.clip }]), 1);
  assert.equal(blobStore.size, 1);
});

test("导出动作忽略未选表情名称冲突，IK 切换沿用显示状态，场景轨保持", () => {
  const input = workspaceFixture();
  const clip = input.project.library[0].clip;
  clip.ikTracks.foot.push({ frame: 20, ikName: "foot", enabled: true });
  const st = { ...input, clip };
  assert.throws(() => exportMotion(st, undefined, "all"), /冲突/);
  const back = parseVmd(exportMotion(st, undefined, "motion").buffer).clip;
  assert.deepEqual(Object.keys(back.morphTracks), []);
  assert.deepEqual(back.ikTracks.foot, clip.ikTracks.foot);
  assert.deepEqual(back.visibility.map(k => [k.frame, k.visible]), [[5,true], [12,false], [20,false]]);
  assert.deepEqual(back.camera[0].interpolation, clip.camera[0].interpolation);
  assert.equal(back.light[0].frame, 2);
  assert.equal(back.selfShadow[0].frame, 8);
  assert.equal(back.frameCount, 120);
});

test("仅导出表情不检查无关骨名，不带出 IK 与场景轨，保留声明末帧", () => {
  const input = workspaceFixture();
  const clip = input.project.library[0].clip;
  clip.boneTracks["骨😀"] = clip.boneTracks["センター"];
  const result = exportMotion({ ...input, clip }, undefined, "morphs", {
    smile_expression_L: "left", smile_expression_R: "right",
  });
  const back = parseVmd(result.buffer).clip;
  assert.deepEqual(Object.keys(back.morphTracks).sort(), ["left", "right"]);
  assert.deepEqual(Object.keys(back.boneTracks), []);
  assert.deepEqual(Object.keys(back.ikTracks), []);
  assert.deepEqual([back.camera, back.light, back.selfShadow, back.visibility], [[], [], [], []]);
  assert.equal(back.frameCount, 120);
});

// ---------------------------------------------------------------- 旧档兼容

test("旧 VMD blob 保留可恢复的关键帧", async () => {
  freshStore();
  const clip = clipHoldTo120();
  const hash = await clipFingerprint(clip);
  // 旧版 PUT /library 按原始 VMD 字节的摘要存储。
  blobStore.set(hash, new Uint8Array(writeVmd(clip, { tracks: "all", modelName: "" })));

  const restored = (await ensureMany([hash])).get(hash);
  assert.ok(restored, "旧 blob 必须仍可恢复");
  assert.deepEqual(restored!.boneTracks["センター"]!.map((k) => k.frame), [0, 90]);
  // 有损是旧档的已知边界：声明末帧只能按末键读回（与旧版行为一致）
  assert.equal(restored!.frameCount, 90);
});

test("旧工程（内嵌 wire、无 provenance）：照常加载，provenance 为 undefined", () => {
  const clip = clipHoldTo120();
  const { project } = addClip(emptyProject(), "走路", clip);
  const wire = JSON.parse(JSON.stringify(encodeProject(project))) as Record<string, unknown>;
  const entry = (wire.library as Record<string, unknown>[])[0]!;
  (entry.clip as Record<string, unknown>).provenance = undefined; // 旧档没有该字段

  const back = decodeProject(wire as never).library[0]!;
  assert.equal(back.clip.provenance, undefined);
  assert.equal(back.clip.frameCount, 120);
});

// ---------------------------------------------------------------- provenance 两套 wire 往返

test("provenance：内嵌线格式往返", () => {
  const clip: Clip = {
    ...clipHoldTo120(),
    provenance: {
      sourceId: "clip-src-1",
      requestId: "edit-042",
      version: "rev-7",
      operations: [{ kind: "offset_effector", effector: "right.wrist", gain: 0.08 }],
    },
  };
  const { project } = addClip(emptyProject(), "走路", clip);
  const back = decodeProject(JSON.parse(JSON.stringify(encodeProject(project)))).library[0]!;
  assert.deepEqual(back.clip.provenance, clip.provenance);
});

test("provenance：引用版线格式（无指纹降级内嵌）往返", () => {
  const clip: Clip = {
    ...clipHoldTo120(),
    provenance: { sourceId: "s", requestId: "r", version: "v", operations: [] },
  };
  const { project } = addClip(emptyProject(), "走路", clip);
  const wire = JSON.parse(JSON.stringify(encodeProjectRefs(project, () => "")));
  const back = decodeProjectRefs(wire).project.library[0]!;
  assert.deepEqual(back.clip.provenance, clip.provenance, "降级内嵌路径必须带 provenance");
});

test("provenance 引用版 JSON blob 历史恢复不丢来源", async () => {
  freshStore();
  const clip: Clip = {
    ...clipHoldTo120(),
    provenance: {
      sourceId: "clip-src-2",
      requestId: "edit-043",
      version: "rev-8",
      operations: [{ kind: "retime", speed: 0.8 }],
    },
  };
  const hash = await remember(clip);
  await pushMissing([{ hash, clip }]);

  resetBlobs();
  const restored = (await ensureMany([hash])).get(hash)!;
  assert.deepEqual(restored.provenance, clip.provenance);
  // decodeClip 单独往返
  const viaDecode = decodeClip(JSON.parse(JSON.stringify(restored)));
  assert.deepEqual(viaDecode.provenance, clip.provenance);
});