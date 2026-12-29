import type { MotionBone } from '../src/doc/motion-codec/decoder.ts';
import type { MotionIR } from '../src/doc/motion-codec/protocol.ts';

/** 两次换脚完成右转，再右、左、右落脚；不手算轴向或足 IK 偏航。 */
export const turnAndWalk:MotionIR={
  version:1,fps:30,base:'neutral',space:'heading_leg',lastFrame:80,interpolation:'smooth',
  keys:[
    {frame:0,center:{up:-.045},weights:{pelvis:{yaw_right:0}}},
    {frame:8,rightFootIk:{up:.07}},
    {frame:16,rightFootIk:{up:0},weights:{pelvis:{yaw_right:.5}}},
    {frame:24,leftFootIk:{up:.07}},
    {frame:32,leftFootIk:{up:0},center:{forward:0}},
    {frame:40,rightFootIk:{up:.07}},
    {frame:48,rightFootIk:{up:0,forward:.16},center:{forward:.08}},
    {frame:56,leftFootIk:{up:.07}},
    {frame:64,leftFootIk:{up:0,forward:.32},center:{forward:.24}},
    {frame:72,rightFootIk:{up:.07}},
    {frame:80,rightFootIk:{up:0,forward:.48},center:{forward:.40}},
  ],
  support:[{from:0,to:1,state:'both'},
    {from:1,to:16,state:'left'},{from:16,to:17,state:'both'},
    {from:17,to:32,state:'right'},{from:32,to:33,state:'both'},
    {from:33,to:48,state:'left'},{from:48,to:49,state:'both'},
    {from:49,to:64,state:'right'},{from:64,to:65,state:'both'},
    {from:65,to:80,state:'left'},{from:80,to:81,state:'both'}],
};

/** 自建可再分发的标准骨架，尺寸为 MMD 单位。膝略向前，足首有离地高度。 */
export function skeleton(parented=false,scale=1) {
  const bones:MotionBone[]=[];
  function bone(name:string,parentIndex:number,x:number,y:number,z=0) {
    return bones.push({name,parentIndex,bindTranslation:[x*scale,y*scale,z*scale]})-1;
  }
  const root=bone('全ての親',-1,0,0),center=bone('センター',root,0,9);
  const torso=bone('上半身',center,0,1);
  bone('頭',bone('首',torso,0,4),0,1);
  for (const [side,s] of [['左',1],['右',-1]] as const) {
    const arm=bone(side+'腕',torso,s*1.5,3);
    const elbow=bone(side+'ひじ',arm,s*2,-1);
    bone(side+'手首',elbow,s*2,-1);
    const hip=bone(side+'足',center,s,0);
    const knee=bone(side+'ひざ',hip,0,-4,-.14);
    const ankle=bone(side+'足首',knee,0,-4,.14);
    bone(side+'つま先',ankle,0,-1,-1.5);
    const ik=bone(side+'足ＩＫ',parented?center:root,s,parented?-8:1);
    bones[ik].ikTargetIndex=ankle;
    bones[ik].ikLinks=[{boneIndex:knee},{boneIndex:hip}];
  }
  return bones;
}

/** PMX 2.0 骨骼与 IK；仅浏览器测试需要绑定右上臂的可见三角形。 */
export function motionPmx(bones:MotionBone[], visibleArm = false) {
  const bytes:number[]=[];
  const buf=Buffer.alloc(4);
  function int(n:number) {buf.writeInt32LE(n);bytes.push(...buf);}
  function floats(...ns:number[]) {for (const n of ns) {buf.writeFloatLE(n);bytes.push(...buf);}}
  function text(s:string) {const b=Buffer.from(s);int(b.length);bytes.push(...b);}
  bytes.push(...Buffer.from('PMX '));floats(2);
  bytes.push(8,1,0,1,1,1,1,1,1);
  ['MotionIR V1','','',''].forEach(text);
  if (visibleArm) {
    const arm=bones.findIndex(b=>b.name==='右腕');
    if (arm < 0) throw Error('缺少测试用右上臂');
    int(3);
    for (const [x,y] of [[-1.5,13],[-4,12],[-3,11]]) {
      floats(x,y,0, 0,0,-1, 0,0);
      bytes.push(0,arm);floats(1);
    }
    int(3);bytes.push(0,1,2);
    int(0);int(1);text('arm');text('');
    floats(0,.3,1,1, 0,0,0,1, .3,.3,.3);
    bytes.push(1);floats(0,0,0,1);floats(1);
    bytes.push(255,255,0,0,255);text('');int(3);
  } else {
    int(0);int(0);int(0);int(0);
  }
  int(bones.length);
  const absolute:number[][]=[];
  for (const b of bones) {
    text(b.name);text('');
    const p=b.bindTranslation.map((v,i)=>v+(absolute[b.parentIndex]?.[i]??0));
    absolute.push(p);floats(...p);
    bytes.push(b.parentIndex<0?255:b.parentIndex);int(b.ikLinks?1:0);
    bytes.push(30|(b.ikLinks?32:0),0);floats(0,1,0);
    if (b.ikLinks) {
      bytes.push(b.ikTargetIndex!);int(80);floats(1);int(b.ikLinks.length);
      for (const {boneIndex} of b.ikLinks) {
        const knee=bones[boneIndex].name.endsWith('ひざ');
        bytes.push(boneIndex,knee?1:0);
        if (knee) floats(-Math.PI,0,0,-.001,0,0);
      }
    }
  }
  int(0);int(0);int(0);int(0);
  return Uint8Array.from(bytes).buffer;
}
