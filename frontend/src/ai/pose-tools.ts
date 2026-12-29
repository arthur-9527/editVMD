import { sampleBoneTrack } from '../doc/clip-ops.ts';
import { sampleAt, sourceFrame, type FrameSource } from '../doc/motion-checks.ts';
import type { DraftSession } from '../doc/motion-draft.ts';
import type { Edit } from '../doc/motion-edit.ts';
import { resolveMotion, type MotionState, type MotionTarget } from '../doc/motion-target.ts';
import { comparePose, findRaises, measurePose, poseEdit, poseRig } from '../doc/pose-refinement.ts';
import { fingerPairs, measureHands, rigDimensions } from '../doc/pose-measurements.ts';
import { handLabels, handSections, sectionOptions } from '../doc/hand-section.ts';
import { sectionImage } from './hand-section-image.ts';
import type { EngineHostHandle } from '../engine/EngineHost.tsx';

export type PoseEngine=Pick<EngineHostHandle,'getSkeleton'|'getRealBoneNames'|'getBoneMap'|'sampleFrame'>&{getEngine?:()=>{getIKEnabled:()=>boolean}|null};
type Args=Record<string,unknown>;

export function sourceOf(st:MotionState,args:Args,write=false) {
  const target=args.target as MotionTarget;
  if(!target||!['clip','placement'].includes(target.kind)) throw Error('请选择原片段或编排块');
  if(write&&!target.version) throw Error('请先检查原件版本');
  return resolveMotion(st,target,write);
}

export function pendingOf(session:DraftSession,source:ReturnType<typeof sourceOf>,version:unknown) {
  const current=session.pending;
  if(!current) {
    if(version!==undefined) throw Error('当前没有待确认的试改，旧候选版本已失效。下次试改先用 inspect_motion 重新采样原件，无 pendingVersion 时请省略该参数');
    return undefined;
  }
  if(JSON.stringify(current.receipt.target)!==JSON.stringify(source.receipt)) {
    throw Error('已有其他目标或范围的试改，请等用户在预览中确认入库或丢弃');
  }
  if(current.receipt.draft.version!==version) {
    throw Error('候选版本不匹配，请用 inspect_motion 重新采样原件，核对当前试改后使用返回的 pendingVersion');
  }
  return current;
}

/** 所有姿势写操作共用同一候选，旧手部接口仍受原来的操作白名单限制。 */
export function previewPose(tool:string,args:Args,st:MotionState,session:DraftSession,engine:PoseEngine,id:string) {
  const source=sourceOf(st,args,true);
  const previous=pendingOf(session,source,args.pendingVersion);
  if(tool==='set_toe_pose'&&engine.getEngine?.()?.getIKEnabled()!==true) throw Error('引擎 IK 已关闭');
  const rig=engine.getSkeleton();
  let ops:Edit[];
  if(tool==='refine_hands') {
    ops=args.operations as Edit[];
    if(!Array.isArray(ops)||ops.some(op=>!['thumbs_up','finger_pose','lift_wrist'].includes(op.op)||
        !Number.isSafeInteger(op.start)||!Number.isSafeInteger(op.end)||op.sourceId||op.patch||op.sourceReceipt)) throw Error('请指定手部操作与起止帧');
  } else {
    const model=poseRig(rig,engine.getRealBoneNames(),engine.getBoneMap()?.mapping);
    ops=[poseEdit(tool,args,model,previous?.edited??source.clip,previous?.operations)];
  }
  for(const op of ops) for(const prev of previous?.operations??[]) {
    if(op.start!>=prev.end!||op.end!<=prev.start!) continue;
    if((prev.op==='contact_hands'||prev.op==='follow_body_point')&&
       !['thumbs_up','finger_pose','set_hand_shape','set_toe_pose'].includes(op.op)&&
       (!op.side||prev.side==='双'||op.side==='双'||op.side===prev.side)) throw Error('请先调整关节、时间和掌向，再做跟随或接触约束');
  }
  const receipt=session.preview({...st,rig},previous?.receipt.draft??source.receipt,ops,previous?.receipt.requestId??id);
  return {target:source.receipt,saved:false,pendingVersion:receipt.draft.version,steps:receipt.steps,diff:receipt.diff,noop:receipt.noop};
}

/** 运行时引擎逐帧同步借用模型；长区间每 4 帧让出主线程并复核取消、工程和角色状态。 */
export async function inspectPose(tool:string,args:Args,st:MotionState,session:DraftSession,engine:PoseEngine,check:()=>void) {
  const source=sourceOf(st,args),target=source.receipt;
  const model=poseRig(engine.getSkeleton(),engine.getRealBoneNames(),engine.getBoneMap()?.mapping);
  if(tool==='describe_rig') return {target,...model.description,dimensions:rigDimensions(model.rig,model.index)};
  if(tool==='measure_hands'||tool==='capture_hand_section') {
    const {frame,pendingVersion}=args;
    if(typeof frame!=='number'||!Number.isSafeInteger(frame)||frame<0) throw Error('请指定非负整数帧 frame');
    let input:FrameSource=source;
    if(pendingVersion!==undefined) {
      const draft=pendingOf(session,source,pendingVersion);
      if(!draft) throw Error('需要当前试改候选版本');
      input=session.read(st,draft.receipt.draft);
    }
    check();
    if(tool==='capture_hand_section') {
      const options=sectionOptions(args);
      const labels=handLabels(model);
      const sample=sampleAt(input,frame,(clip,f)=>engine.sampleFrame(clip,f,false,null,labels));
      if(!sample.mesh) throw Error('采样引擎未提供当前帧网格，不能生成掌心剖面');
      const sections=handSections(sample.mesh,sample.positions,model.index,options);
      const {image_base64,metadata}=sectionImage(sections,options,pendingVersion!==undefined);
      check();
      return {image_base64,note:JSON.stringify({target,pendingVersion,evaluatedFrame:sample.evaluatedFrame,...metadata})};
    }
    const pairs=fingerPairs(args.pairs);
    const sample=sampleAt(input,frame,engine.sampleFrame);
    return {target,pendingVersion,frame,evaluatedFrame:sample.evaluatedFrame,space:'world',
      units:'模型单位；null 表示缺少可靠骨点或方向不确定',...measureHands(model.index,sample.positions,pairs)};
  }
  const take=(r:FrameSource,frame:number)=>measurePose(model,sampleAt(r,frame,engine.sampleFrame).positions);
  // local 读数为 clip 骨轨平移（非引擎世界点）：null=无该骨轨，0=原位移；与 world 度量分开报告。
  const local=(r:FrameSource,frame:number)=>{
    const f=sourceFrame(r,frame);
    const read=(name:string)=>{
      const t=sampleBoneTrack(r.clip.boneTracks[name]??[],f)?.translation;
      return t&&Number.isFinite(t.x)&&Number.isFinite(t.y)&&Number.isFinite(t.z)?
        {x:Math.round(t.x*1e5)/1e5,y:Math.round(t.y*1e5)/1e5,z:Math.round(t.z*1e5)/1e5}:null;
    };
    return {center:read('センター'),leftFootIk:read('左足ＩＫ'),rightFootIk:read('右足ＩＫ')};
  };
  if(tool==='find_motion_events') {
    const from=args.from as number,to=args.to as number,side=args.side;
    sourceFrame(source,from); sourceFrame(source,to);
    const threshold=args.threshold===undefined?.08:args.threshold;
    if(side!=='左'&&side!=='右') throw Error('请选择左或右');
    if(to<from||to-from>600||typeof threshold!=='number'||!(threshold>0&&threshold<=1)) throw Error('需要 1–601 个连续帧和 (0,1] 臂长比例');
    const samples=[];
    for(let frame=from;frame<=to;frame++) {
      if((frame-from)%4===0) {
        await new Promise(resolve=>setTimeout(resolve,0));
        check();
      }
      samples.push({frame,arm:take(source,frame)[side]});
    }
    return {target,side,from,to,threshold,...findRaises(samples,threshold)};
  }
  const {frames,pendingVersion}=args;
  if(!Array.isArray(frames)||!frames.length||frames.length>24) throw Error('请指定 1–24 帧');
  const meta={target,pendingVersion,space:'world',units:'模型单位，地面 Y=0，角度为度；null 表示缺少可靠骨点',
    local:'clip 骨轨平移（center/leftFootIk/rightFootIk），模型单位；null 表示无该骨轨，0 表示原位移'};
  if(tool==='analyze_pose'&&pendingVersion===undefined) {
    for(const f of frames) sourceFrame(source,f);
    return {...meta,samples:frames.map(frame=>({frame,...take(source,frame),local:local(source,frame)}))};
  }
  const draft=pendingOf(session,source,pendingVersion);
  if(!draft) throw Error('需要当前试改候选版本');
  const candidate=session.read(st,draft.receipt.draft);
  // 插帧后的采样和对照都按候选帧域请求；过渡段对应原目标首帧。
  for(const f of frames) sourceFrame(candidate,f);
  if(tool==='analyze_pose') return {...meta,samples:frames.map(frame=>({frame,...take(candidate,frame),local:local(candidate,frame)}))};
  if(tool!=='compare_motion') throw Error('未知姿势检查');
  const inserted=draft.receipt.steps.find(s=>s.op==='set_initial_pose')?.delta??0;
  return {...meta,saved:false,diff:draft.receipt.diff,steps:draft.receipt.steps,
    samples:frames.map(frame=>{
      const originalFrame=Math.max(source.from+source.offset,frame-inserted);
      return {frame,...(inserted?{originalFrame}:{}),...comparePose(take(source,originalFrame),take(candidate,frame))};
    }),
    scope:'diff 为全部变动轨道；位置与角度仅对照指定帧，不能证明未采样帧或所有指节的姿势'};
}
