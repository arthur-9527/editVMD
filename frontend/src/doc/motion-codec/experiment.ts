import { parseVmd, writeVmd } from '../../io/vmd.ts';
import { length, sub } from '../hand-refine.ts';
import type { Clip, Vec3Like as V } from '../types.ts';
import { buildCurves, sides, supports, type Side } from './curves.ts';
import { calibrate, decodeMotionWeights, type RigContext } from './decoder.ts';
import type { MotionIR, Position } from './protocol.ts';

export type SampleFrame=(clip:Clip,frame:number)=>{positions:Float32Array;evaluatedFrame:number};

// 仅适用于从双脚站立开始的平地样例，不读取支撑标签。足首抬起后，
// 回到起始高度且连续四帧基本静止才记一次落地，记录静止窗口的首帧。
function detectLandings(trajectory:Record<Side,Position>[]) {
  const events:{side:Side;frame:number;forward:number}[]=[];
  const airborne={left:false,right:false};
  for (const [frame,q] of trajectory.entries()) for (const side of sides) {
    const foot=q[side];
    if (foot.up>.03) airborne[side]=true;
    if (!airborne[side]||Math.abs(foot.up)>.006||frame+4>trajectory.length) continue;
    const stable=trajectory.slice(frame+1,frame+4).every(next=>{
      const p=next[side];
      return Math.abs(p.up)<=.006&&Math.hypot(p.right-foot.right,p.forward-foot.forward,p.up-foot.up)<=.001;
    });
    if (stable) {
      events.push({side,frame,forward:foot.forward});
      airborne[side]=false;
    }
  }
  return events;
}

/** V1 手写实验。使用实际解算后的足首，不用 IK 控制骨或烘焙轨道自证。平地足首是足底的近似。 */
export function runExperiment(ir:MotionIR,rig:RigContext,sample:SampleFrame) {
  const {clip,diagnostics}=decodeMotionWeights(ir,rig);
  const space=calibrate(rig),curves=buildCurves(ir);
  const bytes=writeVmd(clip),parsed=parseVmd(bytes);
  if (parsed.warnings.length||parsed.clip.frameCount!==ir.lastFrame) throw Error('VMD 重载警告或时长不一致');
  const indices=['センター',space.left.ankle,space.right.ankle,'左手首','右手首'].map(name=>{
    const i=rig.bones.findIndex(b=>b.name===name);
    if (i<0) throw Error(`无法测量 ${name}`);
    return i*3;
  });
  function measure(candidate:Clip) {
    for (const side of sides) {
      const keys=candidate.ikTracks[space[side].ik];
      if (keys?.length!==1||!keys[0].enabled||keys[0].frame!==0) throw Error(`${side} IK 开关异常`);
    }
    const anchor:Partial<Record<Side,V>>={};
    let drift=0,residual=0,worstFrame=0,driftFrame=0;
    const frames=curves.states.map((state,frame)=>{
      const {positions,evaluatedFrame}=sample(candidate,frame);
      if (evaluatedFrame!==frame) throw Error(`未到达第 ${frame} 帧`);
      const [center,left,right,leftWrist,rightWrist]=indices.map(i=>{
        const p={x:positions[i],y:positions[i+1],z:positions[i+2]};
        if (!Number.isFinite(length(p))) throw Error(`第 ${frame} 帧骨点无效`);
        return p;
      });
      const points={center,left,right,leftWrist,rightWrist};
      for (const side of sides) {
        if (!supports(state,side)) {delete anchor[side];continue;}
        const d=sub(points[side],anchor[side]??=points[side]);
        const slide=Math.hypot(d.x,d.z)/space.L;
        if (slide>drift) {drift=slide;driftFrame=frame;}
      }
      for (const key of ['center',...sides] as const) {
        const start=key==='center'?space.center:space[key].ankleRest;
        const error=length(sub(sub(points[key],start),space.vector(curves[key](frame))))/space.L;
        if (error>residual) {residual=error;worstFrame=frame;}
      }
      return points;
    });
    const trajectory=frames.map(points=>({
      center:space.project(sub(points.center,frames[0].center)),
      left:space.project(sub(points.left,frames[0].left)),
      right:space.project(sub(points.right,frames[0].right)),
    }));
    return {frames,trajectory,landings:detectLandings(trajectory),drift,driftFrame,residual,worstFrame};
  }
  const before=measure(clip),after=measure(parsed.clip);
  let roundtrip=0;
  for (const [f,points] of before.frames.entries()) {
    for (const key of Object.keys(points) as (keyof typeof points)[]) {
      roundtrip=Math.max(roundtrip,length(sub(points[key],after.frames[f][key]))/space.L);
    }
  }
  for (const m of [before,after]) {
    if (m.drift>.01) throw Error(`第 ${m.driftFrame} 帧支撑脚滑移 ${(100*m.drift).toFixed(2)}% L，超过 1%`);
    if (m.residual>.02) throw Error(`第 ${m.worstFrame} 帧目标偏差 ${(100*m.residual).toFixed(2)}% L，超过 2%`);
  }
  if (roundtrip>.0001) throw Error(`重载骨点偏差过大：${roundtrip} L`);
  return {clip:parsed.clip,bytes,diagnostics,before,after,roundtrip};
}
