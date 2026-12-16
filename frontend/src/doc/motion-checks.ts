import type { Clip } from './types.ts';

export function boneStatus(name:string, real:string[], map:Record<string,string|null>={}) {
  const model=map[name] || name;
  const side=(s:string)=>/^(左|left)|[_.-]L$/i.test(s)?-1:/^(右|right)|[_.-]R$/i.test(s)?1:0;
  const shared=Object.keys(map).filter(key=>key!==name && map[key]===model);
  const mapping=!real.length?'unknown':!real.includes(model)?'missing':side(name)*side(model)<0?'conflict':
    model===name?'identity':shared.length || real.includes(model)&&/^上半身[23２３]$/.test(name)&&/^上半身[2２]?$/.test(model)?'folded':'mapped';
  return {model,mapping,mapped:mapping==='mapped'||mapping==='folded',shared};
}

export type FrameSource={clip:Clip;from:number;to:number;offset:number};
export function sourceFrame(r:FrameSource,frame:number) {
  const f=frame-r.offset;
  if (!Number.isSafeInteger(frame)||f<r.from||f>=r.to) throw Error('采样帧越界');
  return f;
}
export function sampleAt<T extends {evaluatedFrame:number}>(r:FrameSource,frame:number,sample:(clip:Clip,f:number)=>T) {
  const local=sourceFrame(r,frame);
  const result=sample(r.clip,local);
  if (result.evaluatedFrame!==local) throw Error('引擎未到达指定帧');
  return {...result,requestedFrame:frame,sourceFrame:local};
}
export function sheetFrames(from:number,to:number,count:number,step?:number) {
  if (![from,to,count].every(Number.isSafeInteger)||from<0||to<from||count<2||count>24) throw Error('图集需要合法区间及 2–24 个采样点');
  if (step!==undefined && (!Number.isSafeInteger(step)||step<1)) throw Error('采样步长应为正整数');
  const frames=[from];
  for(let i=1;i<count && frames.at(-1)!<to;i++) {
    const f=step?Math.min(to,from+i*step):Math.round(from+(to-from)*i/(count-1));
    if (f!==frames.at(-1)) frames.push(f);
  }
  const last=frames.at(-1)!;
  return {frames,nextFrom:last<to?last:null};
}
export function videoTimeline(from:number,to:number,fps:number) {
  if (![from,to,fps].every(Number.isSafeInteger)||from<0||to<=from||to-from>300||![10,15,30].includes(fps)) throw Error('短视频限 10 秒，支持 10、15、30 fps，结束帧不含');
  return Array.from({length:Math.ceil((to-from)*fps/30)},(_,i)=>({frame:from+i*30/fps,timestamp:Math.round(i*1e6/fps)}));
}

export type Point={x:number;y:number;z:number};
export const distance=(a:Point,b:Point)=>Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
/** 只标记信号峰和低速近地窗口。世界位置本身不足以判定语义。 */
export function analyzePoints(points:Point[],start:number,threshold:number,ground?:number) {
  if (!points.length||!Number.isFinite(threshold)||threshold<=0||points.some(p=>![p.x,p.y,p.z].every(Number.isFinite))) throw Error('采样或阈值无效');
  const peaks:number[]=[], contacts:{from:number;to:number;drift:number}[]=[];
  let lo=0,high=0,rising=false,support=-1;
  let path=0,maxSpeed=0;
  for(let i=0;i<points.length;i++) {
    const p=points[i],speed=i?distance(p,points[i-1]):0;
    maxSpeed=Math.max(maxSpeed,speed); path+=speed;
    if (!rising&&p.y<points[lo].y) lo=i;
    if (!rising&&p.y-points[lo].y>=threshold) {rising=true;high=i;}
    if (rising&&p.y>points[high].y) high=i;
    if (rising&&points[high].y-p.y>=threshold) {peaks.push(start+high);rising=false;lo=i;}
    if (ground!==undefined && Math.abs(p.y-ground)<=threshold && speed<=threshold) {
      if (support<0) support=i;
    } else if (support>=0) {
      if (i-support>=4) contacts.push({from:start+support,to:start+i,drift:distance(points[support],points[i-1])});
      support=-1;
    }
  }
  if (support>=0 && points.length-support>=4) contacts.push({from:start+support,to:start+points.length,drift:distance(points[support],points.at(-1)!)});
  return {peaks,contacts,path,maxSpeed,seam:distance(points[0],points.at(-1)!),displacement:{x:points.at(-1)!.x-points[0].x,y:points.at(-1)!.y-points[0].y,z:points.at(-1)!.z-points[0].z}};
}
