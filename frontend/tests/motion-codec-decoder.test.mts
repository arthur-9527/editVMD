import assert from 'node:assert/strict';
import test from 'node:test';
import { rigPose, length, sub } from '../src/doc/hand-refine.ts';
import { rotationChannels } from '../src/doc/upper-body-pose.ts';
import { buildCurves } from '../src/doc/motion-codec/curves.ts';
import { calibrate, decodeMotionWeights } from '../src/doc/motion-codec/decoder.ts';
import { experiments, oneStep } from '../src/doc/motion-codec/examples.ts';
import { runExperiment } from '../src/doc/motion-codec/experiment.ts';
import { supportFrames, validateMotionIR, type MotionIR } from '../src/doc/motion-codec/protocol.ts';
import { parseVmd, writeVmd } from '../src/io/vmd.ts';
import { skeleton } from './motion-codec-fixture.mts';

const rig={bones:skeleton(),ikEnabled:true};
const zero:MotionIR={...oneStep,lastFrame:0,keys:[],support:[]};
const near=(a:number,b:number,tol=1e-7)=>assert.ok(Math.abs(a-b)<tol,`${a} != ${b}`);

test('协议只允许版本 1、帧域、归一化空间和有限通道；错误可定位',()=>{
  validateMotionIR(oneStep);
  validateMotionIR({...zero,lastFrame:600});
  const invalid:[object,RegExp][]=[
    [{version:2},/version/],[{fps:24},/fps/],[{base:'reference'},/base/],[{space:'mmd'},/space/],
    [{interpolation:'auto'},/interpolation/],[{lastFrame:601},/lastFrame/],[{lastFrame:-1},/lastFrame/],
    [{keys:[{frame:1}]},/keys\[0\]/],[{keys:[{frame:1,hands:{}}]},/hands/],
    [{keys:[{frame:1,center:{x:.1}}]},/center.x/],[{keys:[{frame:1,center:{up:NaN}}]},/center.up/],
    [{keys:[{frame:0,leftFootIk:{forward:Infinity}}]},/leftFootIk.forward/],
    [{keys:[{frame:0,weights:{pelvis:{position_x:1}}}]},/pelvis.position_x/],
    [{keys:[{frame:0,weights:{left:{arm_forward:.1,arm_back:.2}}}]},/left.arm_forward.*互斥/],
    [{keys:[{frame:0,weights:{left:{arm_up:1.1}}}]},/left.arm_up/],
    [{keys:[{frame:0,weights:{right:{pronation:-.1}}}]},/right.pronation/],
    [{keys:[oneStep.keys[1],oneStep.keys[1]]},/keys\[1\].frame/],
    [{keys:[oneStep.keys[1],oneStep.keys[0]]},/keys\[1\].frame/],
    [{keys:[{frame:4.5,center:{up:0}}]},/keys\[0\].frame/],
    [{support:[{from:0,to:32,state:'left'}]},/support\[0\].to/],
    [{support:[{from:0,to:2,state:'left'},{from:1,to:3,state:'both'}]},/support\[1\].from/],
    [{support:[{from:1,to:1,state:'both'}]},/support\[0\].to/],
    [{support:[{from:0,to:2,state:'standing'}]},/support\[0\].state/],
  ];
  for (const [patch,error] of invalid) assert.throws(()=>validateMotionIR({...oneStep,...patch}),error);
});

test('两向权重共用一条曲线；通道表与 V1 白名单一致',()=>{
  for (const c of rotationChannels) for (const name of [c.positive,c.negative].filter(Boolean)) {
    const ir={...zero,keys:[{frame:0,weights:{[c.group]:{[name]:.5}}}]};
    validateMotionIR(ir);
    near(buildCurves(ir).rotations.get(c)![0],name===c.positive ? .5 : -.5);
  }
  const ir:MotionIR={...zero,lastFrame:20,interpolation:'linear',keys:[
    {frame:4,weights:{left:{arm_forward:1}}},
    {frame:7,weights:{right:{arm_up:.2}}},
    {frame:12,weights:{left:{arm_back:1}}},
    {frame:16,weights:{left:{arm_forward:0}}},
  ]};
  const c=rotationChannels.find(c=>c.group==='left'&&c.positive==='arm_forward')!;
  const values=buildCurves(ir).rotations.get(c)!;
  assert.deepEqual([0,2,4,7,8,12,16,20].map(f=>values[f]),[0,.5,1,.25,0,-1,0,0]);
  const hold=buildCurves({...ir,interpolation:'hold'}).rotations.get(c)!;
  assert.deepEqual([3,4,11,12,15,16].map(f=>hold[f]),[0,1,1,-1,-1,0]);
});

test('smooth 单调前进不逐键停顿，各轴独立，隐式零与末键保持',()=>{
  const curves=buildCurves({...zero,lastFrame:26,keys:[
    {frame:5,center:{forward:.1}},{frame:10,center:{forward:.2,up:-.05}},
    {frame:15,center:{forward:.3}},{frame:20,center:{up:0}},
  ]});
  near(curves.center(0).forward,0);
  near(curves.center(10).forward,.2);
  near(curves.center(15).up,-.025);
  near(curves.center(26).forward,.3);
  near(curves.center(26).up,0);
  assert.ok(curves.center(11).forward-curves.center(9).forward>.035);
  for (let i=1;i<=26;i++) assert.ok(curves.center(i).forward>=curves.center(i-1).forward);
});

test('零帧静止无需 IK；相同输入可重复，烘焙不丢最后一个保持键',()=>{
  // 删掉腿部后按旧索引重排父链，保留左右两臂的原有拓扑。
  const indices=rig.bones.flatMap((b,i)=>/[左右](足|ひざ|つま先)/.test(b.name)?[]:[i]);
  const upper={bones:indices.map(i=>{
    const b=rig.bones[i];
    return {...b,parentIndex:indices.indexOf(b.parentIndex)};
  }),ikEnabled:false};
  const {clip}=decodeMotionWeights(zero,upper);
  assert.equal(clip.frameCount,0);
  assert.ok(clip.boneTracks['左腕'][0].rotation.w<1);
  assert.equal(clip.boneTracks['センター'],undefined);
  assert.deepEqual(clip.ikTracks,{});
  const ir={...zero,lastFrame:60,keys:[{frame:23,weights:{right:{arm_up:1,arm_forward:1}}}]};
  const original=structuredClone(ir);
  const result=decodeMotionWeights(ir,upper);
  assert.deepEqual(result,decodeMotionWeights(ir,upper));
  assert.deepEqual(original,ir);
  assert.match(result.diagnostics.warnings.join(),/限幅/);
  const track=result.clip.boneTracks['右腕'];
  assert.deepEqual(track[0].rotation,clip.boneTracks['右腕'][0].rotation);
  assert.deepEqual(track[60].rotation,track[23].rotation);
  assert.equal(parseVmd(writeVmd(result.clip)).clip.frameCount,60);
});

test('标准轴、异身材、足 IK 自身锚点与足首分离，父级旋转与平移只消除一次',()=>{
  for (const parented of [false,true]) for (const scale of [.7,1,2]) {
    const r={bones:skeleton(parented,scale),ikEnabled:true};
    r.bones.find(b=>b.name==='左足ＩＫ')!.bindTranslation[2]+=.04*scale;
    const space=calibrate(r);
    near(space.L,2*Math.hypot(4,.14)*scale);
    assert.ok(space.left.anchor.x>space.right.anchor.x);
    near(space.left.anchor.z-space.left.ankleRest.z,.04*scale);
    const position={right:.03,up:-.09,forward:-.08};
    const delta=space.vector(position);
    near(delta.x,-.03*space.L);near(delta.y,-.09*space.L);near(delta.z,.08*space.L);
    near(space.project(delta).forward,position.forward);
    const {clip}=decodeMotionWeights({...zero,keys:[{frame:0,weights:{pelvis:{yaw_right:.55}},center:position}],
      support:[{from:0,to:1,state:'both'}]},r);
    const pose=rigPose(r.bones,clip);
    assert.ok(Math.abs(pose('センター').q.y)>.05);
    near(length(sub(sub(pose('センター').p,space.center),delta)),0);
    for (const leg of [space.left,space.right]) {
      near(length(sub(pose(leg.ik).p,leg.anchor)),0);
      assert.equal(clip.boneTracks[leg.hip],undefined);
      assert.equal(clip.boneTracks[leg.ankle],undefined);
      if (parented) assert.ok(length(clip.boneTracks[leg.ik][0].translation)>.1);
    }
  }
});

test('支撑半开，跨状态不重捕获；释放帧可抬脚，缺少抬脚高度给出警告',()=>{
  const states=supportFrames(oneStep);
  assert.deepEqual([4,5,19,20,30,31].map(f=>states[f]),['both','left','left','both','both',undefined]);
  const a=structuredClone(oneStep);
  a.keys[1].rightFootIk!.up=.01;
  near(buildCurves(a).right(5).up,.01);
  a.keys[3].leftFootIk={forward:.2};
  assert.throws(()=>decodeMotionWeights(a,rig),/leftFootIk.forward 第 20 帧/);
  const slide=structuredClone(oneStep);
  slide.keys[2].rightFootIk!.up=0;
  assert.match(decodeMotionWeights(slide,rig).diagnostics.warnings.join(),/没有抬脚高度/);
  const gap={...oneStep,support:oneStep.support.slice(1)};
  assert.equal(supportFrames(gap)[0],'unknown');
  assert.match(decodeMotionWeights(gap,rig).diagnostics.warnings.join(),/未知/);
});

test('缺失、关闭、断链、映射歧义、零腿长、不可达和穿地均拒绝',()=>{
  assert.throws(()=>decodeMotionWeights(oneStep,{...rig,ikEnabled:false}),/启用引擎 IK/);
  for (const [change,error] of [
    [(b)=>b.pop(),/右足ＩＫ/],[(b)=>{b.at(-1)!.ikLinks=[];},/IK 链/],
    [(b)=>b.push(b.at(-1)!),/映射重复/],
    [(b)=>{b.find(x=>x.name==='左ひざ')!.bindTranslation=[0,0,0];},/腿长/],
  ] as [(b:typeof rig.bones)=>void,RegExp][]) {
    const bones=skeleton();change(bones);
    assert.throws(()=>decodeMotionWeights(oneStep,{bones,ikEnabled:true}),error);
  }
  assert.throws(()=>decodeMotionWeights({...zero,keys:[{frame:0,center:{forward:2}}]},rig),/不可达/);
  assert.throws(()=>decodeMotionWeights({...zero,keys:[{frame:0,rightFootIk:{up:-.1}}]},rig),/穿地/);
  assert.throws(()=>decodeMotionWeights({...experiments['自然站立'],keys:[{frame:0,rightFootIk:{up:.1}}]},rig),/支撑脚/);
});

test('引擎采样失败、错帧、非有限骨点或真实支撑滑移时不交付',()=>{
  const ir=experiments['自然站立'];
  const read=(f:number)=>{
    const pose=rigPose(rig.bones);
    const positions=Float32Array.from(rig.bones.flatMap(b=>{
      const {x,y,z}=pose(b.name).p;
      return [x,y,z];
    }));
    return {positions,evaluatedFrame:f};
  };
  assert.throws(()=>runExperiment(ir,rig,()=>{throw Error('引擎中断');}),/引擎中断/);
  assert.throws(()=>runExperiment(ir,rig,()=>read(0)),/未到达第 1 帧/);
  const index=rig.bones.findIndex(b=>b.name==='右足首')*3;
  for (const [d,reason] of [[NaN,/骨点无效/],[.12,/支撑脚滑移/]] as const) {
    assert.throws(()=>runExperiment(ir,rig,(_,f)=>{
      const sample=read(f);
      if (f===8) sample.positions[index]+=d;
      return sample;
    }),reason);
  }
});
