import { makeBoneKeyframe, sampleBoneTrack, slerp } from './clip-ops.ts';
import { upperJoint } from './hand-refine.ts';
import type { Clip, Quat4, Vec3Like } from './types.ts';

export const advancedWrites = ['follow_body_point','contact_hands','stabilize_contact','transfer_body_part','repair_motion_artifacts'] as const;
export type AdvancedWrite = typeof advancedWrites[number];
export type Patch = {rotations?:Record<string,Quat4[]>; translations?:Record<string,Vec3Like[]>};
export type Side = '左'|'右';
export const both:Side[] = ['左','右'];
export function envelope(i:number,span:number,fade:number) {
  const t=Math.min(1,i/fade,(span-i)/fade);
  return t*t*(3-2*t);
}

// 只替换内部帧；跨边界的贝塞尔段逐帧展开，防止新增关键帧改变区间外采样。
export function applyPatch(clip:Clip,start:number,end:number,patch:Patch) {
  const tracks={...clip.boneTracks};
  const names=new Set([...Object.keys(patch.rotations??{}),...Object.keys(patch.translations??{})]);
  if(!names.size||end-start<2||end-start>600) throw Error('精修数据无效');
  let budget=300000;
  for(const name of names) {
    const old=clip.boneTracks[name]??[],q=patch.rotations?.[name],p=patch.translations?.[name];
    if((q&&q.length!==end-start+1)||(p&&p.length!==end-start+1)) throw Error('精修帧覆盖不完整');
    const left=old.filter(k=>k.frame<=start),right=old.filter(k=>k.frame>=end);
    const lo=(left.at(-1)?.frame??start-1)+1,hi=(right[0]?.frame??end+1)-1;
    budget-=hi-lo+1;
    if(budget<0) throw Error('跨界采样过多，请缩小目标');
    let changed=false;
    for(let f=lo;f<=hi;f++) {
      const key=sampleBoneTrack(old,f)??makeBoneKeyframe(name,f);
      const i=f-start,inside=f>start&&f<end;
      const rotation=inside&&q?q[i]:key.rotation,translation=inside&&p?p[i]:key.translation;
      if(![...Object.values(rotation),...Object.values(translation)].every(Number.isFinite)) throw Error('非有限姿态值');
      if(inside) {
        const a=key.rotation,b=key.translation;
        const sign=a.x*rotation.x+a.y*rotation.y+a.z*rotation.z+a.w*rotation.w<0?-1:1;
        changed ||= Math.hypot(a.x-sign*rotation.x,a.y-sign*rotation.y,a.z-sign*rotation.z,a.w-sign*rotation.w,
          b.x-translation.x,b.y-translation.y,b.z-translation.z)>1e-7;
      }
      left.push(makeBoneKeyframe(name,f,{rotation,translation}));
    }
    if(changed) tracks[name]=left.concat(right);
  }
  return {...clip,boneTracks:tracks};
}

const rotation=(clip:Clip,n:string,f:number)=>sampleBoneTrack(clip.boneTracks[n]??[],f)?.rotation??{x:0,y:0,z:0,w:1};
function angle(a:Quat4,b:Quat4) {
  const dot=Math.abs(a.x*b.x+a.y*b.y+a.z*b.z+a.w*b.w);
  const norm=Math.hypot(a.x,a.y,a.z,a.w)*Math.hypot(b.x,b.y,b.z,b.w);
  if(!(norm>1e-7)) throw Error('骨骼旋转无效');
  return Math.acos(Math.min(1,dot/norm))*360/Math.PI;
}
function series(clip:Clip,bone:string,start:number,end:number) {
  if(!upperJoint.test(bone)||!clip.boneTracks[bone]?.length) throw Error('请选择有轨道的上半身控制骨');
  return Array.from({length:end-start+1},(_,i)=>rotation(clip,bone,start+i));
}
export function findArtifacts(clip:Clip,bone:string,start:number,end:number,threshold:number) {
  const q=series(clip,bone,start,end),events=[];
  for(let i=1;i<q.length-1;i++) {
    const incoming=angle(q[i-1],q[i]),outgoing=angle(q[i],q[i+1]);
    const deviation=angle(q[i],slerp(q[i-1],q[i+1],.5));
    // 与相邻两帧的短弧中点比较，匀速快速转动不算反转。
    if(deviation>=threshold&&Math.min(incoming,outgoing)>=threshold*.5) {
      events.push({frame:start+i,deviation,incoming,outgoing});
    }
  }
  return events;
}
export function repairRotations(clip:Clip,bone:string,start:number,end:number,mode:'spike'|'smooth',strength:number) {
  const q=series(clip,bone,start,end);
  return {[bone]:q.map((old,i)=>{
    if(i===0||i===q.length-1) return old;
    const target=mode==='spike'?slerp(q[0],q.at(-1)!,i/(end-start)):slerp(q[i-1],q[i+1],.5);
    return slerp(old,target,strength);
  })};
}

export function transferRotations(clip:Clip,start:number,end:number,source:Clip,sourceStart:number,sourceEnd:number,
  sides:Side[],part:'arm'|'hand'|'arm_hand',matchFrames:number,fade:number) {
  const names:string[]=[];
  for(const side of sides) {
    const present=Object.keys(source.boneTracks).filter(n=>n.startsWith(side)&&source.boneTracks[n].length);
    if(part!=='hand') {
      const arm=present.filter(n=>/^.(肩|腕|ひじ|手首)$/.test(n));
      if(!arm.some(n=>n===side+'腕'||n===side+'ひじ')) throw Error(`来源缺少${side}臂轨道`);
      names.push(...arm);
    }
    if(part!=='arm') {
      const hand=present.filter(n=>/^.(親指[０１２]|[人中薬小]指[１２３])$/.test(n));
      if(!hand.length) throw Error(`来源缺少${side}指骨轨道`);
      names.push(...hand);
    }
  }
  // 起手搜索最多允许略过前四分之一，所有轨道保持同一时间映射。
  const limit=Math.min(matchFrames,Math.floor((sourceEnd-sourceStart)/4));
  let matchedStart=sourceStart,best=Infinity;
  for(let f=sourceStart;f<=sourceStart+limit;f++) {
    const score=names.reduce((sum,n)=>sum+angle(rotation(clip,n,start),rotation(source,n,f))**2,0);
    if(score<best) {best=score;matchedStart=f;}
  }
  const rotations:Record<string,Quat4[]>={};
  for(const name of names) rotations[name]=Array.from({length:end-start+1},(_,i)=>{
    const src=matchedStart+(sourceEnd-matchedStart)*i/(end-start);
    return slerp(rotation(clip,name,start+i),rotation(source,name,src),envelope(i,end-start,fade));
  });
  return {rotations,matchedStart};
}
