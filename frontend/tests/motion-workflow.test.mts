import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyClip, type Clip } from '../src/doc/types.ts';
import { makeBoneKeyframe, sampleBoneTrack } from '../src/doc/clip-ops.ts';
import { addClip, newProjectWith } from '../src/doc/project.ts';
import { comparisonFrames, editMotion, type Edit } from '../src/doc/motion-edit.ts';
import { DraftSession } from '../src/doc/motion-draft.ts';
import { exportMotion, resolveMotion } from '../src/doc/motion-target.ts';
import { parseVmd } from '../src/io/vmd.ts';
import { encodeProject, decodeProject } from '../src/io/serialize.ts';
import { legacyCapture, videoSourceOf } from '../src/doc/motion-source.ts';

const root = 'センター';
const foot = '右足ＩＫ';
const arm = '右腕';
function capture(offset=0) {
  const clip=emptyClip();
  clip.frameCount=180;
  for(const n of [root,foot,arm,'右人指１']) {
    clip.boneTracks[n]=[0,180].map(frame=>makeBoneKeyframe(n,frame,{translation:{x:offset+frame,y:0,z:0}}));
  }
  clip.ikTracks[foot]=[{ikName:foot,frame:0,enabled:true}];
  clip.morphTracks['あ']=[{frame:0,morphName:'あ',weight:0.3}];
  return clip;
}
const key=(clip:Clip,name:string,f:number)=>sampleBoneTrack(clip.boneTracks[name],f)!;
function position(clip:Clip,name:string,f:number,expected:number) {
  const actual=key(clip,name,f).translation.x;
  assert.ok(Math.abs(actual-expected)<0.002,`${name} at ${f}: ${actual} vs ${expected}`);
}

test('T25 T34 compare anchored and chained edits in the original frame domain',()=>{
  const anchored:Edit={op:'retime',start:30,end:90,speed:0.8,anchor:150};
  assert.deepEqual(comparisonFrames([anchored],0,181,0),{
    frames:[30,50,70,90],editedFrames:[30,55,80,105],
  });
  const batch:Edit[]=[{op:'retime',start:135,end:195,speed:2},
    {op:'scale_motion',bones:[arm],factor:0.8,start:135,end:165}];
  for (const i of [0,1]) assert.deepEqual(comparisonFrames(batch,135,226,i),{
    frames:[135,155,175,195],editedFrames:[135,145,155,165],
  });
  assert.deepEqual(comparisonFrames([{op:'hold',start:60,frames:12}],0,181,0),{
    frames:[60,60,60,60],editedFrames:[60,64,68,72],
  });
  assert.deepEqual(comparisonFrames([{op:'reverse',start:30,end:90}],0,181,0).frames,[90,70,50,30]);
  assert.deepEqual(comparisonFrames([{op:'shift',bones:[arm],frames:15,start:30,end:90}],0,181,0).editedFrames,[45,65,85,105]);
});

test('T26 beat, seam, coordinated root and foot displacement, finger overlay',()=>{
  const clip=capture();
  const beat=editMotion(clip,{op:'retime',start:30,end:90,beat:75,anchor:150,ease:true}).clip;
  for(const name of [root,foot]) {
    position(beat,name,75,90);
    position(beat,name,150,150);
  }
  const moved=editMotion(clip,{op:'path',bones:[root,foot],start:30,end:90,vector:{x:12,y:0,z:0}}).clip;
  for (const name of [root,foot]) {
    position(moved,name,60,66);
    position(moved,name,91,91);
  }
  const overlay=editMotion(moved,{op:'overlay',bones:['右人指１'],start:30,end:90,vector:{x:0,y:0,z:60}}).clip;
  assert.equal(overlay.boneTracks[arm],clip.boneTracks[arm]);
  assert.ok(Math.abs(key(overlay,'右人指１',60).rotation.z-0.5)<1e-5);
  const loop=editMotion(overlay,{op:'seam',bones:[root,foot],start:150,end:180,sourceStart:30}).clip;
  position(loop,root,180,30);
  position(loop,foot,180,30);
  assert.equal(loop.ikTracks,clip.ikTracks);
});

test('P3-02/03 imported motion, isolated replacement, discard, apply and VMD roundtrip',()=>{
  const clip=capture();
  const original=newProjectWith('capture',clip);
  const activeClipId=original.library[0].id;
  const {project,clipId}=addClip(original,'replacement',capture(50));
  const state={project,clip,activeClipId};
  const source=resolveMotion(state).receipt;
  const session=new DraftSession();
  const edits:Edit[]=[{op:'replace',bones:[arm],sourceId:clipId,sourceStart:10,start:40,end:70,fade:3},
    {op:'smooth',bones:[arm],start:41,end:69,factor:0.5}];
  const first=session.preview(state,source,edits,'discard');
  assert.deepEqual(first.diff.bones,[arm]);
  session.run(state,'discard',first.draft.version,'discard',assert.fail);
  assert.equal(session.pending,undefined);
  const second=session.preview(state,source,edits,'apply');
  let saved=project;
  const result=session.run(state,'apply',second.draft.version,'apply',p=>{saved=p;});
  assert.equal(project.library.length,2);
  assert.equal(saved.library.length,3);
  assert.equal(saved.library[0].clip,clip);
  assert.ok('target' in result && result.target);
  const output=parseVmd(exportMotion({...state,project:saved},result.target,'all').buffer).clip;
  position(output,arm,55,75);
  for(let f=0;f<=180;f++) {
    if(f<40 || f>70) position(output,arm,f,f);
    position(output,foot,f,f);
    position(output,root,f,f);
  }
  assert.ok(output.ikTracks[foot][0].enabled);
  assert.ok(Math.abs(output.morphTracks['あ'][0].weight-0.3)<1e-5);
});

test('P3-03 legacy capture backfill requires a unique name and identical unowned contents',()=>{
  const clip=capture();
  const entry=newProjectWith('capture',clip).library[0];
  assert.equal(legacyCapture([entry],entry.name,capture()),entry);
  assert.equal(legacyCapture([entry],entry.name,capture(5)),undefined);
  assert.equal(legacyCapture([entry,entry],entry.name,clip),undefined);
  for (const other of [{...entry,assetId:'stored'}, {...entry,sourceVideoId:'old'},
    {...entry,clip:{...clip,videoSource:{kind:'generated' as const,id:'ai'}}}]) {
    assert.equal(legacyCapture([other],entry.name,other.clip),undefined);
  }
});

for(const kind of ['capture','generated'] as const) {
  test(`T16 P3-03 ${kind} provenance survives editing and reload without linking deletion`,()=>{
    const clip=capture();
    const project=newProjectWith('video',clip);
    const original=project.library[0];
    if(kind==='capture') original.sourceVideoId='uploaded';
    else clip.videoSource={kind,id:'session-video',parentId:'first-video'};
    const state={project,clip,activeClipId:original.id};
    const session=new DraftSession();
    const ops:Edit[]=[{op:'retime',speed:2,start:30,end:90},{op:'morph',morphs:['笑い'],weight:0.8}];
    const preview=session.preview(state,resolveMotion(state).receipt,ops,'version-1');
    let saved=project;
    session.run(state,preview.requestId,preview.draft.version,'apply',p=>{saved=p;});
    const loaded=decodeProject(JSON.parse(JSON.stringify(encodeProject(saved))));
    const [source,edited]=loaded.library;
    assert.equal(source.sourceVideoId,kind==='capture'?'uploaded':undefined);
    assert.equal(edited.sourceVideoId,undefined);
    assert.deepEqual(edited.clip.videoSource,videoSourceOf(original));
    assert.equal(edited.clip.provenance?.sourceId,original.id);
    assert.deepEqual(edited.clip.provenance?.operations,ops);
    assert.equal(source.clip.frameCount,180);
    assert.equal(edited.clip.frameCount,150);
    const reloaded={project:loaded,activeClipId:source.id,clip:source.clip};
    assert.throws(()=>new DraftSession().preview(reloaded,resolveMotion(reloaded).receipt,ops,'version-1'),/已应用/);
    const output=parseVmd(exportMotion(reloaded,{kind:'clip',id:edited.id},'all').buffer).clip;
    assert.equal(output.frameCount,150);
    position(output,foot,61,91);
  });
}
