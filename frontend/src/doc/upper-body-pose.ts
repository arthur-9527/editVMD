import { eulerDegToQuat, quatToEulerDeg } from '../lib/animation.ts';
import { foldedSampler, selectTorso, torsoChain, type TorsoPlan } from './torso-chain.ts';
import { sampleBoneTrack } from './clip-ops.ts';
import { add, armChain, cross, dot, identity, inv, mul, rigPose, scale, sub, unit, zero, type RigBone } from './hand-refine.ts';
import type { Edit } from './motion-edit.ts';
import { applyPatch, envelope } from './pose-tracks.ts';
import type { Clip, Quat4 as Q, Vec3Like as V } from './types.ts';

export type BodyKey={frame:number;weights:Record<string,Record<string,number>>};
type Axis=keyof V;
type Channel={group:string;part:string;axis:Axis;positive:string;negative:string;max:number;min:number;sign:number;limit?:boolean};
const channels:Channel[]=[];
function channel(group:string,part:string,axis:Axis,positive:string,negative:string,max:number,min:number,sign=1) {
  channels.push({group,part,axis,positive,negative,max,min,sign});
}
for(const [group,forward,back,yaw,roll] of [['pelvis',50,35,45,25],['torso',60,10,30,35],['head',40,50,60,35]] as const) {
  channel(group,group,'x','pitch_backward','pitch_forward',back,forward);
  channel(group,group,'y','yaw_right','yaw_left',yaw,yaw);
  channel(group,group,'z','roll_right','roll_left',roll,roll);
}
for(const axis of ['x','y','z'] as const) channel('pelvis','center',axis,'position_'+axis,'',1,1);
// 足ＩＫ 位移组：与 center 同语义（有符号 MMD 单位、不限幅），只写对应足ＩＫ 骨轨平移。
for(const [group,bone] of [['leftFootIk','左足ＩＫ'],['rightFootIk','右足ＩＫ']] as const)
  for(const axis of ['x','y','z'] as const) channel(group,bone,axis,'position_'+axis,'',1,1);
for(const group of ['left','right']) {
  const s=group==='left'?1:-1;
  channel(group,'肩','x','shoulder_up','shoulder_down',35,10,-s);
  channel(group,'肩','y','shoulder_forward','shoulder_back',25,10);
  channel(group,'腕','x','arm_up','arm_down',95,50,-s);
  channel(group,'腕','y','arm_forward','arm_back',90,35);
  channel(group,'腕','z','arm_in','arm_out',55,70,-s);
  channel(group,'ひじ','y','elbow_flex','',145,0);
  channel(group,'ひじ','z','pronation','supination',80,80,-s);
  channel(group,'手首','x','wrist_extend','wrist_flex',60,65,-s);
  channel(group,'手首','y','radial','ulnar',20,30);
}
// V2 补充轴：只进入动作编解码表，不进入编辑器通道表。全部按 ±180° 归一化，
// limit=false 表示不参与 limitSwing 的椭圆摆动限幅（ひじ 的 flex 下限为 0，混入会除零）。
const codecChannels:Channel[]=[];
function codecChannel(group:string,part:string,axis:Axis,positive:string,negative:string,sign=1) {
  codecChannels.push({group,part,axis,positive,negative,max:180,min:180,sign,limit:false});
}
for(const group of ['left','right']) {
  const s=group==='left'?1:-1;
  codecChannel(group,'ひじ','x','elbow_swing_up','elbow_swing_down',-s);
  codecChannel(group,'肩','z','shoulder_twist_in','shoulder_twist_out',-s);
  codecChannel(group,'手首','z','wrist_twist_in','wrist_twist_out',-s);
}

for(const [axis,pos,neg] of [['x','pitch_backward','pitch_forward'],['y','yaw_right','yaw_left'],['z','roll_right','roll_left']] as const)
  codecChannel('waist','腰',axis,pos,neg);

// V2 素材的摆动量程；V1 和精修始终使用原始通道表。
export function captureChannel(c:Channel):Channel {
  if(c.part==='肩'&&c.axis!=='z') return {...c,min:45,max:45,limit:false};
  if(c.part==='手首'&&c.axis==='y') return {...c,min:60,max:60,limit:false};
  return c;
}

type Curve={c:Channel;keys:{frame:number;value:number}[]};
// 位移通道（pelvis center 与足ＩＫ）为有符号 MMD 单位，不受 0–1 权重限界。
const isDisplacement=(c:Channel)=>c.part==='center'||c.group==='leftFootIk'||c.group==='rightFootIk';
// 每个轴独立插值；未出现的轴不参与求解。中心与足ＩＫ位移为有符号 MMD 单位。
function curves(keys:unknown,start:number,end:number,mode:unknown) {
  if(mode!=='set'&&mode!=='add') throw Error('mode 需要 set 或 add');
  if(!Array.isArray(keys)||!keys.length||keys.length>end-start+1) throw Error('需要上身权重关键帧');
  const result=new Map<Channel,Curve>();
  let last=start-1;
  for(const key of keys) {
    if(!Number.isSafeInteger(key?.frame)||key.frame<=last||key.frame>end||Object.keys(key).length!==2) throw Error('bodyKeys 仅含 frame 和 weights，须在区间内递增');
    last=key.frame;
    const weights=key.weights;
    if(!weights||typeof weights!=='object'||Array.isArray(weights)||!Object.keys(weights).length) throw Error('上身权重不能为空');
    for(const group of Object.keys(weights)) {
      const w=weights[group];
      if(!w||typeof w!=='object'||Array.isArray(w)||!Object.keys(w).length) throw Error('需要非空控制组');
      const selected=new Set<Channel>();
      for(const name of Object.keys(w)) {
        const c=channels.find(c=>c.group===group&&name&&(c.positive===name||c.negative===name));
        if(!c||!Number.isFinite(w[name])||(!isDisplacement(c)&&(w[name]<0||w[name]>1))) throw Error(`无效上身权重 ${group}.${name}`);
        selected.add(c);
      }
      for(const c of selected) {
        const p=w[c.positive]??0,n=w[c.negative]??0;
        if(p&&n) throw Error(`${c.positive} 与 ${c.negative} 互斥`);
        const curve=result.get(c)??{c,keys:[]};
        curve.keys.push({frame:last,value:p-n});
        result.set(c,curve);
      }
    }
  }
  return [...result.values()];
}
export const rotationChannels:readonly Readonly<Channel>[]=channels.filter(c=>!isDisplacement(c));
/** 动作编解码专用通道表：V1 编辑器表加上补充轴，V1 自身limits不变。 */
export const motionRotationChannels:readonly Readonly<Channel>[]=
  [...channels,...codecChannels].filter(c=>!isDisplacement(c));
export type MotionChannel=typeof motionRotationChannels[number];
/** 逐节修正权重的归一化上界（度）。 */
export const correctionBound=180;
function degrees(c:Channel,v:number) {
  return c.sign*v*(v<0?c.min:c.max);
}
function sample({keys,c}:Curve,frame:number) {
  const i=keys.findIndex(k=>k.frame>=frame),b=i<0?keys[keys.length-1]:keys[i],a=i>0?keys[i-1]:b;
  const v=a===b?a.value:a.value+(b.value-a.value)*(frame-a.frame)/(b.frame-a.frame);
  return degrees(c,v);
}

type Basis={x:V;y:V;z:V};
const world:Basis={x:{...zero,x:1},y:{...zero,y:1},z:{...zero,z:1}};
const project=(q:Q,b:Basis)=>({x:dot(q,b.x),y:dot(q,b.y),z:dot(q,b.z),w:q.w});
const restore=(q:Q,b:Basis)=>({...add(add(scale(b.x,q.x),scale(b.y,q.y)),scale(b.z,q.z)),w:q.w});
const rotation=(v:V)=>eulerDegToQuat(v.x,v.y,v.z);
const rad=Math.PI/180;
// 在骨长为 Z 的正交基中，XY 是同一个摆动旋转向量，Z 是绕静止骨长的扭转。
function swingTwist({x,y,z}:V):Q {
  const angle=Math.hypot(x,y),half=angle*rad/2;
  const k=angle ? Math.sin(half)/angle : 0;
  return mul({x:x*k,y:y*k,z:0,w:Math.cos(half)},
    {x:0,y:0,z:Math.sin(z*rad/2),w:Math.cos(z*rad/2)});
}
function splitSwingTwist(q:Q):V {
  const norm=Math.hypot(q.z,q.w);
  if(norm<1e-8) throw Error('手臂摆动接近 180°，无法可靠分离扭转');
  // q 和 -q 表示同一个旋转，取最短扭转角。
  const sign=q.w<0?-1:1;
  const twist={x:0,y:0,z:q.z/norm,w:q.w/norm};
  const swing=mul(q,inv(twist));
  const r=Math.hypot(swing.x,swing.y),k=r ? 2*Math.atan2(r,swing.w)/(r*rad) : 0;
  return {x:swing.x*k,y:swing.y*k,z:2*Math.atan2(sign*twist.z,sign*twist.w)/rad};
}
// 只约束本次共同编辑的摆动方向，不缩放原片未选轴、独立扭转或位移。
function limitSwing(target:V,axes:Channel[],warnings:Set<string>) {
  if(axes.length<2) return;
  const radius=Math.hypot(...axes.map(c=>{
    const value=target[c.axis]*c.sign;
    return value/(value<0?c.min:c.max);
  }));
  if(radius<=1+1e-9) return;
  for(const c of axes) target[c.axis]/=radius;
  warnings.add(`${axes[0].group}.${axes[0].part} 多轴组合已限幅`);
}
const full={x:1,y:1,z:1};
type Link={name:string;share:V;aliases?:string[]};
function controller(c:Channel,rig:RigBone[],warnings?:Set<string>,plan?:TorsoPlan) {
  const rest=rigPose(rig),side=c.group==='left'?'左':'右';
  const links:Link[]=[];
  let basis=world;
  const has=(name:string)=>rig.some(b=>b.name===name);
  const link=(name:string,x=1,y=x,z=x)=>{rest(name);links.push({name,share:{x,y,z}});};
  if(c.group==='pelvis') link('センター');
  else if(c.group==='waist') link('腰');
  else if(c.group==='leftFootIk'||c.group==='rightFootIk') link(c.group==='leftFootIk'?'左足ＩＫ':'右足ＩＫ');
  else if(c.part==='head') {
    if(has('首')) link('首',.4);
    link('頭',has('首') ? .6 : 1);
  } else if(c.part==='torso') {
    const chain=plan??torsoChain(rig);
    for(const warning of chain.warnings) warnings?.add(warning);
    for(const item of chain.links) {rest(item.name);links.push(item);}
  } else {
    const name=side+c.part;
    link(name);
    armChain(rig,side);
    const wrist=c.part==='手首';
    const palm=wrist&&['中指１','小指１','人指１'].every(n=>has(side+n));
    if(wrist&&!palm) warnings?.add(`${side}手缺指根，腕部暂用前臂参考系，请复核掌向`);
    const next=palm?'中指１':c.part==='肩'?'腕':c.part==='腕'?'ひじ':'手首';
    // PMX 前向 -Z；掌宽从小指到食指。相对 Three.js 镜像后，抬臂和扭转符号均为 -s。
    const z=unit(sub(rest(side+next).p,rest(wrist&&!palm?side+'ひじ':name).p));
    const toward=palm?sub(rest(side+'人指１').p,rest(side+'小指１').p):{...zero,z:-1};
    const y=unit(cross(z,toward));
    basis={x:cross(y,z),y,z};
  }
  // 参考模型可能是 上半身 → 上半身3 → 上半身2，而非名称顺序。
  const depth=(name:string)=>{
    let n=0,i=rest(name).bone.parentIndex;
    while(i>=0) {n++;i=rig[i].parentIndex;}
    return n;
  };
  links.sort((a,b)=>depth(a.name)-depth(b.name));
  for(let i=1;i<links.length;i++) {
    if(rig[rest(links[i].name).bone.parentIndex]?.name!==links[i-1].name) throw Error('非标准躯干父链，无法可靠分离上身旋转');
  }
  return {links,basis};
}

/** 逆向读取每条链的净旋转。各节分摊不唯一，逐骨误差由重建实验单独测量。 */
export function neutralRotationReader(rig:RigBone[],clip:Clip,neutral:Record<string,Q>,warnings:Set<string>) {
  const plans:{links:Link[];basis:Basis;axes:MotionChannel[];split:(q:Q)=>V}[]=[];
  const names=new Set<string>();
  const overflow:{group:string;part:string;axis:string;bound:number;value:number}[]=[];
  for(const c of motionRotationChannels) {
    const axes=motionRotationChannels.filter(a=>a.group===c.group&&a.part===c.part);
    if(c!==axes[0]||(c.group==='waist'&&!clip.boneTracks['腰']?.length)) continue;
    try {
      const {links,basis}=controller(c,rig,warnings);
      if(!links.some(l=>clip.boneTracks[l.name]?.length)) continue;
      for(const l of links) names.add(l.name);
      const split=c.group==='left'||c.group==='right'?splitSwingTwist:quatToEulerDeg;
      plans.push({links,basis,axes,split});
    } catch(e) {
      warnings.add(`${c.group}.${c.part} 未覆盖：${String(e)}`);
    }
  }
  function read(frame:number) {
    const weights:BodyKey['weights']={};
    for(const {links,basis,axes,split} of plans) {
      let net=identity;
      for(const {name} of links) {
        const q=sampleBoneTrack(clip.boneTracks[name]??[],frame)?.rotation??identity;
        net=mul(net,mul(inv(neutral[name]??identity),q));
      }
      const angles=split(project(net,basis));
      for(const a of axes) {
        const value=angles[a.axis]*a.sign;
        const negative=value<0&&!!a.negative;
        const range=captureChannel(a);
        const limit=value<0?range.min:range.max;
        if(Math.abs(value)>limit+1e-4) warnings.add(`${a.group}.${negative?a.negative:a.positive} 超出权重范围`);
        // 同一轴正反向上限可能不同，分开统计，避免用首帧的上限判断全片。
        const hit=overflow.find(o=>o.group===a.group&&o.part===a.part&&o.axis===a.axis&&o.bound===limit);
        if(hit) hit.value=Math.max(hit.value,Math.abs(value));
        else overflow.push({group:a.group,part:a.part,axis:a.axis,bound:limit,value:Math.abs(value)});
        const group=weights[a.group]??={};
        group[negative?a.negative:a.positive]=limit?Math.min(1,Math.abs(value)/limit):0;
      }
    }
    return weights;
  }
  return {names,read,overflow};
}

/** 新建姿势：零权重相对 neutral，绝不套用精修的边界淡入淡出或读取用户轨道。 */
export function neutralRotationSolver(rig:RigBone[],neutral:Record<string,Q>,active:MotionChannel[],warnings:Set<string>,capture=false) {
  const groups=new Map<string,MotionChannel[]>();
  for(const c of active) {
    const id=c.group+c.part;
    groups.set(id,[...groups.get(id)??[],c]);
  }
  const plans=[...groups.values()].map(axes=>{
    const c=axes[0],arm=c.group==='left'||c.group==='right';
    const {links,basis}=controller(c,rig,warnings);
    // limit=false 的补充轴（如ひじ X）不参与椭圆摆动限幅。
    return {axes,links,basis,compose:arm?swingTwist:rotation,swing:axes.filter(a=>(!capture||captureChannel(a).limit!==false)&&a.limit!==false&&(!arm||a.axis!=='z'))};
  });
  return (value:(c:MotionChannel)=>number)=>{
    const joints={...neutral};
    for(const {axes,links,basis,compose,swing} of plans) {
      const angles={...zero};
      for(const c of axes) angles[c.axis]=degrees(capture?captureChannel(c):c,value(c));
      // 零权重严格恢复原始站姿；不再乘单位四元数并重复归一化。
      if(angles.x===0&&angles.y===0&&angles.z===0) {
        for(const link of links) joints[link.name]??=identity;
        continue;
      }
      limitSwing(angles,swing,warnings);
      let share=zero,previous=identity;
      for(const [j,link] of links.entries()) {
        share=j===links.length-1?full:add(share,link.share);
        const next=restore(compose({x:angles.x*share.x,y:angles.y*share.y,z:angles.z*share.z}),basis);
        joints[link.name]=mul(neutral[link.name]??identity,mul(inv(previous),next));
        previous=next;
      }
    }
    return joints;
  };
}

/** 允许承载逐节修正的躯干／头部骨名。仅 torso 与 head 组，臂部不参与。 */
export function correctionBones(rig:RigBone[]) {
  const names=new Set<string>();
  for(const c of motionRotationChannels) {
    if(c.part!=='torso'&&c.part!=='head') continue;
    try {
      for(const {name} of controller(c,rig).links) names.add(name);
    } catch { /* 该组不可用时不计入允许列表 */ }
  }
  return names;
}

export function upperBodyEdit(args:Record<string,unknown>,range:{start:number;end:number;fade:number},rig:RigBone[],index:(n:string)=>number,resolveTorso=()=>torsoChain(rig)):Edit {
  const {bodyKeys,mode}=args;
  const selected=curves(bodyKeys,range.start,range.end,mode);
  const hasTorso=selected.some(({c})=>c.part==='torso');
  if(args.torsoBone!==undefined&&selected.some(({c})=>c.part!=='torso')) throw Error('指定 torsoBone 时仅允许 torso 权重');
  const torsoPlan=hasTorso?selectTorso(resolveTorso(),args.torsoBone):undefined;
  for(const {c} of selected) {
    if(c.part==='torso') continue; // 已按播放映射检查，允许同部位折叠轨。
    for(const {name} of controller(c,rig).links) if(index(name)<0) throw Error(`请检查映射 ${name}`);
  }
  return {...range,op:'set_upper_body_pose',torsoPlan,mode:mode as 'add'|'set',bodyKeys:bodyKeys as BodyKey[]};
}

export function refineUpperBody(clip:Clip,e:Edit,start:number,end:number,rig:RigBone[]) {
  const {fade,mode}=e,span=end-start;
  if(!fade||!Number.isSafeInteger(fade)||fade<1||fade*2>span||span>600) throw Error('上身调整需 3–601 帧且容纳过渡');
  const groups=new Map<string,Curve[]>();
  for(const curve of curves(e.bodyKeys,start,end,mode)) {
    const id=curve.c.group+curve.c.part;
    groups.set(id,[...groups.get(id)??[],curve]);
  }
  const rotations:Record<string,Q[]>={},translations:Record<string,V[]>={},warnings=new Set<string>();
  for(const group of groups.values()) {
    const c=group[0].c,{links,basis}=controller(c,rig,warnings,e.torsoPlan);
    // center 写 センター，足ＩＫ 位移组写对应足ＩＫ 骨轨；都只改平移，不限幅。
    const ikBone=c.group==='leftFootIk'?'左足ＩＫ':c.group==='rightFootIk'?'右足ＩＫ':null;
    const translate=c.part==='center'||!!ikBone,bone=ikBone??'センター';
    const arm=c.group==='left'||c.group==='right';
    const compose=arm?swingTwist:rotation;
    const decompose=arm?splitSwingTwist:quatToEulerDeg;
    if(mode==='add'&&group.every(curve=>curve.keys.every(k=>k.value===0))) continue;
    if(group.some(({c})=>c.positive==='pronation')) warnings.add('前臂按未标定 ±80° 试姿，请复核掌向');
    if(translate) translations[bone]=[];
    else for(const {name} of links) rotations[name]=[];
    const samplers=links.map(l=>foldedSampler(clip,l.name,l.aliases));
    for(let i=0;i<=span;i++) {
      const frame=start+i,fadeWeight=envelope(i,span,fade);
      const old=links.map(({name})=>sampleBoneTrack(clip.boneTracks[name]??[],frame));
      const folded=samplers.map(sample=>sample?.(frame));
      const local=old.map((k,j)=>mul(identity,folded[j]?.rotation??k?.rotation??identity));
      const net=local.reduce(mul,identity);
      if(!fadeWeight) {
        if(translate) translations[bone].push(old[0]?.translation??zero);
        else links.forEach(({name},j)=>rotations[name].push(folded[j]?.primary(local[j])??old[j]?.rotation??identity));
        continue;
      }
      const current=translate?old[0]?.translation??zero:decompose(project(net,basis));
      const target={...current},swingAxes:Channel[]=[];
      for(const curve of group) {
        const {c}=curve,axis=c.axis,base=current[axis],value=sample(curve,frame);
        if(mode==='add'&&!value) continue;
        if(!translate&&!arm&&Math.abs(Math.abs(current.x)-90)<.1) throw Error(`${c.group} ${frame} 帧接近旋转奇点，无法可靠分轴`);
        if(!translate&&!(arm&&axis==='z')) swingAxes.push(c);
        const requested=mode==='add'?base+value:value;
        const lo=c.sign>0?-c.min:-c.max,hi=c.sign>0?c.max:c.min;
        const limited=translate?requested:Math.max(Math.min(base,lo),Math.min(Math.max(base,hi),requested));
        if(Math.abs(limited-requested)>1e-6) warnings.add(`${c.group}.${c.positive} 已限幅`);
        target[axis]=limited;
      }
      limitSwing(target,swingAxes,warnings);
      for(const {c:{axis}} of group) {
        const delta=target[axis]-current[axis];
        target[axis]=Math.abs(delta)<1e-9?current[axis]:current[axis]+delta*fadeWeight;
      }
      if(!translate&&target.x===current.x&&target.y===current.y&&target.z===current.z) {
        links.forEach(({name},j)=>rotations[name].push(folded[j]?.primary(local[j])??old[j]?.rotation??identity));
        continue;
      }
      if(translate) {translations[bone].push(target);continue;}
      // 对前缀净姿态逐步施加差额，最后一个前缀严格等于目标；不重建原有逐节曲率。
      let prefix=identity,previous=identity,share=zero;
      for(const [j,link] of links.entries()) {
        prefix=mul(prefix,local[j]);
        share=add(share,link.share);
        const fraction=j===links.length-1?full:share;
        const angles={...current};
        for(const a of ['x','y','z'] as const) angles[a]+=(target[a]-current[a])*fraction[a];
        const correction=restore(mul(compose(angles),inv(compose(current))),basis);
        const next=mul(correction,prefix);
        const joint=mul(inv(previous),next);
        rotations[link.name].push(folded[j]?.primary(joint)??joint);
        previous=next;
      }
    }
  }
  if(!Object.keys(rotations).length&&!Object.keys(translations).length) return {clip,warnings:[]};
  return {clip:applyPatch(clip,start,end,{rotations,translations}),warnings:[...warnings]};
}
