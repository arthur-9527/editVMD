import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyClip } from '../src/doc/types.ts';
import { makeBoneKeyframe } from '../src/doc/clip-ops.ts';
import { newProjectWith } from '../src/doc/project.ts';
import { resolveMotion } from '../src/doc/motion-target.ts';
import { DraftSession, applyMotion } from '../src/doc/motion-draft.ts';
import { rigPose, type RigBone } from '../src/doc/hand-refine.ts';
import { writeVmd, parseVmd } from '../src/io/vmd.ts';
import { comparePose, findRaises, measurePose, poseEdit, poseRig } from '../src/doc/pose-refinement.ts';
import { inspectPose, previewPose } from '../src/ai/pose-tools.ts';
import type { EngineHostHandle } from '../src/engine/EngineHost.tsx';

function fixture() {
  const rig:RigBone[]=[];
  const append=(name:string,parentIndex:number,bindTranslation:[number,number,number])=>rig.push({name,parentIndex,bindTranslation})-1;
  append('上半身',-1,[0,0,0]);
  append('上半身２',0,[0,1,0]);
  append('首',1,[0,1,0]);
  append('頭',2,[0,1,0]);
  for(const side of ['左','右']) {
    const h=side==='左'?1:-1;
    const shoulder=append(side+'肩',0,[h,1,0]);
    const arm=append(side+'腕',shoulder,[h,0,0]);
    const elbow=append(side+'ひじ',arm,[h,0,0]);
    const wrist=append(side+'手首',elbow,[0,1,0]);
    for(const [i,finger] of [...'親人中薬小'].entries()) {
      let parent=wrist;
      const joints=finger==='親'?'０１２':'１２３';
      for(const [j,key] of [...joints].entries()) {
        const name=side+finger+'指'+key;
        parent=append(name,parent,j===0?[h*.2,0,(i-2)*.1]:[h*.1,0,0]);
      }
    }
    append(side+'足首',0,[h,-1,0]);
  }
  const clip=emptyClip();
  clip.frameCount=60;
  for(const name of ['上半身','上半身２','首','頭','左肩','左腕','左ひじ','左手首','右肩','右腕','右ひじ','右手首']) {
    clip.boneTracks[name]=[0,30,60].map(frame=>makeBoneKeyframe(name,frame));
  }
  const project=newProjectWith('姿势测试',clip);
  const state={project,clip,activeClipId:project.library[0].id,model:{},rig};
  const names=rig.map(b=>b.name);
  const engine={
    getSkeleton:()=>rig,
    getRealBoneNames:()=>names,
    getBoneMap:()=>({mapping:{}}),
    sampleFrame:(sampled:typeof clip,frame:number)=>{
      const read=rigPose(rig,sampled,frame);
      const positions=new Float32Array(names.flatMap(n=>{
        const {x,y,z}=read(n).p;
        return [x,y,z];
      }));
      return {positions,evaluatedFrame:frame};
    },
  } as unknown as EngineHostHandle;
  return {rig,clip,state,engine,names};
}

test('poseRig exposes valid standard controls and blocks duplicate, unmapped and shared bones',()=>{
  const {rig,names}=fixture();
  const good=poseRig(rig,names);
  assert.equal(good.index('左腕'),rig.findIndex(b=>b.name==='左腕'));
  assert.equal(good.arms.find(a=>a.side==='左')?.chainError,undefined);
  assert.deepEqual(good.arms.find(a=>a.side==='左')?.missingFingers,[]);
  assert.ok(good.joints.includes('上半身'));

  const duplicate=poseRig([...rig,{...rig[good.index('左腕')]}],names);
  assert.equal(duplicate.index('左腕'),-1);
  assert.ok(duplicate.arms.find(a=>a.side==='左')?.chainError);

  const noWrist=poseRig(rig,names.filter(n=>n!=='左手首'));
  assert.ok(noWrist.arms.find(a=>a.side==='左')?.chainError);
  assert.equal(noWrist.arms.find(a=>a.side==='右')?.chainError,undefined);

  const shared=poseRig(rig,[...names,'mapped-arm'],{左腕:'mapped-arm',右腕:'mapped-arm'});
  assert.equal(shared.index('左腕'),-1);
  assert.equal(shared.index('右腕'),-1);
});

test('poseEdit validates joint, wrist, hand-shape and local-retime requests',()=>{
  const {rig,names,clip}=fixture(),model=poseRig(rig,names);
  assert.deepEqual(poseEdit('adjust_joint_pose',{start:10,end:20,bone:'上半身',axis:'y',degrees:12},model,clip),
    {start:10,end:20,fade:5,op:'adjust_joint_pose',bones:['上半身'],axis:'y',rotationDeg:12});
  assert.throws(()=>poseEdit('adjust_joint_pose',{start:10,end:20,bone:'上半身',axis:'y',degrees:46},model,clip),/±45/);
  assert.throws(()=>poseEdit('adjust_joint_pose',{start:10,end:20,bone:'左足首',axis:'y',degrees:10},model,clip),/控制骨/);
  assert.throws(()=>poseEdit('orient_palm',{start:10,end:20,side:'左',axis:'z',degrees:31},model,clip),/±30/);
  assert.deepEqual(poseEdit('move_effector',{start:10,end:20,side:'左',x:.05},model,clip).vector,{x:.05,y:0,z:0});
  assert.throws(()=>poseEdit('move_effector',{start:10,end:20,side:'左',x:.101},model,clip),/10%/);
  assert.equal(poseEdit('set_hand_shape',{start:10,end:20,side:'双',preset:'victory'},model,clip).preset,'victory');
  assert.throws(()=>poseEdit('set_hand_shape',{start:10,end:20,side:'左',preset:'fist'},model,clip,[
    {op:'thumbs_up',side:'左',start:12,end:18},
  ]),/重叠/);
  const retime=poseEdit('retime_body_part',{start:10,end:20,side:'左',speed:.5,anchor:50},model,clip);
  assert.equal(retime.op,'retime');
  assert.deepEqual(retime.bones,['左肩','左腕','左ひじ','左手首']);
  assert.throws(()=>poseEdit('retime_body_part',{start:10,end:20,side:'左',speed:1,anchor:50},model,clip),/变速/);
  assert.throws(()=>poseEdit('move_effector',{start:10,end:20,side:'左',x:.02,sourceId:'other'},model,clip),/来源/);
});

test('measurePose reports world-space arm metrics and comparePose deltas',()=>{
  const {rig,names}=fixture(),model=poseRig(rig,names),positions=new Float32Array(rig.length*3);
  const put=(name:string,x:number,y:number,z:number)=>{
    const i=model.index(name)*3;
    positions.set([x,y,z],i);
  };
  put('左肩',0,-1,0); put('左腕',0,0,0); put('左ひじ',1,0,0); put('左手首',1,1,0);
  put('左人指１',2,2,0); put('左中指１',1,2,0); put('左小指１',0,2,0);
  put('右肩',0,-1,0); put('右腕',0,0,0); put('右ひじ',-1,0,0); put('右手首',-1,1,0);
  put('右人指１',-2,2,0); put('右中指１',-1,2,0); put('右小指１',0,2,0);
  const before=measurePose(model,positions);
  assert.equal(before.左?.armLength,2);
  assert.equal(before.左?.elbowFlexDeg,90);
  assert.equal(before.左?.shoulderReference,'左肩');
  assert.ok(before.左?.palmNormalEstimate);
  const moved=positions.slice();
  moved[model.index('左手首')*3]+=0.25;
  const after=measurePose(model,moved);
  assert.ok((comparePose(before,after).左?.wristDelta.x??0)>.24);
  assert.ok((comparePose(before,after).pointDrift['左足首']??0)===0);
  moved[0]=Number.NaN;
  assert.throws(()=>measurePose(model,moved),/骨点无效/);
});

test('findRaises returns candidate segments and never claims semantic wave count',()=>{
  const relative=[-.5,-.4,0,.1,0,-.4,-.5,-.4,0,.1,0,-.4];
  const samples=relative.map((y,frame)=>({frame,arm:{armLength:2,wristFromShoulder:{x:0,y:y*2,z:0}}}));
  const result=findRaises(samples);
  assert.equal(result.gestures.length,2);
  assert.equal(result.completeRaises,2);
  assert.equal(result.requiresConfirmation,true);
  assert.match(result.basis,/不是语义挥手次数/);
  assert.equal(findRaises(samples.slice(1)).completeRaises,2);
  assert.equal(findRaises(samples.slice(2)).completeRaises,1);
  assert.throws(()=>findRaises(samples.filter(s=>s.frame!==4)),/连续有效/);
});

test('previewPose shares a versioned candidate, rejects stale append and supports remove/apply',()=>{
  const {rig,state,engine}=fixture(),session=new DraftSession();
  const target=resolveMotion(state).receipt;
  const first=previewPose('adjust_joint_pose',{target,start:10,end:20,bone:'上半身',axis:'y',degrees:12},state,session,engine,'pose-request');
  assert.equal(first.saved,false);
  assert.equal(session.pending?.operations.length,1);
  const second=previewPose('orient_palm',{target,start:10,end:20,side:'左',axis:'x',degrees:8,
    pendingVersion:first.pendingVersion},state,session,engine,'ignored-retry-id');
  assert.notEqual(second.pendingVersion,first.pendingVersion);
  assert.equal(session.pending?.operations.length,2);
  const intact=session.pending;
  assert.throws(()=>previewPose('move_effector',{target,start:10,end:20,side:'左',x:.02,
    pendingVersion:first.pendingVersion},state,session,engine,'pose-request'),/候选版本/);
  assert.equal(session.pending,intact);

  session.run(state,'pose-request',second.pendingVersion,'remove',()=>{},1);
  assert.equal(session.pending?.operations.length,1);
  const pending=session.pending!;
  const applied=applyMotion(state,pending,'精修');
  assert.equal(applied.project.library.length,2);
  assert.equal(applied.project.library[0],state.project.library[0]);
  assert.equal(applied.project.library[1].clip.provenance?.operations.length,1);
  session.run(state,'pose-request',pending.receipt.draft.version,'remove',assert.fail,0);
  assert.equal(session.pending,undefined);
});

test('XYZ 移腕、转掌、手型共享候选；原件不变，VMD 往返保留腕点和掌向',async()=>{
  const {rig,clip,state,engine}=fixture(),session=new DraftSession();
  const original=structuredClone(clip);
  const target=resolveMotion(state).receipt;
  const args={target,start:10,end:30,side:'左',fade:5};
  const inspect=(tool:string,extra={})=>inspectPose(tool,{target,frames:[5,20,35],...extra},state,session,engine,()=>{});
  const description=await inspect('describe_rig');
  assert.equal(description.arms.length,2);
  const moved=previewPose('move_effector',{...args,x:.02,y:.05,z:-.03},state,session,engine,'xyz');
  assert.deepEqual(moved.diff.bones.sort(),['左腕','左ひじ','左手首'].sort());
  const {samples}=await inspect('compare_motion',{pendingVersion:moved.pendingVersion});
  assert.deepEqual(samples[1].左.wristDelta,{x:.04,y:.1,z:-.06});
  assert.ok(samples[1].左.palmChangeDeg<.01);
  assert.equal(samples[1].pointDrift['右足首'],0);
  const palm=previewPose('orient_palm',{...args,pendingVersion:moved.pendingVersion,axis:'z',degrees:20},state,session,engine,'turn');
  await assert.rejects(inspect('compare_motion',{pendingVersion:moved.pendingVersion}),/候选版本/);
  const shape=previewPose('set_hand_shape',{...args,pendingVersion:palm.pendingVersion,preset:'victory'},state,session,engine,'shape');
  assert.equal(shape.diff.bones.length,18);
  assert.ok(shape.diff.bones.every(n=>n.startsWith('左')));
  assert.deepEqual(shape.diff.morphs,[]);
  assert.deepEqual(shape.diff.ik,[]);
  assert.equal(shape.diff.visibility,false);
  const after=await inspect('analyze_pose',{pendingVersion:shape.pendingVersion});
  const before=await inspect('analyze_pose');
  for(const i of [0,2]) assert.deepEqual(after.samples[i],before.samples[i]);
  assert.deepEqual(after.samples[1].右,before.samples[1].右);
  const output=parseVmd(writeVmd(session.pending!.edited)).clip;
  for(let frame=0;frame<=60;frame++) {
    const wrist=rigPose(rig,output,frame)('左手首');
    const t=Math.max(0,Math.min(1,(frame-10)/5,(30-frame)/5)),weight=t*t*(3-2*t);
    assert.ok(Math.hypot(wrist.p.x-3-.04*weight,wrist.p.y-2-.1*weight,wrist.p.z+.06*weight)<1e-5);
    const half=weight*10*Math.PI/180;
    assert.ok(Math.abs(wrist.q.z*Math.sin(half)+wrist.q.w*Math.cos(half))>.999999);
  }
  assert.deepEqual(clip,original);
  assert.equal(state.project.library.length,1);
});

test('局部变速覆盖追赶段，按锚点回归，保留另一侧和总时长',()=>{
  const {rig,clip,state,engine}=fixture(),session=new DraftSession();
  const target=resolveMotion(state).receipt;
  const args={target,start:10,end:20,side:'右',speed:.5,anchor:50};
  for(const key of clip.boneTracks['右腕']) key.rotation={x:0,y:0,z:Math.sin(key.frame/100),w:Math.cos(key.frame/100)};
  const result=previewPose('retime_body_part',args,state,session,engine,'time');
  assert.equal(result.steps[0].end,50);
  const edited=session.pending!.edited;
  assert.equal(edited.frameCount,clip.frameCount);
  assert.equal(edited.boneTracks['左腕'],clip.boneTracks['左腕']);
  for(const [out,input] of [[0,0],[10,10],[20,15],[30,20],[50,50],[60,60]]) {
    const actual=rigPose(rig,edited,out)('右腕').q;
    const expected=rigPose(rig,clip,input)('右腕').q;
    assert.ok(Math.abs(actual.z-expected.z)<1e-5);
  }
});

test('事件工具支持取消；禁止越界、错误版本、换模型和不可达腕点',async()=>{
  const {state,engine,rig}=fixture(),session=new DraftSession();
  const target=resolveMotion(state,{kind:'clip',id:state.activeClipId,from:10,to:31}).receipt;
  const args={target,from:10,to:30,side:'左'};
  await assert.rejects(inspectPose('find_motion_events',args,state,session,engine,()=>{throw Error('取消');}),/取消/);
  await assert.rejects(inspectPose('analyze_pose',{target,frames:[31]},state,session,engine,()=>{}),/越界/);
  const move={target,side:'左',x:.05,start:10,end:30};
  assert.throws(()=>previewPose('move_effector',{...move,start:9},state,session,engine,'bad'),/越界/);
  assert.throws(()=>previewPose('move_effector',move,{...state,model:{}},session,engine,'bad'),/模型已变更/);
  rig.find(b=>b.name==='左手首')!.bindTranslation=[1,0,0];
  assert.throws(()=>previewPose('move_effector',move,state,session,engine,'bad'),/超出臂长/);
  assert.equal(session.pending,undefined);
});

test('足ＩＫ 位移组要求映射骨和已有足 IK 控制轨',()=>{
  const {rig,names,clip}=fixture(),model=poseRig(rig,names);
  const args={start:0,end:20,fade:2,mode:'set',bodyKeys:[{frame:10,weights:{leftFootIk:{position_x:-1}}}]};
  assert.throws(()=>poseEdit('set_upper_body_pose',args,model,clip),/映射/);
  const bones=[...rig,{name:'左足ＩＫ',parentIndex:-1,bindTranslation:[0,0,0] as [number,number,number]}];
  const model2=poseRig(bones,bones.map(b=>b.name));
  assert.throws(()=>poseEdit('set_upper_body_pose',args,model2,clip),/足 IK 控制轨/);
  clip.boneTracks['左足ＩＫ']=[makeBoneKeyframe('左足ＩＫ',0)];
  assert.equal(poseEdit('set_upper_body_pose',args,model2,clip).op,'set_upper_body_pose');
});

test('analyze_pose 附 local 骨轨位移，缺轨为 null，0 为原位移',async()=>{
  const {clip,state,engine}=fixture(),session=new DraftSession();
  clip.boneTracks['左足ＩＫ']=[0,30,60].map(f=>makeBoneKeyframe('左足ＩＫ',f,{translation:{x:f/30,y:0,z:0}}));
  const {samples}=await inspectPose('analyze_pose',{target:resolveMotion(state).receipt,frames:[30]},state,session,engine,()=>{});
  assert.deepEqual(samples[0].local.leftFootIk,{x:1,y:0,z:0});
  assert.equal(samples[0].local.center,null);
  assert.equal(samples[0].local.rightFootIk,null);
});
