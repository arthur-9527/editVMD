/**
 * ToolBridge：AI 工具调用在**浏览器**侧的执行端。
 *
 * 链路
 * ----
 *   后端 MCP 工具 → WS {type:"tool:call", data:{request_id, session_id, tool, args}}
 *     → 本文件按 tool 分派到 studio-store / engine / io
 *     → 执行结果经 WS 回传 {type:"tool:result", data:{request_id, ok, data|error}}
 *
 * 设计要点
 * --------
 * 1. 读写分离：
 *      读工具（get_ / list_ / capture_ 前缀）不改文档；
 *      写工具第一次被调用时 `beginBatch`（整轮合并成一步撤销），
 *      整轮结束由 ToolBridge 在 message:complete / message:cancel 时调 `endBatch`。
 * 2. 生成类工具（generate_ / add_action_to_library）默认**进动作片段库**，
 *    不打断用户当前编辑。
 * 3. 所有错误都包成 {ok:false, error} 回传，后端会转成 is_error 的 tool result。
 */

import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { adaptGenerated, type Adaptation } from '../doc/generated-adaptation.ts';
import { createExpressionTracks, createGeneratedMotion, describeExpressionReference, describeMotionExample } from './motion-creation.ts';
import { HandPreview, type PreviewAction } from './HandPreview.tsx';
import { advancedWrites } from '../doc/pose-tracks.ts';
import { advancedPose } from './advanced-pose.ts';
import { poseReads, poseWrites } from '../doc/pose-refinement.ts';
import { inspectPose, previewPose } from './pose-tools.ts';
import { checkMorphs } from '../doc/motion-morphs.ts';

import { aiChannel } from "./channel.ts";
import type { EngineHostHandle } from "../engine/EngineHost.ts";
import type { Clip, ControlPoint } from "../doc/types.ts";
import { emptyClip } from "../doc/types.ts";
import { analyzePoints, boneStatus, sampleAt, sheetFrames, sourceFrame } from '../doc/motion-checks.ts';
import { captureColor, encodePreview } from './motion-media.ts';
import { isCaptureAngle } from './pose-camera.ts';
import { spatialProposal, type SpatialInput } from '../doc/motion-spatial.ts';
import { scheduleEvents, wristExcursions, type MotionEvent } from '../doc/motion-events.ts';
import type { StudioState } from "../state/studio-store.tsx";
import { useStudioActions, useStudioSnapshotReader } from "../state/studio-store.tsx";
import { usePlaybackFrameRef } from "../state/playback-store.tsx";
import {
  applyJoints,
  generateFromKeyposes,
  generateIdleBreath,
  generateWalkCycle,
  getPosePreset,
  mirrorClipFrames,
  type JointMap,
  type KeyPose,
} from "./pose-ops.ts";
import {
  canvasToBase64,
  drawMotionSheet,
  drawSkeleton,
  mainSkeleton,
  type ViewKind,
} from "./skeleton-image.ts";
import { listVmd, fetchVmdBytes, saveVmd as saveVmdApi, type VmdAsset } from "../io/assets.ts";
import { parseVmd, type VmdTrackSelection } from "../io/vmd.ts";
import { transferFace, type FaceCapture } from "../doc/video-face.ts";
import { exportMotion, targetClip, resolveMotion, stateAt, versionOf, type MotionTarget } from "../doc/motion-target.ts";
import { sampleBoneTrack as readBone, sampleMorphTrack as readMorph } from "../doc/clip-ops.ts";
import { applyMotion, prepareMotion, DraftSession, type MotionDraft } from "../doc/motion-draft.ts";
import { addClip, type LibraryClip } from "../doc/project.ts";
import type { Edit } from "../doc/motion-edit.ts";
import { base64ToBytes } from "../io/api.ts";
import {
  concatClips,
  deleteBoneKeys,
  insertBoneKey,
  makeBoneKeyframe,
  makeMorphKeyframe,
  insertMorphKey,
  moveBoneKeys,
  poseAtFrame,
  setBoneInterp,
  sliceClip,
  sliceClipWithBounds,
  setBoneInterpAll,
  setMorphWeight,
  withFrameCount,
} from "../doc/clip-ops.ts";
import { eulerDegToQuat, quatToEulerDeg } from "../lib/animation.ts";
import { analyzeClipMotion, simplifyClipAdvanced } from "../doc/simplify-rdp.ts";
import { capabilities, checkMotionTool, EDITOR_PREFIX } from './motion-capabilities.ts';
import { syncLibraryEntries } from '../io/library-sync.ts';

// ---------------------------------------------------------------- 类型

interface ToolCall {
  request_id: string;
  tool: string;
  args: Record<string, unknown>;
}

type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };

export interface ToolBridgeDeps {
  importCapture: (id:string,validate:(clip:Clip)=>void) => Promise<string>;
  /** 引擎句柄（骨架数据 / 预览） */
  getEngine: () => EngineHostHandle | null;
}

// ---------------------------------------------------------------- 插值预设表

/**
 * 插值预设（与 UI 的 InterpolationCurveEditor.PRESETS 同一组数值）。
 * 这里自带一份，避免 `ai/` 依赖 `ui/`。
 */
const INTERP_PRESETS: Record<string, ControlPoint[]> = {
  linear: [
    { x: 20, y: 20 },
    { x: 107, y: 107 },
  ],
  easeIn: [
    { x: 60, y: 0 },
    { x: 120, y: 100 },
  ],
  easeOut: [
    { x: 0, y: 0 },
    { x: 60, y: 100 },
  ],
  easeInOut: [
    { x: 40, y: 0 },
    { x: 60, y: 100 },
  ],
  step: [
    { x: 127, y: 0 },
    { x: 127, y: 0 },
  ],
};

// ---------------------------------------------------------------- 分派器

/**
 * 创建「执行一个工具调用」的函数。
 *
 * 连续工具调用可能早于 React 的下一次渲染，执行时直接读取 store。
 */
export function useToolExecutor(deps: ToolBridgeDeps) {
  const actions = useStudioActions();
  const frameRef = usePlaybackFrameRef();

  const readStudio = useStudioSnapshotReader();
  const captureImporter = useRef(deps.importCapture);
  captureImporter.current = deps.importCapture;
  const engineGetterRef = useRef(deps.getEngine);
  engineGetterRef.current = deps.getEngine;

  /** 本轮是否已开批次（写工具首次调用时开） */
  const batchOpenRef = useRef(false);
  const drafts = useRef(new DraftSession());
  const [pending,setPending]=useState<MotionDraft>();
  const saving=useRef(false);
  async function onAction(d:MotionDraft,action:PreviewAction) {
    const session=drafts.current;
    if(saving.current||capture.current||session.pending!==d) throw Error('候选已变化或正在保存');
    const st={...readStudio(),rig:engineGetterRef.current()?.getSkeleton()};
    const {requestId,draft}=d.receipt;
    if(action==='apply') {
      const {project,target}=applyMotion(st,d,'精修');
      const entry=project.library.find(c=>c.id===target.id);
      if(!entry||d.receipt.noop) throw Error('没有可保存的变化');
      saving.current=true;
      try {
        await syncLibraryEntries([entry]);
        const latest=readStudio().project;
        actions.commitProject({...latest,library:[...latest.library,entry]},{label:'姿势精修'});
        session.pending=undefined;
      } finally {saving.current=false;}
    } else {
      session.run(st,requestId,draft.version,action,()=>{},d.operations.length-1);
    }
    setPending(session.pending);
  }
  const [capturing, setCapturing] = useState(false);
  const lastMotion = useRef<MotionTarget | null>(null);
  const capture = useRef<AbortController | null>(null);
  useEffect(()=>{
    const cancel=()=>capture.current?.abort();
    aiChannel.on('message:cancel',cancel);
    return ()=>{cancel();aiChannel.off('message:cancel',cancel);};
  },[]);

  const beginBatchIfNeeded = useCallback(() => {
    if (batchOpenRef.current) return;
    batchOpenRef.current = true;
    actions.beginBatch("AI 编辑", "ai");
  }, [actions]);

  const exec = useCallback(
    async (call: ToolCall): Promise<ToolResult> => {
      const st = readStudio();
      const engine = engineGetterRef.current();

      const tool = call.tool;
      const a = call.args ?? {};
      const currentFrame = () => Math.round(frameRef.current);
      const creationRig = () => {
        const runtime = engine?.getEngine();
        if (!runtime || !engine?.getModelName()) throw Error('请先加载角色');
        return {bones:engine.getSkeleton(), ikEnabled:runtime.getIKEnabled(),
          mapping:engine.getBoneMap()?.mapping, realNames:engine.getRealBoneNames()};
      };

      const saveEntry = async (entry:LibraryClip, label:string) => {
        await syncLibraryEntries([entry]);
        // 等待 PUT 时用户可能已修改编排。只追加本次产物，不回写旧工程。
        const latest = readStudio().project;
        actions.commitProject({...latest, library:[...latest.library,entry]}, {label});
        const target:MotionTarget = {kind:'clip',id:entry.id,version:versionOf(entry.clip)};
        return ok({target,name:entry.name,frames:entry.clip.frameCount,saved:true});
      };
      const addGenerated = async (name:string, clip:Clip, requestId=call.request_id) => {
        const project=readStudio().project;
        const existing=project.library.find(item=>item.clip.provenance?.requestId===requestId);
        if(existing) {
          const target:MotionTarget={kind:'clip',id:existing.id,version:versionOf(existing.clip)};
          return ok({target,name:existing.name,frames:existing.clip.frameCount,saved:true,replayed:true});
        }
        const base = name.trim().replace(/\.vmd$/i,'') || 'AI 动作';
        const names = new Set(project.library.map(item=>item.name.replace(/\.vmd$/i,'')));
        name = base;
        for (let i=1; names.has(name); i++) name=`${String(i).padStart(2,'0')}_生成_${base}`;
        const {project:next,clipId}=addClip(project,name,{
          ...clip,
          provenance:{sourceId:requestId,version:'generated',requestId,operations:[],series:{rootId:requestId,name,number:0}},
        });
        return saveEntry(next.library.find(item=>item.id===clipId)!, 'AI 动作生成');
      };

      /** 提交到文档 + 立即刷新视口 */
      const commitClip = (next: Clip, label: string): Record<string, unknown> => {
        if(st.activeClipId) {
          resolveMotion(st,{kind:'clip',id:st.activeClipId},true);
          if(st.project.tracks.flatMap(t=>t.placements).filter(p=>p.clipId===st.activeClipId).length>1) throw Error('源片段有多个引用，请指定编排块并使用候选编辑');
        }
        actions.commit(next, { label });
        engine?.syncClip(next, currentFrame());
        return { ok: true, frames: next.frameCount };
      };

      try {
        checkMotionTool(tool, a, WRITE_TOOLS.has(tool));
        if (tool === 'save_vmd_to_storage' && !(a.target as MotionTarget)?.version) {
          throw Error('请先检查目标，使用 inspect_motion 返回的版本导出');
        }
        // ============================================================ 只读：状态
        switch (tool) {
          case 'import_capture': {
            let adaptationReport;
            const id = await captureImporter.current(String(a.reference),clip=>{
              try {
                const result=adaptGenerated(clip,a.adaptation as Adaptation,readStudio().model,engineGetterRef.current()?.getSkeleton()??[]);
                if(result.issue) throw Error(result.issue);
                adaptationReport=result.report;
              } catch(e) {
                const reason=e instanceof Error?e.message:'模型校验失败';
                throw Error(`${reason}，未入库`);
              }
            });
            const entry = readStudio().project.library.find(c => c.id === id && c.sourceVideoId === a.reference);
            if (!entry) throw Error('视频关联动作已失效');
            await syncLibraryEntries([entry]);
            const {receipt:target} = resolveMotion(readStudio(), {kind:'clip', id, version:versionOf(entry.clip)});
            return ok({target, name:entry.name, frames:entry.clip.frameCount, saved:true,adaptationReport});
          }
          case 'transfer_video_face': {
            const source = resolveMotion(st, a.target as MotionTarget, true);
            const face = transferFace(targetClip(source), a as unknown as FaceCapture,
              engine?.getModelName() ? engine.getMorphNames() : null);
            const result = await addGenerated(`${source.name.replace(/\.vmd$/i, '')}_视频表情`, face.clip);
            return result.ok ? ok({...result.data as object, updated:face.updated}) : result;
          }
          case "inspect_motion": {
            const r = drafts.current.read(st, a.target as MotionTarget);
            const frames = a.frames ?? [];
            if (!Array.isArray(frames) || frames.length > 24) throw Error("最多读取 24 帧");
            const c = r.clip;
            const {morphCheck, dropped: unsupportedMorphs} = checkMorphs(c, engine?.getModelName() ? engine.getMorphNames() : null);
            const samples = frames.map(frame => {
              const f = frame - r.offset;
              if (!Number.isSafeInteger(frame) || f < r.from || f >= r.to) throw Error("采样帧越界");
              return {
                frame, sourceFrame: f,
                bones: Object.fromEntries(Object.entries(c.boneTracks).map(([n,t]) => {
                  const k = readBone(t,f);
                  return [n,k ? {rotation:k.rotation,translation:k.translation} : null];
                })),
                morphs: Object.fromEntries(Object.entries(c.morphTracks).map(([n,t]) => [n,readMorph(t,f)])),
                ik: Object.fromEntries(Object.entries(c.ikTracks).map(([n,t]) => [n,stateAt(t,f)?.enabled ?? null])),
                visible: stateAt(c.visibility,f)?.visible ?? null,
              };
            });
            const current=drafts.current.pending;
            const same=current?.base===st.project&&JSON.stringify(current.receipt.target)===JSON.stringify(r.receipt);
            return ok({target:r.receipt,name:r.name,space:"document-local",samples,morphCheck,unsupportedMorphs,
              ...(same?{pendingVersion:current.receipt.draft.version,pendingSteps:current.edited.provenance?.operations}:{}),
              bones:Object.keys(c.boneTracks),morphs:Object.keys(c.morphTracks),ik:Object.keys(c.ikTracks),source:c.provenance,
              videoSource:c.videoSource ?? (r.entry?.sourceVideoId ? {kind:'capture',id:r.entry.sourceVideoId} : null)});
          }
          case 'schedule_motion': {
            const r = resolveMotion(st, a.target as MotionTarget, true);
            return ok({target: r.receipt, ...scheduleEvents(a.events as MotionEvent[], r.receipt.from, r.receipt.to)});
          }
          case 'adjust_joint_pose':
          case 'move_effector':
          case 'orient_palm':
          case 'set_initial_pose':
          case 'set_hand_shape':
          case 'set_upper_body_pose':
          case 'set_toe_pose':
          case 'retime_body_part':
          case 'refine_hands': {
            if(!engine?.getModelName()) throw Error('请先加载角色');
            if(saving.current||capture.current) throw Error('正在保存或采样，请稍后再试');
            // full 模式由分发器统一标记，不接受模型传入的值。
            if(tool==='set_toe_pose') a.toeRange='full';
            const result=previewPose(tool,a,st,drafts.current,engine,call.request_id);
            setPending(drafts.current.pending);
            return ok(result);
          }
          case "preview_motion": {
            if(drafts.current.pending) throw Error('请先确认或丢弃当前姿势试改');
            const ops = a.operations as Edit[];
            if(!Array.isArray(ops)||ops.some(op=>!op||typeof op!=='object'||'patch' in op||'sourceReceipt' in op||
              poseWrites.has(op.op)||poseReads.has(op.op)||['thumbs_up','finger_pose','lift_wrist'].includes(op.op))) {
              throw Error('请使用专用姿势工具');
            }
            const known = engine?.getMorphNames() ?? [];
            const real=engine?.getRealBoneNames()??[];
            for (const op of ops) for (const n of op.bones ?? []) {
              const status=boneStatus(n,real,engine?.getBoneMap()?.mapping);
              if (['conflict','folded','missing'].includes(status.mapping)) throw Error(`请检查骨骼映射 ${n} → ${status.model} (${status.mapping})`);
            }
            for (const op of ops) for (const n of op.morphs ?? []) {
              if (engine?.getModelName() && !known.includes(n)) throw Error(`当前模型缺少表情 ${n}`);
            }
            const requestId=str(a.requestId,call.request_id);
            const previous=st.project.library.find(item=>item.clip.provenance?.requestId===requestId);
            if(previous) return ok({name:previous.name,target:{kind:'clip',id:previous.id,version:versionOf(previous.clip)},frames:previous.clip.frameCount,saved:true,replayed:true});
            const target=a.target as MotionTarget | undefined;
            if(!target?.version) throw Error('请先用 @ 选择要修改的动作');
            const draft=prepareMotion(st,target,ops,requestId);
            if(draft.receipt.noop) return ok({noop:true,saved:false});
            const operationName=str(a.operationName,ops[0]?.op === 'reduce' ? '精简' : ops[0]?.op === 'repair' ? '修复' : '调整');
            const {project,target:created}=applyMotion(st,draft,operationName);
            const entry=project.library.find(item=>item.id===created.id);
            if (!entry) throw Error('新动作未进入动作库');
            return await saveEntry(entry,'AI 动作调整');
          }
          case "get_editor_state":
            return ok({
              protocol: EDITOR_PREFIX, capabilities,
              lastMotion:lastMotion.current,
              模型: st.model?.fileName ?? "未载入",
              模型名: st.model?.name ?? "",
              片段: st.clipName,
              总帧数: st.clip.frameCount,
              当前帧: currentFrame(),
              选中:
                st.selection.kind === "bone"
                  ? `骨骼 ${st.selection.name}`
                  : st.selection.kind === "morph"
                    ? `表情 ${st.selection.name}`
                    : st.cameraSelected
                      ? "相机轨"
                      : "无",
              上一步: st.lastLabel ?? "",
            });

          case "get_model_info":
            return ok({
              名称: st.model?.name ?? "",
              文件名: st.model?.fileName ?? "",
              骨骼数: engine?.getBoneNames().length ?? st.model?.boneCount ?? 0,
              表情数: engine?.getMorphNames().length ?? st.model?.morphCount ?? 0,
              材质数: engine?.getMaterialNames().length ?? 0,
              资源id: st.model?.assetId ?? null,
              已加载: !!st.model,
              骨骼映射: engine?.getBoneMap()?.source ?? "none",
            });

          case "list_bones": {
            const skeleton = engine?.getSkeleton() ?? [];
            const boneMap = engine?.getBoneMap()?.mapping;
            const real = engine?.getRealBoneNames() ?? [];
            return ok(
              skeleton.map((b) => ({
                jp: b.name, // ★ 标准骨名（写动作时用它）
                ...boneStatus(b.name,real,boneMap),
                parentIndex: b.parentIndex,
                parent: b.parentIndex >= 0 ? skeleton[b.parentIndex]?.name ?? "" : "",
                children: b.children.map((i) => skeleton[i]?.name ?? ""),
              })),
            );
          }

          case "list_morphs":
            return ok(engine?.getMorphNames() ?? []);

          case "get_pose_at_frame": {
            if (!engine) return { ok: false, error: "模型未加载" };
            const frame = a.frame as number;
            const r=drafts.current.read(st,a.target as MotionTarget);
            const snap=sampleAt(r,frame,engine.sampleFrame);
            const bones=engine.getSkeleton();
            const out: Record<string, { x: number; y: number; z: number }> = {};
            for (let i = 0; i < bones.length; i++) {
              out[bones[i]!.name] = {
                x: round3(snap.positions[i * 3] ?? 0),
                y: round3(snap.positions[i * 3 + 1] ?? 0),
                z: round3(snap.positions[i * 3 + 2] ?? 0),
              };
            }
            return ok({ target:r.receipt, requestedFrame:frame, evaluatedFrame:snap.evaluatedFrame, space:'engine-world', bones: out });
          }

          case "get_bone_track": {
            const bone = str(a.bone, "");
            if (!bone) return { ok: false, error: "缺少 bone" };
            const track = st.clip.boneTracks[bone] ?? [];
            return ok(
              track.map((k) => ({
                frame: k.frame,
                rotation: k.rotation,
                eulerDeg: quatToEulerDeg(k.rotation),
                translation: k.translation,
              })),
            );
          }

          case "get_clip_summary":
            return ok({
              名称: st.clipName,
              总帧数: st.clip.frameCount,
              骨骼轨道: Object.keys(st.clip.boneTracks).map((b) => ({
                bone: b,
                keys: st.clip.boneTracks[b]!.length,
              })),
              表情轨道: Object.keys(st.clip.morphTracks).map((m) => ({
                morph: m,
                keys: st.clip.morphTracks[m]!.length,
              })),
              相机帧数: st.clip.camera.length,
            });

          case "list_library_clips":
            return ok(
              st.project.library.map((c) => ({
                id: c.id,
                name: c.name,
                frames: c.clip.frameCount,
                assetId: c.assetId ?? null,
                videoSource: c.clip.videoSource ?? (c.sourceVideoId ? {kind:'capture',id:c.sourceVideoId} : null),
                已存盘: !!c.assetId && !c.dirty,
              })),
            );

          case "list_arrangement":
            return ok({
              轨道: st.project.tracks.map((t) => ({
                id: t.id,
                name: t.name,
                mute: t.mute,
                solo: t.solo,
                locked: !!t.locked,
                块: t.placements.map((p) => {
                  const lib = st.project.library.find((c) => c.id === p.clipId);
                  const outExcl = p.out ?? Math.max(1, (lib?.clip.frameCount ?? 0) + 1);
                  return {
                    placementId: p.id,
                    clipId: p.clipId,
                    clipName: lib?.name ?? "（缺失片段）",
                    区间: { start: p.start, end: p.start + Math.max(1, outExcl - p.in) },
                    in: p.in,
                    out: p.out,
                    weight: p.weight ?? 1,
                    fadeIn: p.fadeIn ?? 0,
                    fadeOut: p.fadeOut ?? 0,
                  };
                }),
              })),
              相机帧数: st.project.camera.length,
            });

          case "list_storage_vmd": {
            const list = await listVmd();

            return ok(
              list.map((v: VmdAsset) => ({
                id: v.id,
                name: v.name,
                frames: v.frame_count,
                origin: v.origin,
              })),
            );
          }

          // ============================================================ 看图
          case 'cancel_capture': {
            const running=!!capture.current;
            capture.current?.abort();
            return ok({running});
          }
          case 'follow_body_point':
          case 'contact_hands':
          case 'stabilize_contact':
          case 'repair_motion_artifacts':
          case 'transfer_body_part':
          case 'find_motion_artifacts':
          case 'find_support_intervals':
          case 'describe_rig':
          case 'analyze_pose':
          case 'measure_hands':
          case 'find_motion_events':
          case 'compare_motion':
          case 'spatial_proposal':
          case 'wrist_events':
          case 'motion_report':
          case 'capture_preview':
          case 'capture_pose_image':
          case 'capture_hand_section':
          case 'capture_motion_sheet': {
            if (!engine) throw Error('模型未加载');
            if (capture.current) throw Error('正在采样，请等待或取消');
            if (!a.target) throw Error('请选择采样目标');
            const r=drafts.current.read(st,a.target as MotionTarget);
            const controller=new AbortController();
            const check=()=>{
              controller.signal.throwIfAborted();
              const current = readStudio();
              if (current.project !== st.project || current.model !== st.model || engineGetterRef.current() !== engine) throw Error('工程或模型已变动');
              drafts.current.read(st,r.receipt);
            };
            const bones=engine.getSkeleton();
            const snapshot=(frame:number)=>{
              check();
              const {positions}=sampleAt(r,frame,engine.sampleFrame);
              return mainSkeleton({bones,positions});
            };
            const target=r.receipt;
            const view=viewOf(a.view);
            const from=a.from as number,to=a.to as number;
            const overlay=str(a.overlay,'none');
            capture.current=controller;
            setCapturing(true);
            try {
              if(advancedWrites.some(name=>name===tool)||tool==='find_motion_artifacts'||tool==='find_support_intervals') {
                if(!engine.getModelName()||saving.current) throw Error('请先加载角色并等待保存结束');
                const result=await advancedPose(tool,a,st,drafts.current,engine,call.request_id,check);
                setPending(drafts.current.pending);
                return ok(result);
              }
              if (poseReads.has(tool) || tool==='capture_hand_section') {
                if(!engine.getModelName()) throw Error('请先加载角色');
                return ok(await inspectPose(tool,a,st,drafts.current,engine,check));
              }
              if (tool === 'spatial_proposal' || tool === 'wrist_events') {
                if (a.side !== '左' && a.side !== '右') throw Error('请指定角色侧别');
                const names = engine.getBoneNames();
                const real = engine.getRealBoneNames();
                const needed = tool === 'spatial_proposal' && a.kind === 'support'
                  ? ['足ＩＫ','足首'] : tool === 'wrist_events' ? ['腕','手首'] : ['腕','ひじ','手首'];
                for (const part of needed) {
                  const name = a.side + part;
                  const status = boneStatus(name, real, engine.getBoneMap()?.mapping);
                  if (!['identity','mapped'].includes(status.mapping) || names.indexOf(name) < 0 || names.indexOf(name) !== names.lastIndexOf(name)) throw Error(`请检查映射 ${name}`);
                }
                if (tool === 'spatial_proposal') {
                  if (target.kind === 'draft' || target.kind === 'composition') throw Error('请选择片段或编排块');
                  resolveMotion(st, target, true);
                  if (a.kind === 'support' && a.confirmed !== true) throw Error('需用户确认支撑期并排除滑步、跳跃和转身');
                  const proposal = await spatialProposal(r, a as unknown as SpatialInput, names, engine.sampleFrame, check);
                  check();
                  return ok({target, ...proposal, requiresConfirmation:true});
                }
                sourceFrame(r, from); sourceFrame(r, to);
                const axis = ['x','y','z'].indexOf(String(a.axis));
                if (axis < 0 || to < from || to-from > 300) throw Error('需要 x/y/z 和最多 301 个连续帧');
                const wrist = names.indexOf(a.side+'手首')*3+axis;
                const arm = names.indexOf(a.side+'腕')*3+axis;
                const readings = [];
                for (let frame=from; frame<=to; frame++) {
                  if ((frame-from)%4 === 0) await new Promise(resolve=>setTimeout(resolve,0));
                  check();
                  const p = sampleAt(r, frame, engine.sampleFrame).positions;
                  readings.push({frame, relative:p[wrist]-p[arm]});
                }
                return ok({target, from, to, side:a.side, axis:a.axis, ...wristExcursions(readings,from,to,a.threshold as number)});
              }
              if(tool==='capture_preview') {
                sourceFrame(r,from);sourceFrame(r,to-1);
                const fps=a.fps as number;
                const {blob,frames}=await encodePreview(from,to,fps,f=>{
                  check();return captureColor(engine,r,f,overlay);
                },controller.signal);
                check();
                return ok({target,frames,fps,bytes:blob.size,internalMedia:true});
              }
              if(tool==='motion_report') {
                sourceFrame(r,from);sourceFrame(r,to);
                if (to<from||to-from>300) throw Error('每次最多分析 301 帧');
                const index=bones.findIndex(b=>b.name===a.bone);
                if(index<0) throw Error('骨骼不存在');
                const points=[];
                for(let f=from;f<=to;f++) {
                  if ((f-from)%4===0) await new Promise(resolve=>setTimeout(resolve,0));
                  check();
                  const p=sampleAt(r,f,engine.sampleFrame).positions;
                  points.push({x:p[index*3],y:p[index*3+1],z:p[index*3+2]});
                }
                return ok({target,from,to,bone:a.bone,space:'engine-world',...analyzePoints(points,from,a.threshold as number,a.ground as number),points});
              }
              if(tool==='capture_pose_image') {
                const frame=a.frame as number;
                sourceFrame(r,frame);
                // angle（新）优先于旧 view：六个角度全部走色彩视口（后端 _POSE_ANGLE_VIEWS
                // 全映射 color，front/side/top 由 anglePose 实现固定视角）；旧 view=front/side/top
                // 仍走骨架投影，行为不变。
                const angle=isCaptureAngle(a.angle)?a.angle:undefined;
                let canvas, fallback;
                if(a.view==='color') {
                  try {canvas=captureColor(engine,r,frame,overlay,str(a.focus,''),angle);}
                  catch(err) {fallback=String(err);}
                }
                canvas??=drawSkeleton(snapshot(frame),view);
                // 回执写明实际视角与降级：色彩视口失败 → 落到骨架投影（view 已被 viewOf 归一）。
                const viewed=fallback?view:(angle??(a.view==='color'?'current':String(a.view)));
                return ok({image_base64:canvasToBase64(canvas),note:JSON.stringify({target,frame,viewed,view:fallback?view:a.view,fallback,degraded:fallback?'色彩视口不可用，降级为骨架投影':undefined})});
              }
              const page=sheetFrames(from,to,(a.count ?? 6) as number,a.step===0?undefined:a.step as number);
              sourceFrame(r,to);
              const snaps=[];
              for(const f of page.frames) {
                await new Promise(resolve=>setTimeout(resolve,0));
                snaps.push(snapshot(f));
              }
              const canvas=drawMotionSheet(page.frames,snaps,view);
              return ok({image_base64:canvasToBase64(canvas),note:JSON.stringify({target,...page,view})});
            } finally {capture.current=null;setCapturing(false);}
          }
        }

        // ============================================================ 写
        // 走到这里说明要改文档了 → 首次写时开批次（整轮一步撤销）
        if (WRITE_TOOLS.has(tool)) beginBatchIfNeeded();

        switch (tool) {
          case "set_bone_rotation": {
            const bone = str(a.bone, "");
            if (!bone) return { ok: false, error: "缺少 bone" };
            const joints = { [bone]: { x: num(a.x, 0), y: num(a.y, 0), z: num(a.z, 0) } };
            return ok(commitClip(applyJoints(st.clip, joints, Math.round(num(a.frame, 0))), `AI 旋转 ${bone}`));
          }

          case "set_bone_translation": {
            const bone = str(a.bone, "");
            if (!bone) return { ok: false, error: "缺少 bone" };
            const frame = Math.round(num(a.frame, 0));
            const base = poseAtFrame(st.clip, bone, frame);
            const kf = makeBoneKeyframe(bone, frame, {
              rotation: base.rotation,
              translation: { x: num(a.x, 0), y: num(a.y, 0), z: num(a.z, 0) },
            });
            return ok(commitClip(insertBoneKey(st.clip, bone, kf), `AI 位移 ${bone}`));
          }

          case "set_bone_transform": {
            const bone = str(a.bone, "");
            if (!bone) return { ok: false, error: "缺少 bone" };
            const frame = Math.round(num(a.frame, 0));
            const rot = obj(a.rot);
            const trans = obj(a.trans);
            const base = poseAtFrame(st.clip, bone, frame);
            const kf = makeBoneKeyframe(bone, frame, {
              rotation: rot ? eulerDegToQuat(num(rot.x, 0), num(rot.y, 0), num(rot.z, 0)) : base.rotation,
              translation: trans
                ? { x: num(trans.x, 0), y: num(trans.y, 0), z: num(trans.z, 0) }
                : base.translation,
            });
            return ok(commitClip(insertBoneKey(st.clip, bone, kf), `AI 变换 ${bone}`));
          }

          case "insert_bone_key": {
            const bone = str(a.bone, "");
            if (!bone) return { ok: false, error: "缺少 bone" };
            const frame = Math.round(num(a.frame, 0));
            const kf = poseAtFrame(st.clip, bone, frame);
            return ok(commitClip(insertBoneKey(st.clip, bone, kf), `AI 插入 ${bone}`));
          }

          case "delete_bone_key": {
            const bone = str(a.bone, "");
            if (!bone) return { ok: false, error: "缺少 bone" };
            const frame = Math.round(num(a.frame, 0));
            return ok(commitClip(deleteBoneKeys(st.clip, bone, [frame]), `AI 删除 ${bone}`));
          }

          case "move_bone_keys": {
            const bone = str(a.bone, "");
            if (!bone) return { ok: false, error: "缺少 bone" };
            const frames = arr(a.frames).map((x) => Math.round(num(x, 0)));
            const delta = Math.round(num(a.delta, 0));
            return ok(commitClip(moveBoneKeys(st.clip, bone, frames, delta), `AI 移动 ${bone}`));
          }

          case "set_bone_interpolation": {
            const bone = str(a.bone, "");
            if (!bone) return { ok: false, error: "缺少 bone" };
            const frame = Math.round(num(a.frame, 0));
            const channel = str(a.channel, "rotation") as
              | "rotation"
              | "translationX"
              | "translationY"
              | "translationZ";
            const cp = arr(a.cp).map((p) => ({
              x: num((p as Record<string, unknown>).x, 0),
              y: num((p as Record<string, unknown>).y, 0),
            }));
            return ok(commitClip(setBoneInterp(st.clip, bone, frame, channel, cp), `AI 插值 ${bone}`));
          }

          case "apply_interpolation_preset": {
            const bone = str(a.bone, "");
            if (!bone) return { ok: false, error: "缺少 bone" };
            const frame = Math.round(num(a.frame, 0));
            const preset = str(a.preset, "linear");
            const cp = INTERP_PRESETS[preset];
            if (!cp) {
              return {
                ok: false,
                error: `未知插值预设：${preset}（可选 ${Object.keys(INTERP_PRESETS).join("/")}）`,
              };
            }
            return ok(commitClip(setBoneInterpAll(st.clip, bone, frame, cp), `AI 插值预设 ${bone}`));
          }

          case "set_morph_weight": {
            const morph = str(a.morph, "");
            if (!morph) return { ok: false, error: "缺少 morph" };
            const frame = Math.round(num(a.frame, 0));
            const weight = num(a.weight, 0);
            let next = st.clip;
            if (!next.morphTracks[morph]?.some((k) => k.frame === frame)) {
              next = insertMorphKey(next, morph, makeMorphKeyframe(morph, frame, weight));
            } else {
              next = setMorphWeight(next, morph, frame, weight);
            }
            return ok(commitClip(next, `AI 表情 ${morph}`));
          }

          case "set_ik_enabled": {
            const ik = str(a.ik, "");
            if (!ik) return { ok: false, error: "缺少 ik" };
            const frame = Math.round(num(a.frame, 0));
            const enabled = bool(a.enabled, true);
            const next: Clip = {
              ...st.clip,
              ikTracks: {
                ...st.clip.ikTracks,
                [ik]: upsertIk(ik, st.clip.ikTracks[ik] ?? [], frame, enabled),
              },
            };
            return ok(commitClip(withFrameCount(next), `AI IK ${ik}`));
          }

          case "set_visibility": {
            const frame = Math.round(num(a.frame, 0));
            const visible = bool(a.visible, true);
            const next: Clip = {
              ...st.clip,
              visibility: upsertVis(st.clip.visibility, frame, visible),
            };
            return ok(commitClip(withFrameCount(next), "AI 显示标志"));
          }

          case "set_frame_count":
            return ok(commitClip(withFrameCount(st.clip, Math.round(num(a.n, 0))), "AI 设置时长"));

          // ============================================================ 聚合：改当前片段
          case "apply_pose_preset": {
            const preset = str(a.preset, "");
            const joints = getPosePreset(preset);
            if (!joints) {
              return {
                ok: false,
                error: `未知姿势预设：${preset}（可选 stand/tpose/apose/raise_hand/akimbo/bow/sit）`,
              };
            }
            const frame = a.frame != null ? Math.round(num(a.frame, 0)) : currentFrame();
            return ok(commitClip(applyJoints(st.clip, joints, frame), `AI 姿势 ${preset}`));
          }

          case "pose_body": {
            const joints = obj(a.joints) as JointMap | null;
            if (!joints) return { ok: false, error: "缺少 joints" };
            const frame = a.frame != null ? Math.round(num(a.frame, 0)) : currentFrame();
            return ok(commitClip(applyJoints(st.clip, joints, frame), "AI 摆姿势"));
          }

          case "mirror_pose": {
            const bones = arr(a.bones).map((x) => String(x));
            const frames = arr(a.frames).map((x) => Math.round(num(x, 0)));
            const res = mirrorClipFrames(
              st.clip,
              bones.length ? bones : undefined,
              frames.length ? frames : undefined,
            );
            const r = commitClip(res.clip, "AI 镜像");
            return ok({ ...r, mirrored: res.mirrored });
          }

          // ============================================================ 聚合：生成 → 进库
          case "generate_motion": {
            const opts = obj(a.opts) ?? {};
            const name = str(opts.name, "AI 生成动作");
            const hasMotion = 'motion' in a;
            const hasExpression = a.morphTracks != null || a.lastFrame != null;
            if (hasMotion && 'keyposes' in a) throw Error('motion 和 keyposes 只能选择一种');
            if (hasExpression && 'keyposes' in a) throw Error('keyposes 与 morphTracks/lastFrame 不能合并');
            if (hasMotion) {
              const {clip, diagnostics, slimming} = createGeneratedMotion(a.motion, creationRig());
              let merged = clip;
              if (hasExpression) {
                // 混合：共用时间轴，frameCount 覆盖身体与表情两侧
                const known = engine?.getModelName() ? engine.getMorphNames() : null;
                const expression = createExpressionTracks(a.morphTracks, known, a.lastFrame);
                merged = {...clip, morphTracks: expression.morphTracks, frameCount: Math.max(clip.frameCount, expression.frameCount)};
              }
              const result = await addGenerated(name, merged);
              return result.ok ? ok({...result.data as object, diagnostics, slimming}) : result;
            }
            if (hasExpression) {
              // 纯表情：不依赖身体骨架，不走 creationRig
              const known = engine?.getModelName() ? engine.getMorphNames() : null;
              const expression = createExpressionTracks(a.morphTracks, known, a.lastFrame);
              const clip: Clip = {...emptyClip(), morphTracks: expression.morphTracks, frameCount: expression.frameCount};
              return await addGenerated(name, clip);
            }
            const keyposes = arr(a.keyposes) as KeyPose[];
            if (!keyposes.length) return { ok: false, error: "缺少 motion 或 keyposes" };
            const clip = generateFromKeyposes(keyposes, {
              name,
              dense: bool(opts.dense, true),
              easing: (opts.easing as "linear") ?? "linear",
            });
            // ★ 生成类默认进动作片段库，不打断当前编辑
            return await addGenerated(name,clip,str(a.requestId,call.request_id));
          }

          case "generate_walk_cycle": {
            const opts = obj(a.opts) ?? {};
            const name = str(opts.name, "走路循环");
            const clip = generateWalkCycle({
              name,
              period: num(opts.period, 30),
              cycles: num(opts.cycles, 2),
              amplitude: num(opts.amplitude, 1),
            });
            return await addGenerated(name,clip,str(a.requestId,call.request_id));
          }

          case "generate_idle_breath": {
            const opts = obj(a.opts) ?? {};
            const name = str(opts.name, "待机呼吸");
            const clip = generateIdleBreath({
              name,
              period: num(opts.period, 60),
              cycles: num(opts.cycles, 2),
              amplitude: num(opts.amplitude, 1),
            });
            return await addGenerated(name,clip,str(a.requestId,call.request_id));
          }

          // ============================================================ 情绪生成（仅 morph）
          //
          // ★ 表情改由**后端表情小模型**生成（见 backend/app/expressiongen/ 与
          //   工具 generate_emotion / generate_vmd）。前端不再内置配方引擎；
          //   这里只负责把后端产出的 morph-only VMD 解析入库，并按当前模型的
          //   真实 morph 名过滤（缺失的如实回报 dropped）。

          case "add_action_to_library": {
            const name = str(a.name, "AI 动作");
            const clip = normalizeClip(a.clip);
            return await addGenerated(name,clip,str(a.requestId,call.request_id));
          }

          // ============================================================ 精简 / 抖动分析
          //
          // 目标来源（侧边栏 `@` 引用）：
          //   ① `@动作库:xxx`        → clip_id = detail 里的 id          → 整条片段
          //   ② `@编排:轨·xxx[a-b)`  → clip_id = clipId, clip_in/out 取 in/out
          //   未传 clip_id → 当前正在编辑的片段（向后兼容）
          //
          // ★ 就地覆盖：不新建条目、不写盘，`frameCount` 不变
          //   （轨道块位置/长度不动，视觉无缝）；整轮合并成一步撤销。
          // ★ 区间场景用「前段 + 新中段 + 后段」拼接，区间外关键帧**原样保留**。
          case "analyze_clip_motion": {
            const t = resolveTargetClip(st, str(a.clip_id, ""), a.clip_in, a.clip_out);
            if (!t.ok) return { ok: false, error: t.error };
            const dossier = analyzeClipMotion(t.clip);
            return ok({
              ...dossier,
              clipId: t.clipId,
              clipName: t.name,
              是否当前编辑片段: t.isActive,
              分析区间: t.range ? `[${t.range.from},${t.range.to})` : "整条",
            });
          }

          case "simplify_clip": {
            const id = str(a.clip_id, "") || st.activeClipId;
            if (!id) throw Error("需要指定片段");
            resolveMotion(st,{kind:"clip",id},true);
            if (st.project.tracks.flatMap(t=>t.placements).filter(p=>p.clipId===id).length>1) throw Error("源片段被多次引用，请先复制片段");
            const t = resolveTargetClip(st, str(a.clip_id, ""), a.clip_in, a.clip_out);
            if (!t.ok) return { ok: false, error: t.error };

            const smoothSigma = Math.max(0, num(a.smooth_sigma, 0));
            const smoothBones = arr(a.smooth_bones).map((x) => String(x));
            const smoothFrom = a.smooth_from != null ? Math.round(num(a.smooth_from, 0)) : undefined;
            const smoothTo = a.smooth_to != null ? Math.round(num(a.smooth_to, 0)) : undefined;

            // 1) 精简（去抖 + RDP + 逐帧预算校验）
            const simplified = simplifyClipAdvanced(t.clip, {
              rotationDeg: num(a.rotation_deg, 0.5),
              translation: num(a.translation, 0.02),
              maxRotationDeg: num(a.max_rotation_deg, 1.5),
              maxTranslation: num(a.max_translation, 0.05),
              smoothSigma,
              smoothBones: smoothBones.length ? smoothBones : undefined,
              smoothFrom,
              smoothTo,
            });
            const report = simplified.report;

            // 2) 组装「写回目标」的完整 clip
            let writeBack: Clip;
            let rangeNote = "整条";
            if (t.range && t.clipId) {
              // 区间：前段 + 新中段 + 后段（区间外原样保留）
              const from = t.range.from;
              const to = t.range.to;
              const tailLen = Math.max(0, t.orig.frameCount + 1 - to);
              const head = from > 0 ? sliceClip(t.orig, 0, from) : null;
              // ★ 后段直接传 sliceClip 的结果：concatClips **内部会**把它平移到左段之后，
              //   这里绝不能再手动 shiftClipFrames（否则双重平移 → 帧号翻倍）。
              const tail = tailLen > 0 ? sliceClip(t.orig, to, t.orig.frameCount + 1) : null;
              let merged = simplified.clip;
              if (head) merged = concatClips(head, merged, 0);
              if (tail) merged = concatClips(merged, tail, 0);
              merged.frameCount = t.orig.frameCount; // 时长严格不变
              writeBack = merged;
              rangeNote = `[${from},${to})`;
            } else {
              // 整条：只替换骨骼轨，其余（表情/相机/IK/显示）保持原样
              writeBack = { ...t.orig, boneTracks: simplified.clip.boneTracks };
              writeBack.frameCount = t.orig.frameCount;
            }

            // 3) 就地写回
            if (t.clipId) {
              actions.replaceClipById(t.clipId, writeBack, `AI 精简关键帧`);
            } else {
              // 没有库条目（游离文档）：走普通 commit
              actions.commit(writeBack, { label: "AI 精简关键帧" });
            }
            // 目标就是当前编辑片段时同步视口
            if (t.isActive) engine?.syncClip(writeBack, currentFrame());

            return ok({
              clipId: t.clipId,
              名称: t.name,
              是否当前编辑片段: t.isActive,
              处理区间: rangeNote,
              已就地覆盖: true,
              不写盘: true,
              frames: t.orig.frameCount + 1,
              keysBefore: report.keysBefore,
              keysAfter: report.keysAfter,
              compressionPct: report.compressionPct,
              worstBone: report.worstBone,
              worstErrDeg: report.worstErrDeg,
              jitterBefore: report.jitterBefore,
              jitterAfter: report.jitterAfter,
              spikeCountBefore: report.spikeCountBefore,
              spikeCountAfter: report.spikeCountAfter,
              notes: report.notes,
              bones: report.bones.slice(0, 20),
            });
          }

          // ============================================================ 存储 / 导入导出
          case "save_vmd_to_storage": {
            const mode = modeOf(a.mode);
            const { buffer, clip, target, name: original } = exportMotion(st, a.target as MotionTarget, mode, a.aliases as Record<string,string>, st.model?.name);
            const name = str(a.name, original);
            const asset = await saveVmdApi({
              name,
              bytes: buffer,
              frameCount: clip.frameCount,
              boneCount: Object.values(clip.boneTracks).filter(keys => keys.length).length,
              morphCount: Object.values(clip.morphTracks).filter(keys => keys.length).length,
            });
            return ok({ id: asset.id, name: asset.name, target, 已保存到系统存储: true });
          }

          case "import_vmd_from_storage": {
            const assetId = str(a.asset_id, "");
            if (!assetId) return { ok: false, error: "缺少 asset_id" };
            const bytes = await fetchVmdBytes(assetId);
            const raw = bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength,
            ) as ArrayBuffer;
            const parsed = parseVmd(raw);
            const id = actions.importLibraryClip(parsed.modelName || "导入动作", parsed.clip);
            lastMotion.current = {kind:"clip",id,version:versionOf(parsed.clip)};
            return ok({
              target:lastMotion.current,
              clipId: id,
              name: parsed.modelName,
              frames: parsed.clip.frameCount,
              已入库: true,
            });
          }

          case "get_motion_reference":
          case "import_vmd_bytes":
          case "import_emotion_vmd_bytes": {
            const emotionOnly = tool === 'import_emotion_vmd_bytes';
            const name = str(a.name, emotionOnly ? 'AI 表情' : 'AI 动作');
            const b64 = str(a.data_base64, "");
            if (!b64) return { ok: false, error: "缺少 data_base64" };
            const bytes = base64ToBytes(b64);
            const raw = bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength,
            ) as ArrayBuffer;
            const parsed = parseVmd(raw);
            if (tool === 'get_motion_reference') {
              // 后端内部传入 referenceKind='expression'：只读转换 parseVmd 的表情轨，不入库
              if (a.referenceKind === 'expression') {
                return ok(describeExpressionReference(parsed.clip));
              }
              if (!engine || capture.current) throw Error('引擎不可用或正在采样');
              const rig = creationRig();
              const adapted = adaptGenerated(parsed.clip, a.adaptation as Adaptation, st.model, rig.bones);
              // 先保守精简适配后的骨轨再描述参考；时间长度与 IK 检查不变，不改原件
              const slimmed = simplifyClipAdvanced(adapted.clip, {
                rotationDeg: 0.5, translation: 0.02, maxRotationDeg: 1.5, maxTranslation: 0.05, smoothSigma: 0,
              });
              slimmed.clip.frameCount = adapted.clip.frameCount;
              const reference = describeMotionExample(slimmed.clip, rig, engine.sampleFrame);
              if (adapted.issue) reference.warnings.push(adapted.issue);
              return ok(reference);
            }
            const {clip, kept, dropped, morphCheck} = checkMorphs(parsed.clip,
              engine?.getModelName() ? engine.getMorphNames() : null);
            const morphCount = kept.length;
            if (morphCount === 0 && (emotionOnly || !Object.keys(clip.boneTracks).length)) {
              return {
                ok: false,
                error:
                  (dropped.length
                    ? `当前模型没有这些表情：${dropped.join(" / ")}。`
                    : "这份表情 VMD 里没有 morph 轨。") +
                  "请先用 list_morphs 查看模型实际有哪些表情。",
              };
            }
            const videoId = str(a.video_asset_id, '').trim();
            const parentId = str(a.parent_video_id, '').trim();
            const imported: Clip = videoId ? {...clip,videoSource:{kind:'generated',id:videoId,...(parentId ? {parentId} : {})}} : clip;
            let candidate=imported;
            let adaptationReport;
            if(!emotionOnly) {
              try {
                const result=adaptGenerated(imported,a.adaptation as Adaptation,st.model,engine?.getSkeleton()??[]);
                candidate=result.clip;
                adaptationReport=result.report;
                if(result.issue) throw Error(result.issue);
              } catch(e) {
                const reason=e instanceof Error?e.message:'模型适配失败';
                return {ok:false,error:`${reason}，未入库`};
              }
            }
            const saved=await addGenerated(name,candidate,str(a.requestId,call.request_id));
            return saved.ok ? ok({...saved.data as object,...(adaptationReport?{adaptationReport}:{}),bone_tracks:Object.keys(clip.boneTracks).length,morph_tracks:morphCount,kept,dropped,morphCheck}) : saved;
          }

          case "export_vmd":
            return { ok: false, error: "不支持直接导出。请在动作库中存盘，再到「资源管理 → VMD」下载。" };
        }

        return { ok: false, error: `未实现的工具：${tool}` };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `${tool} 执行异常：${msg}` };
      }
    },
    [actions, frameRef, beginBatchIfNeeded, readStudio],
  );

  return {
    exec, capturing, pending, onAction,
    /** 一轮结束：关闭批次（把整轮合并成一步撤销） */
    endBatch: () => {
      if (!batchOpenRef.current) return;
      batchOpenRef.current = false;
      actions.endBatch();
    },
  };
}

// ---------------------------------------------------------------- 工具集合标记

/** 会修改文档的工具（首次调用时开撤销批次） */
const WRITE_TOOLS = new Set<string>([
  'import_capture', 'transfer_video_face',
  "set_bone_rotation",
  "set_bone_translation",
  "set_bone_transform",
  "insert_bone_key",
  "delete_bone_key",
  "move_bone_keys",
  "set_bone_interpolation",
  "apply_interpolation_preset",
  "set_morph_weight",
  "set_ik_enabled",
  "set_visibility",
  "set_frame_count",
  "apply_pose_preset",
  "pose_body",
  "mirror_pose",
  "generate_motion",
  "generate_walk_cycle",
  "generate_idle_breath",
  "add_action_to_library",
  "import_vmd_bytes",
  "import_emotion_vmd_bytes",
  "simplify_clip",
]);

// ---------------------------------------------------------------- 小工具

function ok(data: unknown, extra?: Record<string, unknown>): ToolResult {
  if (extra && data && typeof data === "object" && !Array.isArray(data)) {
    return { ok: true, data: { ...(data as Record<string, unknown>), ...extra } };
  }
  return { ok: true, data };
}

function str(v: unknown, d: string): string {
  return typeof v === "string" && v ? v : d;
}
function num(v: unknown, d: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : d;
}
function bool(v: unknown, d: boolean): boolean {
  return typeof v === "boolean" ? v : d;
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function viewOf(v: unknown): ViewKind {
  const s = String(v ?? "front");
  return s === "side" || s === "top" ? s : "front";
}
function modeOf(v: unknown): VmdTrackSelection {
  const s = String(v ?? "all");
  return s === "motion" || s === "morphs" ? s : "all";
}
function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** IK 关键帧（步进语义，按帧排序去重） */
function upsertIk(
  ikName: string,
  track: { frame: number; enabled: boolean }[],
  frame: number,
  enabled: boolean,
) {
  const next = track.filter((k) => k.frame !== frame).map((k) => ({ ikName, frame: k.frame, enabled: k.enabled }));
  next.push({ ikName, frame, enabled });
  next.sort((x, y) => x.frame - y.frame);
  return next;
}

function upsertVis(track: { frame: number; visible: boolean }[], frame: number, visible: boolean) {
  const next = track.filter((k) => k.frame !== frame);
  next.push({ frame, visible });
  next.sort((x, y) => x.frame - y.frame);
  return next;
}

/**
 * 解析「要精简哪一份 clip」。
 *
 * 两条引用渠道（对应侧边栏 `@`）：
 *   1. `@动作库:xxx`      → detail 里给 `id`     → 整条片段
 *   2. `@编排:轨·xxx[a-b)` → detail 里给 `clipId` + `in` / `out`
 *
 * 参数：
 *   clipId    目标片段 id；省略 = 当前正在编辑的那份
 *   range     [from, to) clip 内部帧号（省略 = 整条）
 *   st        studio 快照（用于取库条目、判断是否为当前编辑片段）
 *   actions   用于把改动写回
 */
type TargetResult =
  | { ok: true; orig: Clip; clip: Clip; clipId: string | null; name: string; isActive: boolean; range: { from: number; to: number } | null; length: number }
  | { ok: false; error: string };

function resolveTargetClip(
  st: StudioState,
  rawId: string,
  rawFrom: unknown,
  rawTo: unknown,
): TargetResult {
  const hasRange = rawFrom != null || rawTo != null;
  const wanted = rawId.trim();

  // ---- 取源 clip ----
  let src: Clip;
  let clipId: string | null;
  let name: string;
  let isActive: boolean;

  if (!wanted) {
    // 未指定 → 当前正在编辑的那份（向后兼容）
    src = st.clip;
    clipId = st.activeClipId;
    name = st.clipName || "动作";
    isActive = true;
  } else {
    const entry = st.project.library.find((c) => c.id === wanted);
    if (!entry) {
      const ids = st.project.library.slice(0, 12).map((c) => `${c.name}(id=${c.id})`);
      return {
        ok: false,
        error:
          `找不到片段 id=${wanted}。可选：${ids.join(" / ") || "（动作库为空）"}。` +
          `★ 若引用的是 @动作库/@编排，请把 detail 里的 id / clipId 原样传成 clip_id。`,
      };
    }
    // ★ 目标就是当前编辑片段时，用内存里的最新内容（库里可能是滞后快照）
    isActive = entry.id === st.activeClipId;
    src = isActive ? st.clip : entry.clip;
    clipId = entry.id;
    name = entry.name;
  }

  const total = src.frameCount + 1;
  if (!hasRange) {
    return { ok: true, orig: src, clip: src, clipId, name, isActive, range: null, length: total };
  }

  // ---- 区间（clip 内部帧号，[from, to) 排他）----
  const from = Math.max(0, Math.min(total - 1, Math.round(num(rawFrom, 0))));
  const to = Math.max(from + 1, Math.min(total, Math.round(num(rawTo, total))));
  if (to - from < 2) {
    return { ok: false, error: `区间 [${from},${to}) 太短（至少 2 帧）` };
  }
  // 带边界采样：区间两端钉住姿态，切割后不会跳变（与帧复制/粘贴同源）
  const sliced = sliceClipWithBounds(src, from, to, { bounds: true, scene: false });
  return { ok: true, orig: src, clip: sliced, clipId, name, isActive, range: { from, to }, length: to - from };
}

/** 把 AI 传来的裸 clip（简易对象）正规化 */
function normalizeClip(raw: unknown): Clip {
  const o = obj(raw);
  if (!o) return emptyClip();
  let clip = emptyClip();
  const bt = obj(o.boneTracks);
  if (bt) {
    for (const [bone, keys] of Object.entries(bt)) {
      if (!Array.isArray(keys)) continue;
      for (const k of keys) {
        const ko = obj(k);
        if (!ko) continue;
        const frame = Math.round(num(ko.frame, 0));
        const rot = obj(ko.rotation);
        const tr = obj(ko.translation);
        clip = insertBoneKey(
          clip,
          bone,
          makeBoneKeyframe(bone, frame, {
            rotation: rot
              ? { x: num(rot.x, 0), y: num(rot.y, 0), z: num(rot.z, 0), w: num(rot.w, 1) }
              : undefined,
            translation: tr ? { x: num(tr.x, 0), y: num(tr.y, 0), z: num(tr.z, 0) } : undefined,
          }),
        );
      }
    }
  }
  return withFrameCount(clip, Math.round(num(o.frameCount, 0)));
}

// ---------------------------------------------------------------- Provider 组件

/**
 * ToolBridge：挂载在 App 里，监听 tool:call 并执行。
 *
 * 必须能拿到 engineRef（骨架数据）与 studio 动作（写文档），
 * 所以放在 App 内部、EngineHost 挂载之后。
 */
export function ToolBridge(props: ToolBridgeDeps) {
  const { exec, endBatch, pending, onAction } = useToolExecutor(props);

  const execRef = useRef(exec);
  execRef.current = exec;

  useEffect(() => {
    let writes = Promise.resolve();
    const handler = async (data: Record<string, unknown>) => {
      const requestId = String(data.request_id ?? "");
      if (!requestId) return;
      const wireTool = String(data.tool ?? '');
      if (!wireTool.startsWith(EDITOR_PREFIX)) {
        aiChannel.send('tool:result', {request_id: requestId, ok: false, error: '编辑器工具协议不匹配，请同步更新前后端并刷新页面'});
        return;
      }
      const tool = wireTool.slice(EDITOR_PREFIX.length);
      if (!EDITOR_TOOLS.has(tool)) {
        aiChannel.send('tool:result', {request_id:requestId, ok:false, error:'仅支持 VMD 专用工具'});
        return;
      }
      const run = () => execRef.current({
        request_id: requestId, tool,
        args: {...(data.args as Record<string, unknown>), requestId},
      });
      const write = WRITE_TOOLS.has(tool) || tool === 'preview_motion' || tool === 'refine_hands' || poseWrites.has(tool);
      const pending = write ? writes.then(run) : run();
      if (write) writes = pending.then(() => undefined, () => undefined);
      const result = await pending;
      if (result.ok) {
        aiChannel.send("tool:result", { request_id: requestId, ok: true, data: result.data });
      } else {
        aiChannel.send("tool:result", { request_id: requestId, ok: false, error: result.error });
      }
    };
    aiChannel.on("tool:call", handler);
    return () => aiChannel.off("tool:call", handler);
  }, []);

  // 一轮结束（完成 / 中断 / 出错）→ 关批次
  useEffect(() => {
    const finish = () => endBatch();
    const types = ["message:complete", "message:cancel", "system:error"];
    types.forEach((t) => aiChannel.on(t, finish));
    return () => types.forEach((t) => aiChannel.off(t, finish));
  }, [endBatch]);

  return pending ? createElement(HandPreview,{key:pending.receipt.draft.version,draft:pending,getEngine:props.getEngine,onAction}) : null;
}

const EDITOR_TOOLS = new Set([
  ...poseReads, ...poseWrites,
  'refine_hands', 'import_capture', 'transfer_video_face',
  'get_model_info','list_bones','list_morphs','get_pose_at_frame','schedule_motion',
  'wrist_events','spatial_proposal','motion_report','inspect_motion','preview_motion','get_motion_reference',
  'capture_pose_image','capture_hand_section','capture_motion_sheet','import_vmd_bytes','import_emotion_vmd_bytes',
  'generate_walk_cycle','generate_idle_breath','generate_motion','export_vmd',
]);
