import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyClip, type Clip } from '../src/doc/types.ts';
import { makeBoneKeyframe, sampleBoneTrack } from '../src/doc/clip-ops.ts';
import { newProjectWith } from '../src/doc/project.ts';
import { DraftSession } from '../src/doc/motion-draft.ts';
import { resolveMotion } from '../src/doc/motion-target.ts';
import { editMotion } from '../src/doc/motion-edit.ts';
import { scheduleEvents, wristExcursions } from '../src/doc/motion-events.ts';
import { spatialProposal } from '../src/doc/motion-spatial.ts';

function rig() {
  const clip = emptyClip();
  clip.frameCount = 30;
  for (const name of ['右腕', '右ひじ', '右足ＩＫ']) clip.boneTracks[name] = [makeBoneKeyframe(name, 0)];
  const project = newProjectWith('rig', clip);
  const state = {clip, project, activeClipId: project.library[0].id, model: {}};
  return {state, r: resolveMotion(state)};
}
const wrist = {kind:'wrist', side:'右', start:0, end:10, fraction:0.08, tolerance:0.04, ground:0} as const;
const armNames = ['右腕', '右ひじ', '右手首'];
const footNames = ['右足ＩＫ', '右足首'];
const support = {...wrist, kind:'support'} as const;
const noop = () => {};

// Two unit links in the XY plane. Read actual generated local quaternions on each iteration.
function sampleArm(c:Clip, frame:number) {
  const angle = (n:string) => {
    const q = sampleBoneTrack(c.boneTracks[n], frame)!.rotation;
    return 2*Math.atan2(q.z,q.w);
  };
  const a = angle('右腕'), b = a + angle('右ひじ') - Math.PI/4;
  const x = Math.cos(a), y = Math.sin(a);
  return {evaluatedFrame:frame, positions:Float32Array.of(0,0,0,x,y,0,x+Math.cos(b),y+Math.sin(b),0)};
}
function sampleFoot(c:Clip, frame:number) {
  const p = sampleBoneTrack(c.boneTracks['右足ＩＫ'],frame)!.translation;
  return {evaluatedFrame:frame, positions:Float32Array.of(0,0,0,frame*0.01+p.x,p.y,p.z)};
}

test('T08 wrist measured against two-link rig, unreachable targets yield no edits', async () => {
  const {r} = rig();
  const original = structuredClone(r.clip);
  const result = await spatialProposal(r,wrist,armNames,sampleArm,noop);
  assert.ok(result.reachable && result.residual <= 0.04);
  assert.ok(Math.abs(result.changedFraction! - 0.08) <= 0.02);
  const unreachable = await spatialProposal(r,{...wrist,fraction:-0.5},armNames,sampleArm,noop);
  assert.equal(unreachable.reachable,false);
  assert.deepEqual(unreachable.operations,[]);
  assert.deepEqual(r.clip,original);
});

test('T11 confirmed support drift decreases, lift, fast slide and disabled IK rejected', async () => {
  const {r} = rig();
  const result = await spatialProposal(r,support,footNames,sampleFoot,noop);
  assert.ok(result.reachable && result.worstAfter! < result.worstBefore!);
  for (const index of [3,4]) await assert.rejects(spatialProposal(r,support,footNames,(c,f)=>{
    const sample = sampleFoot(c,f);
    if (f===4) sample.positions[index]+=1;
    return sample;
  },noop),/低速/);
  r.clip.ikTracks['右足ＩＫ']=[{ikName:'右足ＩＫ',frame:3,enabled:false}];
  await assert.rejects(spatialProposal(r,support,footNames,sampleFoot,noop),/关闭/);
});

test('T14 T34 cancellation, missing controls, stale model and competing preview', async () => {
  const {r,state} = rig();
  await assert.rejects(spatialProposal(r,wrist,armNames,sampleArm,()=>{throw Error('cancelled');}),/cancelled/);
  await assert.rejects(spatialProposal(r,wrist,[],sampleArm,noop),/缺失/);
  const drafts = new DraftSession();
  const ops = [{op:'reverse' as const,start:0,end:10},{op:'morph' as const,morphs:['笑い'],weight:1}];
  const preview = drafts.preview(state,r.receipt,ops,'first');
  assert.throws(()=>drafts.preview(state,r.receipt,ops,'other'),/待确认/);
  assert.throws(()=>drafts.read({...state,model:{}},preview.draft),/模型/);
  assert.throws(()=>drafts.run(state,'first',preview.draft.version,'remove',assert.fail,0),/依赖/);
  assert.equal(drafts.pending?.receipt,preview);
});

test('T10 parallel nod and smile, then bow, same-channel collisions rejected', () => {
  const wave = {id:'wave', duration:11, edit:{op:'rotate' as const,bones:['右腕'],vector:{x:0,y:0,z:15}}};
  const nod = {...wave,id:'nod',with:'wave',edit:{...wave.edit,bones:['頭']}};
  const smile = {id:'smile',with:'wave',duration:5,delay:3,edit:{op:'morph' as const,morphs:['笑い'],weight:1,fade:2}};
  const bow = {...wave,id:'bow',after:'wave',edit:{...wave.edit,bones:['上半身']}};
  const result = scheduleEvents([wave,nod,smile,bow],100,122);
  assert.deepEqual(result.events.map(e=>[e.start,e.end]),[[100,110],[100,110],[103,107],[111,121]]);
  assert.throws(()=>scheduleEvents([wave,{...nod,edit:wave.edit}],100,122),/同一轨道/);
  assert.throws(()=>scheduleEvents([bow],100,122),/依赖/);
  assert.throws(()=>scheduleEvents([wave,bow],100,121),/范围/);
});

test('T24 repair, bake and bounded reduction preserve samples and frame count', () => {
  const {r} = rig();
  const bones = ['右腕'];
  r.clip.boneTracks['右腕'] = [0,10,12,14,30].map(f=>makeBoneKeyframe('右腕',f,{translation:{x:f===12?500:f,y:0,z:0}}));
  const repaired = editMotion(r.clip,{op:'repair',bones,start:11,end:13}).clip;
  const baked = editMotion(repaired,{op:'bake',bones}).clip;
  const reduced = editMotion(baked,{op:'reduce',bones,positionError:0.01}).clip;
  assert.equal(reduced.frameCount,30);
  assert.ok(reduced.boneTracks['右腕'].length<31);
  for (let i=0;i<=30;i++) {
    const x = (c:Clip)=>sampleBoneTrack(c.boneTracks['右腕'],i)!.translation.x;
    assert.ok(Math.abs(x(reduced)-x(repaired))<=0.01);
    assert.ok(Math.abs(x(reduced)-i)<=0.02);
  }
});

test('T32 T33 relative wrist cycles with root motion, overlap, missing frames and incomplete tail', () => {
  const values = [0,1,2,1,0,0,1,3,1,0,2];
  const data = values.map((v,i)=>({frame:i+10, relative:(i*3+v)-i*3}));
  const result = wristExcursions([...data.slice(0,8),...data.slice(7)],10,20,1.5);
  assert.deepEqual(result.cycles.map(c=>[c.start,c.peak,c.end]),[[10,12,14],[15,17,19]]);
  assert.equal(result.incompleteTail,true);
  assert.equal(wristExcursions(data.map(d=>({...d,relative:4})),10,20,1).cycles.length,0);
  assert.throws(()=>wristExcursions(data.filter(d=>d.frame!==15),10,20,1.5),/不完整/);
});
