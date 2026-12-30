import { eulerDegToQuat } from '../../lib/animation.ts';
import { add, scale, sub, turn } from '../hand-refine.ts';
import { supports, type buildCurves, type Side } from './curves.ts';
import type { calibrate } from './decoder.ts';
import type { MotionIR } from './protocol.ts';

type Curves=ReturnType<typeof buildCurves>;
type Space=ReturnType<typeof calibrate>;
export const yawRotation=(degrees:number)=>eulerDegToQuat(0,degrees,0);

/** 累计里程只旋转本帧增量，脚位围绕当前中心转，不把走过的路再绕原点转一遍。 */
export function headingPath(ir:MotionIR,curves:Curves,space:Space) {
  const yaw=curves.heading!;
  const {states}=curves;
  const offsets=states.map((_,f)=>space.vector(curves.center(f)));
  const center=offsets.map((v,f)=>turn(yawRotation(yaw.center[f]),f?sub(v,offsets[f-1]):v));
  for (let f=1;f<center.length;f++) center[f]=add(center[f-1],center[f]);

  function feet(side:Side) {
    const planted=states.map(s=>supports(s,side));
    const pivot=states.map(()=>false);
    for (const s of ir.support) if (s.pivot===side||s.pivot==='both') pivot.fill(true,s.from,s.to);
    const {anchor}=space[side];
    const stance=sub(anchor,space.center);
    function offset(f:number,angle:number) {
      const relative=add(stance,sub(space.vector(curves[side](f)),offsets[f]));
      return add(center[f],sub(turn(yawRotation(angle),relative),stance));
    }
    // 锁脚时位置和朝向可能不同步（例如绕固定落点转脚）。摆动期间分别消除两者的差值。
    const result:{delta:typeof anchor; yaw:number}[]=[];
    let base=yaw.center[0],release=0,landing=0,missed=0;
    let drift={x:0,y:0,z:0};
    for (let f=0;f<states.length;f++) {
      const locked=f>0&&planted[f]&&planted[f-1];
      if (locked) {
        if (pivot[f]) base+=yaw.center[f]-yaw.center[f-1];
        result.push({delta:result[f-1].delta,yaw:base+yaw[side][f]});
        continue;
      }
      if (f>0&&!planted[f]&&planted[f-1]) {
        release=f-1;
        landing=f;
        while (landing<ir.lastFrame&&!planted[landing]) landing++;
        missed=yaw.center[release]-base;
        drift=sub(result[release].delta,offset(release,base));
      }
      const t=f<landing?(f-release)/(landing-release):1;
      const progress=ir.interpolation==='smooth'?t*t*(3-2*t):t;
      base=yaw.center[f]-missed*(1-progress);
      const delta=add(offset(f,base),scale(drift,1-progress));
      result.push({delta,yaw:base+yaw[side][f]});
    }
    return result;
  }
  return {center,left:feet('left'),right:feet('right')};
}
