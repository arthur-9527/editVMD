import { motionRotationChannels, type MotionChannel } from '../upper-body-pose.ts';
import { supportFrames, type MotionIR, type Position, type Control, type Support, type Correction } from './protocol.ts';

export const sides=['left','right'] as const;
export type Side=typeof sides[number];
export const supports=(state:Support,side:Side)=>state==='both'||state===side;
type Point={frame:number;value:number};

// 逐轴钉住接触点。落地时未指定的轴沿用上一个命令；不能提前向下一步滑动。
function footKeys(points:Point[],states:Support[],side:Side,axis:string) {
  const commands=new Map(points.map(p=>[p.frame,p.value]));
  let last=0,locked=false;
  for (const [frame,state] of states.entries()) {
    const planted=supports(state,side),value=commands.get(frame);
    if (locked&&planted&&value!==undefined&&Math.abs(value-last)>1e-7) {
      throw Error(`${side}FootIk.${axis} 第 ${frame} 帧与支撑锚点冲突`);
    }
    if (planted&&!locked) {
      last=value??last;
      commands.set(frame,last);
    } else if (locked&&!planted) {
      // 释放帧可显式指定离地；否则从原锚点起步。
      commands.set(frame,value??last);
      last=value??last;
    } else if (!planted) last=value??last;
    else if (value!==undefined) commands.set(frame,last);
    if (planted&&(!states[frame+1]||!supports(states[frame+1],side))) commands.set(frame,last);
    locked=planted;
  }
  return Array.from(commands,([frame,value])=>({frame,value})).sort((a,b)=>a.frame-b.frame);
}

// 单调分段 Hermite：同向相邻斜率取调和均值，极值、停顿、首尾处速度为零。
function bake(points:Point[],ir:MotionIR) {
  if (points[0]?.frame!==0) points.unshift({frame:0,value:0});
  const values=new Float64Array(ir.lastFrame+1);
  const slopes=points.slice(1).map((b,i)=>(b.value-points[i].value)/(b.frame-points[i].frame));
  const tangent=(i:number)=>{
    const a=slopes[i-1],b=slopes[i];
    return a*b>0?2*a*b/(a+b):0;
  };
  for (const [i,a] of points.entries()) {
    const b=points[i+1];
    if (!b) {values.fill(a.value,a.frame); break;}
    const span=b.frame-a.frame;
    for (let f=a.frame;f<b.frame;f++) {
      const t=(f-a.frame)/span;
      values[f]=ir.interpolation==='hold'?a.value:ir.interpolation==='linear'?a.value+(b.value-a.value)*t:
        a.value+(b.value-a.value)*t*t*(3-2*t)+span*t*(1-t)*((1-t)*tangent(i)-t*tangent(i+1));
    }
  }
  return values;
}

/** R1 缺省修正为零；R2 只在显式的同骨修正键间插值，无关通道的补键不打断曲线。 */
export function correctionFrames(ir:MotionIR,allowed:ReadonlySet<string>) {
  const frames=new Map<number,Record<string,Correction>>();
  const bones=new Set<string>();
  for (const k of ir.keys) if (k.corrections) {
    for (const name of Object.keys(k.corrections)) {
      if (!allowed.has(name)) throw Error(`corrections 只允许躯干／头部骨，${name} 不适用`);
      bones.add(name);
    }
    if (!ir.correctionInterpolation) frames.set(k.frame,k.corrections);
  }
  if (!ir.correctionInterpolation) return frames;
  for (const bone of bones) {
    const keys=ir.keys.filter(k=>k.corrections?.[bone]);
    const axis=(a:keyof Correction)=>bake(keys.map(k=>({frame:k.frame,value:k.corrections![bone][a]??0})),ir);
    const x=axis('x'),y=axis('y'),z=axis('z');
    for (let f=0;f<=ir.lastFrame;f++) {
      if (!x[f]&&!y[f]&&!z[f]) continue;
      const row=frames.get(f)??{};
      row[bone]={x:x[f],y:y[f],z:z[f]};
      frames.set(f,row);
    }
  }
  return frames;
}

export function buildCurves(ir:MotionIR) {
  const states=supportFrames(ir);
  const rotations=new Map<MotionChannel,Float64Array>();
  for (const c of motionRotationChannels) {
    const points:Point[]=[];
    for (const key of ir.keys) {
      const w=key.weights?.[c.group];
      if (w&&(Object.hasOwn(w,c.positive)||Object.hasOwn(w,c.negative))) {
        points.push({frame:key.frame,value:(w[c.positive]??0)-(w[c.negative]??0)});
      }
    }
    if (points.length) rotations.set(c,bake(points,ir));
  }
  // 新空间的整体航向先单独求解，不参与旧版骨盆 45° 限幅及俯仰/侧倾的联合限幅。
  function yaw(group:string) {
    const points:Point[]=[];
    for (const key of ir.keys) {
      const w=key.weights?.[group];
      if (w&&('yaw_right' in w||'yaw_left' in w)) {
        points.push({frame:key.frame,value:180*((w.yaw_right??0)-(w.yaw_left??0))});
      }
    }
    return bake(points,ir);
  }
  const heading=ir.space==='heading_leg'?{center:yaw('pelvis'),left:yaw('leftFootIk'),right:yaw('rightFootIk')}:undefined;
  if (heading) for (const c of rotations.keys()) {
    if (c.group==='pelvis'&&c.positive==='yaw_right') rotations.delete(c);
  }
  function position(control:Control,side?:Side) {
    const channel=(axis:keyof Position)=>{
      const points:Point[]=[];
      for (const key of ir.keys) {
        const value=key[control]?.[axis];
        if (value!==undefined) points.push({frame:key.frame,value});
      }
      return bake(side?footKeys(points,states,side,axis):points,ir);
    };
    const r=channel('right'),u=channel('up'),f=channel('forward');
    return (frame:number):Position=>({right:r[frame],up:u[frame],forward:f[frame]});
  }
  return {states,rotations,heading,center:position('center'),left:position('leftFootIk','left'),right:position('rightFootIk','right')};
}
