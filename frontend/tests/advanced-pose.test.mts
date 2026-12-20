import test from 'node:test';
import assert from 'node:assert/strict';
import { advancedPose, type ConstraintEngine } from '../src/ai/advanced-pose.ts';
import { previewPose } from '../src/ai/pose-tools.ts';
import { checkMotionTool, motionCapabilities } from '../src/ai/motion-capabilities.ts';
import { makeBoneKeyframe, sampleBoneTrack } from '../src/doc/clip-ops.ts';
import { applyMotion, DraftSession } from '../src/doc/motion-draft.ts';
import { resolveMotion } from '../src/doc/motion-target.ts';
import { rigPose, type RigBone } from '../src/doc/hand-refine.ts';
import { emptyClip, type Clip } from '../src/doc/types.ts';
import { newProjectWith } from '../src/doc/project.ts';
import { parseVmd, writeVmd } from '../src/io/vmd.ts';

const rot=(angle:number)=>({x:0,y:0,z:Math.sin(angle/2),w:Math.cos(angle/2)});
const key=(name:string,f:number,angle=0,x=0)=>makeBoneKeyframe(name,f,{rotation:rot(angle),translation:{x,y:0,z:0}});
const near=(a:number,b:number)=>assert.ok(Math.abs(a-b)<1e-5,`${a} != ${b}`);
function fixture() {
  const rig:RigBone[]=[];
  const add=(name:string,parentIndex:number,x:number,y:number,z=0)=>rig.push({name,parentIndex,bindTranslation:[x,y,z]})-1;
  const center=add('センター',-1,0,0);
  const body=add('上半身',center,0,1);
  add('頭',body,0,1);
  const clip=emptyClip();clip.frameCount=20;
  for(const side of ['左','右']) {
    const h=side==='左'?1:-1;
    const arm=add(side+'腕',body,h*.9,0);
    const elbow=add(side+'ひじ',arm,0,1);
    const wrist=add(side+'手首',elbow,-h*.7,0,.7);
    add(side+'中指１',wrist,-h*.1,0);
    const hip=add(side+'足',center,h*.4,0);
    add(side+'ひざ',hip,0,-1,.2);
    // 支撑测试的引擎替身：求值后的足首跟随足 IK 的世界位置。
    const ik=add(side+'足ＩＫ',-1,h*.4,-2);
    add(side+'足首',ik,0,0);
    clip.boneTracks[side+'足ＩＫ']=[key(side+'足ＩＫ',0),key(side+'足ＩＫ',20,0,h*.2)];
  }
  clip.boneTracks['センター']=[key('センター',0)];
  clip.boneTracks['頭']=[key('頭',0),key('頭',20,.5,.12)];
  clip.boneTracks['左腕']=[key('左腕',0),key('左腕',20)];
  clip.morphTracks['あ']=[{frame:5,morphName:'あ',weight:1}];
  const project=newProjectWith('test',clip),block=project.tracks[0].placements[0];
  Object.assign(block,{start:102,in:2,out:18});
  const st={project,clip,model:{},activeClipId:project.library[0].id,rig};
  const target=resolveMotion(st,{kind:'placement',id:block.id}).receipt;
  const session=new DraftSession();
  const engine:ConstraintEngine={getEngine:()=>({getIKEnabled:()=>true}),getSkeleton:()=>rig,getRealBoneNames:()=>rig.map(b=>b.name),getBoneMap:()=>null,
    sampleFrame:(c:Clip,f:number)=>{
      const read=rigPose(rig,c,f);
      return {evaluatedFrame:f,positions:Float32Array.from(rig.flatMap(b=>{
        const {x,y,z}=read(b.name).p;return [x,y,z];
      }))};
    }};
  const run=(name:string,args:Record<string,unknown>,check=()=>{})=>advancedPose(name,{target,...args},st,session,engine,'trial',check);
  return {rig,clip,st,target,session,engine,run};
}
const range={start:103,end:113,fade:2};
const follow={...range,side:'左',reference:103,referenceBone:'頭'};
const feet={...range,side:'左',ground:-2,confirmed:true};

test('local rotation spike, candidate re-scan, undo and isolated save with placement offset',async()=>{
  const {clip,st,session,run}=fixture();
  clip.boneTracks['右ひじ']=[0,7,8,9,20].map(f=>key('右ひじ',f,f===8?1:0,.2));
  const scan={from:103,to:115,bone:'右ひじ'};
  const read=await run('find_motion_artifacts',scan);
  assert.deepEqual(read.candidates.map(e=>e.frame),[108]);
  assert.equal(session.pending,undefined);
  const first=await run('repair_motion_artifacts',{start:107,end:109,bone:scan.bone,mode:'spike'});
  assert.deepEqual(first.diff.bones,['右ひじ']);assert.equal(first.saved,false);
  const newRead=await run('find_motion_artifacts',{...scan,pendingVersion:first.pendingVersion});
  assert.deepEqual(newRead.candidates,[]);
  near(sampleBoneTrack(session.pending!.edited.boneTracks[scan.bone],8)!.translation.x,.2);
  const second=await run('follow_body_point',{...follow,pendingVersion:first.pendingVersion});
  assert.equal(second.steps.length,2);
  session.run(st,'trial',second.pendingVersion,'remove',()=>assert.fail(),1);
  assert.deepEqual(session.pending!.receipt.diff.bones,['右ひじ']);
  const saved=applyMotion(st,session.pending!,'精修');
  assert.equal(saved.project.library.length,2);assert.equal(st.project.library.length,1);
  assert.equal(saved.project.library[0].clip,clip);
  assert.equal(saved.project.tracks[0].placements[0].clipId,st.activeClipId);
  assert.equal(JSON.stringify(saved.project.library[1].clip.provenance).includes('patch'),false);
});

test('smooth preserves end poses, attenuates oscillation and rejects non-upper controls',async()=>{
  const {run,session,clip}=fixture();
  clip.boneTracks['左腕']=[0,4,5,6,20].map(f=>key('左腕',f,f===5?.8:0));
  await assert.rejects(run('repair_motion_artifacts',{...range,mode:'smooth',bone:'センター'}));
  const read=await run('find_motion_artifacts',{from:103,to:113,bone:'頭',threshold:1});
  assert.deepEqual(read.candidates,[]);
  await run('repair_motion_artifacts',{start:104,end:106,mode:'smooth',bone:'左腕'});
  const q=(f:number)=>sampleBoneTrack(session.pending!.edited.boneTracks['左腕'],f)!.rotation.z;
  near(q(4),0);near(q(5),rot(.4).z);near(q(6),0);
});

test('follow rotating head with compensated wrist, bounded residual, VMD round-trip and no other tracks',async()=>{
  const {run,session,clip,rig}=fixture();
  const result=await run('follow_body_point',follow);
  assert.equal(result.report.verifiedFrames,11);assert.ok(result.report.worstFraction<=.005);
  assert.deepEqual(result.report.fullStrength,[105,111]);
  const edited=session.pending!.edited,output=parseVmd(writeVmd(edited)).clip;
  assert.equal(edited.morphTracks,clip.morphTracks);assert.equal(edited.ikTracks,clip.ikTracks);
  assert.deepEqual(result.diff.bones.filter(n=>!/^左(腕|ひじ|手首)$/.test(n)),[]);
  const base=rigPose(rig,clip,3),dx=base('左手首').p.x-base('頭').p.x;
  for(const f of [5,8,11]) {
    const read=rigPose(rig,output,f),head=read('頭').p,wrist=read('左手首');
    near(wrist.p.x,head.x+dx*Math.cos((f-3)*.025));
    near(wrist.p.y,head.y+dx*Math.sin((f-3)*.025));
    near(wrist.q.w,1);
  }
  for(const f of [0,1,2,3,13,14,20]) {
    const p=rigPose(rig,output,f)('左手首').p,original=rigPose(rig,clip,f)('左手首').p;
    near(p.x,original.x);near(p.y,original.y);near(p.z,original.z);
  }
});

test('contact needs confirmation and checks both palms; rejects overlapping constraints without losing candidate',async()=>{
  const {run,session,rig,st,target,engine}=fixture();
  await assert.rejects(run('contact_hands',range),/确认/);
  const result=await run('contact_hands',{...range,confirmed:true,gap:.1});
  const before=session.pending,read=rigPose(rig,before!.edited,8);
  const x=(side:string)=>(read(side+'手首').p.x+read(side+'中指１').p.x)/2;
  near(x('左')-x('右'),.1);
  await assert.rejects(run('follow_body_point',{...follow,pendingVersion:result.pendingVersion}),/约束/);
  assert.throws(()=>previewPose('orient_palm',{target,...range,side:'左',axis:'x',degrees:5,pendingVersion:result.pendingVersion},st,session,engine,'x'),/约束/);
  assert.equal(session.pending,before);
});

test('cancelled, unreachable, stale and mis-evaluated solves never publish a draft',async()=>{
  const {run,session,engine,clip}=fixture();
  let checks=0;
  await assert.rejects(run('follow_body_point',follow,()=>{if(++checks>4) throw Error('取消');}),/取消/);
  await assert.rejects(run('follow_body_point',{...follow,y:.5,z:.5}),/臂长/);
  await assert.rejects(run('follow_body_point',{...follow,pendingVersion:'bad'}),/版本/);
  await assert.rejects(run('follow_body_point',{...follow,reference:102}),/reference/);
  const sample=engine.sampleFrame;
  engine.sampleFrame=(_c,f)=>sample(clip,f);
  await assert.rejects(run('follow_body_point',{...follow,x:.08}),/复测/);
  assert.equal(session.pending,undefined);
});

test('transfer matches a limited intro, stretches rotations only, keeps out-of-window keys and rejects stale sources',async()=>{
  const {st,run,session,clip}=fixture();
  const donor=emptyClip(); donor.frameCount=12;
  donor.boneTracks['左腕']=[0,2,3,10,12].map(f=>key('左腕',f,f===3?0:1,5));
  donor.boneTracks['左中指１']=[key('左中指１',4,.5)];
  st.project.library.push({id:'donor',name:'source',clip:donor});
  st.project.tracks[0].placements.push({id:'other',clipId:'donor',start:202,in:2,out:11});
  const source=resolveMotion(st,{kind:'placement',id:'other'}).receipt;
  const args={...range,source,sourceStart:202,sourceEnd:210,side:'左',matchFrames:5};
  await assert.rejects(run('transfer_body_part',{...args,sourceEnd:211}),/越界/);
  await assert.rejects(run('transfer_body_part',{...args,source:{...source,version:'old'}}),/过期/);
  await assert.rejects(run('transfer_body_part',{...args,side:'双'}),/右臂/);
  const result=await run('transfer_body_part',args);
  assert.equal(result.report.matchedStart,203);assert.deepEqual(result.diff.bones,['左腕']);
  const track=session.pending!.edited.boneTracks['左腕'];
  near(sampleBoneTrack(track,8)!.translation.x,0);near(sampleBoneTrack(track,8)!.rotation.z,rot(.5).z);
  for(let f=0;f<=20;f++) if(f<=3||f>=13) near(sampleBoneTrack(track,f)!.rotation.z,sampleBoneTrack(clip.boneTracks['左腕'],f)!.rotation.z);
  const hand=await run('transfer_body_part',{...args,part:'hand',sourceEnd:202,pendingVersion:result.pendingVersion});
  assert.deepEqual(hand.diff.bones.sort(),['左中指１','左腕'].sort());
  near(sampleBoneTrack(session.pending!.edited.boneTracks['左中指１'],8)!.rotation.z,rot(.5).z);
  st.project.library[1].clip=structuredClone(donor);
  assert.throws(()=>applyMotion(st,session.pending!),/过期/);
});

test('support scan, lock both feet and measure residual; center is opt-in',async()=>{
  const {run,session,clip}=fixture();
  const scan=await run('find_support_intervals',{from:103,to:113,side:'左',ground:-2});
  assert.equal(scan.intervals.length,1);assert.equal(scan.intervals[0].from,103);assert.equal(scan.intervals[0].to,113);
  const result=await run('stabilize_contact',{...feet,side:'双'});
  assert.deepEqual(result.diff.bones.sort(),['左足ＩＫ','右足ＩＫ'].sort());
  for(const m of result.report.measurements) {assert.ok(m.before>.05);near(m.residual,0);}
  assert.equal(session.pending!.edited.ikTracks,clip.ikTracks);
  const read=await run('find_support_intervals',{from:105,to:111,side:'左',ground:-2,pendingVersion:result.pendingVersion});
  near(read.intervals[0].maxDrift,0);
});

test('unconfirmed, airborne, IK-off and ineffective locks fail; pelvis mode adjusts only center and requested foot',async()=>{
  const {run,session,clip,engine}=fixture();
  await assert.rejects(run('stabilize_contact',{...feet,confirmed:false}),/确认/);
  await assert.rejects(run('stabilize_contact',{...feet,ground:0}),/支撑/);
  clip.ikTracks['左足ＩＫ']=[{frame:6,enabled:false}];
  await assert.rejects(run('stabilize_contact',feet),/关闭/);
  delete clip.ikTracks['左足ＩＫ'];
  const sample=engine.sampleFrame;
  engine.sampleFrame=(_clip,f)=>sample(clip,f);
  await assert.rejects(run('stabilize_contact',feet),/超差|改善/);
  assert.equal(session.pending,undefined);
  engine.sampleFrame=sample;
  const result=await run('stabilize_contact',{...feet,pelvis:true});
  assert.deepEqual(result.diff.bones.sort(),['センター','左足ＩＫ'].sort());
  assert.ok(sampleBoneTrack(session.pending!.edited.boneTracks['センター'],8)!.translation.x<0);
});

test('support reports distinguish missing IK controls, disabled motion and engine switches',async()=>{
  const {run,engine,clip,session}=fixture();
  const scan=async()=>(await run('find_support_intervals',{from:103,to:113,side:'左',ground:-2})).intervals[0];
  assert.equal((await scan()).ikEnabled,true);
  let enabled=false;
  engine.getEngine=()=>({getIKEnabled:()=>enabled});
  const off=await scan();
  assert.equal(off.engineIKEnabled,false);
  assert.equal(off.ikEnabled,false);
  await assert.rejects(run('stabilize_contact',feet),/引擎 IK 已关闭/);
  enabled=true;
  let checks=0;
  await assert.rejects(run('stabilize_contact',feet,()=>{if(++checks===3) enabled=false;}),/状态已变更/);
  enabled=true;
  clip.ikTracks['左足ＩＫ']=[{frame:7,enabled:false}];
  const disabled=await scan();
  assert.equal(disabled.motionIKEnabled,false);
  assert.equal(disabled.ikEnabled,false);
  delete clip.ikTracks['左足ＩＫ'];
  delete clip.boneTracks['左足ＩＫ'];
  const missing=await scan();
  assert.equal(missing.hasIKControl,false);
  assert.equal(missing.ikEnabled,false);
  await assert.rejects(run('stabilize_contact',feet),/缺少足 IK/);
  assert.equal(session.pending,undefined);
});

test('contact solver and write flags gate new tools',()=>{
  for(const name of ['contact_hands','stabilize_contact','find_support_intervals']) {
    assert.throws(()=>checkMotionTool(name,{},false,motionCapabilities('contact_solver')));
  }
  for(const name of ['transfer_body_part','repair_motion_artifacts','follow_body_point','contact_hands','stabilize_contact']) {
    assert.throws(()=>checkMotionTool(name,{},true,motionCapabilities('motion_edit_preview')));
  }
});
