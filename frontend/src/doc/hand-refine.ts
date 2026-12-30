import { makeBoneKeyframe, sampleBoneTrack, slerp } from './clip-ops.ts';
import type { Clip, Quat4 as Q, Vec3Like as V } from './types.ts';
import type { Edit } from './motion-edit.ts';
import { checkHandKeys, checkHandWeights, handPresets, sampleHandWeights, type HandWeights } from './hand-weights.ts';

export type RigBone = {name:string; parentIndex:number; bindTranslation:[number,number,number]; tail?:[number,number,number]};
const zero = {x:0,y:0,z:0};
const identity = {...zero,w:1};
const add = (a:V,b:V) => ({x:a.x+b.x,y:a.y+b.y,z:a.z+b.z});
const scale = (a:V,k:number) => ({x:a.x*k,y:a.y*k,z:a.z*k});
const sub = (a:V,b:V) => add(a,scale(b,-1));
const dot = (a:V,b:V) => a.x*b.x+a.y*b.y+a.z*b.z;
const cross = (a:V,b:V) => ({x:a.y*b.z-a.z*b.y,y:a.z*b.x-a.x*b.z,z:a.x*b.y-a.y*b.x});
const length = (a:V) => Math.hypot(a.x,a.y,a.z);
function unit(a:V) {
  const n=length(a);
  if (!(n>1e-7)) throw Error('关节方向不明确，请检查骨架或缩小区间');
  return scale(a,1/n);
}
function normalized(q:Q) {
  const n=Math.hypot(q.x,q.y,q.z,q.w);
  if (!Number.isFinite(n)||n<1e-7) throw Error('四元数无效');
  return {...scale(q,1/n),w:q.w/n};
}
const inv=(q:Q)=>({...scale(q,-1),w:q.w});
const mul=(a:Q,b:Q)=>normalized({...add(add(scale(a,b.w),scale(b,a.w)),cross(a,b)),w:a.w*b.w-dot(a,b)});
const turn=(q:Q,v:V)=>add(v,scale(cross(q,add(scale(v,q.w),cross(q,v))),2));
function align(a:V,b:V) {
  const u=unit(a),v=unit(b);
  return normalized({...cross(u,v),w:1+dot(u,v)});
}
const vec=([x,y,z]:number[])=>({x,y,z});

/** 按 PMX 父子链求世界姿态。附加变形和物理由编辑器实际采样复核。 */
export function rigPose(rig:RigBone[],clip?:Clip,frame=0) {
  type Pose={p:V;q:Q;parent:Q;bone:RigBone};
  const cache=new Map<number,Pose>();
  const visiting=new Set<number>();
  function get(i:number):Pose {
    const known=cache.get(i);
    if (known) return known;
    const bone=rig[i];
    if (!bone||visiting.has(i)) throw Error('骨骼父子链无效');
    visiting.add(i);
    const parent=bone.parentIndex<0?{p:zero,q:identity}:get(bone.parentIndex);
    const k=sampleBoneTrack(clip?.boneTracks[bone.name]??[],frame);
    const p=add(parent.p,turn(parent.q,add(vec(bone.bindTranslation),k?.translation??zero)));
    const value={p,q:mul(parent.q,k?.rotation??identity),parent:parent.q,bone};
    cache.set(i,value);
    visiting.delete(i);
    return value;
  }
  return (name:string)=>{
    const i=rig.findIndex(b=>b.name===name);
    if(i<0||rig.some((b,j)=>j!==i&&b.name===name)) throw Error(`骨骼缺失或映射重复 ${name}`);
    return get(i);
  };
}

type PoseReader=ReturnType<typeof rigPose>;
const rad=Math.PI/180;
function arc(from:V,toward:V,degrees:number) {
  return add(scale(from,Math.cos(degrees*rad)),scale(toward,Math.sin(degrees*rad)));
}

/** 只在静止骨架上标定一次；所有目标方向均在腕部坐标系中计算。 */
function handSolver(rest:PoseReader,side:string) {
  if(side!=='左'&&side!=='右') throw Error('请指定单侧手掌');
  const forward=unit(sub(rest(side+'中指１').p,rest(side+'手首').p));
  const span=sub(rest(side+'人指１').p,rest(side+'小指１').p);
  const across=unit(sub(span,scale(forward,dot(span,forward))));
  const inward=scale(cross(across,forward),side==='左'?1:-1);
  const spread=(angle:number)=>arc(forward,across,angle);
  const chains=[...'親人中薬小'].map(finger=>{
    const names=[...(finger==='親'?'０１２':'１２３')].map(k=>side+finger+'指'+k);
    return names.map((name,i)=>{
      const {p,bone}=rest(name);
      const tail=bone.tail&&vec(bone.tail);
      const axis=i<2?sub(rest(names[i+1]).p,p):tail&&length(tail)>1e-6?tail:vec(bone.bindTranslation);
      return {name,axis:unit(axis)};
    });
  });
  return (weights:HandWeights)=>{
    const result:Record<string,Q>={};
    function solveChain(index:number,goals:V[]) {
      let parent=identity;
      chains[index].forEach(({name,axis},i)=>{
        // 先扣除父节已完成的旋转，避免把累计弯曲量重复写到子节。
        result[name]=align(axis,turn(inv(parent),goals[i]));
        parent=mul(parent,result[name]);
      });
    }
    // 指缝给定的是朝向差。固定食指和小指的角平分线，消除整体偏摆自由度。
    const [web,im,mr,rl]=weights.gaps;
    const a=24*im,b=12*mr,c=18*rl;
    const edge=(a+b+c)/2;
    const yaw=[edge,edge-a,edge-a-b,-edge];
    const fingers=['index','middle','ring','little'] as const;
    fingers.forEach((finger,i)=>{
      const [root,second]=weights[finger];
      const base=[70,66,74,77][i]*root;
      const straight=spread(yaw[i]);
      solveChain(i+1,[base,base+89*second,base+150*second].map(angle=>arc(straight,inward,angle)));
    });
    // 拇指０张开虎口并向掌内压，１对掌。随对掌程度把末节屈曲方向从掌内转向小指侧。
    const [opposition,tip]=weights.thumb;
    const thumbYaw=edge+50*web;
    const heading=thumbYaw-45*opposition;
    const pitch=42*opposition;
    const proximal=arc(spread(heading),inward,pitch);
    const tangent=arc(spread(heading),inward,pitch+90);
    const curl=arc(tangent,spread(heading-90),90*opposition);
    solveChain(0,[arc(spread(thumbYaw),inward,27*opposition),proximal,arc(proximal,curl,42*tip)]);
    return result;
  };
}

/** 14 个虚拟权重 → 15 根标准 MMD 指骨的局部绝对旋转。 */
export function solveHandWeights(rig:RigBone[],side:'左'|'右',weights:HandWeights) {
  checkHandWeights(weights);
  return handSolver(rigPose(rig),side)(weights);
}

function axisRotation(axis:Edit['axis'],degrees:number):Q {
  if(axis!=='x'&&axis!=='y'&&axis!=='z') throw Error('旋转轴应为 x/y/z');
  const half=degrees*Math.PI/360;
  return {...zero,[axis]:Math.sin(half),w:Math.cos(half)};
}

export function armChain(rig:RigBone[],side:string) {
  const indices=['腕','ひじ','手首'].map(part=>{
    const name=side+part,i=rig.findIndex(b=>b.name===name);
    if(i<0||rig.some((b,j)=>j!==i&&b.name===name)) throw Error(`骨骼缺失或映射重复 ${name}`);
    return i;
  });
  for(let j=1;j<indices.length;j++) {
    let i=indices[j];
    for(let n=0;n<rig.length&&rig[i]&&i!==indices[j-1];n++) i=rig[i].parentIndex;
    if(i!==indices[j-1]) throw Error(`${side}臂父子链不匹配`);
  }
  return indices;
}

/** 两段臂长确定肘部所在的圆，取离原肘最近的点，再补偿手腕世界旋转。 */
function lift(read:PoseReader,side:string,offset:V,frame:number,relative:boolean) {
  const a=read(side+'腕'),b=read(side+'ひじ'),c=read(side+'手首');
  const upper=sub(b.p,a.p),lower=sub(c.p,b.p),u=length(upper),v=length(lower);
  const target=add(sub(c.p,a.p),relative?scale(offset,u+v):offset),r=length(target);
  if (r>=u+v||r<=Math.abs(u-v)) throw Error(`${side}手第 ${frame} 帧超出臂长，请减小高度或缩短区间`);
  const axis=unit(target),along=(r*r+u*u-v*v)/(2*r);
  const pole=unit(sub(upper,scale(axis,dot(upper,axis))));
  const elbow=add(scale(axis,along),scale(pole,Math.sqrt(Math.max(0,u*u-along*along))));
  const first=align(upper,elbow),second=align(lower,sub(target,elbow));
  if(Math.min(first.w,second.w)<Math.cos(Math.PI/6)) throw Error(`第 ${frame} 帧手臂转角过大`);
  return {
    [side+'腕']:mul(inv(a.parent),mul(first,a.q)),
    [side+'ひじ']:mul(inv(mul(first,b.parent)),mul(second,b.q)),
    [side+'手首']:mul(inv(mul(second,c.parent)),c.q),
  };
}

export function refineHand(clip:Clip,e:Edit,start:number,end:number,rig:RigBone[]) {
  const {side,fade=0,height=0}=e;
  const joint=e.op==='adjust_joint_pose';
  if(!joint&&side!=='左'&&side!=='右'&&side!=='双') throw Error('请选择左、右或双手');
  if(!Number.isSafeInteger(fade)||fade<1||2*fade>end-start||end-start>600) throw Error('需要正整数过渡帧，区间需容纳两段过渡且不超过601帧');
  const sides=side==='双'?['左','右']:side?[side]:[];
  const rest=rigPose(rig);
  const fixed:Record<string,Q>={};
  let handAt:((frame:number)=>Record<string,Q>)|undefined;
  const moving=e.op==='lift_wrist'||e.op==='move_effector';
  const offset=e.op==='move_effector'?e.vector:{...zero,y:height};
  const degrees=e.rotationDeg??0;
  if(moving) {
    if(!offset||![offset.x,offset.y,offset.z].every(v=>Number.isFinite(v)&&(e.op==='lift_wrist'||Math.abs(v)<=.1))||!length(offset)) throw Error('需要非零偏移，XYZ 各轴不超过臂长的 10%');
    for(const s of sides) armChain(rig,s);
  } else if(joint||e.op==='orient_palm') {
    if(!Number.isFinite(degrees)||!degrees||Math.abs(degrees)>(joint?45:30)) throw Error('旋转角度无效或超限');
    if(joint&&(!e.bones||e.bones.length!==1||!upperJoint.test(e.bones[0]))) throw Error('请选择一根上半身控制骨');
  } else if(e.op==='set_hand_shape'||e.op==='thumbs_up') {
    const preset=e.op==='thumbs_up'?'thumbs_up':e.preset;
    const solvers=sides.map(s=>handSolver(rest,s));
    const solve=(weights:HandWeights):Record<string,Q>=>Object.assign({},...solvers.map(fn=>fn(weights)));
    if(preset==='custom') {
      const keys=e.handKeys;
      checkHandKeys(keys,start,end);
      Object.assign(fixed,solve(keys[0].weights));
      if(keys.length>1) handAt=frame=>solve(sampleHandWeights(keys,frame));
    } else {
      if(!preset||!Object.hasOwn(handPresets,preset)||e.handKeys!==undefined) throw Error('未知手型或权重与预设冲突');
      Object.assign(fixed,solve(handPresets[preset]));
    }
  } else {
    for(const [name,q] of Object.entries(e.joints??{})) {
      if(!sides.includes(name[0])||!/^.(親指[０１２]|[人中薬小]指[１２３])$/.test(name)) throw Error(`非目标指骨 ${name}`);
      fixed[name]=normalized(q);
    }
    if(!Object.keys(fixed).length) throw Error('请提供指骨局部四元数');
  }
  const names=moving?sides.flatMap(s=>['腕','ひじ','手首'].map(n=>s+n)):
    joint?e.bones!:e.op==='orient_palm'?sides.map(s=>s+'手首'):Object.keys(fixed);
  const tracks={...clip.boneTracks};
  // 仅展开跨越两侧边界的插值段，保持其余原始曲线和所有整数帧采样。
  for(const n of names) {
    rest(n);
    const original=tracks[n]??[];
    const before=original.filter(k=>k.frame<start),after=original.filter(k=>k.frame>end);
    const lo=original.some(k=>k.frame===start)?start:(before.at(-1)?.frame??start-1)+1;
    const hi=original.some(k=>k.frame===end)?end:(after[0]?.frame??end)-1;
    if(hi-lo>12000) throw Error('跨界插值段过长');
    tracks[n]=[...before];
    for(let f=lo;f<start;f++) tracks[n].push(makeBoneKeyframe(n,f,sampleBoneTrack(original,f)??{}));
  }
  for(let f=start;f<=end;f++) {
    const t=Math.min(1,(f-start)/fade,(end-f)/fade),weight=t*t*(3-2*t);
    const goals=handAt?handAt(f):{...fixed};
    if(moving&&weight) {
      const read=rigPose(rig,clip,f);
      for(const s of sides) Object.assign(goals,lift(read,s,scale(offset!,weight),f,e.op==='move_effector'));
    } else if(e.op==='orient_palm'&&weight) {
      const read=rigPose(rig,clip,f),delta=axisRotation(e.axis,degrees*weight);
      for(const n of names) {
        const wrist=read(n);
        goals[n]=mul(inv(wrist.parent),mul(delta,wrist.q));
      }
    }
    for(const n of names) {
      const old=sampleBoneTrack(clip.boneTracks[n]??[],f)??makeBoneKeyframe(n,f);
      const rotation=!weight?old.rotation:joint?mul(old.rotation,axisRotation(e.axis,degrees*weight)):
        moving||e.op==='orient_palm'?goals[n]:slerp(old.rotation,goals[n],weight);
      const boundary=f===start?clip.boneTracks[n]?.find(k=>k.frame===start):undefined;
      tracks[n].push(boundary??makeBoneKeyframe(n,f,{rotation,translation:old.translation}));
    }
  }
  for(const n of names) {
    const original=clip.boneTracks[n]??[],after=original.filter(k=>k.frame>end);
    if(!original.some(k=>k.frame===end)) for(let f=end+1;f<(after[0]?.frame??end);f++) {
      tracks[n].push(makeBoneKeyframe(n,f,sampleBoneTrack(original,f)??{}));
    }
    tracks[n]=tracks[n].concat(after);
  }
  return {...clip,boneTracks:tracks};
}

export const upperJoint=/^(上半身[123１２３]?|首|頭|[左右](肩|腕|ひじ|手首))$/;

// 世界空间约束与原有移腕共用同一套父链、旋转和肘部求解约定。
export { dot, cross, unit, add, sub, scale, length, inv, turn, identity, zero, lift, align, mul };
