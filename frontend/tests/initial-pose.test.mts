import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectPose, previewPose } from '../src/ai/pose-tools.ts';
import { makeBoneKeyframe, sampleBoneTrack, sampleMorphTrack } from '../src/doc/clip-ops.ts';
import { rigPose, type RigBone } from '../src/doc/hand-refine.ts';
import { applyMotion, DraftSession } from '../src/doc/motion-draft.ts';
import { resolveMotion } from '../src/doc/motion-target.ts';
import { newProjectWith } from '../src/doc/project.ts';
import { emptyClip, type Clip } from '../src/doc/types.ts';
import { quatAngleDeg } from '../src/doc/simplify.ts';
import { parseVmd, writeVmd } from '../src/io/vmd.ts';
import { eulerDegToQuat } from '../src/lib/animation.ts';

const arm=(frame:number,angle:number)=>makeBoneKeyframe('左腕',frame,{rotation:eulerDegToQuat(0,0,angle)});
const at=(clip:Clip,f:number)=>sampleBoneTrack(clip.boneTracks['左腕'],f)!.rotation;
function fixture(trim=false,bindY=0) {
  const clip=emptyClip();clip.frameCount=30;
  const rig:RigBone[]=[];
  for(const side of ['左','右']) {
    const x=side==='左'?1:-1;
    for(const part of ['腕','ひじ','手首']) rig.push({name:side+part,parentIndex:part==='腕'?-1:rig.length-1,
      bindTranslation:part==='腕'?[x,10,0]:[x,bindY,0]});
  }
  clip.boneTracks['左腕']=[arm(0,0),arm(12,0),arm(20,65),arm(30,-20)];
  clip.boneTracks['左足ＩＫ']=[makeBoneKeyframe('左足ＩＫ',0),makeBoneKeyframe('左足ＩＫ',30)];
  clip.morphTracks['あ']=[0,30].map(frame=>({morphName:'あ',frame,weight:frame/30}));
  clip.ikTracks['左足ＩＫ']=[{ikName:'左足ＩＫ',frame:10,enabled:false}];
  clip.visibility=[{frame:20,visible:false}];
  const project=newProjectWith('起势',clip),block=project.tracks[0].placements[0];
  const st={project,clip,model:{},activeClipId:project.library[0].id,rig};
  if(trim) Object.assign(block,{start:102,in:2,out:29});
  const session=new DraftSession();
  const engine={getSkeleton:()=>rig,getRealBoneNames:()=>rig.map(b=>b.name),getBoneMap:()=>null,
    sampleFrame:()=>assert.fail('试改不应触发引擎采样')};
  const target=()=>resolveMotion(st,trim?{kind:'placement',id:block.id}:{kind:'clip',id:st.activeClipId}).receipt;
  const preview=(args:Record<string,unknown>={})=>previewPose('set_initial_pose',{target:target(),preset:'stand',...args},st,session,engine,'initial');
  return {clip,rig,st,session,engine,preview,target};
}

test('准备段内平滑换姿，保留关键动作、总时长与非目标轨；确认另存前不写库',()=>{
  const {clip,st,session,preview}=fixture();
  const snapshot=structuredClone(clip);
  const result=preview();
  const draft=session.pending!,out=draft.edited;
  assert.equal(result.saved,false);assert.equal(st.project.library.length,1);
  assert.deepEqual(clip,snapshot);assert.equal(out.frameCount,30);
  assert.deepEqual(result.steps[0],{op:'set_initial_pose',start:0,end:12,delta:0,preserveFrom:12,transitionFrames:12,preset:'stand'});
  const distance=(f:number)=>quatAngleDeg(at(out,f),at(clip,12));
  assert.ok(distance(0)>75&&distance(0)<80);
  for(let f=1;f<=12;f++) assert.ok(distance(f)<distance(f-1));
  assert.ok(distance(0)-distance(1)<distance(5)-distance(6));
  assert.deepEqual(out.boneTracks['左腕'].filter(k=>k.frame>=12),clip.boneTracks['左腕'].slice(1));
  assert.deepEqual(out.boneTracks['左足ＩＫ'],clip.boneTracks['左足ＩＫ']);
  assert.deepEqual(out.morphTracks,clip.morphTracks);assert.deepEqual(out.ikTracks,clip.ikTracks);
  const saved=applyMotion(st,draft,'精修');
  assert.equal(saved.project.library.length,2);assert.equal(saved.project.library[0].clip,clip);
  assert.deepEqual(saved.project.library[1].clip.boneTracks,out.boneTracks);
});

test('开头已运动，前插过渡且原始首帧、后续键和同步轨完整顺延，VMD 往返后仍对齐',()=>{
  const {clip,session,preview}=fixture();
  clip.boneTracks['左腕']=[arm(0,30),arm(5,60),arm(30,10)];
  const {steps,diff}=preview({transitionFrames:12});
  assert.equal(steps[0].preserveFrom,0);assert.equal(steps[0].delta,12);
  assert.equal(diff.after-diff.before,12);
  const out=session.pending!.edited;
  const shifted=<T extends {frame:number}>(keys:T[])=>keys.map(k=>({...k,frame:k.frame+12}));
  assert.deepEqual(out.boneTracks['左腕'].slice(12),shifted(clip.boneTracks['左腕']));
  assert.deepEqual(out.boneTracks['左足ＩＫ'],shifted(clip.boneTracks['左足ＩＫ']));
  assert.deepEqual(out.morphTracks['あ'],shifted(clip.morphTracks['あ']));
  assert.deepEqual(out.ikTracks['左足ＩＫ'],shifted(clip.ikTracks['左足ＩＫ']));
  assert.deepEqual(out.visibility,shifted(clip.visibility));
  const loaded=parseVmd(writeVmd(out)).clip;
  for(let f=0;f<=30;f++) assert.ok(quatAngleDeg(at(loaded,f+12),at(clip,f))<.05);
});

test('五个预设按绑定骨架求解：站立垂臂、A 字、T 字、左手举起、叉腰收腕',()=>{
  for(const bindY of [0,-1]) for(const preset of ['stand','apose','tpose','raise_hand','akimbo']) {
    const {preview,session,rig}=fixture(false,bindY);
    preview({preset});
    const pose=rigPose(rig,session.pending!.edited,0);
    const elbow=pose('左ひじ').p,wrist=pose('左手首').p,right=pose('右手首').p;
    if(preset==='stand') assert.ok(wrist.y<8.2&&right.y<8.2);
    if(preset==='apose') assert.ok(Math.abs(wrist.x-1-(10-wrist.y))<1e-6);
    if(preset==='tpose') assert.ok(Math.abs(wrist.y-10)<1e-6&&wrist.x>2.9);
    if(preset==='raise_hand') assert.ok(wrist.y>11&&right.y<8.2);
    if(preset==='akimbo') assert.ok(wrist.x<elbow.x&&wrist.y<elbow.y);
  }
});

test('编排块使用绝对保护帧，稀疏曲线的保护区和裁切前采样不变',()=>{
  const {clip,preview,session}=fixture(true);
  clip.boneTracks['左腕']=[arm(0,-15),arm(20,55),arm(30,-20)];
  clip.boneTracks['左腕'][1].interpolation.rotation=[{x:90,y:5},{x:120,y:45}];
  const {steps}=preview({preserveFrom:110,transitionFrames:8});
  assert.equal(steps[0].start,102);assert.equal(steps[0].end,110);assert.equal(steps[0].delta,0);
  const out=session.pending!.edited;
  for(let f=0;f<=30;f++) if(f<2||f>=10) assert.ok(quatAngleDeg(at(clip,f),at(out,f))<.001);
});

test('编排块插帧后按候选帧号对照、追加和撤销，不能先撤掉时间映射',async()=>{
  const {clip,preview,session,engine,st,rig,target}=fixture(true);
  const {pendingVersion}=preview({preserveFrom:102,transitionFrames:12});
  const draft=session.pending!,out=draft.edited;
  assert.equal(draft.receipt.draft.to,141);
  for(let f=0;f<=30;f++) {
    const g=f<2?f:f+12;
    assert.ok(quatAngleDeg(at(clip,f),at(out,g))<.001);
    assert.ok(Math.abs(sampleMorphTrack(clip.morphTracks['あ'],f)!-sampleMorphTrack(out.morphTracks['あ'],g)!)<1e-6);
  }
  const calls:number[]=[];
  const sampler={...engine,sampleFrame:(c:Clip,f:number)=>{
    calls.push(f);const read=rigPose(rig,c,f);
    const positions=new Float32Array(rig.flatMap(b=>{
      const {x,y,z}=read(b.name).p;
      return [x,y,z];
    }));
    return {evaluatedFrame:f,positions,image:null,points:[]};
  }};
  await inspectPose('compare_motion',{target:target(),pendingVersion,frames:[103,114,140]},st,session,sampler,()=>{});
  assert.deepEqual(calls,[2,3,2,14,28,40]);
  await assert.rejects(inspectPose('analyze_pose',{target:target(),pendingVersion,frames:[141]},st,session,sampler,()=>{}),/越界/);
  const next=previewPose('adjust_joint_pose',{target:target(),pendingVersion,bone:'左腕',axis:'x',degrees:10,start:130,end:140,fade:2},st,session,engine,'next');
  assert.ok(quatAngleDeg(at(out,35),at(session.pending!.edited,35))>9);
  const undo=(index:number)=>session.run(st,'initial',next.pendingVersion,'remove',()=>assert.fail(),index);
  assert.throws(()=>undo(0),/时间映射/);undo(1);
  assert.deepEqual(session.pending!.edited,out);
});

test('校验预设、过渡和保护帧，拒绝缺骨、重复初始姿势及过期版本',()=>{
  const {preview,session,rig}=fixture();
  for(const args of [{preset:'unknown'},{transitionFrames:2},{transitionFrames:61},{transitionFrames:3.5},
    {preserveFrom:31},{preserveFrom:-1},{start:1},{end:20},{side:'左'},{pendingVersion:'stale'}]) {
    assert.throws(()=>preview(args));assert.equal(session.pending,undefined);
  }
  const last=rig.pop()!;assert.throws(()=>preview(),/骨骼/);rig.push(last);
  const {pendingVersion,steps}=preview({preserveFrom:1});
  assert.ok(steps[0].delta>0);
  const draft=session.pending;assert.throws(()=>preview({pendingVersion}),/已有初始姿势/);
  assert.equal(session.pending,draft);
});
