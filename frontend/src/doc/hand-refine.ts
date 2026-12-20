import { makeBoneKeyframe, sampleBoneTrack, slerp } from './clip-ops.ts';
import type { Clip, Quat4 as Q, Vec3Like as V } from './types.ts';
import type { Edit } from './motion-edit.ts';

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
function thumbsUp(rest:PoseReader,side:string) {
  const h=side==='左'?1:-1;
  const d=unit(sub(rest(side+'中指１').p,rest(side+'手首').p));
  const normal=scale(unit(cross(sub(rest(side+'人指１').p,rest(side+'小指１').p),d)),h);
  const result:Record<string,Q>={};
  // 标准模型试摆所得的拇指局部旋转，右手按矢状面镜像。
  [[.20842,.06751,.00018,.97571],[.18146,.15766,-.03213,.97015],[.01271,.00229,.00912,.99988]].forEach(([x,y,z,w],i)=>{
    result[side+'親指'+'０１２'[i]]=normalized({x,y:y*h,z:z*h,w});
  });
  [70,66,74,77].forEach((bend,index)=>{
    const prefix=side+'人中薬小'[index]+'指';
    let relative=identity;
    [bend,bend+89,bend+150].forEach((angle,i)=>{
      const name=prefix+'１２３'[i],joint=rest(name);
      const axis=i<2?sub(rest(prefix+'２３'[i]).p,joint.p):joint.bone.tail&&length(vec(joint.bone.tail))>1e-6?vec(joint.bone.tail):vec(joint.bone.bindTranslation);
      const radians=angle*Math.PI/180;
      const goal=add(scale(d,Math.cos(radians)),scale(normal,Math.sin(radians)));
      result[name]=align(axis,turn(inv(relative),goal));
      relative=mul(relative,result[name]);
    });
  });
  return result;
}

function axisRotation(axis:Edit['axis'],degrees:number):Q {
  if(axis!=='x'&&axis!=='y'&&axis!=='z') throw Error('旋转轴应为 x/y/z');
  const half=degrees*Math.PI/360;
  return {...zero,[axis]:Math.sin(half),w:Math.cos(half)};
}

/** MMD 标准手型，沿用点赞的弯指平面。拇指内收，V 手势只舒展、分开食指和中指。 */
function handShape(rest:PoseReader,side:string,preset:Edit['preset']) {
  if(!preset||!['fist','victory','open','thumbs_up'].includes(preset)) throw Error('未知手型');
  const h=side==='左'?1:-1;
  const joints:Record<string,Q>={};
  if(preset==='open') {
    for(const finger of '親人中薬小') for(const k of finger==='親'?'０１２':'１２３') joints[side+finger+'指'+k]=identity;
    return joints;
  }
  Object.assign(joints,thumbsUp(rest,side));
  if(preset==='thumbs_up') return joints;
  const wrist=rest(side+'手首').p;
  const across=unit(sub(rest(side+'人指１').p,rest(side+'小指１').p));
  const forward=unit(sub(rest(side+'中指１').p,wrist));
  const inward=scale(unit(cross(across,forward)),h);
  let parent=identity;
  for(const [i,k] of [...'０１２'].entries()) {
    const name=side+'親指'+k,bone=rest(name);
    const axis=i<2?sub(rest(side+'親指'+'１２'[i]).p,bone.p):vec(bone.bone.bindTranslation);
    const goal=add(scale(forward,[.85,.55,.2][i]),add(scale(inward,[.45,.7,.35][i]),scale(across,[.15,-.55,-.95][i])));
    joints[name]=align(axis,turn(inv(parent),goal));
    parent=mul(parent,joints[name]);
  }
  if(preset==='victory') for(const finger of '人中') {
    const prefix=side+finger+'指';
    const axis=sub(rest(prefix+'２').p,rest(prefix+'１').p);
    joints[prefix+'１']=align(axis,add(forward,scale(across,finger==='人'?.22:-.22)));
    joints[prefix+'２']=joints[prefix+'３']=identity;
  }
  return joints;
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
  const moving=e.op==='lift_wrist'||e.op==='move_effector';
  const offset=e.op==='move_effector'?e.vector:{...zero,y:height};
  const degrees=e.rotationDeg??0;
  if(moving) {
    if(!offset||![offset.x,offset.y,offset.z].every(v=>Number.isFinite(v)&&(e.op==='lift_wrist'||Math.abs(v)<=.1))||!length(offset)) throw Error('需要非零偏移，XYZ 各轴不超过臂长的 10%');
    for(const s of sides) armChain(rig,s);
  } else if(joint||e.op==='orient_palm') {
    if(!Number.isFinite(degrees)||!degrees||Math.abs(degrees)>(joint?45:30)) throw Error('旋转角度无效或超限');
    if(joint&&(!e.bones||e.bones.length!==1||!upperJoint.test(e.bones[0]))) throw Error('请选择一根上半身控制骨');
  } else if(e.op==='set_hand_shape') {
    for(const s of sides) Object.assign(fixed,handShape(rest,s,e.preset));
  } else if(e.op==='thumbs_up') {
    for(const s of sides) Object.assign(fixed,thumbsUp(rest,s));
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
    const goals={...fixed};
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

export const upperJoint=/^(上半身[23２３]?|首|頭|[左右](肩|腕|ひじ|手首))$/;

// 世界空间约束与原有移腕共用同一套父链、旋转和肘部求解约定。
export { add, sub, scale, length, inv, turn, identity, zero, lift };
