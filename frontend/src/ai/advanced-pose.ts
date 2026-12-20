import { sourceFrame } from '../doc/motion-checks.ts';
import { type DraftSession } from '../doc/motion-draft.ts';
import type { Edit } from '../doc/motion-edit.ts';
import type { MotionState } from '../doc/motion-target.ts';
import { poseRig } from '../doc/pose-refinement.ts';
import { constrainHands, lockFeet, supportIntervals, type Space } from '../doc/pose-constraints.ts';
import { advancedWrites, both, findArtifacts, repairRotations, transferRotations, type Side } from '../doc/pose-tracks.ts';
import { pendingOf, sourceOf, type PoseEngine } from './pose-tools.ts';

type Args=Record<string,unknown>;
export type ConstraintEngine=PoseEngine & {getEngine:()=>{getIKEnabled:()=>boolean}|null};
function numeric(value:unknown,min:number,max:number,label:string,integer=false) {
  if(typeof value!=='number'||!Number.isFinite(value)||value<min||value>max||(integer&&!Number.isSafeInteger(value))) {
    throw Error(`${label} 应为 ${min} 至 ${max} 的${integer?'整数':'数值'}`);
  }
  return value;
}
function single(value:unknown):Side {
  if(value!=='左'&&value!=='右') throw Error('请选择左或右');
  return value;
}
function footArgs(a:Args) {
  if(typeof a.ground!=='number'||!Number.isFinite(a.ground)) throw Error('请提供足首近地世界高度');
  return {ground:a.ground,tolerance:numeric(a.tolerance===undefined?.08:a.tolerance,.001,.5,'tolerance')};
}

/** 先在稳定快照上完成采样、求解与复核，最后一次同步调用才允许替换候选。 */
export async function advancedPose(tool:string,a:Args,st:MotionState,session:DraftSession,engine:ConstraintEngine,id:string,check:()=>void) {
  const op=advancedWrites.find(name=>name===tool);
  if(!op&&tool!=='find_motion_artifacts'&&tool!=='find_support_intervals') throw Error('未知姿势工具');
  if(a.operations!==undefined||a.patch!==undefined||a.sourceId!==undefined) throw Error('不允许直接传入轨道操作');
  const base=sourceOf(st,a,!!op),target=base.receipt;
  const previous=op||a.pendingVersion!==undefined?pendingOf(session,base,a.pendingVersion):undefined;
  const source=previous?session.read(st,previous.receipt.draft):base;
  const rig=engine.getSkeleton(),model=poseRig(rig,engine.getRealBoneNames(),engine.getBoneMap()?.mapping);
  const footTool=tool==='find_support_intervals'||tool==='stabilize_contact';
  const engineIK=()=>engine.getEngine()?.getIKEnabled()===true;
  const engineIKEnabled=footTool&&engineIK();
  const ctx:Space={rig,source,index:model.index,sample:engine.sampleFrame,engineIKEnabled,check:()=>{
    check();
    if(footTool&&engineIK()!==engineIKEnabled) throw Error('引擎 IK 状态已变更，请重新采样');
    if((previous||op)&&session.pending!==previous) throw Error('候选已变更');
  }};
  ctx.check();
  const start=(op?a.start:a.from) as number,end=(op?a.end:a.to) as number;
  const lo=sourceFrame(source,start),hi=sourceFrame(source,end),count=hi-lo+1;
  const min=op==='stabilize_contact'?5:tool==='find_support_intervals'?4:3;
  const max=op==='stabilize_contact'?61:tool==='find_support_intervals'?301:
    tool==='find_motion_artifacts'||op==='transfer_body_part'?601:121;
  if(count<min||count>max) throw Error(`请指定 ${min}–${max} 帧闭区间`);
  const {clip}=source;
  const joint=()=>{
    if(typeof a.bone!=='string'||!model.joints.includes(a.bone)) throw Error('请指定有效上半身控制骨');
    return a.bone;
  };
  const meta={target,pendingVersion:a.pendingVersion,from:start,to:end,requiresConfirmation:true};
  if(tool==='find_motion_artifacts') {
    const bone=joint(),threshold=numeric(a.threshold===undefined?12:a.threshold,1,90,'threshold');
    const candidates=findArtifacts(clip,bone,lo,hi,threshold).map(e=>({...e,frame:e.frame+source.offset}));
    return {...meta,bone,threshold,units:'局部旋转角度（度）',candidates};
  }
  if(!op) {
    const side=single(a.side),{ground,tolerance}=footArgs(a);
    const intervals=await supportIntervals(ctx,lo,hi,side,ground,tolerance);
    ctx.check();
    return {...meta,ground,tolerance,side,intervals};
  }
  const fade=numeric(a.fade===undefined?Math.max(1,Math.min(8,Math.floor(count/4))):a.fade,1,Math.floor((count-1)/2),'fade',true);
  const edit:Edit={op,start,end};
  if(op!=='repair_motion_artifacts') edit.fade=fade;
  if(op==='contact_hands'||op==='stabilize_contact') {
    if(a.confirmed!==true) throw Error('请先让用户确认接触区间');
  }
  if(op==='contact_hands') edit.side='双';
  else if(op!=='repair_motion_artifacts') edit.side=a.side==='双'&&op!=='follow_body_point'?'双':single(a.side);
  const sides=edit.side==='双'?both:edit.side?[edit.side]:[];
  for(const e of previous?.operations??[]) {
    if(start>=e.end!||end<=e.start!) continue;
    if(e.op==='stabilize_contact'&&op==='stabilize_contact'&&
       (a.pelvis||e.report?.pelvis||e.side==='双'||edit.side==='双'||e.side===edit.side)) throw Error('支撑约束重叠，请使用双侧锁定或先撤销');
    if(e.op!=='contact_hands'&&e.op!=='follow_body_point') continue;
    if(op==='transfer_body_part'&&a.part==='hand') continue;
    if(op==='stabilize_contact'&&!a.pelvis) continue;
    if(e.side==='双'||!edit.side||edit.side==='双'||edit.side===e.side||op==='stabilize_contact') throw Error('请先修复、迁移或锁脚，再约束手部');
  }
  switch(op) {
    case 'repair_motion_artifacts': {
      const bone=joint(),{mode}=a;
      if(mode!=='smooth'&&mode!=='spike') throw Error('mode 应为 smooth 或 spike');
      const strength=numeric(a.strength===undefined?(mode==='smooth'?.5:1):a.strength,Number.MIN_VALUE,1,'strength');
      edit.patch={rotations:repairRotations(clip,bone,lo,hi,mode,strength)};
      edit.report={mode,strength};
      break;
    }
    case 'transfer_body_part': {
      const {part='arm',matchFrames=0}=a;
      if(part!=='arm'&&part!=='hand'&&part!=='arm_hand') throw Error('请选择 arm、hand 或 arm_hand');
      if(!a.source||typeof a.source!=='object'||!('version' in a.source)||!a.source.version) throw Error('请先检查来源版本');
      const src=sourceOf(st,{target:a.source});
      if(target.kind===src.receipt.kind&&target.id===src.receipt.id) throw Error('来源和目标不能相同');
      const first=sourceFrame(src,a.sourceStart as number),last=sourceFrame(src,a.sourceEnd as number);
      if(first>last||last-first>600) throw Error('来源需要 1–601 帧');
      const result=transferRotations(clip,lo,hi,src.clip,first,last,sides,part,numeric(matchFrames,0,30,'matchFrames',true),fade);
      edit.sourceReceipt=src.receipt;
      edit.sourceStart=first+src.offset; edit.sourceEnd=last+src.offset;
      edit.patch={rotations:result.rotations};
      edit.report={part,matchedStart:result.matchedStart+src.offset,tracks:Object.keys(result.rotations)};
      break;
    }
    case 'follow_body_point': {
      const {point='wrist',referenceBone:bone,x=0,y=0,z=0}=a;
      if(typeof bone!=='string'||!['頭','腰','下半身','上半身','世界'].includes(bone)) throw Error('请选择参考骨或世界坐标');
      if(point!=='wrist'&&point!=='palm') throw Error('请选择 wrist 或 palm');
      const reference=numeric(a.reference,start,end,'reference',true);
      const offset={x:numeric(x,-.5,.5,'x'),y:numeric(y,-.5,.5,'y'),z:numeric(z,-.5,.5,'z')};
      const result=await constrainHands(ctx,lo,hi,fade,{kind:'follow',side:single(edit.side),point,bone,reference:reference-source.offset,offset});
      edit.patch=result.patch;edit.reference=reference;edit.vector=offset;
      edit.report={...result.report,referenceBone:bone};
      break;
    }
    case 'contact_hands': {
      const gap=numeric(a.gap===undefined?0:a.gap,0,1,'gap');
      const result=await constrainHands(ctx,lo,hi,fade,{kind:'contact',gap});
      edit.patch=result.patch;edit.report={...result.report,gap};
      break;
    }
    case 'stabilize_contact': {
      const {ground,tolerance}=footArgs(a),{pelvis=false}=a;
      if(typeof pelvis!=='boolean') throw Error('pelvis 必须为布尔值');
      const result=await lockFeet(ctx,lo,hi,fade,sides,ground,tolerance,pelvis);
      edit.patch=result.patch;edit.report={...result.report,ground,tolerance};
      break;
    }
  }
  edit.bones=Object.keys(edit.patch.rotations??edit.patch.translations??{});
  for(const n of edit.bones) if(model.index(n)<0) throw Error(`请检查骨骼映射 ${n}`);
  ctx.check();
  const receipt=session.preview({...st,rig},previous?.receipt.draft??target,[edit],previous?.receipt.requestId??id);
  return {target,saved:false,pendingVersion:receipt.draft.version,steps:receipt.steps,diff:receipt.diff,noop:receipt.noop,report:edit.report};
}
