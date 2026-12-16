import { distance, sampleAt, type FrameSource } from './motion-checks.ts';
import { editMotion, type Edit } from './motion-edit.ts';
import { stateAt } from './motion-target.ts';
import type { Clip } from './types.ts';

export type SpatialInput = {
  kind: 'wrist' | 'support'; side: '左' | '右'; start: number; end: number;
  fraction: number; ground: number; tolerance: number;
};
type Sampler = (clip:Clip, frame:number) => {positions:Float32Array; evaluatedFrame:number};
const axes = ['x','y','z'] as const;
const zero = () => ({x:0,y:0,z:0});

/** 试探局部控制轴，每次都在原件上重算。仅返回建议，由候选面板确认。 */
export async function spatialProposal(r:FrameSource, input:SpatialInput, names:string[], sample:Sampler, check:()=>void) {
  const {kind,side,start,end,fraction,ground,tolerance}=input;
  if (!['左','右'].includes(side) || !['wrist','support'].includes(kind)) throw Error('请指定腕部或支撑脚与角色侧别');
  if (![start,end].every(Number.isSafeInteger)||start>end||end-start>60||start<r.from+r.offset||end>=r.to+r.offset) throw Error('空间校正需要目标内最多61帧');
  if (!Number.isFinite(tolerance)||tolerance<=0) throw Error('需要正数误差容限');
  const arm=kind==='wrist';
  const controls=arm?[side+'腕',side+'ひじ']:[side+'足ＩＫ'];
  const tip=side+(arm?'手首':'足首');
  const indices=[...controls,tip].map(n=>{
    const i=names.indexOf(n);
    if(i<0||names.lastIndexOf(n)!==i) throw Error(`骨骼缺失或有多个映射 ${n}`);
    return i*3;
  });
  for(const name of controls) if (!r.clip.boneTracks[name]?.length) throw Error(`缺少控制轨 ${name}`);
  const read=(clip:Clip,f:number)=>{
    check();
    const {positions:p}=sampleAt({...r,clip},f,sample);
    return indices.map(i=>{
      const point={x:p[i],y:p[i+1],z:p[i+2]};
      if(!Object.values(point).every(Number.isFinite)) throw Error('坐标无效');
      return point;
    });
  };
  const frames=Array.from({length:end-start+1},(_,i)=>start+i);
  const key=arm?Math.floor((start+end)/2):end;
  const chain=read(r.clip,key);
  const initial=chain.at(-1)!;
  const goal={...initial};
  const length=arm?distance(chain[0],chain[1])+distance(chain[1],initial):0;
  if (arm) {
    if (!Number.isFinite(fraction)||Math.abs(fraction)>0.5||!fraction||length<1e-5) throw Error('腕部偏移应为非零臂长比例，绝对值最多 0.5');
    goal.y+=length*fraction;
    if (distance(chain[0],goal)>length+tolerance) return {reachable:false,residual:distance(chain[0],goal)-length,reason:'超出臂长',operations:[]};
  } else {
    if (!Number.isFinite(ground)||frames.length<4) throw Error('需要地面高度和至少4帧已确认支撑期');
    const first=read(r.clip,start).at(-1)!;
    let prev=first;
    for(const f of frames) {
      if (stateAt(r.clip.ikTracks[controls[0]]??[],f-r.offset)?.enabled===false) throw Error('支撑区间足 IK 已关闭');
      const p=read(r.clip,f).at(-1)!;
      if(Math.abs(p.y-ground)>tolerance||distance(p,prev)>tolerance) throw Error('非连续低速近地窗口，请检查是否跳跃、转身或滑步');
      prev=p;
    }
    Object.assign(goal,first);
  }
  const baseline=distance(initial,goal);
  const vectors=controls.map(zero);
  const build=():Edit[]=>controls.map((bone,i)=>({op:arm?'rotate':'path',start,end,bones:[bone],vector:{...vectors[i]},fade:arm?Math.floor((end-start)/2):0}));
  const candidate=()=>build().reduce((clip,op)=>editMotion(clip,{...op,start:start-r.offset,end:end-r.offset}).clip,r.clip);
  let residual=baseline;
  // 不假设 PMX 局部轴与世界轴方向一致。限制迭代次数与各关节转角。
  for(let step=arm?8:baseline;step>(arm?0.05:baseline/128)&&residual>tolerance*0.1;step/=2) {
    for (const v of vectors) for (const axis of axes) {
      await new Promise(resolve=>setTimeout(resolve,0));
      check();
      let best=v[axis];
      for (const value of [best-step,best+step]) {
        if(Math.abs(value)>(arm?20:2*baseline)) continue;
        v[axis]=value;
        const error=distance(read(candidate(),key).at(-1)!,goal);
        if(error<residual) {residual=error;best=value;}
      }
      v[axis]=best;
    }
  }
  const edited=candidate();
  const actual=read(edited,key).at(-1)!;
  let worstAfter=0,worstBefore=0;
  if(!arm) for(const f of frames) {
    worstAfter=Math.max(worstAfter,distance(read(edited,f).at(-1)!,goal));
    worstBefore=Math.max(worstBefore,distance(read(r.clip,f).at(-1)!,goal));
  }
  residual=distance(actual,goal);
  const reachable=residual<=tolerance && residual<baseline && (arm||worstAfter<worstBefore);
  return {reachable,tip,key,initial,actual,goal,baseline,residual,worstBefore,worstAfter,
    changedFraction:arm?(actual.y-initial.y)/length:undefined,operations:reachable?build():[]};
}
