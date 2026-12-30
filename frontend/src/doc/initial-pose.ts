import { align, armChain, identity, inv, mul, rigPose, sub, turn, type RigBone } from './hand-refine.ts';
import { makeBoneKeyframe, sampleBoneTrack, sampleMorphTrack, slerp } from './clip-ops.ts';
import { quatAngleDeg } from './simplify.ts';
import type { Edit } from './motion-edit.ts';
import type { BoneKeyframe, Clip, Quat4 } from './types.ts';

export const initialPoses = {stand:'自然站立',apose:'A 字',tpose:'T 字',raise_hand:'举手',akimbo:'叉腰'};
export type InitialPreset = keyof typeof initialPoses;

/** 预设只提供关节旋转。保留重心、朝向、脚部接触、手指和表情。 */
export function initialPoseEdit(args:Record<string,unknown>,index:(name:string)=>number):Edit {
  const {preset,preserveFrom,transitionFrames}=args;
  if(typeof preset!=='string'||!Object.hasOwn(initialPoses,preset)) throw Error('不支持的初始姿势');
  if(preserveFrom!==undefined&&(typeof preserveFrom!=='number'||!Number.isSafeInteger(preserveFrom)||preserveFrom<0)) throw Error('请指定有效保护帧');
  if(transitionFrames!==undefined&&(typeof transitionFrames!=='number'||!Number.isSafeInteger(transitionFrames)||transitionFrames<3||transitionFrames>60)) throw Error('过渡需 3–60 个整数帧');
  if(['start','end','side','patch','bones','joints'].some(k=>args[k]!==undefined)) throw Error('初始姿势只作用于目标开头');
  for(const side of ['左','右']) for(const part of ['腕','ひじ','手首']) {
    if(index(side+part)<0) throw Error(`请检查初始姿势骨骼映射 ${side+part}`);
  }
  const bones=['左肩','右肩','左手首','右手首','左腕捩','右腕捩','左手捩','右手捩','上半身','上半身2','上半身２','首','頭'].filter(n=>index(n)>=0);
  return {op:'set_initial_pose',initialPreset:preset as InitialPreset,bones,anchor:preserveFrom,frames:transitionFrames};
}

// 上臂、前臂相对水平向外的仰角，以及向前的分量。按静止骨架求局部旋转，
// 不能把同一组欧拉角同时用于 A 字和 T 字绑定的模型。
export function restPose(rig:RigBone[],preset:InitialPreset,bones:string[]) {
  const rest=rigPose(rig);
  const joints:Record<string,Quat4>=Object.fromEntries(bones.map(n=>[n,identity]));
  for(const side of ['左','右']) {
    armChain(rig,side);
    const a=rest(side+'腕').p,b=rest(side+'ひじ').p,c=rest(side+'手首').p;
    const sign=Math.sign(b.x-a.x)||(side==='左'?1:-1);
    const direction=(angle:number,forward=0)=>({x:sign*Math.cos(angle*Math.PI/180),y:Math.sin(angle*Math.PI/180),z:-forward});
    let upper=direction(-78),lower=direction(-88,.12);
    if(preset==='tpose') upper=lower=direction(0);
    if(preset==='apose') upper=lower=direction(-45);
    if(preset==='raise_hand'&&side==='左') {upper=direction(50,.12);lower=direction(94,.25);}
    if(preset==='akimbo') {upper=direction(-38,-.14);lower=direction(-138,.28);}
    const arm=align(sub(b,a),upper);
    joints[side+'腕']=arm;
    joints[side+'ひじ']=align(sub(c,b),turn(inv(arm),lower));
  }
  return joints;
}

// 检查实际运动而非键的密度。首段已在运动或无明确起势时，保守地保护原首帧。
function firstAction(clip:Clip,start:number,end:number) {
  const tracks=Object.entries(clip.boneTracks).filter(([name,keys])=>keys.length&&
    /^(全ての親|センター|グルーブ|腰|上半身[2２]?|下半身|首|頭|[左右](肩|腕|ひじ|手首|足|ひざ|足首|足ＩＫ))$/.test(name));
  const baseline=tracks.map(([,keys])=>sampleBoneTrack(keys,start)!);
  let previous=baseline;
  for(let frame=start+1;frame<=Math.min(end,start+60);frame++) {
    const current=tracks.map(([,keys])=>sampleBoneTrack(keys,frame)!);
    const moved=current.some(({rotation,translation:t},i)=>{
      const distance=({translation:p}:BoneKeyframe)=>Math.hypot(t.x-p.x,t.y-p.y,t.z-p.z);
      return quatAngleDeg(rotation,previous[i].rotation)>1.5||distance(previous[i])>.04||
        quatAngleDeg(rotation,baseline[i].rotation)>4||distance(baseline[i])>.12;
    });
    if(moved) return frame-1;
    previous=current;
  }
  return start;
}

/** 在裁切边界拆开稀疏 Bézier 段时，只烘焙被切断的两侧，避免改变保护区内的采样值。 */
function spliceBone(keys:BoneKeyframe[],start:number,keep:number,delta:number,bridge:BoneKeyframe[]) {
  const left=keys.filter(k=>k.frame<start),right=keys.filter(k=>k.frame>=keep);
  const before=left.at(-1),after=right[0];
  const at=(frame:number)=>({...sampleBoneTrack(keys,frame)!,frame});
  const lo=before?before.frame+1:start-1,hi=after?.frame??keep+1;
  if(start-lo+hi-keep>12000) throw Error('跨越边界的骨骼插值区间过长');
  if(start>0) for(let f=lo;f<start;f++) left.push(at(f));
  const tail:BoneKeyframe[]=[];
  for(let f=keep;f<hi;f++) tail.push(at(f));
  return left.concat(bridge,tail.concat(right).map(k=>delta?{...k,frame:k.frame+delta}:k));
}

function insertTime(clip:Clip,start:number,delta:number,joints:Record<string,Quat4>):Clip {
  const shift=<T extends {frame:number}>(keys:T[])=>keys.map(k=>k.frame<start?k:{...k,frame:k.frame+delta});
  const out:Clip={...clip,frameCount:clip.frameCount+delta,boneTracks:{},morphTracks:{},ikTracks:{},
    visibility:shift(clip.visibility),camera:shift(clip.camera),light:shift(clip.light),selfShadow:shift(clip.selfShadow)};
  for(const [name,keys] of Object.entries(clip.boneTracks)) {
    if(Object.hasOwn(joints,name)) continue;
    const crosses=start>0&&keys[0]?.frame<start&&keys.at(-1)!.frame>=start;
    out.boneTracks[name]=crosses?spliceBone(keys,start,start,delta,[{...sampleBoneTrack(keys,start)!,frame:start}]):shift(keys);
  }
  for(const [name,keys] of Object.entries(clip.morphTracks)) {
    const moved=shift(keys);
    if(start>0&&keys[0]?.frame<start&&keys.at(-1)!.frame>=start) {
      const boundary={morphName:name,frame:start,weight:sampleMorphTrack(keys,start)!};
      moved.push(boundary);
      if(!keys.some(k=>k.frame===start)) moved.push({...boundary,frame:start+delta});
      moved.sort((a,b)=>a.frame-b.frame);
    }
    out.morphTracks[name]=moved;
  }
  for(const [name,keys] of Object.entries(clip.ikTracks)) out.ikTracks[name]=shift(keys);
  return out;
}

export function setInitialPose(clip:Clip,e:Edit,start:number,end:number,rig?:RigBone[]) {
  if(!e.initialPreset||!e.bones||!rig?.length) throw Error('请加载模型并通过初始姿势工具试改');
  const pose=restPose(rig,e.initialPreset,e.bones);
  const joints=Object.entries(pose);
  if(!Object.values(clip.boneTracks).some(keys=>keys.length)) throw Error('目标没有骨骼动作');
  const read=(name:string,f:number)=>sampleBoneTrack(clip.boneTracks[name]??[],f)??makeBoneKeyframe(name,f);
  const anchor=e.anchor??firstAction(clip,start,end);
  if(anchor<start||anchor>end) throw Error('保护帧超出目标范围');
  const angle=Math.max(...joints.map(([name,q])=>quatAngleDeg(q,read(name,start).rotation)));
  const duration=e.frames??Math.max(6,Math.min(24,Math.ceil(angle/6)));
  // 允许把默认过渡略缩短；显式指定的过渡长度不缩短。
  const available=anchor-start;
  const delta=available<(e.frames??Math.max(3,Math.ceil(duration/2)))?duration:0;
  const keep=delta?start:Math.min(anchor,start+duration);
  const span=keep+delta-start;
  const out=delta?insertTime(clip,start,delta,pose):{...clip,boneTracks:{...clip.boneTracks}};
  for(const [name,rotation] of joints) {
    const keys=clip.boneTracks[name]??[];
    const first=read(name,start);
    // 有准备段时渐入原轨迹；前插时从后续帧估计接缝角速度，避免接回快速动作前突然停顿。
    const next=read(name,Math.min(start+1,end));
    const back=mul(inv(next.rotation),first.rotation);
    const bridge=Array.from({length:span},(_,i)=>{
      const u=i/span,weight=u*u*(3-2*u);
      const original=delta?first:read(name,start+i);
      let q=slerp(rotation,original.rotation,weight);
      if(delta&&end>start&&quatAngleDeg(first.rotation,next.rotation)<25) {
        q=mul(q,slerp(identity,back,Math.min(1,(span-i)*u*u)));
      }
      return makeBoneKeyframe(name,start+i,{translation:original.translation,rotation:q});
    });
    if(keys.length) out.boneTracks[name]=spliceBone(keys,start,keep,delta,bridge);
    else out.boneTracks[name]=[...(start?[makeBoneKeyframe(name,start-1)]:[]),...bridge,makeBoneKeyframe(name,start+span)];
  }
  return {clip:out,start,end:start+span,delta};
}
