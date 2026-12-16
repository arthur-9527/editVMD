import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyClip} from '../src/doc/types.ts';
import {makeBoneKeyframe,sampleBoneTrack} from '../src/doc/clip-ops.ts';
import {newProjectWith} from '../src/doc/project.ts';
import {resolveMotion} from '../src/doc/motion-target.ts';
import {DraftSession,applyMotion} from '../src/doc/motion-draft.ts';
import {rigPose,type RigBone} from '../src/doc/hand-refine.ts';
import {editMotion} from '../src/doc/motion-edit.ts';
import {writeVmd,parseVmd} from '../src/io/vmd.ts';

function fixture() {
  const rig:RigBone[]=[];
  const clip=emptyClip();clip.frameCount=60;
  for(const s of ['左','右']) {
    const h=s==='左'?1:-1;
    const append=(name:string,parentIndex:number,bindTranslation:RigBone['bindTranslation'])=>rig.push({name:s+name,parentIndex,bindTranslation})-1;
    const arm=append('腕',-1,[h,10,0]);
    const elbow=append('ひじ',arm,[2*h,-1,0]);
    const wrist=append('手首',elbow,[h,1,-1]);
    for(const [i,f] of [...'親人中薬小'].entries()) {
      let parent=wrist;
      for(const [j,k] of [...(i?'１２３':'０１２')].entries()) parent=append(f+'指'+k,parent,j?[.3*h,0,0]:[h,0,(i-2)*.2]);
    }
    clip.boneTracks[s+'腕']=[0,30,60].map(frame=>makeBoneKeyframe(s+'腕',frame,{rotation:{x:Math.sin(frame/300),y:0,z:0,w:Math.cos(frame/300)}}));
  }
  clip.morphTracks['あ']=[{frame:30,morphName:'あ',weight:.8}];
  const project=newProjectWith('动捕',clip);
  return {clip,rig,project,activeClipId:project.library[0].id,model:{}};
}
const hand={op:'thumbs_up',start:10,end:50,fade:10,side:'双'} as const;
const lift={...hand,op:'lift_wrist',height:.25} as const;

test('手型预览只补指骨，抬腕保留掌向，撤掉抬腕后只另存手型',()=>{
  const st=fixture(),session=new DraftSession();
  const first=session.preview(st,resolveMotion(st).receipt,[hand],'hand');
  assert.equal(first.diff.bones.length,30);
  assert.ok(first.diff.bones.every(n=>n.includes('指')));
  const fingers=session.pending!.edited;
  assert.equal(fingers.morphTracks,st.clip.morphTracks);
  assert.equal(fingers.ikTracks,st.clip.ikTracks);
  assert.equal(fingers.frameCount,st.clip.frameCount);
  const second=session.preview(st,first.draft,[lift],'hand');
  assert.equal(second.diff.bones.length,36);
  const output=parseVmd(writeVmd(session.pending!.edited)).clip;
  for(let f=0;f<=60;f++) for(const s of ['左','右']) {
    const a=rigPose(st.rig,st.clip,f)(s+'手首'),b=rigPose(st.rig,output,f)(s+'手首');
    const t=Math.min(1,Math.max(0,Math.min(f-10,50-f)/10));
    assert.ok(Math.hypot(a.p.x-b.p.x,a.p.z-b.p.z,a.p.y+.25*t*t*(3-2*t)-b.p.y)<1e-5);
    assert.ok(Math.abs(a.q.x*b.q.x+a.q.y*b.q.y+a.q.z*b.q.z+a.q.w*b.q.w)>.999999);
  }
  assert.equal(st.project.library.length,1);
  session.run(st,'hand',second.draft.version,'remove',assert.fail,1);
  assert.deepEqual(session.pending!.edited.boneTracks,fingers.boneTracks);
  const {project}=applyMotion(st,session.pending!,'精修');
  assert.equal(project.library.length,2);
  assert.equal(project.library[0],st.project.library[0]);
  assert.match(project.library[1].name,/精修/);
});

test('单手与单指续改，错误输入不破坏现有候选',()=>{
  const st=fixture(),session=new DraftSession();
  const first=session.preview(st,resolveMotion(st).receipt,[{...hand,side:'左'}],'single');
  assert.equal(first.diff.bones.length,15);
  assert.ok(first.diff.bones.every(n=>n.startsWith('左')));
  const pose={...hand,op:'finger_pose',side:'左',joints:{左親指０:{x:0,y:0,z:0,w:1}}} as const;
  const next=session.preview(st,first.draft,[pose],'single');
  assert.equal(sampleBoneTrack(session.pending!.edited.boneTracks['左親指０'],30)!.rotation.w,1);
  for(const invalid of [{...lift,height:99},{...hand,fade:0},{...pose,side:'右' as const}]) {
    assert.throws(()=>session.preview(st,next.draft,[invalid],'single'));
    assert.equal(session.pending!.receipt,next);
  }
  session.run(st,'single',next.draft.version,'discard',assert.fail);
  assert.equal(session.pending,undefined);
  assert.equal(st.project.library.length,1);
});

test('跨区间的曲线在区间外保持逐帧角度，起点原始补间保留',()=>{
  const {clip,rig}=fixture();
  const name='右人指１';
  const track=clip.boneTracks[name]=[0,10,60].map(frame=>makeBoneKeyframe(name,frame,{rotation:{x:Math.sin(frame/100),y:0,z:0,w:Math.cos(frame/100)}}));
  for(const k of track) k.interpolation.rotation=[{x:75,y:5},{x:110,y:100}];
  const out=editMotion(clip,hand,undefined,rig).clip.boneTracks[name];
  assert.equal(out[1],track[1]);
  for(let f=0;f<=60;f++) if(f<=10||f>=50) assert.ok(Math.abs(sampleBoneTrack(track,f)!.rotation.x-sampleBoneTrack(out,f)!.rotation.x)<1e-6);
});
