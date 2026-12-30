import { mergeEngineBoneKeys } from '../../lib/bone-map.ts';
import { torsoChain } from '../torso-chain.ts';
import { rigPose, sub, length, identity, inv, mul } from '../hand-refine.ts';
import { sampleBoneTrack } from '../clip-ops.ts';
import { quatToEulerDeg } from '../../lib/animation.ts';
import { restPose } from '../initial-pose.ts';
import type { Clip, Quat4 as Q } from '../types.ts';
import { correctionBound, correctionBones, neutralRotationReader, neutralRotationSolver } from '../upper-body-pose.ts';
import { buildCurves, sides, type Side } from './curves.ts';
import { calibrate, type RigContext } from './decoder.ts';
import { validateMotionIR, type Correction, type MotionIR, type Position, type Support } from './protocol.ts';

export type Contact = {side:Side; from:number; to:number};
const clampUnit=(v:number)=>Math.max(-1,Math.min(1,v));

/**
 * 逐节修正权重：用编码后的密集权重经 neutralRotationSolver 预测各节标准份额，
 * 取 inv(predicted) * actual 的局部欧拉角并归一化。只覆盖 torso／head 骨，
 * 不写入源四元数、不复制轨道，臂部不参与。
 */
function perLinkCorrections(rig:RigContext,clip:Clip,ir:MotionIR,warnings:Set<string>) {
  const allowed=correctionBones(rig.bones);
  if (!allowed.size) return;
  const curves=buildCurves(ir);
  const solve=neutralRotationSolver(rig.bones,restPose(rig.bones,'stand',[]),[...curves.rotations.keys()],warnings,ir.swingRange==='capture');
  for (const key of ir.keys) {
    const entry:Record<string,Correction>={};
    const joints:Record<string,Q>=solve(c=>curves.rotations.get(c)![key.frame]);
    for (const name of allowed) {
      if (!joints[name]) continue;
      const actual=sampleBoneTrack(clip.boneTracks[name]??[],key.frame)?.rotation??identity;
      const v=quatToEulerDeg(mul(inv(joints[name]??identity),actual));
      const w={x:clampUnit(v.x/correctionBound),y:clampUnit(v.y/correctionBound),z:clampUnit(v.z/correctionBound)};
      if (Math.max(Math.abs(w.x),Math.abs(w.y),Math.abs(w.z))>1e-6) entry[name]=w;
    }
    if (Object.keys(entry).length) key.corrections=entry;
  }
}

/** 先按播放顺序合并共享躯干轨。只替换副本，不把别名再次交给解码器。 */
export function playbackTorso(clip:Clip,rig:RigContext) {
  if(!rig.mapping||!rig.bones.some(b=>b.name==='上半身')) return clip;
  const boneTracks={...clip.boneTracks};
  for(const {name,aliases} of torsoChain(rig.bones,rig.realNames,rig.mapping).links) {
    const sources=Object.keys(boneTracks).filter(n=>aliases.includes(n)).map(std=>({std,track:boneTracks[std]}));
    if(!sources.some(s=>s.std!==name&&s.track.length)) continue;
    for(const {std} of sources) delete boneTracks[std];
    boneTracks[name]=mergeEngineBoneKeys(sources,name);
  }
  return {...clip,boneTracks};
}

/** 只使用文档层控制点。求值后的足首只能作独立观测，不能回灌为 IK 目标。 */
export function encodeMotionWeights(clip:Clip,rig:RigContext) {
  const lastFrame=clip.frameCount;
  if (!Number.isSafeInteger(lastFrame)||lastFrame<0||lastFrame>600) throw Error('仅支持 0–600 的末帧号，请先选取短片段');
  const warnings=new Set<string>();
  const missing:string[]=[];
  for (const name of ['左足ＩＫ','右足ＩＫ']) {
    if (!clip.boneTracks[name]?.length) missing.push(`${name} 缺少控制轨`);
    const off=clip.ikTracks[name]?.find(k=>!k.enabled);
    if (off) missing.push(`${name} 第 ${off.frame} 帧关闭，不能用全程 IK 还原`);
  }
  clip=playbackTorso(clip,rig);
  const rotation=neutralRotationReader(rig.bones,clip,restPose(rig.bones,'stand',[]),warnings);
  const joints=[...rotation.names];
  const rotationKeys=Array.from({length:lastFrame+1},(_,frame)=>{
    const weights=rotation.read(frame);
    return Object.keys(weights).length?{frame,weights}:{frame};
  });
  if (missing.length) return {kind:'partial' as const,rotationKeys,joints,overflow:rotation.overflow,warnings:[...missing,...warnings]};
  const space=calibrate(rig);
  const projected=new Set(['センター',space.left.ik,space.right.ik]);
  const omitted:string[]=[];
  for (const [name,keys] of Object.entries(clip.boneTracks)) {
    if (!keys.length) continue;
    if (!rotation.names.has(name)&&!projected.has(name)) omitted.push(name);
    else {
      if (!projected.has(name)&&keys.some(k=>length(k.translation)>1e-6)) omitted.push(name+' 位移');
      if (!rotation.names.has(name)&&keys.some(k=>length(k.rotation)>1e-6)) omitted.push(name+' 旋转');
    }
  }
  for (const name of Object.keys(clip.ikTracks)) if (!projected.has(name)) omitted.push(name+' 开关');
  if (Object.keys(clip.morphTracks).length) omitted.push('表情');
  if (clip.visibility.some(k=>!k.visible)) omitted.push('显隐');
  if (clip.camera.length||clip.light.length||clip.selfShadow.length) omitted.push('场景轨');
  const keys=rotationKeys.map(key=>{
    const pose=rigPose(rig.bones,clip,key.frame);
    const foot=(side:Side)=>space.project(sub(pose(space[side].ik).p,space[side].anchor));
    return {...key,center:space.project(sub(pose('センター').p,space.center)),leftFootIk:foot('left'),rightFootIk:foot('right')};
  });
  const ir:MotionIR={version:1,swingRange:'capture',fps:30,base:'neutral',space:'start_leg',interpolation:'linear',lastFrame,keys,support:[]};
  // 逐节修正基于已编码的密集权重计算，随 IR 一起校验。
  perLinkCorrections(rig,clip,ir,warnings);
  validateMotionIR(ir);
  return {kind:'dense' as const,ir,joints,omitted,overflow:rotation.overflow,warnings:[...warnings],space};
}

/** R1b 只锁定足首稳定且控制点近乎静止的连续帧。保持 R1a 数据不变。 */
export function lockContacts(dense:MotionIR,contacts:Contact[]) {
  const ir=structuredClone(dense);
  const locked={left:new Set<number>(),right:new Set<number>()};
  for (const {from,to,side} of contacts) {
    const field=side==='left'?'leftFootIk':'rightFootIk';
    const at=(f:number)=>ir.keys[f][field] as Position;
    const a=at(from);
    // 一段有明显位移时宁可不锁，不把真实滑动改成静止。
    let stable=true;
    for (let f=from;f<to;f++) {
      const p=at(f);
      if (Math.abs(p.up)>.0001||Math.hypot(p.right-a.right,p.forward-a.forward)>.0001) stable=false;
    }
    if (!stable) continue;
    for (let f=from;f<to;f++) {
      ir.keys[f][field]={...a,up:0};
      locked[side].add(f);
    }
  }
  for (let f=0;f<=ir.lastFrame;f++) {
    const [l,r]=sides.map(s=>locked[s].has(f));
    const state:Support=l&&r?'both':l?'left':r?'right':'unknown';
    const last=ir.support.at(-1);
    if (last?.state===state) last.to=f+1;
    else ir.support.push({from:f,to:f+1,state});
  }
  return ir;
}
