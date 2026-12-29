import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyClip} from '../src/doc/types.ts';
import {makeBoneKeyframe, sampleBoneTrack, sampleMorphTrack} from '../src/doc/clip-ops.ts';
import {newProjectWith,addClip,emptyTrack} from '../src/doc/project.ts';
import {resolveMotion,exportMotion,mixFrame,bakeComposition,targetClip,stateAt} from '../src/doc/motion-target.ts';
import {editMotion,parseFrames} from '../src/doc/motion-edit.ts';
import {DraftSession,prepareMotion,applyMotion} from '../src/doc/motion-draft.ts';
import {analyzePoints,videoTimeline,boneStatus,sampleAt,sheetFrames} from '../src/doc/motion-checks.ts';
import {parseVmd} from '../src/io/vmd.ts';
import {compositionEnd} from '../src/doc/motion-target.ts';
import {checkMorphs} from '../src/doc/motion-morphs.ts';

function fixture(last=180) {
  const clip=emptyClip(); clip.frameCount=last;
  clip.boneTracks['センター']=[0,last].map(frame=>makeBoneKeyframe('センター',frame,{translation:{x:frame,y:0,z:0}}));
  clip.boneTracks['右腕']=[0,30,44,60,76,90,last].map((f,i)=>{
    const a=[0,0,20,0,-20,0,0][i]*Math.PI/360;
    return makeBoneKeyframe('右腕',f,{rotation:{x:Math.sin(a),w:Math.cos(a),y:0,z:0}});
  });
  clip.ikTracks['右足ＩＫ']=[{frame:0,enabled:false,ikName:'右足ＩＫ'},{frame:60,enabled:true,ikName:'右足ＩＫ'}];
  clip.visibility=[{frame:0,visible:true}];
  clip.morphTracks['あ']=[{frame:0,morphName:'あ',weight:0},{frame:last,morphName:'あ',weight:1}];
  const project=newProjectWith('A',clip);
  return {project,clip,model:{},activeClipId:project.library[0].id};
}
const x=(c,f)=>sampleBoneTrack(c.boneTracks['センター'],f)!.translation.x;
const near=(a,b,eps=0.002)=>assert.ok(Math.abs(a-b)<eps,`${a} ≠ ${b}`);
const speed={op:'retime' as const,start:30,end:90,speed:2};
const smile={op:'morph' as const,morphs:['笑い'],weight:0.8};
test('T14 T22 T36 append on the edited timeline, retry, reject stale versions and commit once',()=>{
  const st=fixture(), s=new DraftSession();
  const first=s.preview(st,resolveMotion(st).receipt,[speed],'batch');
  assert.equal(first.steps[0].end,60);
  const scale={op:'scale_motion' as const,bones:['右腕'],factor:0.8,start:30,end:60};
  const second=s.preview(st,first.draft,[scale],'batch');
  assert.equal(s.preview(st,first.draft,[scale],'batch'),second);
  assert.equal(second.steps.length,2);
  assert.throws(()=>s.preview(st,first.draft,[smile],'batch'),/失效/);
  assert.throws(()=>s.preview({...st,model:{}},second.draft,[smile],'batch'),/模型/);
  assert.throws(()=>s.preview(st,second.draft,[{...scale,end:151}],'batch'),/越界/);
  assert.equal(s.pending?.receipt,second);
  const edited=s.read(st,second.draft).clip;
  assert.equal(edited.frameCount,150);
  for(const f of [37,53]) {
    const q=sampleBoneTrack(edited.boneTracks['右腕'],f)!.rotation;
    near(2*Math.atan2(q.x,q.w)*180/Math.PI,f===37?16:-16);
  }
  const third=s.preview(st,second.draft,[smile],'batch');
  assert.equal(third.steps.length,3);
  for (const action of ['apply','remove','discard']) {
    assert.throws(()=>s.run(st,'batch',second.draft.version,action,assert.fail,1),/候选版本/);
    assert.equal(s.pending?.receipt,third);
  }
  s.run(st,'batch',third.draft.version,'remove',assert.fail,2);
  assert.deepEqual(s.pending?.edited,edited);
  const version=s.pending!.receipt.draft.version;
  assert.notEqual(version,second.draft.version);
  assert.throws(()=>s.run(st,'batch',second.draft.version,'apply',assert.fail),/候选版本/);
  assert.throws(()=>s.run(st,'batch',third.draft.version,'apply',assert.fail),/候选版本/);
  let commits=0;
  s.run(st,'batch',version,'apply',project=>{
    commits++;
    assert.equal(project.library.length,2);
    assert.deepEqual(project.library[1].clip.provenance?.operations,[speed,scale]);
  });
  assert.equal(s.run(st,'batch',version,'apply',()=>commits++).replayed,true);
  assert.throws(()=>s.run(st,'batch',first.draft.version,'apply',assert.fail),/失效/);
  assert.equal(commits,1);
  assert.equal(st.clip.frameCount,180);
});
test('short morph fades reach the requested peak before returning to zero',()=>{
  const {clip}=fixture();
  for (const weight of [1,0.5]) {
    const result=editMotion(clip,{...smile,start:10,end:13,fade:2,weight});
    const keys=result.clip.morphTracks['笑い'].slice(9,15);
    assert.deepEqual(keys.map(k=>k.weight),[0,weight/2,weight,weight,weight/2,0]);
  }
});

test('T06 T12 generated morphs distinguish unloaded, empty, and partial model tables',()=>{
  const {clip}=fixture();
  clip.morphTracks['笑い']=[{frame:0,morphName:'笑い',weight:1}];
  const pending=checkMorphs(clip,null);
  assert.equal(pending.morphCheck,'pending');
  assert.equal(pending.clip,clip);
  const empty=checkMorphs(clip,[]);
  assert.equal(empty.morphCheck,'checked');
  assert.deepEqual(empty.kept,[]);
  const partial=checkMorphs(clip,['笑い']);
  assert.deepEqual(partial.kept,['笑い']);
  assert.deepEqual(partial.dropped,['あ']);
  assert.equal(partial.clip.boneTracks,clip.boneTracks);
  assert.equal(partial.clip.ikTracks,clip.ikTracks);
  assert.ok(clip.morphTracks['あ']);
});
test('T28 composition end is exclusive for both camera and placement, strict export rejects broken references',()=>{
  const {project}=fixture();
  assert.equal(compositionEnd(project),181);
  const cameraProject={...project,camera:[{frame:201}]};
  assert.equal(compositionEnd(cameraProject),202);
  assert.equal(bakeComposition(cameraProject).frameCount,201);
  const track=project.tracks[0];
  const missing={...project,tracks:[{...track,placements:[{...track.placements[0],clipId:'missing'}]}]};
  assert.equal(compositionEnd(missing,false),0);
  assert.throws(()=>bakeComposition(missing),/失效/);
});
test('T01 T05 T16 current A, slow B and export B only',()=>{
  const st=fixture(), b=fixture(120).clip;
  const {project,clipId}=addClip(st.project,'B',b);st.project=project;
  const target=resolveMotion(st,{kind:'clip',id:clipId}).receipt;
  const d=prepareMotion(st,target,[{op:'retime',speed:0.8}],'r');
  const applied=applyMotion(st,d);
  const bytes=exportMotion({...st,project:applied.project},applied.target,'all').buffer;
  const back=parseVmd(bytes).clip;
  assert.equal(back.frameCount,150);near(x(back,150),120);near(sampleMorphTrack(back.morphTracks['あ'],75),0.5);
  assert.equal(st.clip.frameCount,180);assert.equal(b.frameCount,120);assert.equal(d.edited.provenance?.sourceId,clipId);
  assert.throws(()=>resolveMotion(st,applied.target));
});
test('T02 stable out of order sampling and stale evaluation rejection',()=>{
  const r=resolveMotion(fixture());
  const series=[0,15,30,15,0].map(f=>sampleAt(r,f,(c,i)=>({evaluatedFrame:i,x:x(c,i)})).x);
  assert.equal(series[1],series[3]);assert.equal(series[0],series[4]);near(series[2],30);
  assert.throws(()=>sampleAt(r,15,()=>({evaluatedFrame:0})));
});
test('T03 T28 isolate shared placement and respect source offset', {skip:'旧断言要求替换编排块，待按另存且不改变编排的规则调整'}, ()=>{
  const st=fixture();const tr=st.project.tracks[0];const first=tr.placements[0];
  tr.placements.push({...first,id:'second',start:135,in:30,out:60});
  const r=resolveMotion(st,{kind:'placement',id:'second'});
  const cut=targetClip(r);assert.equal(cut.frameCount,29);near(x(cut,0),30);near(x(cut,29),59);
  assert.equal(cut.ikTracks['右足ＩＫ'][0].enabled,false);
  const session=new DraftSession();const p=session.preview(st,r.receipt,[smile],'a');
  assert.equal(session.read(st,p.draft).offset,105);
  session.run(st,'a',p.draft.version,'apply',project=>{
    const [a,b]=project.tracks[0].placements;
    assert.equal(a,first);assert.notEqual(b.clipId,a.clipId);
    const track=project.library[1].clip.morphTracks['笑い'];
    assert.deepEqual([29,30,59,60].map(f=>sampleMorphTrack(track,f)),[0,0.8,0.8,0]);
    assert.equal(st.clip.morphTracks['笑い'],undefined);
  });
  assert.throws(()=>session.read(st,p.draft));
});
test('T04 identity, alias, folded, conflict and missing bones',()=>{
  assert.equal(boneStatus('右腕',['右腕']).mapping,'identity');
  assert.equal(boneStatus('右腕',['RightArm'],{'右腕':'RightArm'}).mapping,'mapped');
  assert.equal(boneStatus('右腕',['左腕'],{'右腕':'左腕'}).mapping,'conflict');
  assert.equal(boneStatus('上半身3',['上半身2'],{'上半身3':'上半身2'}).mapping,'folded');
  assert.equal(boneStatus('右腕',['左腕']).mapping,'missing');
});
test('T06 smile and delay preserve bones, mouth and IK',()=>{
  const {clip}=fixture();const c=editMotion(clip,{...smile,start:20,end:40}).clip;
  const next=editMotion(c,{op:'shift',morphs:smile.morphs,start:15,end:45,frames:15}).clip;
  assert.equal(next.morphTracks['笑い'][50].weight,0.8);assert.equal(next.morphTracks['笑い'][25].weight,0);
  assert.deepEqual(next.boneTracks,clip.boneTracks);assert.equal(next.morphTracks['あ'],clip.morphTracks['あ']);assert.equal(next.ikTracks,clip.ikTracks);
});
test('T07 mirror one side twice with root and IK',()=>{
  const {clip}=fixture();clip.boneTracks['右足ＩＫ']=[makeBoneKeyframe('右足ＩＫ',0)];
  const op={op:'mirror' as const,bones:['右腕','センター','右足ＩＫ']};
  const c=editMotion(clip,op).clip;
  assert.equal(c.boneTracks['右腕'],undefined);assert.ok(c.ikTracks['左足ＩＫ']);near(x(c,90),-90);
  assert.deepEqual(editMotion(c,op).clip,clip);
});
test('T14 version, lock, cancellation, retry and no-op',()=>{
  const st=fixture();const s=new DraftSession();const t=resolveMotion(st).receipt;
  const p=s.preview(st,t,[smile],'1');assert.equal(s.preview(st,t,[smile],'1'),p);
  assert.throws(()=>s.preview(st,t,[speed],'1'));
  let commits=0;const commit=()=>commits++;
  assert.throws(()=>s.run({...st,model:{}},'1',p.draft.version,'apply',commit),/模型/);
  assert.throws(()=>s.run({...st,project:{...st.project}},'1',p.draft.version,'apply',commit),/工程/);
  s.run(st,'1',p.draft.version,'discard',commit);assert.equal(commits,0);
  const noop=s.preview(st,t,[{...speed,speed:1}],'2');
  s.run(st,'2',noop.draft.version,'apply',commit);assert.equal(commits,0);
  const current=s.preview(st,t,[smile],'3');
  s.run(st,'3',current.draft.version,'apply',commit);
  s.run(st,'3',current.draft.version,'apply',commit);assert.equal(commits,1);
  st.project.tracks[0].locked=true;assert.throws(()=>s.preview(st,t,[smile],'4'));
});
test('T15 timestamps and frame count',()=>{
  const a=videoTimeline(0,90,15);assert.equal(a.length,45);assert.equal(a.at(-1)!.frame,88);
  assert.ok(a.every((t,i)=>!i||t.timestamp>a[i-1].timestamp));assert.throws(()=>videoTimeline(0,301,15));
});
test('T17–19 speed vs duration, invalid spans and unchanged rounding',()=>{
  const {clip}=fixture();assert.deepEqual(parseFrames('30-90'),{start:30,end:90});assert.throws(()=>parseFrames('90-30'));
  const c=editMotion(clip,speed);assert.equal(c.end,60);assert.equal(c.clip.frameCount,150);near(x(c.clip,61),91);
  assert.equal(editMotion(clip,{...speed,speed:0.5}).end,150);
  assert.equal(editMotion(clip,{...speed,speed:0.8}).end,105);
  assert.equal(editMotion(clip,{...speed,speed:undefined,durationRatio:1.2}).end,102);
  for(const v of [{end:30},{end:181},{speed:0},{speed:NaN}]) assert.throws(()=>editMotion(clip,{...speed,...v}));
  assert.equal(editMotion(clip,{...speed,speed:1.001}).clip,clip);
});
test('T20 scene key holds length, original nonlinear samples outside change',()=>{
  const {clip}=fixture(200);clip.camera=[{frame:200}];
  clip.boneTracks['センター'][1].interpolation.translationX=[{x:15,y:96},{x:60,y:108}];
  const c=editMotion(clip,speed).clip;assert.equal(c.frameCount,200);assert.equal(c.camera,clip.camera);
  for(let i=0;i<=170;i++) near(x(c,i),x(clip,i<30?i:i<=60?30+2*(i-30):i+30));
});
test('T21 reject squeezed blink and IK toggles',()=>{
  const {clip}=fixture();clip.morphTracks.blink=[40,41,42].map(frame=>({frame,morphName:'blink',weight:frame===41?1:0}));
  assert.throws(()=>editMotion(clip,speed),/峰值/);delete clip.morphTracks.blink;
  clip.ikTracks.foot=[41,42].map(frame=>({frame,ikName:'foot',enabled:frame===42}));assert.throws(()=>editMotion(clip,speed),/开关/);
});
test('T22 relative swing after retime',()=>{
  const c=editMotion(fixture().clip,speed).clip;
  const next=editMotion(c,{op:'scale_motion',start:30,end:60,bones:['右腕'],factor:0.8}).clip;
  for(const [f,v] of [[37,16],[53,-16]]) near(Math.asin(next.boneTracks['右腕'][f].rotation.x)*360/Math.PI,v,0.02);
  assert.equal(c.boneTracks['センター'],next.boneTracks['センター']);assert.equal(c.ikTracks,next.ikTracks);
});
test('T23–26 hold, copy, repair, anchor, repeat and reverse',()=>{
  const {clip}=fixture();near(x(editMotion(clip,{op:'hold',start:60,frames:12}).clip,73),61);
  const copy=editMotion(clip,{op:'copy',bones:['右腕']}).clip;assert.equal(copy.boneTracks['右腕'],clip.boneTracks['右腕']);assert.ok(copy.boneTracks['左腕']);
  const fixed=editMotion(clip,{op:'repair',bones:['センター'],start:42,end:45}).clip;near(x(fixed,43),43);
  const c=editMotion(clip,{...speed,speed:0.8,anchor:150}).clip;near(x(c,105),90);near(x(c,150),150);
  assert.throws(()=>editMotion(clip,{...speed,speed:0.8,anchor:105}));
  near(x(editMotion(clip,{op:'repeat',start:30,end:39,frames:2}).clip,40),30);
  const rev={op:'reverse' as const,start:30,end:90};near(x(editMotion(editMotion(clip,rev).clip,rev).clip,43),43);
});
test('T27 T28 weighted channel mixing, gaps, IK and export',()=>{
  const st=fixture();const p=st.project.tracks[0].placements[0];p.weight=0.3;
  const val=()=>mixFrame(st.project,10).pose.get('センター')!.translation.x;
  near(val(),3); p.weight=1;near(val(),10);
  const face=emptyClip();face.frameCount=180;face.morphTracks['笑い']=[{frame:0,morphName:'笑い',weight:0.8}];
  const {project,clipId}=addClip(st.project,'face',face);
  project.tracks.unshift({...emptyTrack('2'),placements:[{...p,id:'face',clipId}]});st.project=project;
  near(val(),10);near(mixFrame(project,10).weights.get('笑い'),0.8);
  project.tracks[0].placements[0].start=190;
  const c=bakeComposition(project);assert.equal(c.frameCount,370);near(x(c,185),0);
  const parsed=parseVmd(exportMotion(st,{kind:'composition'},'all').buffer).clip;
  for(let i=0;i<=370;i++) {
    near(x(parsed,i),x(c,i));near(sampleMorphTrack(parsed.morphTracks['笑い'],i),sampleMorphTrack(c.morphTracks['笑い'],i));
    assert.equal(stateAt(parsed.ikTracks['右足ＩＫ'],i)?.enabled,i>=60);
  }
});
test('T11 T32 T33 no stationary peaks, two excursions, overlapping pages',()=>{
  const points=[0,1,2,1,0,1,2,1,0].map(y=>({x:0,y,z:0}));
  assert.deepEqual(analyzePoints(points,10,1).peaks,[12,16]);
  const still=analyzePoints(points.map(()=>points[0]),10,1,0);assert.deepEqual(still.peaks,[]);assert.equal(still.contacts.length,1);
  assert.deepEqual(sheetFrames(0,100,4,2),{frames:[0,2,4,6],nextFrom:6});
});
test('T35 T36 scoped retime and dependent removal',()=>{
  const st=fixture();const arm={...speed,end:60,anchor:90,bones:['右腕']};const c=editMotion(st.clip,arm).clip;
  assert.equal(c.morphTracks['あ'],st.clip.morphTracks['あ']);assert.equal(c.ikTracks,st.clip.ikTracks);assert.equal(c.boneTracks['センター'],st.clip.boneTracks['センター']);
  assert.throws(()=>editMotion(st.clip,{...arm,anchor:undefined}));
  const s=new DraftSession();s.preview(st,resolveMotion(st).receipt,[speed,{op:'scale_motion',start:30,end:60,factor:0.8,bones:['右腕']},smile],'batch');
  s.run(st,'batch',s.pending!.receipt.draft.version,'remove',assert.fail,2);
  assert.equal(s.pending?.edited.morphTracks['笑い'],undefined);
  assert.throws(()=>s.run(st,'batch',s.pending!.receipt.draft.version,'remove',assert.fail,0),/依赖/);
});
