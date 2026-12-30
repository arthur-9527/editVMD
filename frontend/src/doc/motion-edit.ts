import type { AdvancedWrite, Patch } from './pose-tracks.ts';
import type { MotionTarget } from './motion-target.ts';
import { refineHand, type RigBone } from './hand-refine.ts';
import type { HandPreset, HandWeightKey } from './hand-weights.ts';
import { refineUpperBody, type BodyKey } from './upper-body-pose.ts';
import { refineToe, type ToeWeightKey } from './toe-pose.ts';
import { setInitialPose, type InitialPreset } from './initial-pose.ts';
import { makeBoneKeyframe, sampleBoneTrack, sampleMorphTrack, maxFrameOf } from './clip-ops.ts';
import { stateAt } from './motion-target.ts';
import { linearInterpolation, type BoneKeyframe, type Clip, type Quat4, type Vec3Like } from './types.ts';
import { eulerDegToQuat } from '../lib/animation.ts';
import { rdpQuat, rdpVec3 } from './simplify-rdp.ts';

/** 操作的 start/end 均包含，按上一项输出的帧域解释。 */
export interface Edit {
  op: 'retime'|'hold'|'reverse'|'repeat'|'scale_motion'|'rotate'|'mirror'|'copy'|'shift'|'morph'|'repair'|'smooth'|'bake'|'path'|'overlay'|'pin'|'seam'|'replace'|'reduce'|'thumbs_up'|'finger_pose'|'lift_wrist'
    |'move_effector'|'orient_palm'|'adjust_joint_pose'|'set_hand_shape'|'set_upper_body_pose'|'set_toe_pose'|'set_initial_pose'|AdvancedWrite;
  // 仅精修会话内部使用，不接受来自 RPC 的 patch。
  patch?:Patch; sourceReceipt?:MotionTarget; sourceEnd?:number; report?:Record<string,unknown>;
  mode?: 'set'|'add'; bodyKeys?: BodyKey[]; torsoPlan?: import('./torso-chain.ts').TorsoPlan;
  preset?: HandPreset; initialPreset?: InitialPreset; handKeys?: HandWeightKey[]; toeKeys?: ToeWeightKey[];
  // full：左右满量程 180°、不锁转身；仅由 tools.ts 分发器标记，未标记的内部操作保持旧 ±15°。
  toeRange?:'full';
  side?: '左'|'右'|'双'; height?: number; joints?:Record<string,Quat4>;
  rotationDeg?: number; positionError?: number;
  start?: number; end?: number; bones?: string[]; morphs?: string[];
  speed?: number; durationRatio?: number; anchor?: number; beat?: number; ease?: boolean;
  factor?: number; frames?: number; weight?: number; vector?: Vec3Like;
  fade?: number; sourceId?: string; sourceStart?: number;
  reference?: number; axis?: 'x'|'y'|'z'; translation?: boolean;
}

export function parseFrames(input:string) {
  const m = /^\s*(\d+)\s*(?:-|–|~|至)\s*(\d+)\s*$/.exec(input);
  if (!m || !Number.isSafeInteger(Number(m[2])) || +m[2]<+m[1]) throw Error('请输入起止帧，例如 30-90');
  return {start:+m[1],end:+m[2]};
}
function numberIn(n:unknown, min:number, max:number, name:string) {
  if (typeof n!=='number'||!Number.isFinite(n)||n<min||n>max) throw Error(`${name} 应在 ${min} 到 ${max} 之间`);
  return n;
}
function integer(n:unknown,min:number,max:number) {
  if (!Number.isSafeInteger(n)) throw Error('需要整数帧');
  return numberIn(n,min,max,'帧');
}
function names(list?:string[]) {
  if (list===undefined) return [];
  if (!Array.isArray(list)||list.some(n=>typeof n!=='string'||!n.trim()||n in Object.prototype)) throw Error('无效轨道名');
  return [...new Set(list)];
}
function vector(v?:Vec3Like) {
  if (!v || ![v.x,v.y,v.z].every(n=>Number.isFinite(n)&&Math.abs(n)<=10000)) throw Error('需要有限的 x,y,z');
  return v;
}
function mul(a:Quat4,b:Quat4) {
  return {x:a.w*b.x+a.x*b.w+a.y*b.z-a.z*b.y,y:a.w*b.y-a.x*b.z+a.y*b.w+a.z*b.x,
    z:a.w*b.z+a.x*b.y-a.y*b.x+a.z*b.w,w:a.w*b.w-a.x*b.x-a.y*b.y-a.z*b.z};
}
function centerPose(read:(f:number)=>BoneKeyframe,a:number,b:number) {
  const ref=read(a).rotation;
  const sum={x:0,y:0,z:0,w:0}, translation={x:0,y:0,z:0};
  for (let f=a;f<=b;f++) {
    const {rotation:q,translation:p}=read(f);
    const dot=q.x*ref.x+q.y*ref.y+q.z*ref.z+q.w*ref.w;
    if (Math.abs(dot)<1e-6) throw Error('跨半圈旋转，请分段或明确指定基准帧');
    for (const key of ['x','y','z','w'] as const) sum[key]+=q[key]*Math.sign(dot);
    for (const key of ['x','y','z'] as const) translation[key]+=p[key]/(b-a+1);
  }
  const norm=Math.hypot(sum.x,sum.y,sum.z,sum.w);
  for (const key of ['x','y','z','w'] as const) sum[key]/=norm;
  return {rotation:sum,translation};
}
function scalePose(k:BoneKeyframe,base:ReturnType<typeof centerPose>,e:Edit) {
  const factor=numberIn(e.factor,0,5,'幅度');
  const {x,y,z,w}=base.rotation;
  const relative=mul({x:-x,y:-y,z:-z,w},k.rotation);
  if (e.axis && !['x','y','z'].includes(e.axis)) throw Error('局部轴无效');
  const v={...relative};
  if (e.axis) v[e.axis]*=factor;
  const length=Math.hypot(v.x,v.y,v.z);
  const angle=Math.atan2(Math.hypot(relative.x,relative.y,relative.z),Math.abs(relative.w));
  const gain=e.axis ? angle/Math.max(1e-12,Math.hypot(relative.x,relative.y,relative.z))*length : angle*factor;
  const m=length ? (relative.w<0?-1:1)*Math.sin(gain)/length : 0;
  const rotation=mul(base.rotation,{x:m*v.x,y:m*v.y,z:m*v.z,w:Math.cos(gain)});
  const translation={...k.translation};
  if (e.translation===true) for (const key of ['x','y','z'] as const) {
    if (!e.axis||e.axis===key) translation[key]+=(translation[key]-base.translation[key])*(factor-1);
  }
  return {...k,rotation,translation};
}
function opposite(n:string) { return n.replace(/^[左右]/,s=>s==='左'?'右':'左'); }
function reflect(k:BoneKeyframe) {
  const {rotation:q,translation:v}=k;
  return {...k,boneName:opposite(k.boneName),translation:{...v,x:-v.x},rotation:{...q,y:-q.y,z:-q.z}};
}
function between(a:BoneKeyframe,b:BoneKeyframe,t:number) {
  return sampleBoneTrack([{...a,frame:0},{...b,frame:1,interpolation:linearInterpolation()}],t)!;
}

/** 将输出帧反映射回输入，所有同步轨共用，场景轨保留原时间。 */
function timeMap(e:Edit,a:number,b:number,last:number,partial:boolean) {
  const span=b-a;
  let width=span;
  if (e.op==='hold') width=integer(e.frames,1,36000);
  if (e.op==='repeat') width=(span+1)*integer(e.frames,2,100)-1;
  if (e.op==='retime') {
    if (!span) throw Error('单帧不可变速');
    if ([e.speed,e.durationRatio,e.beat].filter(v=>v!==undefined).length!==1) throw Error('请指定 speed、durationRatio 或 beat 之一');
    width=e.beat!==undefined ? integer(e.beat,a+1,a+36000)-a : Math.round(span*(e.speed!==undefined ? 1/numberIn(e.speed,0.01,100,'速度') : numberIn(e.durationRatio,0.01,100,'时长倍率')));
    if (width<1) throw Error('变速后没有可用跨度');
  }
  const delta=width-span, stop=a+width;
  const anchor=e.anchor===undefined?undefined:integer(e.anchor,b+1,last);
  if (anchor!==undefined && anchor<=stop) throw Error('锚点前没有补偿空间');
  if (partial && delta && anchor===undefined) throw Error('局部变速需要补偿锚点 anchor');
  const at=(f:number)=>{
    if (f<a) return f;
    if (f>stop) return anchor===undefined ? f-delta : f>=anchor ? f : b+(f-stop)*(anchor-b)/(anchor-stop);
    if (e.op==='hold') return a;
    if (e.op==='repeat') return a+(f-a)%(span+1);
    if (e.op==='reverse') return b-(f-a);
    if (e.op!=='retime') return f;
    if (!width) return a;
    const u=(f-a)/width;
    return a+span*(e.ease ? u*u*(3-2*u) : u);
  };
  return {at,stop,last:last+(anchor===undefined?delta:0),delta};
}

/** 面板按最终候选帧反查原帧。局部时间映射只对相关轨道有效。 */
export function comparisonFrames(operations:Edit[], from:number, to:number, index:number) {
  const selected=operations[index];
  if (!selected) throw Error('操作索引无效');
  const channels=(e:Edit)=>[...(e.bones??[]).map(n=>'b:'+n),...(e.morphs??[]).map(n=>'m:'+n)];
  const focus=channels(selected);
  let last=to-1;
  const maps=operations.map(e=>{
    const start=e.start??from;
    const end=e.op==='hold'?start:e.end??last;
    const scope=channels(e);
    const relevant=!scope.length || !focus.length || scope.some(n=>focus.includes(n));
    const map=timeMap(e,start,end,last,scope.length>0);
    last=map.last;
    const shift=e.op==='shift'?e.frames!:0;
    return {start:start+shift,end:map.stop+shift,at:(frame:number)=>{
      if (!relevant) return frame;
      if (!shift) return map.at(frame);
      if (frame>=start+shift && frame<=end+shift) return frame-shift;
      return frame>=start && frame<=end ? (shift>0?start:end) : frame;
    }};
  });
  const step=maps[index];
  // 后续变速、倒放、重复都可能改变该步所在的最终帧区间。
  const matching:number[]=[];
  for(let f=from;f<=last;f++) {
    let t=f;
    for(let i=maps.length-1;i>index;i--) t=maps[i].at(t);
    if(t>=step.start && t<=step.end) matching.push(f);
  }
  if (!matching.length) throw Error('该操作在最终候选中没有对应帧');
  const editedFrames=Array.from({length:4},(_,i)=>matching[Math.round((matching.length-1)*i/3)]);
  const frames=editedFrames.map(f=>Math.round(maps.reduceRight((t,m)=>m.at(t),f)));
  return {frames,editedFrames};
}

function discrete<T extends {frame:number}>(keys:T[],times:number[],value:(k:T)=>boolean) {
  const out:T[]=[];
  let prev:T|undefined;
  const seen=new Set<T>();
  times.forEach((t,frame)=>{
    const k=stateAt(keys,t);
    if (k) seen.add(k);
    if ((k ? value(k):true)!==(prev ? value(prev):true) || (k && !prev)) {
      if (!k) {
        const base=out.at(-1)!;
        out.push({...base,frame,...('enabled' in base?{enabled:true}:{visible:true})});
      } else out.push({...k,frame});
    }
    prev=k;
  });
  if (keys.some((k,i)=>!seen.has(k)&&value(k)!==(i ? value(keys[i-1]):true))) throw Error('IK 或显示开关冲突，请降低速度');
  return out;
}

/** 两组 RDP 索引合并后插值端点可能改变，逐帧回测，超差保留密集段。 */
function reduceKeys(dense: BoneKeyframe[], start: number, end: number, edit: Edit) {
  const angle = numberIn(edit.rotationDeg ?? 0.5, 0, 10, '角度容差');
  const distance = numberIn(edit.positionError ?? 0.01, 0, 1, '位移容差');
  const segment = dense.slice(start, end + 1);
  const keep = new Set([
    ...rdpQuat(segment.map(k => k.rotation), angle),
    ...rdpVec3(segment.map(k => k.translation), distance),
  ]);
  const keys = segment.filter((_, i) => keep.has(i));
  for (const key of segment) {
    const got = sampleBoneTrack(keys, key.frame)!;
    const a = key.rotation, b = got.rotation;
    const dot = Math.abs(a.x*b.x + a.y*b.y + a.z*b.z + a.w*b.w);
    const p = key.translation, q = got.translation;
    if (Math.acos(Math.min(1, dot))*360/Math.PI > angle + 1e-6 ||
        Math.hypot(p.x-q.x, p.y-q.y, p.z-q.z) > distance + 1e-8) return dense;
  }
  return dense.slice(0, start).concat(keys, dense.slice(end+1));
}

export function editMotion(clip:Clip,e:Edit,source?:Clip,rig?:RigBone[]):{clip:Clip;start:number;end:number;delta:number;warnings?:string[]} {
  const last=clip.frameCount, a=integer(e.start??0,0,last), b=e.op==='hold'?a:integer(e.end??last,a,last);
  if (e.op==='set_initial_pose') return setInitialPose(clip,e,a,b,rig);
  if (['thumbs_up','finger_pose','lift_wrist','move_effector','orient_palm','adjust_joint_pose','set_hand_shape'].includes(e.op)) {
    if (!rig?.length) throw Error('手部精修需要加载模型');
    return {clip:refineHand(clip,e,a,b,rig),start:a,end:b,delta:0};
  }
  if (e.op==='set_upper_body_pose') {
    if(!rig?.length) throw Error('上身精修需要加载模型');
    return {...refineUpperBody(clip,e,a,b,rig),start:a,end:b,delta:0};
  }
  if (e.op==='set_toe_pose') {
    if (!rig?.length) throw Error('足部精修需要加载模型');
    return {clip:refineToe(clip,e,a,b,rig),start:a,end:b,delta:0};
  }
  const timing=['retime','hold','repeat','reverse'].includes(e.op);
  const selected=e.bones!==undefined||e.morphs!==undefined;
  const bones=names(!selected&&timing?Object.keys(clip.boneTracks):e.bones);
  const morphs=names(!selected&&timing?Object.keys(clip.morphTracks):e.morphs);
  if (!bones.length&&!morphs.length&&(!timing||selected)) throw Error('需要明确选择骨骼或表情轨道');
  if (morphs.length&&!timing&&!['morph','shift','replace','bake'].includes(e.op)) throw Error('该操作不支持表情');
  if (bones.length&&e.op==='morph') throw Error('表情编辑禁止传入骨骼');
  const map=timeMap(e,a,b,last,selected);
  const result=(next:Clip)=>({clip:next,start:a,end:timing&&e.side&&e.anchor!==undefined?e.anchor:map.stop,delta:map.last-last});
  if (e.op==='retime'&&!map.delta&&!e.ease) return result(clip);
  if ((map.last+1)*(1+bones.length+morphs.length+Object.keys(clip.ikTracks).length)>300000) throw Error('采样量过大，请缩小目标');
  const out={...clip,boneTracks:{...clip.boneTracks},morphTracks:{...clip.morphTracks}};
  const times=Array.from({length:map.last+1},(_,i)=>map.at(i));
  const shift=e.op==='shift'?integer(e.frames,-last,last):0;
  if (shift && (a+shift<0||b+shift>last)) throw Error('错峰越界');
  const scaling=e.op==='scale_motion';
  if (scaling && a===b) throw Error('单帧请使用旋转偏移');
  if (scaling && e.factor===1) return result(clip);
  const requestedFade=integer(e.fade??(scaling?Math.min(3,Math.floor((b-a)/2)):0),0,Math.ceil((b-a)/2));
  // 偶数帧的表情区间也要留出达到目标权重的帧。
  const fade=e.op==='morph'?Math.min(requestedFade,Math.floor((b-a)/2)):requestedFade;
  const gain=(i:number)=>{
    if (!fade) return 1;
    const t=scaling?Math.min(1,a?(i-a)/fade:1,b<last?(b-i)/fade:1):Math.min(1,(i-a+1)/(fade+1),(b-i+1)/(fade+1));
    return t*t*(3-2*t);
  };
  const src=integer(e.sourceStart??0,0,source?.frameCount??last);
  if (e.op==='shift'&&!shift) return result(clip);
  if (e.op==='replace' && (!source || src+b-a>source.frameCount)) throw Error('替换源缺失或长度不足');
  const shifted=(f:number)=>f>=a+shift&&f<=b+shift?f-shift:f>=a&&f<=b?(shift>0?a:b):f;
  const pending=new Set(bones);
  if (e.op==='mirror') for (const n of bones) pending.add(opposite(n));
  for (const n of pending) {
    const original=clip.boneTracks[n];
    const flip:boolean=e.op==='copy'||e.op==='mirror';
    const dest=flip?opposite(n):n;
    if (e.op==='copy'&&(dest===n||pending.has(dest))) throw Error('复制请只选一侧');
    if (!original?.length && e.op!=='replace' && !(e.op==='mirror'&&clip.boneTracks[dest]?.length)) throw Error(`缺少骨骼轨 ${n}`);
    if (flip&&a===0&&b===last&&!fade) {
      if (original?.length) out.boneTracks[dest]=original.map(reflect);
      else delete out.boneTracks[dest];
      continue;
    }
    const read=(f:number)=>sampleBoneTrack(original??[],f)??makeBoneKeyframe(n,f);
    const base=read(a);
    const reference=scaling ? (e.reference===undefined?centerPose(read,a,b):read(integer(e.reference,a,b))) : base;
    let moved=false;
    out.boneTracks[dest]=times.map((t,frame)=>{
      let k=read(t);
      if (e.op==='shift') k=read(shifted(frame));
      else if (!timing) {
        const before=flip?(sampleBoneTrack(clip.boneTracks[dest]??[],frame)??makeBoneKeyframe(dest,frame)):k;
        if (frame<a||frame>b) k=before;
        else {
          const u=(frame-a)/Math.max(1,b-a);
          switch (e.op) {
            case 'bake': case 'reduce': break;
            case 'mirror': case 'copy': k=reflect(k); break;
            case 'repair':
              if (a===0||b===last) throw Error('修复需要前后可信帧');
              k=between(read(a-1),read(b+1),(frame-a+1)/(b-a+2)); break;
            case 'smooth': k=between(k,between(read(frame-1),read(frame+1),0.5),numberIn(e.factor??0.5,0,1,'平滑')); break;
            case 'seam': k=between(k,read(integer(e.sourceStart??0,0,last)),u*u*(3-2*u)); break;
            case 'pin': k={...k,translation:base.translation}; break;
            case 'scale_motion': k=scalePose(k,reference,e); break;
            case 'path': case 'rotate': case 'overlay': {
              const {x,y,z}=vector(e.vector),v=k.translation;
              k=e.op==='path'?{...k,translation:{x:v.x+x*u,y:v.y+y*u,z:v.z+z*u}}:{...k,rotation:mul(k.rotation,eulerDegToQuat(x,y,z))}; break;
            }
            case 'replace': {
              const other=sampleBoneTrack(source!.boneTracks[n]??[],src+frame-a);
              if (!other) throw Error(`替换源缺少 ${n}`);
              k=other; break;
            }
            default: throw Error('未知编辑操作');
          }
          if (fade) k=between(before,k,gain(frame));
          if (scaling) {
            const q=before.rotation,p=k.rotation;
            const sign=q.w*p.w+q.x*p.x+q.y*p.y+q.z*p.z<0?-1:1;
            moved ||= Math.hypot(q.w-sign*p.w,q.x-sign*p.x,q.y-sign*p.y,q.z-sign*p.z)>1e-6 ||
              (e.translation===true && Math.hypot(k.translation.x-before.translation.x,k.translation.y-before.translation.y,k.translation.z-before.translation.z)>1e-6);
            if (!e.translation) k={...k,translation:before.translation};
          }
        }
      }
      return {...k,boneName:dest,frame,interpolation:linearInterpolation()};
    });
    if (e.op==='reduce') {
      const reduced=reduceKeys(out.boneTracks[n],a,b,e);
      out.boneTracks[n]=reduced.length<original.length?reduced:original;
    }
    if (scaling&&!moved) out.boneTracks[n]=original;
  }
  if (e.op==='mirror') {
    out.ikTracks={...clip.ikTracks};
    for (const name of pending) {
      const keys=clip.ikTracks[name]??[],dest=opposite(name);
      if (a===0&&b===last) {
        if (keys.length) out.ikTracks[dest]=keys.map(k=>({...k,ikName:dest}));
        else delete out.ikTracks[dest];
      } else if (keys.length||clip.ikTracks[dest]?.length) {
        const previous=clip.ikTracks[dest]??[];
        const next=previous.filter(k=>k.frame<a||k.frame>b+1);
        next.push({frame:a,enabled:stateAt(keys,a)?.enabled??true,ikName:dest});
        for (const k of keys) if (k.frame>a&&k.frame<=b) next.push({...k,ikName:dest});
        if (b<last) next.push({frame:b+1,enabled:stateAt(previous,b+1)?.enabled??true,ikName:dest});
        out.ikTracks[dest]=next.sort((x,y)=>x.frame-y.frame);
      }
    }
  }
  for (const n of morphs) {
    const track=clip.morphTracks[n]??[];
    if (!track.length&&!['morph','replace'].includes(e.op)) throw Error(`缺少表情轨 ${n}`);
    const read=(t:number)=>sampleMorphTrack(track,t)??0;
    const next=times.map((t,frame)=>{
      let weight=read(e.op==='shift'?shifted(frame):t);
      if (frame>=a&&frame<=b&&(e.op==='morph'||e.op==='replace')) {
        const v=e.op==='replace'?sampleMorphTrack(source!.morphTracks[n]??[],src+frame-a):e.weight;
        weight+=(numberIn(v,0,1,'表情权重')-weight)*gain(frame);
      }
      return {morphName:n,frame,weight};
    });
    let j=0;
    if (e.op==='retime') for (let i=1;i<track.length-1;i++) {
      const {weight:w,frame:f}=track[i];
      if ((w-track[i-1].weight)*(w-track[i+1].weight)<=0) continue;
      while (j<times.length && times[j]<f) j++;
      if (j===times.length||Math.min(Math.abs(next[j].weight-w),Math.abs((next[j-1]?.weight??0)-w))>0.05) throw Error(`表情 ${n} 第 ${f} 帧峰值丢失`);
    }
    out.morphTracks[n]=next;
  }
  if (timing&&!selected) {
    out.ikTracks=Object.fromEntries(Object.entries(clip.ikTracks).map(([n,keys])=>[n,discrete(keys,times,k=>k.enabled)]));
    out.visibility=discrete(clip.visibility,times,k=>k.visible);
    out.frameCount=Math.max(map.last,maxFrameOf({...out,frameCount:0}));
  }
  return result(out);
}
