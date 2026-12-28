import { sampleBoneTrack } from './clip-ops.ts';
import { rigPose, type RigBone } from './hand-refine.ts';
import type { Clip, Vec3Like } from './types.ts';

type Dimensions = { legLength:number; centerHeight:number; footIkWidth:number };
type Model = { assetId?:string|null; boneMap?:Record<string,string|null>|null };
export type Adaptation = Model & {
  source:'youla'|'target'|'unknown'; target:Dimensions|null;
  reference:Dimensions; ordinaryMarch:boolean;
};
const sides=['左','右'];
const center='センター';
const keys=[center,...sides.flatMap(s=>['足ＩＫ','足','ひざ','足首'].map(n=>s+n))];
const valid=(d?:Dimensions|null):d is Dimensions=>!!d && [d.centerHeight,d.legLength,d.footIkWidth].every(n=>Number.isFinite(n)&&n>0);
const distance=(a:Vec3Like,b:Vec3Like)=>Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);

// Keep a continuous swing's timing and curve. A short step must not grow or
// shrink because another step in the same track was unusually high.
function swingScales(lifts:number[],limit:number) {
  const scales=lifts.map(()=>1);
  for(let start=0;start<lifts.length;) {
    if(lifts[start]<=limit*.05) {start++;continue;}
    let peak=0,end=start;
    while(end<lifts.length&&lifts[end]>limit*.05) peak=Math.max(peak,lifts[end++]);
    if(peak>limit) scales.fill(limit/peak,start,end);
    start=end;
  }
  return scales;
}

export function adaptGenerated(input:Clip,a:Adaptation|undefined,model:Model|null|undefined,rig:RigBone[]) {
  if(!a||!['youla','target'].includes(a.source)) throw Error('动作尺寸来源不明');
  if(!model?.assetId||model.assetId!==a.assetId||keys.some(k=>(model.boneMap?.[k]||k)!==(a.boneMap?.[k]||k))) throw Error('当前模型或骨骼映射与生成时不一致');
  const d=a.target,ref=a.reference;
  if(!valid(d)) throw Error('当前模型尺寸不完整');
  if(a.source==='youla'&&!valid(ref)) throw Error('优菈参考骨架尺寸不完整');
  const convert=a.source==='youla';
  const step=convert?d.legLength/ref.legLength:1;
  const rise=convert?d.centerHeight/ref.centerHeight:1;
  const width=convert?d.footIkWidth/ref.footIkWidth:1;
  const march=a.ordinaryMarch;
  const cap=.15*d.legLength;
  const tracks={...input.boneTracks};
  const feet=sides.map(s=>tracks[s+'足ＩＫ']?.length?s+'足ＩＫ':s+'足IK');
  if(march&&feet.some(n=>!tracks[n]?.length)) throw Error('踏步缺少足 IK 轨道');
  const n=Math.max(1,input.frameCount+1);
  if(!Number.isSafeInteger(n)||n>54000) throw Error('动作帧范围超出自动校验限制');
  const frames=Array.from({length:n},(_,f)=>f);
  const positions=feet.map(name=>frames.map(f=>sampleBoneTrack(tracks[name]??[],f)?.translation??{x:0,y:0,z:0}));
  const floors=positions.map(ps=>ps.reduce((m,p)=>Math.min(m,p.y),Infinity));
  const before:number[]=[],after:number[]=[];
  if(convert&&tracks[center]) tracks[center]=tracks[center].map(k=>{
    const {x,y,z}=k.translation;
    return {...k,translation:{x:x*step,y:y*rise,z:z*step}};
  });
  feet.forEach((name,i)=>{
    const ps=positions[i],other=positions[1-i];
    const lifts=ps.map(p=>p.y-floors[i]);
    const scales=swingScales(lifts,cap/step);
    before.push(Math.max(...lifts));
    if(convert&&tracks[name]) tracks[name]=tracks[name].map(k=>{
      const f=k.frame,{x,y,z}=k.translation;
      // Shared elevation follows center height. In-place steps have a fixed
      // support plane. Opposite lateral offsets describe stance, not travel.
      const base=march?floors[i]:Math.min(y,other[f].y);
      const stance=x*other[f].x<0?Math.sign(x)*Math.min(Math.abs(x),Math.abs(other[f].x)):0;
      return {...k,translation:{x:(x-stance)*step+stance*width,
        y:base*rise+(y-base)*step*(march?scales[f]:1),z:z*step}};
    });
    const ys=frames.map(f=>sampleBoneTrack(tracks[name]??[],f)?.translation.y??0);
    after.push(Math.max(...ys)-Math.min(...ys));
  });
  const clip={...input,boneTracks:tracks};
  const rest=rigPose(rig);
  const legs=sides.map((s,i)=>{
    const hip=s+'足',knee=s+'ひざ',ankle=s+'足首',ik=s+'足ＩＫ';
    const length=distance(rest(hip).p,rest(knee).p)+distance(rest(knee).p,rest(ankle).p);
    return {hip,ik,length,name:feet[i],anchor:null as Vec3Like|null};
  });
  let reach=0,drift=0;
  for(const f of frames) {
    const read=rigPose(rig,clip,f);
    legs.forEach((leg,i)=>{
      if(!tracks[leg.name]?.length) return;
      const p=read(leg.ik).p;
      reach=Math.max(reach,distance(read(leg.hip).p,p)/leg.length);
      if(positions[i][f].y-floors[i]>.015*(convert?ref:d).legLength) leg.anchor=null;
      else {
        leg.anchor??=p;
        drift=Math.max(drift,Math.hypot(p.x-leg.anchor.x,p.z-leg.anchor.z));
      }
    });
  }
  const report={source:a.source,assetId:a.assetId,ordinaryMarch:march,applied:convert,
    leftIkLift:{before:before[0],after:after[0]},rightIkLift:{before:before[1],after:after[1]},
    maxReachRatio:reach,maxSupportDrift:drift};
  // FK estimates (before the engine's IK solve); allow small stance noise.
  const issue=![reach,drift,...after].every(Number.isFinite)?'骨骼或轨道数据无效':
    march&&Math.max(...after)>cap+1e-5?'踏步抬脚超过腿长 15%':
    reach>1.1?'足 IK 超出腿长可达范围':
    march&&drift>.08*d.legLength?'踏步支撑脚漂移过大':null;
  return {clip,report,issue};
}
