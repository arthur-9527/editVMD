import assert from 'node:assert/strict';
import test from 'node:test';
import { createGeneratedMotion } from '../src/ai/motion-creation.ts';
import { length, rigPose, sub, turn } from '../src/doc/hand-refine.ts';
import { calibrate, decodeMotionWeights } from '../src/doc/motion-codec/decoder.ts';
import { validateMotionIR, type MotionIR } from '../src/doc/motion-codec/protocol.ts';
import type { Quat4 } from '../src/doc/types.ts';
import { parseVmd, writeVmd } from '../src/io/vmd.ts';
import { skeleton, turnAndWalk } from './motion-codec-fixture.mts';

const rig={bones:skeleton(),ikEnabled:true};
const base:MotionIR={...turnAndWalk,lastFrame:20,interpolation:'linear',keys:[],support:[]};
const near=(a:number,b:number)=>assert.ok(Math.abs(a-b)<1e-5,`${a} != ${b}`);
function facing(q:Quat4,degrees:number) {
  const d=turn(q,{x:0,y:0,z:-1});
  near(d.x,-Math.sin(degrees*Math.PI/180));
  near(d.z,-Math.cos(degrees*Math.PI/180));
}

for (const parented of [false,true]) {
  const bones=skeleton(parented),context={bones,ikEnabled:true};
  const space=calibrate(context);
  test(`右转后沿原右方踏三步，支撑脚锁世界位置，父链不重复跟转 parented=${parented}`,()=>{
    const clip=parseVmd(writeVmd(decodeMotionWeights(turnAndWalk,context).clip)).clip;
    const at=(frame:number)=>rigPose(bones,clip,frame);
    for (const name of ['センター','左足ＩＫ','右足ＩＫ']) {
      assert.equal(clip.boneTracks[name].length,81);
      facing(at(32)(name).q,90);
      facing(at(80)(name).q,90);
    }
    for (const [from,to,side] of [[0,16,'左'],[16,32,'右'],[32,48,'左'],[48,64,'右'],[64,80,'左']] as const) {
      const bone=side+'足ＩＫ',anchor=at(from)(bone);
      for (let f=from+1;f<=to;f++) {
        near(length(sub(at(f)(bone).p,anchor.p)),0);
        facing(at(f)(bone).q,from===0?0:90);
      }
    }
    const start=at(32)('センター').p;
    for (const [frame,side,travel] of [[48,'右',.16],[64,'左',.32],[80,'右',.48]] as const) {
      const foot=at(frame)(side+'足ＩＫ').p;
      near(space.project(sub(foot,start)).right,travel);
      near(foot.z,side==='右'?1:-1);
      near(foot.y,1);
      assert.ok(at(frame-8)(side+'足ＩＫ').p.y>foot.y);
    }
    const end=space.project(sub(at(80)('センター').p,start));
    near(end.right,.4);near(end.forward,0);
  });
  for (const [axis,sign] of [['yaw_right',1],['yaw_left',-1]] as const) {
    test(`${axis} 转180再转回，左右脚围绕中心转且站距不变 parented=${parented}`,()=>{
      const keys=[{frame:10,weights:{pelvis:{[axis]:1}}},{frame:20,weights:{pelvis:{[axis]:0}}}];
      const clip=parseVmd(writeVmd(decodeMotionWeights({...base,keys},context).clip)).clip;
      for (let f=0;f<=20;f++) {
        const pose=rigPose(bones,clip,f),angle=sign*18*Math.min(f,20-f);
        for (const name of ['センター','左足ＩＫ','右足ＩＫ']) facing(pose(name).q,angle);
        const span=sub(pose('左足ＩＫ').p,pose('右足ＩＫ').p);
        near(span.x,2*Math.cos(angle*Math.PI/180));near(span.z,-2*Math.sin(angle*Math.PI/180));
      }
    });
  }
}

test('先走再右转，前半段路程不绕起点旋转；扭头、转肩不改变行进轴',()=>{
  const walk=(frame:number,forward:number)=>({frame,center:{forward,up:-.03},leftFootIk:{forward},rightFootIk:{forward}});
  const keys=[{...walk(5,.2),weights:{head:{yaw_left:1},torso:{yaw_right:.2},pelvis:{yaw_right:0}}},
    {...walk(15,.2),weights:{pelvis:{yaw_right:.5}}},walk(20,.4)];
  const {clip}=decodeMotionWeights({...base,keys},rig);
  const space=calibrate(rig);
  for (const f of [5,10,15,20]) {
    const p=space.project(sub(rigPose(rig.bones,clip,f)('センター').p,space.center));
    near(p.right,f===20?.2:0);near(p.forward,.2);
  }
});

test('中心右转45，只有右脚再偏5；身体不转也可两脚独立偏转180',()=>{
  const keys=[{frame:0,weights:{pelvis:{yaw_right:.25},rightFootIk:{yaw_right:5/180}}},
    {frame:20,weights:{pelvis:{yaw_right:0},rightFootIk:{yaw_right:1},leftFootIk:{yaw_left:1}}}];
  const {clip}=decodeMotionWeights({...base,keys},rig);
  const pose=rigPose(rig.bones,clip,0);
  facing(pose('センター').q,45);facing(pose('左足ＩＫ').q,45);facing(pose('右足ＩＫ').q,50);
  for (const name of ['左足ＩＫ','右足ＩＫ']) facing(rigPose(rig.bones,clip,20)(name).q,180);
  const single=decodeMotionWeights({...base,keys:[{frame:20,weights:{leftFootIk:{yaw_left:1},rightFootIk:{yaw_right:1}}}]},rig);
  const mid=rigPose(rig.bones,single.clip,10);
  facing(mid('センター').q,0);facing(mid('左足ＩＫ').q,-90);facing(mid('右足ＩＫ').q,90);
});

test('pivot 结束后从真实支撑点连续抬脚，不在释放帧跳到新站位',()=>{
  const ir:MotionIR={...base,keys:[{frame:0,center:{up:-.05}},
    {frame:10,weights:{pelvis:{yaw_right:.5}}},{frame:15,rightFootIk:{up:.04}},{frame:20,rightFootIk:{up:0}}],
    support:[{from:0,to:11,state:'both',pivot:'right'},{from:11,to:20,state:'left'},{from:20,to:21,state:'both'}]};
  const {clip}=decodeMotionWeights(ir,rig);
  for (let f=10;f<=20;f++) {
    const foot=rigPose(rig.bones,clip,f)('右足ＩＫ');
    const t=(f-10)/10;
    near(foot.p.x,-1+t);near(foot.p.z,t);facing(foot.q,90);
  }
});

test('入库减键和 VMD 往返保留180度转身的路径和回零',()=>{
  for (const [axis,sign] of [['yaw_right',1],['yaw_left',-1]] as const) {
    const keys=[{frame:10,weights:{pelvis:{[axis]:1}}},{frame:20,weights:{pelvis:{[axis]:0}}}];
    const clip=parseVmd(writeVmd(createGeneratedMotion({...base,keys},rig).clip)).clip;
    for (const f of [0,5,10,15,20]) {
      const pose=rigPose(rig.bones,clip,f),angle=sign*18*Math.min(f,20-f);
      for (const name of ['センター','左足ＩＫ','右足ＩＫ']) {
        const v=turn(pose(name).q,{x:0,y:0,z:-1});
        const expected={x:-Math.sin(angle*Math.PI/180),y:0,z:-Math.cos(angle*Math.PI/180)};
        assert.ok(length(sub(v,expected))<.03,`${axis} ${f} ${name} 转向错误`);
      }
    }
  }
});

test('pivot 只让指定支撑脚跟转，位置保持；旧空间的中心满量程仍为45度',()=>{
  const keys=[{frame:0,center:{up:-.05}},{frame:20,weights:{pelvis:{yaw_right:.5}}}];
  const support=[{from:0,to:21,state:'both',pivot:'right'}];
  const {clip}=decodeMotionWeights({...base,keys,support},rig);
  const end=rigPose(rig.bones,clip,20);
  near(end('右足ＩＫ').p.x,-1);near(end('左足ＩＫ').p.x,1);
  facing(end('右足ＩＫ').q,90);facing(end('左足ＩＫ').q,0);
  const old=decodeMotionWeights({...base,space:'start_leg',keys:[{frame:0,weights:{pelvis:{yaw_right:1}}}]},rig);
  facing(rigPose(rig.bones,old.clip)('センター').q,45);
  assert.equal(old.clip.boneTracks['左足ＩＫ'],undefined);
  assert.throws(()=>validateMotionIR({...base,support:[{...support[0],state:'left'}]}),/pivot/);
  const foot=(values:Record<string,number>)=>({...base,keys:[{frame:0,weights:{leftFootIk:values}}]});
  assert.throws(()=>validateMotionIR(foot({yaw_left:.1,yaw_right:.1})),/互斥/);
  assert.throws(()=>validateMotionIR(foot({yaw_right:1.01})),/0–1/);
  assert.throws(()=>validateMotionIR({...foot({yaw_right:.1}),space:'start_leg'}),/未知旋转/);
});
