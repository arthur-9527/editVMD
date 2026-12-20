import { add, sub, scale, length, inv, turn, identity, zero, lift, rigPose, armChain, type RigBone } from './hand-refine.ts';
import { applyPatch, both, envelope, type Side } from './pose-tracks.ts';
import { sampleBoneTrack } from './clip-ops.ts';
import { stateAt } from './motion-target.ts';
import { distance, sampleAt, type FrameSource } from './motion-checks.ts';
import type { Clip, Vec3Like as V, Quat4 } from './types.ts';

export type Space = {
  source:FrameSource; rig:RigBone[]; index:(name:string)=>number;
  sample:(clip:Clip,frame:number)=>{positions:Float32Array;evaluatedFrame:number};
  engineIKEnabled:boolean; check:()=>void;
};
type PointReader=(name:string)=>V;

// 采样以文档局部帧为索引；显示给用户的错误和帧号一律换回时间线帧。
async function samples(ctx:Space,clip:Clip,start:number,end:number) {
  const rows:PointReader[]=[];
  for(let f=start;f<=end;f++) {
    if((f-start)%4===0) await new Promise(resolve=>setTimeout(resolve,0));
    ctx.check();
    const p=sampleAt({...ctx.source,clip},f+ctx.source.offset,ctx.sample).positions;
    rows.push(name=>{
      const j=ctx.index(name)*3;
      if(j<0||![p[j],p[j+1],p[j+2]].every(Number.isFinite)) throw Error(`骨点缺失或映射异常 ${name}`);
      return {x:p[j],y:p[j+1],z:p[j+2]};
    });
  }
  return rows;
}
const palm=(read:PointReader,s:Side)=>scale(add(read(s+'手首'),read(s+'中指１')),.5);
const armLength=(read:PointReader,s:Side)=>distance(read(s+'腕'),read(s+'ひじ'))+distance(read(s+'ひじ'),read(s+'手首'));
export type HandGoal={kind:'contact';gap:number}|{kind:'follow';side:Side;point:'wrist'|'palm';bone:string;reference:number;offset:V};

export async function constrainHands(ctx:Space,start:number,end:number,fade:number,goal:HandGoal) {
  const {source:{clip,offset},rig}=ctx;
  const sides=goal.kind==='contact'?both:[goal.side];
  for(const s of sides) armChain(rig,s);
  const readPoint=(read:PointReader,s:Side)=>goal.kind==='contact'||goal.point==='palm'?palm(read,s):read(s+'手首');
  const rows=await samples(ctx,clip,start,end);
  const pose=(i:number)=>rigPose(rig,clip,start+i);
  const basis=(i:number)=>{
    if(goal.kind!=='follow'||goal.bone==='世界') return {q:identity,p:zero};
    return {q:pose(i)(goal.bone).q,p:rows[i](goal.bone)};
  };
  // 基准点跟随参考骨旋转，而不是在世界轴上加常量。
  let relative=zero;
  if(goal.kind==='follow') {
    const k=goal.reference-start,{q,p}=basis(k);
    relative=add(turn(inv(q),sub(readPoint(rows[k],goal.side),p)),scale(goal.offset,armLength(rows[k],goal.side)));
  }
  const rotations:Record<string,Quat4[]>={};
  const goals=rows.map((read,i)=>{
    const weight=envelope(i,end-start,fade),fk=pose(i);
    return sides.map(s=>{
      const point=readPoint(read,s),size=armLength(read,s);
      if(!(size>1e-6)) throw Error('臂长无效');
      let target:V;
      if(goal.kind==='follow') {
        const {p,q}=basis(i);
        target=add(p,turn(q,relative));
      } else {
        const other=readPoint(read,s==='左'?'右':'左'),delta=sub(point,other),d=length(delta);
        if(d<1e-6&&goal.gap>0) throw Error('掌心重合，无法确定分离方向');
        target=add(scale(add(point,other),.5),scale(delta,goal.gap/(2*Math.max(d,1e-6))));
      }
      const move=scale(sub(target,point),weight);
      const solved=length(move)>1e-7?lift(fk,s,move,start+i+offset,false):null;
      for(const name of [s+'腕',s+'ひじ',s+'手首']) {
        const q=solved?.[name]??sampleBoneTrack(clip.boneTracks[name]??[],start+i)?.rotation??identity;
        (rotations[name]??=[]).push(q);
      }
      return {s,expected:add(point,move),size};
    });
  });
  const patch={rotations},edited=applyPatch(clip,start,end,patch);
  const after=await samples(ctx,edited,start,end);
  let worstError=0,worstFraction=0;
  goals.forEach((row,i)=>row.forEach(({s,expected,size})=>{
    const error=distance(readPoint(after[i],s),expected);
    if(!(error<=size*.005)) throw Error(`第 ${start+i+offset} 帧${s}手复测超差，请缩短区间或调整目标`);
    worstError=Math.max(worstError,error);
    worstFraction=Math.max(worstFraction,error/size);
  }));
  return {patch,report:{worstError,worstFraction,point:goal.kind==='contact'?'palm':goal.point,
    fullStrength:[start+offset+fade,end+offset-fade],verifiedFrames:rows.length}};
}

function supportRuns(rows:PointReader[],side:Side,ground:number,tolerance:number) {
  const points=rows.map(read=>read(side+'足首'));
  const runs=[];
  let lo=-1,worst=0;
  for(let i=0;i<=points.length;i++) {
    const p=points[i],near=p&&Math.abs(p.y-ground)<=tolerance;
    if(lo>=0&&(!near||distance(points[i-1],p)>tolerance)) {
      if(i-lo>=4) runs.push({from:lo,to:i-1,maxDrift:worst});
      lo=-1;worst=0;
    }
    if(near) {
      if(lo<0) lo=i;
      worst=Math.max(worst,distance(points[lo],p));
    }
  }
  return runs;
}
export async function supportIntervals(ctx:Space,start:number,end:number,side:Side,ground:number,tolerance:number) {
  const rows=await samples(ctx,ctx.source.clip,start,end);
  const offset=start+ctx.source.offset;
  const ik=side+'足ＩＫ', {clip}=ctx.source;
  const hasIKControl=ctx.index(ik)>=0&&!!clip.boneTracks[ik]?.length;
  return supportRuns(rows,side,ground,tolerance).map(r=>{
    const motionIKEnabled=rows.slice(r.from,r.to+1).every((_,i)=>stateAt(clip.ikTracks[ik],start+r.from+i)?.enabled!==false);
    return {...r,from:r.from+offset,to:r.to+offset,hasIKControl,motionIKEnabled,engineIKEnabled:ctx.engineIKEnabled,
      ikEnabled:hasIKControl&&motionIKEnabled&&ctx.engineIKEnabled};
  });
}

export async function lockFeet(ctx:Space,start:number,end:number,fade:number,sides:Side[],ground:number,tolerance:number,pelvis:boolean) {
  const {rig,source:{clip,offset}}=ctx;
  if(!ctx.engineIKEnabled) throw Error('引擎 IK 已关闭，请先开启再检查支撑区间');
  const center='センター';
  if(pelvis&&(ctx.index(center)<0||!clip.boneTracks[center]?.length)) throw Error('重心微调需要センター控制轨');
  const rows=await samples(ctx,clip,start,end);
  for(const s of sides) {
    const ik=s+'足ＩＫ';
    if(ctx.index(ik)<0||!clip.boneTracks[ik]?.length) throw Error(`缺少足 IK 控制轨 ${ik}`);
    if(rows.some((_,i)=>stateAt(clip.ikTracks[ik],start+i)?.enabled===false)) throw Error(`${s}足 IK 已关闭`);
    if(!supportRuns(rows,s,ground,tolerance).some(r=>r.from===0&&r.to===end-start)) throw Error(`${s}脚非连续低速近地支撑，请重新检查支撑期`);
  }
  const translations:Record<string,V[]>={};
  const goals=rows.map((read,i)=>{
    const f=start+i,fk=rigPose(rig,clip,f),weight=envelope(i,end-start,fade);
    const translate=(name:string,world:V)=>{
      const old=sampleBoneTrack(clip.boneTracks[name],f)!.translation;
      (translations[name]??=[]).push(add(old,turn(inv(fk(name).parent),world)));
    };
    const feet=sides.map(s=>{
      const name=s+'足首',p=read(name),anchor={...rows[0](name),y:ground};
      const correction=scale(sub(anchor,p),weight);
      if(length(correction)>Math.min(.8,8*tolerance)) throw Error('累计位移过大，可能是主动滑步');
      return {s,name,anchor,correction,expected:add(p,correction)};
    });
    // 只在授权时带动重心：部分跟随支撑足平均修正量，并防止目标超出腿长。
    let shift=zero;
    if(pelvis) {
      shift=scale(feet.reduce((v,a)=>add(v,a.correction),zero),.35/feet.length);
      for(const {s,expected} of feet) {
        const hip=read(s+'足'),knee=read(s+'ひざ');
        const leg=distance(hip,knee)+distance(knee,read(s+'足首'));
        const delta=sub(expected,add(hip,shift)),d=length(delta);
        if(d>leg&&d>0) shift=add(shift,scale(delta,(d-leg)/d));
      }
      const cap=Math.min(.25,2*tolerance)*weight;
      if(length(shift)>cap) shift=scale(shift,cap/length(shift));
      translate(center,shift);
    }
    for(const {s,correction} of feet) {
      const ik=s+'足ＩＫ';
      let inherited=false;
      for(let j=rig[ctx.index(ik)].parentIndex,n=0;j>=0&&n<rig.length;n++,j=rig[j].parentIndex) {
        if(rig[j].name===center) inherited=true;
      }
      translate(ik,inherited?sub(correction,shift):correction);
    }
    return feet;
  });
  const patch={translations};
  const after=await samples(ctx,applyPatch(clip,start,end,patch),start,end);
  const measurements=sides.map((side,j)=>{
    let before=0,residual=0,worstError=0;
    goals.forEach((row,i)=>{
      const {name,expected,anchor}=row[j],p=after[i](name);
      const error=distance(p,expected);
      if(!(error<=tolerance*.25)) throw Error(`第 ${start+i+offset} 帧${side}足复测超差，请检查 IK、腿长与重心`);
      worstError=Math.max(worstError,error);
      if(i>=fade&&i<=end-start-fade) {
        before=Math.max(before,distance(rows[i](name),anchor));
        residual=Math.max(residual,distance(p,anchor));
      }
    });
    if(residual>before+1e-5) throw Error(`${side}足漂移加剧，取消试改`);
    return {side,before,residual,worstError};
  });
  if(!measurements.some(m=>m.before-m.residual>1e-5)) throw Error('未改善足首漂移，请检查 IK 或支撑区间');
  return {patch,report:{measurements,pelvis,fullStrength:[start+offset+fade,end+offset-fade],verifiedFrames:rows.length}};
}
