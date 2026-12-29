import assert from 'node:assert/strict';
import test from 'node:test';
import { skeleton } from './motion-codec-fixture.mts';
import { rigPose } from '../src/doc/hand-refine.ts';
import { buildCurves, correctionFrames } from '../src/doc/motion-codec/curves.ts';
import { decodeMotionWeights } from '../src/doc/motion-codec/decoder.ts';
import { runReconstruction } from '../src/doc/motion-codec/reconstruction.ts';
import { sparsify } from '../src/doc/motion-codec/sparse.ts';
import type { MotionIR } from '../src/doc/motion-codec/protocol.ts';

const rig={bones:skeleton(),ikEnabled:true};
const zero=()=>({right:0,up:0,forward:0});
function dense(lastFrame=20):MotionIR {
  return {version:1,fps:30,base:'neutral',space:'start_leg',lastFrame,interpolation:'linear',
    support:[{from:0,to:lastFrame+1,state:'both'}],
    keys:Array.from({length:lastFrame+1},(_,frame)=>({frame,center:{...zero(),up:-.06},
      leftFootIk:zero(),rightFootIk:zero(),weights:{right:{arm_up:0}}}))};
}

test('R2 保护接触、换脚、极值和末帧；局部补键不扩大为全身姿势',()=>{
  const input=dense();
  input.support=[{from:0,to:4,state:'both'},{from:4,to:15,state:'left'},{from:15,to:21,state:'both'}];
  for (const k of input.keys) {
    const f=k.frame;
    k.center!.up!-=.01*(1-Math.abs(f-10)/10);
    k.rightFootIk!.up=Math.max(0,.06-.012*Math.abs(f-9));
    k.weights!.right=f<=6?{arm_back:.1*(6-f)}:{arm_forward:Math.max(0,.5-.05*Math.abs(f-16))};
    if (f===7) k.center!.forward=.008;
  }
  const snapshot=structuredClone(input);
  const r=sparsify(input,[{from:2,to:19,side:'left'}],'normal',[12]);
  for (const f of [0,2,4,9,10,12,15,16,19,20]) {
    assert.ok(r.anchors.includes(f),`缺少保护帧 ${f}`);
    const k=r.ir.keys.find(x=>x.frame===f)!;
    assert.ok(k.weights&&k.center&&k.leftFootIk&&k.rightFootIk);
  }
  assert.ok(!r.anchors.includes(21));
  assert.equal(r.ir.keys.at(-1)?.frame,20);
  assert.equal(r.ir.keys.find(k=>k.frame===7)?.center?.forward,.008);
  assert.equal(r.ir.keys.find(k=>k.frame===7)?.leftFootIk,undefined);
  const a=buildCurves(input),b=buildCurves(r.ir);
  for (const [c,v] of a.rotations) v.forEach((x,f)=>assert.ok(Math.abs(b.rotations.get(c)![f]-x)<=.00601));
  for (let f=0;f<=20;f++) assert.ok(Math.abs(a.right(f).up-b.right(f).up)<=.00151);
  assert.deepEqual(input,snapshot);
  r.ir.support[0].state='none';
  assert.deepEqual(input,snapshot);
});

test('R2 逐节修正显式插值，保留零修正及 UTF-8 字节口径；V1 和旧密集协议不放宽',()=>{
  const input=dense();
  for (const k of input.keys) {
    const f=k.frame;
    if (f<10) k.corrections={頭:{x:.01*(10-f),y:0,z:0}};
    if (f===6) k.center!.forward=.01;
  }
  const {ir,denseBytes,sparseBytes}=sparsify(input,[],'detail');
  assert.ok(ir.keys.length<input.keys.length);
  assert.equal(ir.correctionInterpolation,'linear');
  assert.equal(denseBytes,Buffer.byteLength(JSON.stringify(input)));
  assert.equal(sparseBytes,Buffer.byteLength(JSON.stringify(ir)));
  const rows=correctionFrames(ir,new Set(['頭']));
  for (let f=0;f<=20;f++) assert.ok(Math.abs((rows.get(f)?.['頭']?.x??0)-Math.max(0,.01*(10-f)))<1e-8);
  assert.equal(correctionFrames(input,new Set(['頭'])).get(10),undefined);
  assert.doesNotThrow(()=>decodeMotionWeights(ir,rig,'reconstruct'));
  assert.throws(()=>decodeMotionWeights(ir,rig),/corrections/);
  const {correctionInterpolation,...legacy}=ir;
  assert.throws(()=>decodeMotionWeights(legacy,rig,'reconstruct'),/逐帧密集/);
  assert.throws(()=>decodeMotionWeights({...ir,correctionInterpolation:'smooth'},rig,'reconstruct'),/linear/);
  assert.throws(()=>correctionFrames(ir,new Set()),/躯干／头部/);
});

test('R2 单帧无越界姿势，拒绝非全帧和越界回补',()=>{
  const input=dense(0);
  const s=sparsify(input,[],'normal');
  assert.deepEqual(s.anchors,[0]);
  assert.deepEqual(s.ir.keys,input.keys);
  assert.equal(s.reduction,0);
  assert.throws(()=>sparsify(input,[],'normal',[1]),/越界/);
  assert.throws(()=>sparsify({...input,lastFrame:1},[],'normal'),/逐帧/);
});

// 固定骨点隔离回补逻辑；只有 R2 在稀疏化后会丢失这两个小于位置容限的中心键。
function simulate(failure:'repair'|'persistent'|'baseline') {
  const input=dense();
  input.keys[5].center!.forward=.0003;
  input.keys[14].center!.forward=.0003;
  const {clip}=decodeMotionWeights(input,rig);
  const rest=rigPose(rig.bones);
  const positions=Float32Array.from(rig.bones.flatMap(b=>{
    const {x,y,z}=rest(b.name).p;
    return [x,y,z];
  }));
  const index=3*rig.bones.findIndex(b=>b.name==='センター');
  return runReconstruction(clip,rig,(candidate,f)=>{
    const p=positions.slice();
    // 回补第 5 帧后，第 14 帧可能由插值得到非零位移，必须和原值比较。
    const z=(c:typeof clip,frame:number)=>c.boneTracks['センター'][frame].translation.z;
    const lost=(frame:number)=>Math.abs(z(candidate,frame)-z(clip,frame))>1e-7;
    if (failure==='baseline' ? candidate!==clip&&f===5 :
      (f===5&&(lost(5)||failure==='persistent'&&lost(14)))) p[index]+=10;
    return {positions:p,evaluatedFrame:f};
  },{sparse:true});
}

test('R2 逐帧校验超差后，从 R1b 回补最差帧并重新解码',()=>{
  const r=simulate('repair');
  assert.equal(r.kind,'dense');
  assert.equal(r.sparse.length,2);
  for (const s of r.sparse) {
    if ('error' in s) assert.fail(s.error);
    assert.equal(s.attempt,2);
    assert.ok(s.anchors.includes(5));
    assert.ok(s.report.pass&&s.clip);
  }
});

test('R2 回补仍超差时仅出报告、不交付；基线失败时不运行 R2',()=>{
  const r=simulate('persistent');
  assert.equal(r.kind,'dense');
  assert.equal(r.sparse.length,2);
  for (const s of r.sparse) {
    if ('error' in s) assert.fail(s.error);
    assert.ok(!s.report.pass&&s.report.failedFrames.includes(5));
    assert.equal(s.clip,undefined);
    assert.ok(s.attempt<=3);
  }
  const blocked=simulate('baseline');
  assert.equal(blocked.kind,'dense');
  assert.ok(!blocked.reports[0].pass);
  assert.deepEqual(blocked.sparse,[]);
});
