import { eulerDegToQuat, quatToEulerDeg } from '../lib/animation.ts';
import { sampleBoneTrack } from './clip-ops.ts';
import type { RigBone } from './hand-refine.ts';
import type { Edit } from './motion-edit.ts';
import { stateAt } from './motion-target.ts';
import { applyPatch, both, envelope } from './pose-tracks.ts';
import type { Clip, Quat4 } from './types.ts';

// 足ＩＫ 相对中立姿态的局部角度限制（度），不是脚趾骨的屈伸角。
const limits = {up:20, down:35, left:15, right:15};
// full 模式：左右满量程 180°，偏转不设转身锁定，叠加可越过 ±180（不钳制、不反向）。
const FULL_YAW = 180;
type ToeWeights = Record<keyof typeof limits,number>;
export type ToeWeightKey = {frame:number; weights:ToeWeights};

export function checkToeKeys(value:unknown,start:number,end:number):asserts value is ToeWeightKey[] {
  if(!Array.isArray(value)||!value.length||value.length>end-start+1) throw Error('请提供区间内的脚尖权重关键帧');
  let previous=start-1;
  for(const key of value) {
    if(!Number.isSafeInteger(key?.frame)||key.frame<=previous||key.frame>end||Object.keys(key).length!==2) {
      throw Error('脚尖关键帧只含 frame 和 weights，帧号须在区间内严格递增');
    }
    const w=key.weights;
    if(!w||typeof w!=='object'||Array.isArray(w)||Object.keys(w).length!==4||
       Object.keys(limits).some(k=>!Number.isFinite(w[k])||w[k]<0||w[k]>1)) {
      throw Error('脚尖权重 up/down/left/right 必须完整且在 0–1 内');
    }
    if((w.up&&w.down)||(w.left&&w.right)) throw Error('脚尖上下互斥、左右互斥');
    previous=key.frame;
  }
}

// 先插值有符号权重，再按方向换算角度。上抬和下压的满量程不同，换向中点仍应回到原姿势。
// full 只放大左右偏转到 180°，俯仰仍按上 20 / 下 35。
function sample(keys:ToeWeightKey[],frame:number,full=false) {
  const right=keys.findIndex(k=>k.frame>=frame);
  const b=right<0?keys[keys.length-1]:keys[right];
  const a=right>0?keys[right-1]:b;
  const t=a===b?0:(frame-a.frame)/(b.frame-a.frame);
  const axis=(positive:keyof ToeWeights,negative:keyof ToeWeights,spread=false)=>{
    const signed=(w:ToeWeights)=>w[positive]-w[negative];
    const v=(1-t)*signed(a.weights)+t*signed(b.weights);
    return v*(spread?FULL_YAW:limits[v>=0?positive:negative]);
  };
  // MMD 正前方为 -Z，角色自身左侧为 +X，故 X 正转上抬，Y 负转向左。
  return {pitch:axis('up','down'),yaw:axis('right','left',full)};
}

function adjust(q:Quat4,pitch:number,yaw:number,fade:number,full=false) {
  if(!fade||(!pitch&&!yaw)) return q;
  const n=Math.hypot(q.x,q.y,q.z,q.w);
  if(!Number.isFinite(n)||n<1e-7) throw Error('足 IK 旋转无效');
  const {x,y,z}=quatToEulerDeg({x:q.x/n,y:q.y/n,z:q.z/n,w:q.w/n});
  if(Math.abs(x)>89.9999) throw Error('足 IK 接近垂直，无法可靠分离俯仰和偏转');
  // 原动作已越界时只允许向限位内修正；先限幅再淡入，避免过渡段提前饱和。
  const limit=(current:number,delta:number,min:number,max:number)=>{
    const target=Math.max(Math.min(current,min),Math.min(Math.max(current,max),current+delta));
    return current+(target-current)*fade;
  };
  const nextX=limit(x,pitch,-limits.down,limits.up);
  // full：俯仰仍按上下限修正；偏转直接叠加，越界不钳制也不反向。
  const nextY=full?y+yaw*fade:limit(y,yaw,-limits.left,limits.right);
  return nextX===x&&nextY===y?q:eulerDegToQuat(nextX,nextY,z);
}

export function refineToe(clip:Clip,edit:Edit,start:number,end:number,rig:RigBone[]) {
  const {side,toeKeys,fade,toeRange}=edit,span=end-start;
  const full=toeRange==='full';
  if(side!=='左'&&side!=='右'&&side!=='双') throw Error('请选择左、右或双脚');
  if(typeof fade!=='number'||!Number.isSafeInteger(fade)||fade<1||fade*2>span||span>600) throw Error('脚尖区间需 3–601 帧且容纳过渡');
  checkToeKeys(toeKeys,start,end);
  const rotations:Record<string,Quat4[]>={};
  for(const s of side==='双'?both:[side]) {
    const name=s+'足ＩＫ',track=clip.boneTracks[name];
    if(rig.filter(b=>b.name===name).length!==1||!track?.length) throw Error(`请检查足 IK 控制轨 ${name}`);
    rotations[name]=Array.from({length:span+1},(_,i)=>{
      const frame=start+i;
      if(stateAt(clip.ikTracks[name],frame)?.enabled===false) throw Error(`${s}足 IK 已关闭`);
      const {pitch,yaw}=sample(toeKeys,frame,full);
      return adjust(sampleBoneTrack(track,frame)!.rotation,pitch,yaw,envelope(i,span,fade),full);
    });
  }
  return applyPatch(clip,start,end,{rotations});
}
