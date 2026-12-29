import { motionRotationChannels, type BodyKey } from '../upper-body-pose.ts';

export const controls = ['center', 'leftFootIk', 'rightFootIk'] as const;
export const axes = ['right', 'up', 'forward'] as const;
export type Control = typeof controls[number];
export type Position = Record<typeof axes[number], number>;
/** 逐节有符号归一化修正权重，按骨名索引，仅 torso／head 骨有效。 */
export type Correction = Record<'x' | 'y' | 'z', number>;
export type MotionKey = {frame:number; weights?:BodyKey['weights']; corrections?:Record<string,Correction>}
  & Partial<Record<Control, Partial<Position>>>;
export type Support = 'left' | 'right' | 'both' | 'none' | 'unknown';
export interface MotionIR {
  version:1; fps:30; lastFrame:number; base:'neutral'; space:'start_leg'|'heading_leg';
  interpolation:'linear'|'smooth'|'hold';
  swingRange?:'capture';
  /** R2 显式声明逐骨线性插值。旧 R1 未写修正的帧仍表示零修正。 */
  correctionInterpolation?:'linear';
  keys:MotionKey[];
  support:{from:number; to:number; state:Support; pivot?:'left'|'right'|'both'}[];
}

function fields(input:unknown, path:string, allowed?:readonly string[]): asserts input is Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.getPrototypeOf(input)!==Object.prototype) {
    throw Error(`${path} 需要对象`);
  }
  const names=Object.keys(input);
  if (!names.length) throw Error(`${path} 不可为空`);
  for (const name of names) if (allowed && !allowed.includes(name)) throw Error(`${path}.${name} 不支持`);
}
function integer(v:unknown, path:string, min:number, max:number): asserts v is number {
  if (typeof v!=='number'||!Number.isSafeInteger(v)||v<min||v>max) throw Error(`${path} 需要 ${min}–${max} 的整数`);
}

/** 先检查外部 JSON，再创建曲线和逐帧数据。上限与现有短区间精修一致。 */
export function validateMotionIR(raw:unknown): asserts raw is MotionIR {
  fields(raw,'motion',['version','fps','lastFrame','base','space','interpolation','keys','support','swingRange','correctionInterpolation']);
  if ('correctionInterpolation' in raw&&(raw.correctionInterpolation!=='linear'||raw.interpolation!=='linear')) {
    throw Error('逐节修正插值仅支持 linear');
  }
  if ('swingRange' in raw&&raw.swingRange!=='capture') throw Error('无效摆动量程');
  if (raw.space!=='start_leg'&&raw.space!=='heading_leg') throw Error('space 仅支持 start_leg/heading_leg');
  for (const [field,expected] of Object.entries({version:1,fps:30,base:'neutral'})) {
    if (raw[field]!==expected) throw Error(`${field} 仅支持 ${expected}`);
  }
  if (!['linear','smooth','hold'].some(v=>v===raw.interpolation)) throw Error('interpolation 需要 linear/smooth/hold');
  integer(raw.lastFrame,'lastFrame',0,600);
  const last=raw.lastFrame;
  if (!Array.isArray(raw.keys)||raw.keys.length>last+1) throw Error(`keys 需要最多 ${last+1} 个时刻`);
  let next=0;
  for (const [i,key] of raw.keys.entries()) {
    const path=`keys[${i}]`;
    fields(key,path,['frame','weights','corrections',...controls]);
    integer(key.frame,path+'.frame',next,last);
    next=key.frame+1;
    if (Object.keys(key).length===1) throw Error(`${path} 缺少通道`);
    for (const control of controls) if (Object.hasOwn(key,control)) {
      const p=key[control];
      fields(p,`${path}.${control}`,axes);
      for (const [axis,v] of Object.entries(p)) {
        if (typeof v!=='number'||!Number.isFinite(v)||Math.abs(v)>100) throw Error(`${path}.${control}.${axis} 需要 ±100 腿长内的有限数`);
      }
    }
    if (Object.hasOwn(key,'corrections')) {
      const root=`${path}.corrections`;
      fields(key.corrections,root);
      for (const [bone,vec] of Object.entries(key.corrections!)) {
        fields(vec,`${root}.${bone}`,['x','y','z']);
        for (const [axis,v] of Object.entries(vec)) {
          if (typeof v!=='number'||!Number.isFinite(v)||v<-1||v>1) throw Error(`${root}.${bone}.${axis} 需要 -1–1 的有限数`);
        }
      }
    }
    if (!Object.hasOwn(key,'weights')) continue;
    fields(key.weights,path+'.weights');
    for (const [group,w] of Object.entries(key.weights)) {
      const root=`${path}.weights.${group}`;
      fields(w,root);
      for (const [name,value] of Object.entries(w)) {
        const footYaw=raw.space==='heading_leg'&&(group==='leftFootIk'||group==='rightFootIk')&&
          (name==='yaw_left'||name==='yaw_right');
        const c=footYaw?{positive:'yaw_right',negative:'yaw_left'}:
          motionRotationChannels.find(c=>c.group===group&&name&&(name===c.positive||name===c.negative));
        if (!c) throw Error(`${root}.${name} 未知旋转通道`);
        if (typeof value!=='number'||!Number.isFinite(value)||value<0||value>1) throw Error(`${root}.${name} 需要 0–1 的有限数`);
        if (w[c.positive]&&w[c.negative]) throw Error(`${root}.${c.positive} 与 ${c.negative} 互斥`);
      }
    }
  }
  if (!Array.isArray(raw.support)||raw.support.length>last+1) throw Error(`support 需要最多 ${last+1} 个区间`);
  next=0;
  for (const [i,s] of raw.support.entries()) {
    const path=`support[${i}]`;
    fields(s,path,raw.space==='heading_leg'?['from','to','state','pivot']:['from','to','state']);
    integer(s.from,path+'.from',next,last);
    integer(s.to,path+'.to',s.from+1,last+1);
    if (!['left','right','both','none','unknown'].some(v=>v===s.state)) throw Error(`${path}.state 未知支撑状态`);
    if ('pivot' in s&&(!['left','right','both'].some(v=>v===s.pivot)||(s.state!=='both'&&s.state!==s.pivot))) {
      throw Error(`${path}.pivot 只能指定本段的支撑脚`);
    }
    next=s.to;
  }
}

export function supportFrames(ir:MotionIR) {
  const states=Array<Support>(ir.lastFrame+1).fill('unknown');
  for (const s of ir.support) states.fill(s.state,s.from,s.to);
  return states;
}
