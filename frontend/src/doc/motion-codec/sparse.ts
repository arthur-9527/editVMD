import { buildCurves } from './curves.ts';
import type { Contact } from './encoder.ts';
import { axes, controls, validateMotionIR, type MotionIR, type MotionKey } from './protocol.ts';

export const levels=['normal','detail'] as const;
export type SparseLevel=typeof levels[number];
const tolerances={
  normal:{position:.0015,rotation:.006,correction:.002},
  detail:{position:.0005,rotation:.002,correction:.0007},
};
const bytes=(ir:MotionIR)=>new TextEncoder().encode(JSON.stringify(ir)).byteLength;

/** 带回差的转折检测，忽略测量噪声，不把每个抖动都变成全身姿势。 */
function peaks(values:ArrayLike<number>,delta:number,keep:Set<number>) {
  let low=0,high=0,direction=0;
  for (let f=1;f<values.length;f++) {
    if (values[f]<values[low]) low=f;
    if (values[f]>values[high]) high=f;
    if (direction>=0&&values[high]-values[f]>=delta) {
      if (direction>0) keep.add(high);
      direction=-1;
      low=f;
    } else if (direction<=0&&values[f]-values[low]>=delta) {
      if (direction<0) keep.add(low);
      direction=1;
      high=f;
    }
  }
}

/** 以时间为自变量的线性最大偏差拆段；每段起止必须是同一通道的实际键。 */
export function select(values:ArrayLike<number>,anchors:number[],epsilon:number,keep:Set<number>) {
  const stack=anchors.slice();
  while (stack.length>1) {
    const b=stack.pop()!,a=stack[stack.length-1];
    let worst=epsilon,split=-1;
    for (let f=a+1;f<b;f++) {
      const v=values[a]+(values[b]-values[a])*(f-a)/(b-a);
      const err=Math.abs(values[f]-v);
      if (err>worst) {worst=err;split=f;}
    }
    if (split>=0) {
      keep.add(split);
      stack.push(split,b);
    }
  }
}

/** 输入仅为 R1b。每次回补都重新按共同姿势分段，不在上一次近似曲线上继续减键。 */
export function sparsify(dense:MotionIR,contacts:readonly Contact[],level:SparseLevel,repairs:readonly number[]=[]) {
  validateMotionIR(dense);
  const {keys,lastFrame}=dense;
  if (dense.interpolation!=='linear'||dense.correctionInterpolation||keys.length!==lastFrame+1||
      keys.some(k=>controls.some(c=>axes.some(a=>k[c]?.[a]===undefined)))) {
    throw Error('R2 需要完整的逐帧 R1 控制点');
  }
  const {rotations}=buildCurves(dense);
  const common=new Set([0,lastFrame,...repairs]);
  // 接触判定与实际锁脚可以不同。前者保护语义事件，后者还必须保护解锁帧。
  for (const {from,to} of [...contacts,...dense.support]) {
    common.add(from);
    if (to<=lastFrame) common.add(to);
  }
  for (const f of common) if (!Number.isSafeInteger(f)||f<0||f>lastFrame) throw Error('R2 保护帧越界');
  for (const control of controls) peaks(keys.map(k=>k[control]!.up!),control==='center'?.004:.015,common);
  peaks(keys.map(k=>k.center!.right!),.005,common);
  for (const [channel,v] of rotations) if (channel.positive.startsWith('arm_')) peaks(v,.03,common);

  const anchors=[...common].sort((a,b)=>a-b);
  const rows=new Map<number,MotionKey>();
  function row(frame:number) {
    let key=rows.get(frame);
    if (!key) {key={frame};rows.set(frame,key);}
    return key;
  }
  const tol=tolerances[level];
  let channelKeys=0;
  for (const control of controls) for (const axis of axes) {
    const values=keys.map(k=>k[control]![axis]!);
    const keep=new Set(anchors);
    // 解码器在支撑末帧隐式保持锚点，释放帧则允许已经抬脚。
    if (control!=='center') for (const s of dense.support) {
      if (s.state==='both'||control===s.state+'FootIk') keep.add(s.to-1);
    }
    select(values,[...keep].sort((a,b)=>a-b),tol.position,keep);
    for (const f of keep) (row(f)[control]??={})[axis]=values[f];
    channelKeys+=keep.size;
  }
  // 正负互斥权重作为一条有符号曲线，过零时不产生两组同时生效的旋转命令。
  for (const [c,values] of rotations) {
    const keep=new Set(anchors);
    select(values,anchors,tol.rotation,keep);
    for (const f of keep) {
      const weights=row(f).weights??={};
      const group=weights[c.group]??={};
      group[values[f]<0?c.negative:c.positive]=Math.abs(values[f]);
    }
    channelKeys+=keep.size;
  }
  // R1 的缺省修正为零。每根骨的 xyz 共享时间点，新增的轴键也会改变其它轴的插值。
  const bones=new Set(keys.flatMap(k=>Object.keys(k.corrections??{})));
  for (const bone of bones) {
    const xyz=keys.map(k=>k.corrections?.[bone]??{x:0,y:0,z:0});
    const keep=new Set(anchors);
    for (const axis of ['x','y','z'] as const) select(xyz.map(v=>v[axis]),anchors,tol.correction/2,keep);
    for (const f of keep) (row(f).corrections??={})[bone]={...xyz[f]};
    channelKeys+=3*keep.size;
  }
  const ir:MotionIR={...dense,keys:[...rows.values()].sort((a,b)=>a.frame-b.frame),support:structuredClone(dense.support)};
  if (bones.size) ir.correctionInterpolation='linear';
  validateMotionIR(ir);
  const denseBytes=bytes(dense),sparseBytes=bytes(ir);
  return {ir,level,anchors,channelKeys,denseBytes,sparseBytes,reduction:1-sparseBytes/denseBytes};
}
