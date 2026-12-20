import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyClip} from '../src/doc/types.ts';
import {makeBoneKeyframe,sampleBoneTrack} from '../src/doc/clip-ops.ts';
import {newProjectWith} from '../src/doc/project.ts';
import {resolveMotion} from '../src/doc/motion-target.ts';
import {DraftSession,applyMotion} from '../src/doc/motion-draft.ts';
import {rigPose,solveHandWeights,turn,inv,sub,type RigBone} from '../src/doc/hand-refine.ts';
import {handPresets,type HandWeights} from '../src/doc/hand-weights.ts';
import {poseEdit,poseRig} from '../src/doc/pose-refinement.ts';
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
const straight:HandWeights={...handPresets.open,gaps:[0,0,0,0]};
const near=(actual:number,expected:number)=>assert.ok(Math.abs(actual-expected)<1e-4,`${actual} ≠ ${expected}`);

// 由世界骨点反推每节相对于手腕的朝向，末节用实际尾向量，避免只检查四元数数量。
function angles(read:ReturnType<typeof rigPose>,side:'左'|'右',finger:string) {
  const wrist=read(side+'手首'),h=side==='左'?1:-1;
  const chain=[...(finger==='親'?'０１２':'１２３')].map(k=>read(side+finger+'指'+k));
  return chain.map(({p,q,bone},i)=>{
    const [x,y,z]=bone.tail??bone.bindTranslation;
    const world=i<2?sub(chain[i+1].p,p):turn(q,{x,y,z});
    const d=turn(inv(wrist.q),world);
    return {yaw:Math.atan2(-d.z,h*d.x)*180/Math.PI,bend:Math.atan2(-d.y,h*d.x)*180/Math.PI};
  });
}

function solved(rig:RigBone[],side:'左'|'右',weights:HandWeights) {
  const clip=emptyClip(),rotations=solveHandWeights(rig,side,weights);
  assert.equal(Object.keys(rotations).length,15);
  for(const [name,rotation] of Object.entries(rotations)) {
    near(Math.hypot(...Object.values(rotation)),1);
    clip.boneTracks[name]=[makeBoneKeyframe(name,0,{rotation})];
  }
  return (finger:string)=>angles(rigPose(rig,clip),side,finger);
}

test('静止骨架默认分指、弯曲或末节有独立尾向时，零权重仍伸直并拢',()=>{
  const {rig}=fixture();
  for(const b of rig) {
    if(/人指１/.test(b.name)) b.bindTranslation[0]*=.85;
    if(/指[２３]|親指１/.test(b.name)) {
      b.bindTranslation[1]=.04;
      b.bindTranslation[2]=-.07;
      b.tail=[b.bindTranslation[0],-.06,.02];
    }
  }
  for(const side of ['左','右'] as const) {
    const read=solved(rig,side,straight);
    for(const f of '親人中薬小') for(const d of read(f)) {near(d.yaw,0);near(d.bend,0);}
  }
});

test('左右手向掌心弯曲，第二关节不带动指根，末节随动且不重复累加父节角度',()=>{
  const {rig}=fixture();
  for(const side of ['左','右'] as const) {
    const read=solved(rig,side,{...straight,index:[.3,1],middle:[0,.5],ring:[1,0],little:[1,1],thumb:[0,1]});
    for(const [finger,expected] of Object.entries({人:[21,110,171],中:[0,44.5,75],薬:[74,74,74],小:[77,166,-133],親:[0,0,42]})) {
      read(finger).forEach((d,i)=>near(d.bend,expected[i]));
    }
    const thumb=solved(rig,side,handPresets.fist)('親');
    near(thumb[0].bend,27);
    assert.ok(thumb[2].yaw<thumb[1].yaw&&thumb[1].yaw<0);
  }
});

test('四个间隔分别决定相邻指根的相对朝向，剪刀手对称展开',()=>{
  const {rig}=fixture();
  for(const side of ['左','右'] as const) {
    const read=solved(rig,side,{...straight,gaps:[.5,.25,.75,1]});
    const yaw=[...'親人中薬小'].map(f=>read(f)[0].yaw);
    [25,6,9,18].forEach((angle,i)=>near(yaw[i]-yaw[i+1],angle));
    const victory=solved(rig,side,handPresets.victory);
    near(victory('人')[0].yaw,12);
    near(victory('中')[0].yaw,-12);
  }
});

test('编排帧权重先插值再合成屈伸与分指，首尾衔接原动作，VMD 往返保留指向',()=>{
  const st=fixture(),session=new DraftSession(),block=st.project.tracks[0].placements[0];
  block.start=100;
  const target=resolveMotion(st,{kind:'placement',id:block.id}).receipt;
  const model=poseRig(st.rig,st.rig.map(b=>b.name));
  const args={side:'右',preset:'custom',start:110,end:150,fade:5,handKeys:[
    {frame:120,weights:straight},{frame:140,weights:handPresets.fist},
  ]};
  args.handKeys[1].weights={...handPresets.fist,gaps:[0,1,0,0]};
  const op=poseEdit('set_hand_shape',args,model,st.clip);
  const receipt=session.preview(st,target,[op],'custom');
  assert.equal(receipt.diff.bones.length,15);
  assert.ok(receipt.diff.bones.every(n=>n.startsWith('右')&&n.includes('指')));
  assert.deepEqual(session.pending!.operations[0].handKeys,args.handKeys);
  const clip=parseVmd(writeVmd(session.pending!.edited)).clip;
  for(const [frame,t] of [[10,0],[15,0],[20,0],[25,.25],[30,.5],[40,1],[45,1],[50,0]]) {
    const read=rigPose(st.rig,clip,frame);
    near(angles(read,'右','人')[0].yaw,12*t);
    const dir=turn(inv(read('右手首').q),sub(read('右人指２').p,read('右人指１').p));
    near(Math.asin(-dir.y/.3)*180/Math.PI,70*t);
  }
});

test('拒绝不完整、非有限或越界权重及无效关键帧',()=>{
  const {rig,clip}=fixture(),model=poseRig(rig,rig.map(b=>b.name));
  const args={side:'左',start:10,end:30,preset:'custom'};
  const key={frame:15,weights:straight};
  for(const handKeys of [undefined,[],[key,key],[{...key,frame:31}],[key,{...key,frame:12}]]) {
    assert.throws(()=>poseEdit('set_hand_shape',{...args,handKeys},model,clip),/关键帧/);
  }
  for(const bad of [{index:[0]},{thumb:[0,NaN]},{gaps:[1.1,0,0,0]},{ring:[-1,0]},{middle:[0,'1']}]) {
    const handKeys=[{frame:15,weights:{...straight,...bad}}];
    assert.throws(()=>poseEdit('set_hand_shape',{...args,handKeys},model,clip),/权重/);
  }
  assert.throws(()=>poseEdit('set_hand_shape',{...args,preset:'open',handKeys:[key]},model,clip),/custom/);
});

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
