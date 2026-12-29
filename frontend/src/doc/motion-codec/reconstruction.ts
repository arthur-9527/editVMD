import { parseVmd, writeVmd } from '../../io/vmd.ts';
import { sampleBoneTrack } from '../clip-ops.ts';
import { identity, length, rigPose, sub } from '../hand-refine.ts';
import type { Clip, Quat4, Vec3Like as V } from '../types.ts';
import { sides, type Side } from './curves.ts';
import { decodeMotionWeights, ReachError, type RigContext } from './decoder.ts';
import { encodeMotionWeights, lockContacts, playbackTorso, type Contact } from './encoder.ts';
import type { SampleFrame } from './experiment.ts';
import type { MotionIR } from './protocol.ts';
import { levels, sparsify, type SparseLevel } from './sparse.ts';

function angle(a:Quat4,b:Quat4) {
  const norm=(q:Quat4)=>Math.hypot(q.x,q.y,q.z,q.w);
  const dot=Math.abs(a.x*b.x+a.y*b.y+a.z*b.z+a.w*b.w)/(norm(a)*norm(b));
  if (!Number.isFinite(dot)) throw Error('无效旋转');
  return 360/Math.PI*Math.acos(Math.min(1,dot));
}

function stats(values:{value:number;bone:string;frame:number}[]) {
  values.sort((a,b)=>a.value-b.value);
  const {value:max,bone,frame}=values[values.length-1];
  return {mean:values.reduce((sum,x)=>sum+x.value,0)/values.length,
    p95:values[Math.ceil(.95*values.length)-1].value,max,bone,frame};
}

type Points=Record<string,V>;
// 平地足首代理：按静止骨架标高而非素材首帧判定，允许起始已抬脚。
export function observe(frames:Points[],side:Side,ankle:string,ground:number,L:number) {
  const contacts:Contact[]=[];
  const landings:{side:Side;frame:number}[]=[];
  let airborne=false;
  for (let f=0;f<frames.length;f++) {
    const a=frames[f][ankle];
    if (a.y-ground>.03*L) airborne=true;
    if (f+4>frames.length) continue;
    const stable=frames.slice(f,f+4).every(row=>Math.abs(row[ankle].y-ground)<=.006*L&&length(sub(row[ankle],a))<=.001*L);
    if (!stable) continue;
    const prev=contacts.at(-1);
    if (prev&&prev.to>=f) prev.to=f+4;
    else contacts.push({side,from:f,to:f+4});
    if (airborne) landings.push({side,frame:f});
    airborne=false;
  }
  return {contacts,landings};
}

export function runReconstruction(source:Clip,rig:RigContext,sample:SampleFrame,options:{sparse?:boolean}={}) {
  const encoded=encodeMotionWeights(source,rig);
  if (encoded.kind==='partial') return encoded;
  const {ir,joints,space,omitted,overflow}=encoded;
  const warnings=new Set(encoded.warnings);
  const rest=rigPose(rig.bones);
  function arm(prefix:string) {
    const elbow=rest(prefix+'ひじ').p;
    const n=length(sub(rest(prefix+'腕').p,elbow))+length(sub(rest(prefix+'手首').p,elbow));
    if (!(n>0&&Number.isFinite(n))) throw Error(`${prefix}臂长无效`);
    return n;
  }
  const scales:Record<string,number>={'左手首':arm('左'),'右手首':arm('右'),
    [space.left.ankle]:space.left.length,[space.right.ankle]:space.right.length};
  const mappedSource=playbackTorso(source,rig);
  const has=(name:string)=>rig.bones.some(b=>b.name===name);
  const probes:Record<string,number>={...scales};
  if(has('頭')) probes['頭']=space.L;
  for(const prefix of ['左','右']) {
    for(const part of ['肩','ひじ','ひざ','つま先']) if(has(prefix+part)) {
      probes[prefix+part]=part==='肩'||part==='ひじ'?arm(prefix):space.L;
    }
  }
  const facing=['頭','左手首','右手首',has('上半身2')?'上半身2':'上半身'].filter(has);
  const indices=['センター',...Object.keys(probes)].map(bone=>({bone,i:3*rig.bones.findIndex(b=>b.name===bone)}));
  function measure(clip:Clip) {
    const frames=Array.from({length:source.frameCount+1},(_,f)=>{
      const {positions,evaluatedFrame}=sample(clip,f);
      if (evaluatedFrame!==f) throw Error(`引擎未到达第 ${f} 帧`);
      const row:Points={};
      for (const {bone,i} of indices) {
        const p={x:positions[i],y:positions[i+1],z:positions[i+2]};
        if (!Number.isFinite(length(p))) throw Error(`${bone} 第 ${f} 帧骨点无效`);
        row[bone]=p;
      }
      return row;
    });
    const feet=sides.map(s=>observe(frames,s,space[s].ankle,space[s].ankleRest.y,space.L));
    const contacts=feet.flatMap(x=>x.contacts).sort((a,b)=>a.from-b.from);
    const landings=feet.flatMap(x=>x.landings).sort((a,b)=>a.frame-b.frame);
    return {frames,contacts,landings};
  }
  const original=measure(source);
  const {contacts,landings}=original;
  function drift(frames:Points[],{from,to,side}:Contact) {
    const bone=space[side].ankle;
    let max=0,frame=from;
    for (let f=from;f<to;f++) {
      const d=sub(frames[f][bone],frames[from][bone]);
      const value=Math.hypot(d.x,d.z)/space.L;
      if (value>max) {max=value;frame=f;}
    }
    return {max,frame};
  }
  function reload(clip:Clip) {
    const parsed=parseVmd(writeVmd(clip));
    if (parsed.warnings.length||parsed.clip.frameCount!==source.frameCount) throw Error(`VMD 重载异常或时长改变：${parsed.warnings.join('；')}`);
    for (const side of sides) {
      const name=space[side].ik;
      if (!parsed.clip.boneTracks[name]?.length||parsed.clip.ikTracks[name]?.some(k=>!k.enabled)) throw Error(`${name} 重载状态异常`);
    }
    return parsed.clip;
  }
  function compare(name:'R0'|'R1a'|'R1b'|'R2'|'same-model',candidate:Clip) {
    const result=measure(candidate);
    const mapped=playbackTorso(candidate,rig);
    const angles=[],positions=[],centers=[];
    const traces=new Map(Object.keys(probes).map(bone=>[bone,[] as number[]]));
    const directions=new Map(facing.map(bone=>[bone,[] as number[]]));
    const rotation=(clip:Clip,bone:string,f:number)=>sampleBoneTrack(clip.boneTracks[bone]??[],f)?.rotation??identity;
    for (const [frame,row] of result.frames.entries()) {
      const ref=original.frames[frame];
      for (const bone of joints) angles.push({bone,frame,value:angle(rotation(mappedSource,bone,frame),rotation(mapped,bone,frame))});
      for (const [bone,n] of Object.entries(scales)) positions.push({bone,frame,value:length(sub(row[bone],ref[bone]))/n});
      // 世界位置与相对中心姿势分别计算，取较大者，避免根位移抵消局部偏差。
      for(const [bone,values] of traces) {
        const delta=sub(row[bone],ref[bone]);
        values.push(Math.max(length(delta),length(sub(delta,sub(row['センター'],ref['センター']))))/probes[bone]);
      }
      const a=rigPose(rig.bones,mappedSource,frame),b=rigPose(rig.bones,mapped,frame);
      for(const [bone,values] of directions) values.push(angle(a(bone).q,b(bone).q));
      centers.push({bone:'センター',frame,value:length(sub(row['センター'],ref['センター']))/space.L});
    }
    const segments=contacts.map(c=>{
      const {max,frame}=drift(result.frames,c);
      return {...c,original:drift(original.frames,c).max,candidate:max,frame};
    });
    const extraDrift=Math.max(0,...segments.map(c=>c.candidate-c.original));
    // 每个足端点（左/右）的实际最大滑移；无接触段时为 0，仅表示未测。
    const endpointMax=Object.fromEntries(sides.map(s=>[s,Math.max(0,...segments.filter(c=>c.side===s).map(c=>c.candidate))])) as Record<Side,number>;
    const exactEvents=landings.length===result.landings.length&&landings.every((x,i)=>x.side===result.landings[i].side&&Math.abs(x.frame-result.landings[i].frame)<=1)
      &&contacts.length===result.contacts.length&&contacts.every((x,i)=>{
        const y=result.contacts[i];
        return x.side===y.side&&Math.abs(x.from-y.from)<=1&&Math.abs(x.to-y.to)<=1;
      });
    const angular=angles.length?stats(angles):null,position=stats(positions),center=stats(centers);
    const pure=name==='R1a'||name==='R1b'||name==='R2';
    const checks=[...traces].map(([bone,values])=>{
      const limit=/足首|つま先/.test(bone)?.02:.05;
      let run=0,longest=0;
      for(const v of values) {run=v>.10?run+1:0;longest=Math.max(longest,run);}
      const metric=stats(values.map((value,frame)=>({value,frame,bone})));
      return {...metric,limit,longest,ok:metric.p95<=limit&&longest<3};
    });
    const orientation=[...directions].map(([bone,values])=>stats(values.map((value,frame)=>({value,frame,bone}))));
    // 仅原地双脚微动允许接触分类抖动。步态、离地、明显下沉或持续滑动都不降级。
    const quiet=pure&&!exactEvents&&contacts.length>0&&result.contacts.length>0&&
      !landings.length&&!result.landings.length&&extraDrift<=.01&&sides.every(side=>{
        const {ankle,ankleRest}=space[side];
        return original.frames.every((ref,f)=>{
          const a=ref[ankle],b=result.frames[f][ankle];
          return Math.abs(a.y-b.y)<=.01*space.L&&[original.frames,result.frames].every(rows=>
            Math.abs(rows[f][ankle].y-ankleRest.y)<=.02*space.L&&length(sub(rows[f][ankle],rows[0][ankle]))<=.02*space.L);
        });
      });
    const eventsOk=exactEvents||quiet;
    const shapeOk=pure?checks.every(x=>x.ok)&&orientation.every(x=>x.p95<=10):position.mean<=.02&&angular!==null&&angular.mean<=2;
    const pass=eventsOk&&contacts.length>0&&extraDrift<=.01&&center.max<=.02&&angular!==null&&shapeOk;
    const failedFrames=new Set<number>();
    if (name==='R2'&&!pass) {
      if (center.max>.02) failedFrames.add(center.frame);
      for (const x of checks) if (!x.ok) failedFrames.add(x.frame);
      for (const x of orientation) if (x.p95>10) failedFrames.add(x.frame);
      for (const s of segments) if (s.candidate-s.original>.01) failedFrames.add(s.frame);
      if (!eventsOk) {
        // 触地由四帧窗口判定；同时修复漏检和误检，to 是开区间边界。
        const window=(start:number)=>{
          for (let f=Math.max(0,start);f<Math.min(start+4,result.frames.length);f++) failedFrames.add(f);
        };
        for (const [a,b] of [[contacts,result.contacts],[result.contacts,contacts]]) {
          for (const s of a) if (!b.some(t=>t.side===s.side&&Math.abs(t.from-s.from)<=1&&Math.abs(t.to-s.to)<=1)) {
            window(s.from); window(s.to-4);
          }
        }
        for (const s of [...landings,...result.landings]) window(s.frame);
      }
    }
    return {name,pass,failedFrames:[...failedFrames].sort((a,b)=>a-b),angle:angular,position,center,eventsOk,quiet,checks,orientation,landings:result.landings,extraDrift,endpointMax,segments,
      // 候选片段的实际接触区间，供对话与源区间对比。
      candidateContacts:result.contacts};
  }
  function rebuild(weights:MotionIR) {
    const decoded=decodeMotionWeights(weights,rig,'reconstruct');
    for (const w of decoded.diagnostics.warnings) warnings.add(w);
    return {clip:decoded.clip,reloaded:reload(decoded.clip)};
  }
  /**
   * 同模型结果：R1a 只含被覆盖关节的旋转，未覆盖轨（腿、足ＩＫ 旋转、手指）
   * 及表情／显隐／IK 全部丢失。这里从 R1a 解码片段出发，把未覆盖轨从源补回
   * （新关键帧数组，不与源对象别名），被覆盖关节若任一帧角度误差 >2° 则按源旋转
   * 回退（保留解码平移）。随后经 VMD 往返用同一套标准独立对比。
   */
  const fallback:string[]=[];
  function sameModel(base:Clip) {
    const clip=structuredClone(source);
    const controls=new Set(['センター',space.left.ik,space.right.ik]);
    for (const bone of new Set([...joints,...controls])) {
      // 多轨合并的旋转已包含别名贡献，同模型版保留整组来源，避免重复叠加。
      if(mappedSource.boneTracks[bone]!==source.boneTracks[bone]) continue;
      const src=clip.boneTracks[bone],keys=base.boneTracks[bone];
      if (!src?.length||!keys?.length) continue;
      const samples=keys.map(k=>sampleBoneTrack(src,k.frame)!);
      const keepRotation=!joints.includes(bone)||keys.some((k,i)=>angle(samples[i].rotation,k.rotation)>2);
      if (keepRotation&&joints.includes(bone)) fallback.push(bone);
      if (keepRotation&&!controls.has(bone)) continue;
      clip.boneTracks[bone]=keys.map((k,i)=>({...k,
        rotation:{...(keepRotation?samples[i].rotation:k.rotation)},
        translation:{...(controls.has(bone)?k.translation:samples[i].translation)}}));
    }
    return clip;
  }
  const r0=compare('R0',reload(source));
  const r1aRun=rebuild(ir);
  const r1a=compare('R1a',r1aRun.reloaded);
  const locked=lockContacts(ir,contacts);
  const lockedFrames=locked.support.reduce((n,s)=>n+(s.state==='unknown'?0:s.to-s.from),0);
  if (!contacts.length) warnings.add('未观测到可信支撑，滑移未测，不计为通过');
  if (!lockedFrames) warnings.add('未启用锁脚，R1b 与 R1a 使用相同的控制点');
  if (!joints.length) warnings.add('没有可评估的上身或中心旋转轨');
  const clip=rebuild(locked).reloaded;
  const r1b=compare('R1b',clip);
  const sameClip=sameModel(r1aRun.clip);
  const same=compare('same-model',reload(sameClip));
  // 按档独立验证。每档最多三次完整回放，禁止借用同模型原轨或放宽 R1 判据。
  function runSparse(level:SparseLevel) {
    const repairs=new Set<number>();
    const maxAttempts=3;
    for (let attempt=1;attempt<=maxAttempts;attempt++) {
      const candidate=sparsify(locked,contacts,level,[...repairs]);
      try {
        const decoded=decodeMotionWeights(candidate.ir,rig,'reconstruct');
        const reloaded=reload(decoded.clip);
        const report=compare('R2',reloaded);
        const next=report.failedFrames.filter(f=>!candidate.anchors.includes(f));
        if (report.pass||attempt===maxAttempts||!next.length) {
          return {...candidate,attempt,report,clip:report.pass?reloaded:undefined,warnings:decoded.diagnostics.warnings};
        }
        for (const f of next) repairs.add(f);
      } catch (err) {
        if (!(err instanceof ReachError)||attempt===maxAttempts||candidate.anchors.includes(err.frame)) throw err;
        repairs.add(err.frame);
      }
    }
    throw Error('R2 回补次数已用尽');
  }
  const reports=[r0,r1a,r1b];
  const sparse=options.sparse&&reports.every(r=>r.pass)?levels.map(level=>{
    try {return runSparse(level);}
    catch (err) {return {level,error:err instanceof Error?err.message:String(err)};}
  }):[];
  return {kind:'dense' as const,ir,locked,clip,sameModelClip:sameClip,joints,omitted,overflow,warnings:[...warnings],contacts,landings,lockedFrames,
    reports,sparse,sameModel:same,fallback};
}
