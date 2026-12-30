import { makeBoneKeyframe } from '../clip-ops.ts';
import { eulerDegToQuat } from '../../lib/animation.ts';
import { add, cross, dot, identity, inv, length, mul, rigPose, scale, sub, turn, unit, type RigBone } from '../hand-refine.ts';
import { restPose } from '../initial-pose.ts';
import { emptyClip, type Vec3Like as V } from '../types.ts';
import { correctionBound, correctionBones, neutralRotationSolver } from '../upper-body-pose.ts';
import { buildCurves, correctionFrames, sides, supports } from './curves.ts';
import { validateMotionIR, type Position } from './protocol.ts';
import { headingPath, yawRotation } from './heading.ts';

export interface MotionBone extends RigBone {
  ikTargetIndex?:number;
  ikLinks?:readonly {boneIndex:number}[];
}
export interface RigContext {
  bones:MotionBone[];
  ikEnabled:boolean;
  mapping?:Record<string,string|null>;
  realNames?:string[];
}

/** 仅用于标准刚性父链；该帧控制点还没写平移时，其世界位置已包含静止偏移。 */
export function localOffset(pose:ReturnType<typeof rigPose>,name:string,target:V) {
  const {p,parent}=pose(name);
  return turn(inv(parent),sub(target,p));
}

export function calibrate(rig:RigContext) {
  if (!rig.ikEnabled) throw Error('生成支撑动作需要先启用引擎 IK');
  const {bones}=rig,rest=rigPose(bones);
  const leg=(prefix:string)=>{
    const hip=prefix+'足',knee=prefix+'ひざ',ankle=prefix+'足首',ik=prefix+'足ＩＫ';
    const a=rest(hip).p,b=rest(knee).p,c=rest(ankle).p;
    const upper=length(sub(a,b)),lower=length(sub(b,c));
    if (!(upper>1e-6&&lower>1e-6&&Number.isFinite(upper+lower))) throw Error(`${prefix}腿长无效`);
    const control=rest(ik),bone=control.bone as MotionBone;
    if (!Number.isFinite(length(control.p))) throw Error(`${ik} 初始锚点无效`);
    if (bone.ikTargetIndex===undefined||bones[bone.ikTargetIndex]?.name!==ankle||
        ![hip,knee].every(n=>bone.ikLinks?.some(link=>bones[link.boneIndex]?.name===n))) {
      throw Error(`${ik} 缺少可验证的足首、膝和髋 IK 链`);
    }
    return {ik,hip,ankle,anchor:control.p,ankleRest:c,length:upper+lower,min:Math.abs(upper-lower)};
  };
  const left=leg('左'),right=leg('右'),L=(left.length+right.length)/2;
  const up={x:0,y:1,z:0},span=sub(rest(right.hip).p,rest(left.hip).p);
  const lateral=unit({...span,y:0}),forward=cross(lateral,up);
  const vector=({right:r,up:u,forward:f}:Position)=>scale(add(add(scale(lateral,r),scale(up,u)),scale(forward,f)),L);
  const project=(d:V):Position=>({right:dot(d,lateral)/L,up:dot(d,up)/L,forward:dot(d,forward)/L});
  return {left,right,L,vector,project,center:rest('センター').p};
}

/** 稀疏插值可能令本来可达的姿势超伸；仅这种几何错误允许按帧回补。 */
export class ReachError extends Error {
  readonly frame:number;
  constructor(frame:number,message:string) {
    super(message);
    this.frame=frame;
  }
}

/** 从空白动作烘焙；不修改用户片段、当前播放帧或引擎状态。 */
export function decodeMotionWeights(input:unknown,rig:RigContext,mode:'generate'|'reconstruct'='generate') {
  validateMotionIR(input);
  if (mode==='generate'&&(input.correctionInterpolation||input.keys.some(k=>k.corrections))) throw Error('corrections 仅用于 V2 重建，V1 不接受逐节修正');
  if(mode==='generate'&&input.swingRange) throw Error('素材量程仅用于 V2 重建');
  if (!input.correctionInterpolation&&input.keys.some(k=>k.corrections)&&input.keys.length!==input.lastFrame+1) throw Error('逐节修正需要逐帧密集权重或明确声明插值');
  const curves=buildCurves(input),{bones}=rig;
  if (mode==='generate'&&[...curves.rotations.keys()].some(c=>c.limit===false)) throw Error('补充旋转轴仅用于 V2 重建');
  const corrections=mode==='reconstruct'?correctionFrames(input,correctionBones(bones)):undefined;
  const spatial=input.keys.some(k=>k.center||k.leftFootIk||k.rightFootIk||
    (curves.heading&&(k.weights?.leftFootIk||k.weights?.rightFootIk||k.weights?.pelvis?.yaw_left||k.weights?.pelvis?.yaw_right)))||
    input.support.some(s=>s.state==='left'||s.state==='right'||s.state==='both');
  const space=spatial?calibrate(rig):undefined;
  const path=space&&curves.heading?headingPath(input,curves,space):undefined;
  const warnings=new Set<string>();
  if (space&&curves.states.includes('unknown')) warnings.add('支撑区间不完整，未知区间不锁脚');
  // 仅在有明确离地和落地边界时检查摆动；不为缺失的高度自行补弧线。
  if (space) for (const side of sides) {
    let release:number|undefined,peak=0;
    for (const [f,state] of curves.states.entries()) {
      if (state==='unknown') {release=undefined;continue;}
      if (!supports(state,side)) {
        if (f>0&&supports(curves.states[f-1],side)) {release=f-1;peak=0;}
        peak=Math.max(peak,curves[side](f).up);
      } else if (release!==undefined) {
        const a=curves[side](release),b=curves[side](f);
        const step=path?length(sub(path[side][f].delta,path[side][release].delta))/space.L:
          Math.hypot(a.right-b.right,a.forward-b.forward);
        if (peak<1e-6&&step>1e-4) {
          warnings.add(`${side} 第 ${release+1}–${f} 帧移脚但没有抬脚高度`);
        }
        release=undefined;
      }
    }
  }
  const neutral=restPose(bones,'stand',[]);
  const solve=neutralRotationSolver(bones,neutral,[...curves.rotations.keys()],warnings,input.swingRange==='capture');
  const clip=emptyClip();
  clip.frameCount=input.lastFrame;
  if (space) for (const side of sides) {
    const ikName=space[side].ik;
    clip.ikTracks[ikName]=[{ikName,frame:0,enabled:true}];
  }
  let maxReach=0;
  for (let frame=0;frame<=input.lastFrame;frame++) {
    const rotations=solve(c=>curves.rotations.get(c)![frame]);
    if (path&&curves.heading) {
      rotations['センター']=mul(yawRotation(curves.heading.center[frame]),rotations['センター']??identity);
    }
    // 在分配后的局部旋转上右乘逐节欧拉角修正。
    const extra=corrections?.get(frame);
    if (extra) for (const [name,vec] of Object.entries(extra)) {
      rotations[name]=mul(rotations[name]??identity,
        eulerDegToQuat((vec.x??0)*correctionBound,(vec.y??0)*correctionBound,(vec.z??0)*correctionBound));
    }
    // 单帧工作副本，父链不受上一帧保持或插值影响。旋转与平移合并为同一个键。
    const poseClip=emptyClip();
    for (const [name,rotation] of Object.entries(rotations)) {
      poseClip.boneTracks[name]=[makeBoneKeyframe(name,frame,{rotation})];
    }
    if (space) {
      const center='センター';
      const translation=localOffset(rigPose(bones,poseClip,frame),center,add(space.center,path?.center[frame]??space.vector(curves.center(frame))));
      poseClip.boneTracks[center]=[makeBoneKeyframe(center,frame,{translation,rotation:rotations[center]})];
      const pose=rigPose(bones,poseClip,frame);
      for (const side of sides) {
        const leg=space[side],target=curves[side](frame),foot=path?.[side][frame];
        const delta=foot?.delta??space.vector(target);
        if (supports(curves.states[frame],side)&&Math.abs(target.up)>1e-6) throw Error(`${side} 第 ${frame} 帧支撑脚不在地面`);
        // 重建模式允许下探 0.1 模型单位；-1e-7 吸收 float32 往返误差。生成模式保持严格穿地检查。
        if (mode==='reconstruct') {
          if (target.up*space.L < -0.1-1e-7) throw Error(`${side} 第 ${frame} 帧足部目标低于地面容差 0.1 模型单位`);
        } else if (target.up < -1e-6) throw Error(`${side} 第 ${frame} 帧足部目标穿地`);
        const distance=length(sub(add(leg.ankleRest,delta),pose(leg.hip).p));
        const ratio=distance/leg.length;
        // 重建时保留轻微超伸的源目标，实际足首位置仍由回放逐骨验收。
        const reachLimit=mode==='reconstruct'?1.01:1.00001;
        if (!Number.isFinite(ratio)||ratio>reachLimit||distance<leg.min-1e-6) {
          throw new ReachError(frame,`${side} 第 ${frame} 帧足首不可达（${ratio.toFixed(4)} 倍腿长），请调整中心或落点`);
        }
        if (ratio>1.00001) warnings.add(`${side} 足 IK 目标轻微超伸（≤1%），按求解后骨点复核`);
        maxReach=Math.max(maxReach,ratio);
        const local=localOffset(pose,leg.ik,add(leg.anchor,delta));
        if (!Number.isFinite(length(local))) throw Error(`${leg.ik} 第 ${frame} 帧父链换算无效`);
        // 世界朝向只指定一次：若控制骨挂在中心下面，扣除父链已经带来的转动。
        const rotation=foot?mul(inv(pose(leg.ik).parent),yawRotation(foot.yaw)):identity;
        poseClip.boneTracks[leg.ik]=[makeBoneKeyframe(leg.ik,frame,{translation:local,rotation})];
      }
    }
    // 保留 lastFrame 的保持键。VMD 只按实际最大键号恢复时长。
    for (const [name,keys] of Object.entries(poseClip.boneTracks)) (clip.boneTracks[name]??=[]).push(keys[0]);
  }
  return {clip,diagnostics:{warnings:[...warnings],legLength:space?.L,maxReach:space?maxReach:undefined}};
}
