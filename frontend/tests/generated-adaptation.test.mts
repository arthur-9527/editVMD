import test from 'node:test';
import assert from 'node:assert/strict';
import {adaptGenerated,type Adaptation} from '../src/doc/generated-adaptation.ts';
import {emptyClip} from '../src/doc/types.ts';
import {makeBoneKeyframe} from '../src/doc/clip-ops.ts';
import type {RigBone} from '../src/doc/hand-refine.ts';

const rig:RigBone[]=[{name:'センター',parentIndex:-1,bindTranslation:[0,3,0]}];
for(const s of ['左','右']) {
  const x=s==='左'?.45:-.45, h=rig.length;
  rig.push({name:s+'足',parentIndex:0,bindTranslation:[x,1,0]},
    {name:s+'ひざ',parentIndex:h,bindTranslation:[0,-2,0]},
    {name:s+'足首',parentIndex:h+1,bindTranslation:[0,-2,0]},
    {name:s+'足ＩＫ',parentIndex:-1,bindTranslation:[x,0,0]});
}
const a:Adaptation={source:'youla',assetId:'paimon',ordinaryMarch:true,
  target:{legLength:4.2952,centerHeight:3.2148,footIkWidth:.9093},
  reference:{legLength:10.7504,centerHeight:9.5128,footIkWidth:1.5141}};
const key=(name:string,f:number,y:number,x=0,z=0)=>makeBoneKeyframe(name,f,{translation:{x,y,z}});
const input=()=>({...emptyClip(),frameCount:4,boneTracks:{
  左足ＩＫ:[0,4,0,.4,0].map((y,f)=>key('左足ＩＫ',f,y)),
  右足ＩＫ:[0,0,5.6,0,0].map((y,f)=>key('右足ＩＫ',f,y)),
  センター:[key('センター',0,-1)],頭:[key('頭',0,0)]}});
const close=(v:number,w:number)=>assert.ok(Math.abs(v-w)<1e-6,`${v} != ${w}`);
test('普通踏步按摆动段限制峰值，保留小步、旋转、节奏和原件',()=>{
  const src=input();
  const {clip,report,issue}=adaptGenerated(src,a,a,rig);
  assert.equal(issue,null);
  close(report.rightIkLift.before,5.6);
  close(report.rightIkLift.after,.64428);
  close(report.leftIkLift.after,.64428);
  close(clip.boneTracks.左足ＩＫ[3].translation.y,.4*4.2952/10.7504);
  close(clip.boneTracks.センター[0].translation.y,-3.2148/9.5128);
  assert.equal(src.boneTracks.右足ＩＫ[2].translation.y,5.6);
  assert.equal(clip.boneTracks.頭,src.boneTracks.頭);
  assert.equal(clip.boneTracks.右足ＩＫ[2].rotation,src.boneTracks.右足ＩＫ[2].rotation);
});
test('高抬腿不套用踏步上限，目标动捕不重复适配',()=>{
  const {clip,report}=adaptGenerated(input(),{...a,ordinaryMarch:false},a,rig);
  close(report.rightIkLift.after,5.6*4.2952/10.7504);
  const result=adaptGenerated(clip,{...a,source:'target'},a,rig);
  assert.deepEqual(result.clip,clip);
  assert.match(result.issue!,/15%/);
});
test('模型切换、缺失尺寸、未知来源不能自动入库',()=>{
  assert.throws(()=>adaptGenerated(input(),a,{assetId:'other'},rig),/不一致/);
  assert.throws(()=>adaptGenerated(input(),{...a,target:null},a,rig),/尺寸/);
  assert.throws(()=>adaptGenerated(input(),undefined,a,rig),/来源/);
});
test('支撑脚漂移和超伸拦截',()=>{
  const src=input();
  src.boneTracks.右足ＩＫ[1].translation.z=1;
  assert.match(adaptGenerated(src,a,a,rig).issue!,/漂移/);
  src.boneTracks.センター[0].translation.y=5;
  assert.match(adaptGenerated(src,a,a,rig).issue!,/可达/);
});
