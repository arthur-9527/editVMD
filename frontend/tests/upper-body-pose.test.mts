import test from 'node:test';
import assert from 'node:assert/strict';
import { previewPose } from '../src/ai/pose-tools.ts';
import { poseEdit, poseRig } from '../src/doc/pose-refinement.ts';
import { mergeEngineBoneKeys } from '../src/lib/bone-map.ts';
import { makeBoneKeyframe, sampleBoneTrack } from '../src/doc/clip-ops.ts';
import { length, rigPose, sub, type RigBone } from '../src/doc/hand-refine.ts';
import { DraftSession } from '../src/doc/motion-draft.ts';
import { editMotion } from '../src/doc/motion-edit.ts';
import { resolveMotion } from '../src/doc/motion-target.ts';
import { newProjectWith } from '../src/doc/project.ts';
import { emptyClip, type Clip } from '../src/doc/types.ts';
import { eulerDegToQuat, quatToEulerDeg } from '../src/lib/animation.ts';

const rig:RigBone[]=['上半身','上半身3','上半身2'].map((name,i)=>({name,parentIndex:i-1,bindTranslation:[0,1,0]}));
for(const side of ['左','右']) {
  const s=side==='左'?1:-1;
  for(const [i,n] of ['肩','腕','ひじ','手首','中指１','人指１','小指１'].entries()) {
    rig.push({name:side+n,parentIndex:i===0?2:rig.length-1-Math.max(0,i-4),bindTranslation:[s,i<4?-.5:0,i===5?-.2:i===6?.2:0]});
  }
}
rig.push({name:'センター',parentIndex:-1,bindTranslation:[0,0,0]});
rig.push({name:'左足ＩＫ',parentIndex:-1,bindTranslation:[0,0,0]},{name:'右足ＩＫ',parentIndex:-1,bindTranslation:[0,0,0]});
const near=(a:number,b:number)=>assert.ok(Math.abs(a-b)<1e-5,`${a} != ${b}`);
function source() {
  const clip=emptyClip();clip.frameCount=20;
  clip.boneTracks['上半身']=[0,20].map(f=>makeBoneKeyframe('上半身',f,{rotation:eulerDegToQuat(-12,-16,6)}));
  return clip;
}
function apply(clip:Clip,weights:Record<string,Record<string,number>>,mode:'set'|'add'='set',bones=rig) {
  return editMotion(clip,{op:'set_upper_body_pose',start:0,end:20,fade:1,mode,bodyKeys:[{frame:10,weights}]},undefined,bones);
}
test('骨盆旋转和位移共用センター，保留原位移和腰轨',()=>{
  const clip=source();
  const weights={pitch_forward:.5,yaw_right:.4,roll_left:.2};
  const moved=apply(clip,{pelvis:{position_x:-2}}).clip;
  const turned=apply(moved,{pelvis:weights}).clip;
  assert.equal(turned.boneTracks['腰'],undefined);
  near(rigPose(rig,turned,10)('センター').p.x,-2);
  moved.boneTracks['腰']=[makeBoneKeyframe('腰',0,{rotation:eulerDegToQuat(5,6,7)})];
  const bones:RigBone[]=[...rig,{name:'腰',parentIndex:rig.length-1,bindTranslation:[0,0,0]}];
  const result=apply(moved,{pelvis:{...weights,position_y:1,position_z:-3}},'set',bones).clip;
  const {p,q}=rigPose(bones,result,10)('センター'),angles=quatToEulerDeg(q);
  near(angles.x,-25);near(angles.y,18);near(angles.z,-5);
  near(p.x,-2);near(p.y,1);near(p.z,-3);
  assert.deepEqual(result.boneTracks['腰'],moved.boneTracks['腰']);
});
const torso=(clip:Clip,frame=10)=>quatToEulerDeg(rigPose(rig,clip,frame)('上半身2').q);
test('三段实际父链：前倾保留左转和侧倾，重复设值不累加，增量限幅',()=>{
  const clip=source(),w={torso:{pitch_forward:.5}};
  const a=apply(clip,w).clip;
  near(torso(a).x,-30);near(torso(a).y,-16);near(torso(a).z,6);
  near(torso(a,0).x,-12);near(torso(a,20).x,-12);
  assert.deepEqual(apply(a,w).clip,a);
  assert.deepEqual(apply(a,{torso:{pitch_forward:0}},'add').clip,a);
  const limited=apply(a,{torso:{pitch_forward:1}},'add');
  near(torso(limited.clip).x,-60);assert.ok(limited.warnings?.length);
  near(torso(apply(a,{torso:{pitch_backward:0}}).clip).x,0);
});
test('双侧屈肘后翻掌只转掌面，不移动腕点；上臂旋转会移动腕点',()=>{
  for(const [group,side] of [['left','左'],['right','右']]) {
    const bent=apply(source(),{[group]:{elbow_flex:90/145}}).clip;
    const turned=apply(bent,{[group]:{pronation:.7}}).clip;
    const rotated=apply(bent,{[group]:{arm_in:.7}}).clip;
    const point=(clip:Clip,n:string)=>rigPose(rig,clip,10)(side+n).p;
    near(length(sub(point(bent,'手首'),point(turned,'手首'))),0);
    assert.ok(length(sub(point(bent,'人指１'),point(turned,'人指１')))>.05);
    assert.ok(length(sub(point(bent,'手首'),point(rotated,'手首')))>.1);
    assert.equal(turned.boneTracks['上半身'],bent.boneTracks['上半身']);
  }
});
test('候选使用编排绝对帧、按方向权重过零，拒绝冲突和未知字段',()=>{
  const clip=source(),project=newProjectWith('躯干',clip),block=project.tracks[0].placements[0];
  Object.assign(block,{start:102,in:2,out:19});
  const st={project,clip,model:{},activeClipId:project.library[0].id,rig};
  const session=new DraftSession();
  const engine={getSkeleton:()=>rig,getRealBoneNames:()=>rig.map(b=>b.name),getBoneMap:()=>null,sampleFrame:()=>assert.fail()};
  const result=previewPose('set_upper_body_pose',{target:resolveMotion(st,{kind:'placement',id:block.id}).receipt,
    start:104,end:116,fade:2,mode:'set',bodyKeys:[{frame:106,weights:{torso:{pitch_forward:1}}},{frame:114,weights:{torso:{pitch_backward:1}}}]},st,session,engine,'body');
  assert.equal(result.saved,false);near(torso(clip).x,-12);
  const edited=session.pending!.edited;
  near(torso(edited,6).x,-60);near(torso(edited).x,0);near(torso(edited,14).x,10);
  assert.throws(()=>apply(clip,{torso:{pitch_forward:.2,pitch_backward:.2}}));
  assert.throws(()=>apply(clip,{left:{elbow_back:1}}));
  assert.throws(()=>apply(clip,{right:{arm_up:1.1}}));
  const moved=apply(clip,{pelvis:{position_x:-2}}).clip;
  near(rigPose(rig,moved,10)('センター').p.x,-2);
});

function restClip() {
  const clip=emptyClip();clip.frameCount=20;return clip;
}
test('两段和倒序三段脊柱按名称分摊，躯干多轴按权重而非角度限幅',()=>{
  const two=[rig[0],{...rig[2],parentIndex:0}];
  for(const bones of [two,rig.slice(0,3)]) {
    for(const [name,axis,total,first,middle] of [
      ['pitch_forward','x',-60,.7,.2],['yaw_left','y',-30,.5,.25],['roll_right','z',35,.4,.3],
    ] as const) {
      const clip=apply(restClip(),{torso:{[name]:1}},'set',bones).clip;
      const pose=rigPose(bones,clip,10);
      near(quatToEulerDeg(pose('上半身').q)[axis],first*total);
      if(bones.length===3) near(quatToEulerDeg(pose('上半身3').q)[axis],(first+middle)*total);
      near(quatToEulerDeg(pose('上半身2').q)[axis],total);
    }
  }
  const v=torso(apply(restClip(),{torso:{pitch_backward:1,yaw_right:1,roll_left:1}}).clip);
  near(v.x,10/Math.sqrt(3));near(v.y,30/Math.sqrt(3));near(v.z,-35/Math.sqrt(3));
});
test('PMX 空间左右肩、上臂、肘和腕的摆动方向',()=>{
  for(const [group,side] of [['left','左'],['right','右']]) {
    for(const [bone,up,down,front,back] of [
      ['腕','shoulder_up','shoulder_down','shoulder_forward','shoulder_back'],
      ['ひじ','arm_up','arm_down','arm_forward','arm_back'],
      ['中指１','wrist_extend','wrist_flex','radial','ulnar'],
    ]) {
      const origin=rigPose(rig)(side+bone).p;
      const move=(name:string)=>sub(rigPose(rig,apply(restClip(),{[group]:{[name]:.5}}).clip,10)(side+bone).p,origin);
      assert.ok(move(up).y>0&&move(down).y<0,side+bone);
      assert.ok(move(front).z<0&&move(back).z>0,side+bone);
    }
    const pose=rigPose(rig,apply(restClip(),{[group]:{elbow_flex:90/145}}).clip,10);
    near(sub(pose(side+'手首').p,pose(side+'ひじ').p).z,-Math.sqrt(1.25));
  }
});
test('复合摆动单次轴角，独立扭转不限幅，90° 前后局部编辑无翻转',()=>{
  for(const [group,side] of [['left','左'],['right','右']]) {
    const s=side==='左'?1:-1;
    const w={[group]:{arm_up:1,arm_forward:1,arm_in:1}};
    const result=apply(restClip(),w);
    assert.ok(result.warnings?.some(x=>x.includes('组合')));
    const q=rigPose(rig,result.clip,10)(side+'腕').q;
    const twist=-s*55*Math.PI/360,swing=Math.hypot(95,90)*Math.SQRT1_2*Math.PI/360;
    near(q.w,Math.cos(swing)*Math.cos(twist));
    near((s*q.x-.5*q.y)/Math.sqrt(1.25),Math.cos(swing)*Math.sin(twist));
    assert.deepEqual(apply(result.clip,w).clip,result.clip);
    for(const angle of [89,90,95]) {
      const raised=apply(restClip(),{[group]:{arm_up:angle/95}}).clip;
      const twisted=apply(raised,{[group]:{arm_out:.8}}).clip;
      const point=(clip:Clip)=>rigPose(rig,clip,10)(side+'ひじ').p;
      near(length(sub(point(raised),point(twisted))),0);
      near(length(sub(point(raised),point(apply(twisted,{[group]:{arm_up:angle/95}}).clip))),0);
    }
  }
});
test('缺指根时腕部回退，腕部组合限幅；零增量不创建骨轨',()=>{
  const bones=rig.slice(0,7),clip=restClip();
  const result=apply(clip,{left:{wrist_flex:1,ulnar:1}},'set',bones);
  assert.ok(result.warnings?.some(x=>x.includes('缺指根')));
  near(rigPose(bones,result.clip,10)('左手首').q.w,Math.cos(Math.hypot(65,30)*Math.SQRT1_2*Math.PI/360));
  assert.deepEqual(apply(clip,{left:{arm_up:0}},'add').clip,clip);
});

function chain(...names:string[]):RigBone[] {
  return names.map((name,i)=>({name,parentIndex:i-1,bindTranslation:[0,1,0]}));
}
function weighted(model:ReturnType<typeof poseRig>,clip:Clip,torso:Record<string,number>,torsoBone?:string) {
  const edit=poseEdit('set_upper_body_pose',{start:0,end:20,fade:2,mode:'set',torsoBone,
    bodyKeys:[{frame:10,weights:{torso}}]},model,clip);
  return editMotion(clip,edit,undefined,model.rig).clip;
}
test('单段、1/2、全角和四段按角色前方俯仰，转身后相对方向不变',()=>{
  for(const extras of [[],['上半身1'],['上半身２'],['上半身１','上半身2'],['上半身1','上半身2','上半身3']]) {
    const bones=chain('センター','上半身',...extras,'首');
    const model=poseRig(bones,bones.map(b=>b.name));
    assert.deepEqual(model.description.torsoBones,['上半身',...extras]);
    for(const yaw of [0,180]) {
      const clip=restClip();clip.boneTracks['センター']=[makeBoneKeyframe('センター',0,{rotation:eulerDegToQuat(0,yaw,0)})];
      for(const [key,sign] of [['pitch_forward',-1],['pitch_backward',1]] as const) {
        const edited=weighted(model,clip,{[key]:.5});
        const neck=rigPose(bones,edited,10)('首');
        assert.ok(neck.p.z*sign*(yaw?-1:1)>0);
        near(quatToEulerDeg(neck.q).x,sign<0?-30:5);
        if(extras.length===2) near(quatToEulerDeg(rigPose(bones,edited,10)(extras[0]).q).x,(sign<0?-30:5)*.8);
      }
    }
  }
});
test('指定单段复用权重方向；旁支、未选骨轨及显式局部角度不变号',()=>{
  const bones=chain('上半身','上半身１','首');bones.push({...rig[2],parentIndex:0});
  const model=poseRig(bones,bones.map(b=>b.name)),clip=source();
  assert.deepEqual(model.description.torsoBones,['上半身','上半身１']);
  const out=weighted(model,clip,{pitch_forward:5/60,yaw_left:.1,roll_left:.2},'上半身1');
  assert.equal(out.boneTracks['上半身'],clip.boneTracks['上半身']);
  assert.equal(out.boneTracks['上半身2'],undefined);
  const angles=quatToEulerDeg(sampleBoneTrack(out.boneTracks['上半身１'],10)!.rotation);
  near(angles.x,-5);near(angles.y,-3);near(angles.z,-7);
  assert.throws(()=>weighted(model,clip,{pitch_forward:.5},'上半身2'));
  const edit=poseEdit('adjust_joint_pose',{start:0,end:20,bone:'上半身１',axis:'x',degrees:5},model,clip);
  const raw=editMotion(clip,edit,undefined,bones).clip;
  near(quatToEulerDeg(sampleBoneTrack(raw.boneTracks['上半身１'],10)!.rotation).x,5);
});
test('折入轨按播放顺序计入净角度，保留其他贡献轨，不允许跨部位映射',()=>{
  const bones=chain('上半身','首'),model=poseRig(bones,['上半身','首'],{'上半身2':'上半身','上半身3':'上半身'});
  const clip=restClip();
  for(const [n,x,y] of [['上半身2',-5,10],['上半身',-10,0],['上半身3',0,-5]] as const)
    clip.boneTracks[n]=[makeBoneKeyframe(n,0,{rotation:eulerDegToQuat(x,y,0)})];
  const sample=(c:Clip)=>quatToEulerDeg(sampleBoneTrack(mergeEngineBoneKeys(Object.entries(c.boneTracks).map(([std,track])=>({std,track})),'上半身'),10)!.rotation);
  const out=weighted(model,clip,{pitch_forward:22/60});
  near(sample(out).x,-22);near(sample(out).y,sample(clip).y);near(sample(out).z,sample(clip).z);
  for(const n of ['上半身2','上半身3']) assert.equal(out.boneTracks[n],clip.boneTracks[n]);
  near(sample(weighted(model,out,{pitch_forward:22/60})).x,-22);
  assert.throws(()=>weighted(poseRig(bones,['上半身','首'],{'左腕':'上半身'}),clip,{pitch_forward:.5}),/跨部位/);
});
test('挥手两区间：可选段不可用时继续走权重，保留区间外与原臂轨',()=>{
  const bones=chain('上半身','上半身2','首'),model=poseRig(bones,['上半身','首']);
  let clip=restClip();clip.frameCount=90;
  const wave=[0,24,64,90].map(f=>makeBoneKeyframe('右腕',f,{rotation:eulerDegToQuat(0,0,f)}));
  clip.boneTracks['右腕']=wave;
  for(const [start,end,weights] of [[8,40,{pitch_forward:22/60}],[46,80,{pitch_backward:1}]] as const) {
    const edit=poseEdit('set_upper_body_pose',{start,end,mode:'set',bodyKeys:[{frame:start+10,weights:{torso:weights}}]},model,clip);
    clip=editMotion(clip,edit,undefined,bones).clip;
  }
  const x=(f:number)=>quatToEulerDeg(sampleBoneTrack(clip.boneTracks['上半身'],f)!.rotation).x;
  near(x(24),-22);near(x(64),10);
  for(let f=0;f<=90;f++) if(f<=8||f>=40&&f<=46||f>=80) near(x(f),0);
  assert.equal(clip.boneTracks['上半身2'],undefined);assert.deepEqual(clip.boneTracks['右腕'],wave);
});
test('足ＩＫ 位移组逐侧独立写平移，保留旋转与其他骨轨，增量叠加原位移',()=>{
  const clip=source();
  const left=apply(clip,{leftFootIk:{position_x:-1,position_y:2}}).clip;
  near(rigPose(rig,left,10)('左足ＩＫ').p.x,-1);
  near(rigPose(rig,left,10)('左足ＩＫ').p.y,2);
  near(rigPose(rig,left,10)('左足ＩＫ').p.z,0);
  near(rigPose(rig,left,10)('右足ＩＫ').p.x,0);
  assert.equal(left.boneTracks['右足ＩＫ'],undefined);
  assert.equal(left.boneTracks['上半身'],clip.boneTracks['上半身']);
  near(sampleBoneTrack(left.boneTracks['左足ＩＫ'],10)!.rotation.w,1);
  const added=apply(left,{leftFootIk:{position_x:1},rightFootIk:{position_z:-3}},'add').clip;
  near(rigPose(rig,added,10)('左足ＩＫ').p.x,0);
  near(rigPose(rig,added,10)('左足ＩＫ').p.y,2);
  near(rigPose(rig,added,10)('右足ＩＫ').p.z,-3);
  assert.deepEqual(apply(added,{leftFootIk:{position_y:0}},'add').clip,added);
  assert.throws(()=>apply(clip,{leftFootIk:{elbow_flex:1}}));
});
