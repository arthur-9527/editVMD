import test from 'node:test';
import assert from 'node:assert/strict';
import { previewPose } from '../src/ai/pose-tools.ts';
import { makeBoneKeyframe, sampleBoneTrack } from '../src/doc/clip-ops.ts';
import { turn, type RigBone } from '../src/doc/hand-refine.ts';
import { applyMotion, DraftSession } from '../src/doc/motion-draft.ts';
import { editMotion, type Edit } from '../src/doc/motion-edit.ts';
import { resolveMotion } from '../src/doc/motion-target.ts';
import { newProjectWith } from '../src/doc/project.ts';
import { emptyClip, type Clip } from '../src/doc/types.ts';
import { parseVmd, writeVmd } from '../src/io/vmd.ts';
import { eulerDegToQuat, quatToEulerDeg } from '../src/lib/animation.ts';

const left='左足ＩＫ',right='右足ＩＫ';
const zero={up:0,down:0,left:0,right:0};
const key=(frame:number,w:Partial<typeof zero>)=>({frame,weights:{...zero,...w}});
const near=(a:number,b:number)=>assert.ok(Math.abs(a-b)<1e-5,`${a} != ${b}`);
const at=(clip:Clip,name:string,f:number)=>sampleBoneTrack(clip.boneTracks[name],f)!;
function angles(clip:Clip,f:number,x:number,y:number,z=0,name=left) {
  const e=quatToEulerDeg(at(clip,name,f).rotation);
  near(e.x,x);near(e.y,y);near(e.z,z);
}
function fixture(x=0,y=0,z=0) {
  const clip=emptyClip();clip.frameCount=20;
  const rig:RigBone[]=[left,right].map(name=>({name,parentIndex:-1,bindTranslation:[0,0,0]}));
  for(const {name} of rig) {
    clip.boneTracks[name]=[0,10,20].map(f=>makeBoneKeyframe(name,f,{
      translation:{x:f/10,y:f===10?2:0,z:-f/20},rotation:eulerDegToQuat(x,y,z),
    }));
  }
  const project=newProjectWith('脚尖',clip),block=project.tracks[0].placements[0];
  Object.assign(block,{start:102,in:2,out:19});
  const st={project,clip,model:{},activeClipId:project.library[0].id,rig};
  const session=new DraftSession();
  const engine={getSkeleton:()=>rig,getRealBoneNames:()=>rig.map(b=>b.name),getBoneMap:()=>null,
    getEngine:()=>({getIKEnabled:()=>true}),sampleFrame:()=>assert.fail('不应修改或采样其他骨骼')};
  const preview=(args:Record<string,unknown>={})=>previewPose('set_toe_pose',{
    target:resolveMotion(st,{kind:'placement',id:block.id}).receipt,start:104,end:116,fade:2,
    side:'左',toeKeys:[key(110,{up:1})],...args,
  },st,session,engine,'toe');
  return {clip,rig,st,session,engine,preview};
}

test('脚尖反向插值经过零，编排帧偏移、淡入淡出和足 IK 位移在 VMD 往返后保持',()=>{
  const {clip,preview,session,st}=fixture();
  const toeKeys=[key(106,{up:1,left:1}),key(114,{down:1,right:1})];
  const result=preview({toeKeys});
  assert.equal(result.saved,false);
  assert.deepEqual(result.diff.bones,[left]);assert.deepEqual(result.diff.ik,[]);
  assert.deepEqual(session.pending!.operations[0].toeKeys,toeKeys);
  const saved=applyMotion(st,session.pending!,'脚尖');
  assert.equal(saved.project.library[0].clip,clip);
  const out=parseVmd(writeVmd(saved.project.library[1].clip)).clip;
  for(const [f,x,y] of [[5,10,-7.5],[6,20,-15],[8,10,-7.5],[10,0,0],[12,-17.5,7.5],[14,-35,15],[15,-17.5,7.5]]) {
    angles(out,f,x,y);
  }
  const forward=turn(at(out,left,6).rotation,{x:0,y:0,z:-1});
  assert.ok(forward.x>0&&forward.y>0);
  for(let f=0;f<=20;f++) {
    const a=at(clip,left,f).translation,b=at(out,left,f).translation;
    near(a.x,b.x);near(a.y,b.y);near(a.z,b.z);
    if(f<=4||f>=16) angles(out,f,0,0);
    angles(out,f,0,0,0,right);
  }
});

test('左右分开预览、拒绝同侧重叠、可撤回第二步；双脚左偏不镜像',()=>{
  const {preview,session,st}=fixture();
  const first=preview();
  assert.throws(()=>preview({side:'双',pendingVersion:first.pendingVersion}),/重叠/);
  const second=preview({side:'右',toeKeys:[key(110,{down:.5})],pendingVersion:first.pendingVersion});
  angles(session.pending!.edited,10,20,0);
  angles(session.pending!.edited,10,-17.5,0,0,right);
  session.run(st,'toe',second.pendingVersion,'remove',()=>assert.fail(),1);
  assert.deepEqual(session.pending!.receipt.diff.bones,[left]);
  const both=fixture();
  both.preview({side:'双',toeKeys:[key(110,{left:1})]});
  for(const name of [left,right]) angles(both.session.pending!.edited,10,0,-15,0,name);
});

test('按原姿态累计限幅，保留滚转，超限不加深也不强制拉回',()=>{
  const {clip,rig}=fixture(15,-12,9);
  const edit=(source:Clip,w:Partial<typeof zero>)=>{
    const op:Edit={op:'set_toe_pose',side:'左',start:4,end:16,fade:2,toeKeys:[key(10,w)]};
    return editMotion(source,op,undefined,rig).clip;
  };
  assert.equal(edit(clip,zero).boneTracks[left],clip.boneTracks[left]);
  const first=edit(clip,{up:.5,left:1});
  angles(first,10,20,-15,9);
  angles(edit(first,{up:1,left:1}),10,20,-15,9);
  const beyond=fixture(-40,21,-5).clip;
  angles(edit(beyond,{down:1,right:1}),10,-40,21,-5);
  angles(edit(beyond,{up:.1,left:.2}),10,-38,18,-5);
});

test('拒绝相反方向、非法权重和帧序，失败不产生候选',()=>{
  const {preview,session}=fixture();
  for(const w of [{up:.1,down:1},{left:.3,right:.1}]) {
    assert.throws(()=>preview({toeKeys:[key(110,w)]}),/互斥/);
  }
  for(const weights of [{up:1},{...zero,other:0},...[-.01,1.1,NaN,Infinity,'1'].map(up=>({...zero,up}))]) {
    assert.throws(()=>preview({toeKeys:[{frame:110,weights}]}),/权重/);
  }
  for(const frames of [[],[103],[117],[110.2],[110,110],[110,109]]) {
    assert.throws(()=>preview({toeKeys:frames.map(f=>key(f,zero))}),/关键帧/);
  }
  assert.equal(session.pending,undefined);
});

test('引擎或区间内足 IK 关闭、无可靠映射或双脚缺轨时不写入',()=>{
  const {clip,preview,engine,session}=fixture();
  engine.getEngine=()=>({getIKEnabled:()=>false});
  assert.throws(()=>preview(),/引擎 IK 已关闭/);
  engine.getEngine=()=>({getIKEnabled:()=>true});
  clip.ikTracks[left]=[{ikName:left,frame:8,enabled:false},{ikName:left,frame:9,enabled:true}];
  assert.throws(()=>preview(),/左足 IK 已关闭/);
  delete clip.ikTracks[left];
  delete clip.boneTracks[right];
  assert.throws(()=>preview({side:'双'}),/右足ＩＫ/);
  engine.getRealBoneNames=()=>[right];
  assert.throws(()=>preview(),/左足ＩＫ/);
  assert.equal(session.pending,undefined);
});

const qdot=(a:{x:number;y:number;z:number;w:number},b:{x:number;y:number;z:number;w:number})=>
  Math.abs(a.x*b.x+a.y*b.y+a.z*b.z+a.w*b.w);

test('full 模式左右满量程 180°、不锁转身；未标记操作仍保持 ±15°',()=>{
  const {clip,rig}=fixture();
  const edit=(w:Partial<typeof zero>,toeRange?:'full')=>{
    const op:Edit={op:'set_toe_pose',side:'左',start:4,end:16,fade:2,toeKeys:[key(10,w)],...(toeRange?{toeRange}:{})};
    return editMotion(clip,op,undefined,rig).clip;
  };
  angles(edit({left:.5},'full'),10,0,-90);
  angles(edit({right:.5},'full'),10,0,90);
  near(qdot(at(edit({left:1},'full'),left,10).rotation,eulerDegToQuat(0,-180,0)),1);
  near(qdot(at(edit({right:1},'full'),left,10).rotation,eulerDegToQuat(0,180,0)),1);
  angles(edit({left:1}),10,0,-15);
  angles(edit({right:1}),10,0,15);
  // 不锁转身：原姿态已偏 30°，full 继续叠加到 -150°；未标记时被旧限位拉回 15°
  const turned=fixture(0,30,0);
  const turnedOp=(toeRange?:'full'):Edit=>({op:'set_toe_pose',side:'左',start:4,end:16,fade:2,toeKeys:[key(10,{left:1})],...(toeRange?{toeRange}:{})});
  angles(editMotion(turned.clip,turnedOp('full'),undefined,turned.rig).clip,10,0,-150);
  angles(editMotion(turned.clip,turnedOp(),undefined,turned.rig).clip,10,0,15);
  // full 模式仍校验左右互斥
  assert.throws(()=>editMotion(clip,{op:'set_toe_pose',side:'左',start:4,end:16,fade:2,toeKeys:[key(10,{left:.3,right:.1})],toeRange:'full'},undefined,rig),/互斥/);
});

test('full 模式俯仰仍限上 20 下 35、越界只向内修正，滚转保留',()=>{
  const {clip,rig}=fixture();
  const edit=(w:Partial<typeof zero>)=>{
    const op:Edit={op:'set_toe_pose',side:'左',start:4,end:16,fade:2,toeKeys:[key(10,w)],toeRange:'full'};
    return editMotion(clip,op,undefined,rig).clip;
  };
  angles(edit({up:1}),10,20,0);
  angles(edit({down:1}),10,-35,0);
  const rolled=fixture(0,0,9);
  angles(editMotion(rolled.clip,{op:'set_toe_pose',side:'左',start:4,end:16,fade:2,toeKeys:[key(10,{right:.5})],toeRange:'full'},undefined,rolled.rig).clip,10,0,90,9);
  const beyond=fixture(-40,0,-5);
  angles(editMotion(beyond.clip,{op:'set_toe_pose',side:'左',start:4,end:16,fade:2,toeKeys:[key(10,{down:1})],toeRange:'full'},undefined,beyond.rig).clip,10,-40,0,-5);
  angles(editMotion(beyond.clip,{op:'set_toe_pose',side:'左',start:4,end:16,fade:2,toeKeys:[key(10,{up:.1})],toeRange:'full'},undefined,beyond.rig).clip,10,-38,0,-5);
});

test('full 模式偏转叠加越过 ±180：170° 进 20° 不钳制不反向，位移与 VMD 往返保持',()=>{
  const {clip,rig}=fixture(0,170,0);
  const op:Edit={op:'set_toe_pose',side:'左',start:4,end:16,fade:2,toeKeys:[key(10,{right:20/180})],toeRange:'full'};
  const out=editMotion(clip,op,undefined,rig).clip;
  const q=at(out,left,10).rotation;
  // 与 190° 同旋转：钳制到 180°（差 cos5°）或反向（150°/160°）都不会接近 1
  near(qdot(q,eulerDegToQuat(0,190,0)),1);
  const e=quatToEulerDeg(q);
  near(e.y,-170);near(e.x,0);near(e.z,0);
  for(let f=0;f<=20;f++){
    const a=at(clip,left,f).translation,b=at(out,left,f).translation;
    near(a.x,b.x);near(a.y,b.y);near(a.z,b.z);
  }
  const back=parseVmd(writeVmd(out)).clip;
  near(qdot(at(back,left,10).rotation,eulerDegToQuat(0,190,0)),1);
});

test('full 标记随候选管线保留：入候选原样记录，应用后满量程生效',()=>{
  const {preview,session,st}=fixture();
  const result=preview({toeKeys:[key(110,{left:.5})],toeRange:'full'});
  assert.equal(result.saved,false);
  assert.equal(session.pending!.operations[0].toeRange,'full');
  assert.deepEqual(session.pending!.operations[0].toeKeys,[key(110,{left:.5})]);
  const saved=applyMotion(st,session.pending!,'脚尖');
  angles(saved.project.library[1].clip,10,0,-90);
});
