import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { motionPmx, skeleton, turnAndWalk } from './motion-codec-fixture.mts';
import { createGeneratedMotion } from '../src/ai/motion-creation.ts';
import { experiments, fourSteps, oneStep } from '../src/doc/motion-codec/examples.ts';
import { runExperiment } from '../src/doc/motion-codec/experiment.ts';
import { calibrate, decodeMotionWeights } from '../src/doc/motion-codec/decoder.ts';
import { emptyClip, type Clip, type Quat4 } from '../src/doc/types.ts';
import { makeBoneKeyframe, sampleBoneTrack } from '../src/doc/clip-ops.ts';
import { restPose } from '../src/doc/initial-pose.ts';
import { add, identity, inv, length, mul, rigPose, sub, turn } from '../src/doc/hand-refine.ts';
import { eulerDegToQuat } from '../src/lib/animation.ts';
import { motionRotationChannels, rotationChannels } from '../src/doc/upper-body-pose.ts';
import { parseVmd, writeVmd } from '../src/io/vmd.ts';
import { runReconstruction } from '../src/doc/motion-codec/reconstruction.ts';
import { encodeMotionWeights } from '../src/doc/motion-codec/encoder.ts';
import { poseRig } from '../src/doc/pose-refinement.ts';
import { handLabels, handSections, sectionOptions } from '../src/doc/hand-section.ts';
import { sectionMesh } from '../src/engine/section-mesh.ts';

// 两个旋转之间的夹角（度），用于重建误差断言。
const angleDeg = (a: Quat4, b: Quat4) =>
  Math.acos(Math.min(1, Math.abs(a.x*b.x+a.y*b.y+a.z*b.z+a.w*b.w) /
    (Math.hypot(a.x,a.y,a.z,a.w)*Math.hypot(b.x,b.y,b.z,b.w)))) * 360 / Math.PI;

// reze-engine 0.70 的包内相对 ESM 引用省略 .js。仅在导入该包时补齐。
const hook=registerHooks({resolve(specifier,context,next) {
  const internal=context.parentURL?.includes('/reze-engine/dist/')&&/^\.\.?\//.test(specifier);
  if (!internal||specifier.endsWith('.js')) return next(specifier,context);
  const file=new URL(specifier+'.js',context.parentURL);
  return next(specifier+(existsSync(file)?'.js':'/index.js'),context);
}});
const {PmxLoader,boneMarkerPositions}=await import('reze-engine');
const {EngineClipStore}=await import('../src/engine/clip-store.ts');
hook.deregister();

// 默认只有可再分发的 PMX；绝不扫描用户模型目录。可显式传入授权测试模型。
const variant=skeleton(false,1.1);
for (const b of variant) {
  if (b.name.endsWith('ひざ')) b.bindTranslation[1]-=.45;
  if (b.name.endsWith('足首')) b.bindTranslation[1]+=.45;
}
const sources=new Map([['standard',motionPmx(skeleton())],['parented',motionPmx(skeleton(true,1.25))],['proportions',motionPmx(variant)]]);
if (process.env.MOTION_TEST_PMX) sources.set('provided',Uint8Array.from(readFileSync(process.env.MOTION_TEST_PMX)).buffer);
for (const [source,buffer] of sources) {
  const model=PmxLoader.loadFromBuffer(buffer);
  const bones=model.getSkeleton().bones;
  const mapping:Record<string,string>={};
  if(source==='provided'&&bones.some(b=>b.name==='上半身2')&&!bones.some(b=>b.name==='上半身3')) mapping['上半身3']='上半身2';
  const rig={bones,ikEnabled:true,mapping};
  function readPose() {
    return {positions:Float32Array.from(boneMarkerPositions(model)),evaluatedFrame:Math.round(model.getAnimationProgress().current*30)};
  }
  let cached:Clip|undefined;
  function sample(clip:Clip,frame:number) {
    if (cached!==clip) {
      model.loadClip('experiment',new EngineClipStore(clip,n=>mapping[n]??n).getMap());
      cached=clip;
    }
    model.show('experiment');
    model.seek(frame/30);
    model.update(0,true);
    return readPose();
  }
  function play(clip:Clip,frame:number) {
    if (!frame) {
      model.loadClip('sequential',new EngineClipStore(clip).getMap());
      model.play('sequential',{loop:false});
    }
    model.update(frame?1/30:0,true);
    return readPose();
  }
  test(`${source} / heading_leg 右转后走三步：VMD 回放足首落点与脚尖`,t=>{
    const space=calibrate(rig);
    const clip=parseVmd(writeVmd(createGeneratedMotion(turnAndWalk,rig).clip)).clip;
    const point=(positions:Float32Array,name:string)=>{
      const i=3*bones.findIndex(b=>b.name===name);
      assert.ok(i>=0,name);
      return {x:positions[i],y:positions[i+1],z:positions[i+2]};
    };
    const start=sample(clip,0).positions;
    const after=sample(clip,32).positions;
    for (const [frame,side,travel] of [[48,'右',.16],[64,'左',.32],[80,'右',.48]] as const) {
      const positions=sample(clip,frame).positions;
      const delta=space.project(sub(point(positions,side+'足首'),point(after,side+'足首')));
      assert.ok(Math.abs(delta.right-travel)<.01&&Math.abs(delta.forward)<.01,`${frame} ${JSON.stringify(delta)}`);
      const other=side==='左'?'右':'左';
      const fixed=point(sample(clip,frame-16).positions,other+'足首');
      for (const f of [frame-8,frame]) {
        const drift=length(sub(point(sample(clip,f).positions,other+'足首'),fixed))/space.L;
        assert.ok(drift<.01,`${other} ${f} 支撑脚漂移 ${drift}`);
      }
      // 只有实际带脚尖 IK 链时才检验足 IK 转动带来的趾向；保留模型天然外八。
      const tip=bones.findIndex(b=>b.name===side+'つま先');
      if (tip>=0&&bones.some(b=>b.ikTargetIndex===tip)) {
        const toe=(p:Float32Array)=>sub(point(p,side+'つま先'),point(p,side+'足首'));
        const a=toe(start),b=toe(positions);
        const yaw=Math.atan2(a.z*b.x-a.x*b.z,a.x*b.x+a.z*b.z)*180/Math.PI;
        t.diagnostic(`${frame} ${side} 落脚=${delta.right.toFixed(3)} 趾向变化=${yaw.toFixed(2)}°`);
        assert.ok(Math.abs(yaw-90)<10,`${side} ${frame} 趾向 ${yaw}`);
      }
    }
  });
  if (source==='provided'&&process.env.MOTION_TEST_VMD) test('provided / V2 实际动作',t=>{
    const clip=parseVmd(Uint8Array.from(readFileSync(process.env.MOTION_TEST_VMD!)).buffer).clip;
    const snapshot=structuredClone(clip);
    const r=runReconstruction(clip,rig,sample,{sparse:true});
    assert.equal(r.kind,'dense');
    assert.deepEqual(clip,snapshot);
    for (const s of r.sparse) {
      t.diagnostic(JSON.stringify('error' in s?s:{level:s.level,reduction:s.reduction,pass:s.report.pass,landings:s.report.landings,extra:s.report.extraDrift}));
      if (process.env.MOTION_EXPECT_R2==='1') assert.ok('report' in s&&s.report.pass);
    }
    if (process.env.MOTION_EXPECT_R2==='1') assert.equal(r.sparse.length,2);
    for (const {name,angle,position,candidateContacts,pass} of [...r.reports,r.sameModel])
      t.diagnostic(JSON.stringify({name,angle,position,candidateContacts,pass}));
    t.diagnostic(JSON.stringify({fallback:r.fallback,elbow:r.overflow.filter(x=>x.group==='right'&&x.part==='ひじ')}));
    assert.ok(r.reports[0].pass&&r.sameModel.pass);
    if(process.env.MOTION_EXPECT_PURE==='1') {
      for(const report of r.reports.slice(1)) {
        assert.ok(report.pass,JSON.stringify(report));
        assert.ok(report.checks.every(x=>x.ok));
        assert.ok(report.orientation.every(x=>x.p95<=10));
      }
    }
  });
  // 掌心剖面：只在授权模型下注册；掌轴与轮廓必须随骨姿态更新。
  if (source==='provided'&&process.env.MOTION_TEST_PMX) test(`${source} / PMX palm sections / 掌轴与剖面随骨更新`,t=>{
    const pose=poseRig(rig.bones,bones.map(b=>b.name),mapping);
    const labels=handLabels({rig:pose.rig,index:pose.index});
    const options=sectionOptions({frame:0,side:'左'});
    const at=(p:Float32Array,name:string)=>{
      const i=3*bones.findIndex(b=>b.name===name);
      assert.ok(i>=0,name);
      return {x:p[i],y:p[i+1],z:p[i+2]};
    };
    const mid=(p:Float32Array,side:'左'|'右')=>{
      const a=at(p,side+'手首'),b=at(p,side+'中指１');
      return {x:(a.x+b.x)/2,y:(a.y+b.y)/2,z:(a.z+b.z)/2};
    };
    // sectionMesh 只在本次求值窗口内读取；转腕后必须重新取网格。
    const sections=(positions:Float32Array)=>{
      const mesh=sectionMesh(model,labels);
      const check=(side:'左'|'右')=>{
        const s=handSections(mesh,positions,pose.index,{...options,side});
        const error=length(sub(s.origin,mid(positions,side)));
        assert.ok(error<1e-5,`${side}掌心偏移 ${error}`);
        const counts=s.panels.map(p=>p.lines.filter(l=>l.part===side).length);
        assert.equal(counts.length,2);
        assert.ok(counts.every(n=>n>0),`${side}手轮廓缺失 ${counts}`);
        t.diagnostic(JSON.stringify({side,counts,error}));
        return s;
      };
      return {left:check('左'),right:check('右')};
    };
    const first=sections(sample(emptyClip(),0).positions);
    const clip=emptyClip();clip.frameCount=1;
    clip.boneTracks['左手首']=[makeBoneKeyframe('左手首',0,{rotation:eulerDegToQuat(0,0,25)})];
    const turned=sample(clip,0);
    const second=sections(turned.positions);
    assert.ok(length(sub(second.right.origin,first.right.origin))<1e-5);
    const moved=Math.hypot(second.left.origin.x-first.left.origin.x,second.left.origin.y-first.left.origin.y,second.left.origin.z-first.left.origin.z);
    assert.ok(moved>1e-4,String(moved));
    t.diagnostic(JSON.stringify({originShift:moved,turnedLines:second.left.panels.map(p=>p.lines.length)}));
  });
  for (const [name,ir] of Object.entries(experiments)) test(`${source} PMX / ${name} / IK + VMD`,t=>{
    const {before,after,roundtrip,diagnostics}=runExperiment(ir,rig,sample);
    const last=after.trajectory.at(-1)!;
    t.diagnostic(JSON.stringify({L:diagnostics.legLength,reach:diagnostics.maxReach,drift:before.drift,
      reloadedDrift:after.drift,residual:after.residual,roundtrip,center:last.center.forward,
      left:last.left.forward,right:last.right.forward,peak:after.trajectory[12].right.up}));
    if (ir===oneStep||ir===fourSteps) {
      const seq=runExperiment(ir,rig,play);
      let maxDifference=0;
      for (const [a,b] of [[before,seq.before],[after,seq.after]]) {
        for (const [f,q] of a.trajectory.entries()) {
          for (const key of ['center','left','right'] as const) {
            const r=b.trajectory[f][key];
            maxDifference=Math.max(maxDifference,Math.hypot(q[key].forward-r.forward,q[key].right-r.right,q[key].up-r.up));
          }
        }
      }
      t.diagnostic(JSON.stringify({maxDifference,sequentialDrift:seq.after.drift}));
      assert.ok(maxDifference<.001);
    }
    t.diagnostic(JSON.stringify({landings:after.landings,driftFrame:after.driftFrame,worstFrame:after.worstFrame}));
    for (const {trajectory:p,frames,landings} of [before,after]) {
      const start=frames[0];
      if (ir===oneStep) {
        assert.deepEqual(landings.map(x=>x.side),['right']);
        assert.ok(Math.abs(landings[0].frame-20)<=1);
        assert.ok(Math.abs(p[12].right.up-.065)<.01);
        assert.ok(Math.abs(p[20].right.forward-.32)<.01);
        assert.ok(Math.abs(p[30].center.forward-.16)<.001);
        // 手臂相对身体摆动；地面系中的右腕随角色整体前进，不能直接比较世界 z。
        const swing=(side:'leftWrist'|'rightWrist')=>
          (frames[20][side].z-frames[20].center.z)-(start[side].z-start.center.z);
        assert.ok(swing('leftWrist')<-.01&&swing('rightWrist')>.01);
        assert.ok(p.slice(20).every(q=>Math.abs(q.right.up)<.01));
      } else if (ir===fourSteps) {
        for (const [f,q] of p.entries()) {
          if (f) assert.ok(q.center.forward>=p[f-1].center.forward-1e-6);
          assert.ok(Math.min(q.left.up,q.right.up)<.01);
        }
        assert.deepEqual(landings.map(x=>x.side),['right','left','right','left']);
        for (const [i,x] of landings.entries()) {
          assert.ok(Math.abs(x.frame-[36,66,96,126][i])<=3);
          assert.ok(Math.abs(x.forward-[.3,.6,.9,.9][i])<.02);
        }
        assert.ok(p.slice(140).every(q=>Math.abs(q.center.forward-.9)<.001&&Math.abs(q.left.forward-.9)<.01&&Math.abs(q.right.forward-.9)<.01));
      } else if (name==='下蹲起立') assert.ok(Math.abs(p[15].center.up+.15)<.001);
      else if (name==='左脚抬放') assert.ok(Math.abs(p[12].left.up-.08)<.01);
      else if (name==='原地踏步') {
        assert.deepEqual(landings.map(x=>x.side),['right','left','right','left']);
        assert.ok(p[12].right.up>.06&&p[34].left.up>.06&&p[56].right.up>.06&&p[78].left.up>.06);
        assert.ok(p.every(q=>Math.abs(q.center.forward)<.001&&Math.abs(q.left.forward)<.01&&Math.abs(q.right.forward)<.01));
      } else if (name==='右臂抬放') {
        assert.ok(frames[14].rightWrist.y>start.rightWrist.y+1);
        assert.ok(Math.abs(frames[14].leftWrist.y-start.leftWrist.y)<.001);
        assert.ok(Math.abs(frames[30].rightWrist.y-start.rightWrist.y)<.001);
      } else if (name==='双臂抬起前倾') {
        assert.ok(frames[18].rightWrist.y>start.rightWrist.y&&frames[18].leftWrist.y>start.leftWrist.y);
      }
    }
  });
  for (const [name,input] of Object.entries(experiments)) test(`${source} / V2 盲测 / ${name}`,t=>{
    const original=parseVmd(writeVmd(decodeMotionWeights(input,rig).clip)).clip;
    const snapshot=structuredClone(original);
    const r=runReconstruction(original,rig,sample);
    assert.deepEqual(original,snapshot);
    assert.equal(r.kind,'dense');
    assert.equal(r.ir.keys.length,original.frameCount+1);
    assert.deepEqual(r.ir.support,[]);
    assert.ok(r.lockedFrames>0);
    assert.deepEqual(r.reports.map(x=>x.name),['R0','R1a','R1b']);
    for (const report of r.reports) {
      assert.ok(report.pass,JSON.stringify(report));
      assert.equal(report.segments.length,r.contacts.length);
      if (input===fourSteps) {
        t.diagnostic(JSON.stringify({name:report.name,angle:report.angle,position:report.position,extra:report.extraDrift,landings:report.landings}));
        assert.deepEqual(report.landings.map(x=>x.side),['right','left','right','left']);
        report.landings.forEach((x,i)=>assert.ok(Math.abs(x.frame-[36,66,96,126][i])<=1));
        assert.ok(Math.abs(r.ir.keys[150].center!.forward!-.9)<.001);
      }
    }
  });
  test(`${source} / R2 四步行走：稀疏权重独立重放、支撑和字节预算`,t=>{
    const original=parseVmd(writeVmd(decodeMotionWeights(fourSteps,rig).clip)).clip;
    const snapshot=structuredClone(original);
    const r=runReconstruction(original,rig,sample,{sparse:true});
    assert.equal(r.kind,'dense');
    assert.deepEqual(original,snapshot);
    assert.deepEqual(r.sparse.map(x=>x.level),['normal','detail']);
    for (const s of r.sparse) {
      if ('error' in s) assert.fail(s.error);
      const {level,denseBytes,sparseBytes,reduction,anchors,channelKeys,report,attempt}=s;
      t.diagnostic(JSON.stringify({level,denseBytes,sparseBytes,reduction,poses:anchors.length,keys:s.ir.keys.length,channelKeys,
        attempt,landings:report.landings,extra:report.extraDrift,max:report.position.max,worst:report.position.frame}));
      assert.ok(report.pass,JSON.stringify(report));
      assert.ok(s.clip);
      assert.equal(s.clip.frameCount,150);
      assert.equal(denseBytes,Buffer.byteLength(JSON.stringify(r.locked)));
      assert.equal(sparseBytes,Buffer.byteLength(JSON.stringify(s.ir)));
      assert.equal(reduction,1-sparseBytes/denseBytes);
      assert.ok(reduction>=.70,`${level} 仅减少 ${reduction*100}%`);
      assert.deepEqual(s.ir.support,r.locked.support);
      assert.deepEqual(report.landings.map(x=>x.side),['right','left','right','left']);
      report.landings.forEach((x,i)=>assert.ok(Math.abs(x.frame-r.landings[i].frame)<=1));
      assert.ok(report.segments.length>0&&report.segments.every(x=>x.candidate-x.original<=.01));
      assert.ok(report.checks.every(x=>x.ok)&&report.orientation.every(x=>x.p95<=10));
      for (const {from,to} of r.contacts) {
        assert.ok(anchors.includes(from));
        assert.equal(anchors.includes(to),to<=150);
      }
      const rebuilt=decodeMotionWeights(JSON.parse(JSON.stringify(s.ir)),rig,'reconstruct').clip;
      assert.deepEqual(parseVmd(writeVmd(rebuilt)).clip,s.clip);
      const space=calibrate(rig);
      for (let f=140;f<=150;f++) {
        const {positions}=sample(rebuilt,f);
        for (const bone of ['センター','左足首','右足首']) {
          const i=3*bones.findIndex(b=>b.name===bone);
          const p={x:positions[i],y:positions[i+1],z:positions[i+2]};
          assert.ok(Math.abs(space.project(sub(p,rigPose(bones)(bone).p)).forward-.9)<.01);
        }
      }
    }
  });
  test(`${source} / V2 缺轨、纯 FK、IK 切换不生成假足轨`,()=>{
    for (const mode of ['single','fk','off']) {
      const {clip}=decodeMotionWeights(oneStep,rig);
      if (mode==='off') clip.ikTracks['右足ＩＫ'].push({ikName:'右足ＩＫ',frame:12,enabled:false});
      else delete clip.boneTracks['右足ＩＫ'];
      if (mode==='fk') delete clip.boneTracks['左足ＩＫ'];
      const r=runReconstruction(clip,rig,()=>assert.fail('不可重建不应调用引擎'));
      assert.equal(r.kind,'partial');
      assert.ok(r.joints.includes('左腕'));
      assert.ok(!('clip' in r));
    }
  });
  test(`${source} / V2 非零首帧、手臂多轴、超长和错误求值帧`,()=>{
    const {clip}=decodeMotionWeights({...oneStep,lastFrame:0,support:[],keys:[{frame:0,center:{up:-.03},rightFootIk:{up:.08,forward:.1},weights:{right:{arm_up:.4,arm_back:.3,arm_in:.2}}}]},rig);
    const r=encodeMotionWeights(clip,rig);
    assert.equal(r.kind,'dense');
    const k=r.ir.keys[0];
    assert.ok(Math.abs(k.rightFootIk!.up!-.08)<1e-6);
    assert.ok(Math.abs(k.center!.up!+.03)<1e-6);
    assert.ok(Math.abs(k.weights!.right.arm_back-.3)<1e-5);
    assert.ok(Math.abs(k.weights!.right.arm_in-.2)<1e-5);
    assert.throws(()=>encodeMotionWeights({...clip,frameCount:601},rig),/600/);
    assert.throws(()=>runReconstruction(clip,rig,()=>({positions:new Float32Array(),evaluatedFrame:1})),/未到达/);
  });
  test(`${source} / IK 显式关闭与启用的实际响应不同`,()=>{
    const {clip}=decodeMotionWeights(oneStep,rig);
    const i=rig.bones.findIndex(b=>b.name==='右足首')*3+2;
    const on=sample(clip,20).positions[i];
    const off=structuredClone(clip);
    off.ikTracks['右足ＩＫ'][0].enabled=false;
    assert.ok(Math.abs(on-sample(off,20).positions[i])>.2);
  });
  // 手写短片段：不经过 decoder/examples，只用 emptyClip + makeBoneKeyframe + restPose。
  test(`${source} / V2 手写短片段 / R1a 保微动、R1b 锁稳定支撑`,()=>{
    const rest=rigPose(rig.bones);
    const leg=(p:string)=>length(sub(rest(p+'足').p,rest(p+'ひざ').p))+length(sub(rest(p+'ひざ').p,rest(p+'足首').p));
    const L=(leg('左')+leg('右'))/2;
    const last=8,crouch=.08*L,noise=.00002*L;
    const clip=emptyClip();
    clip.frameCount=last;
    clip.ikTracks['左足ＩＫ']=[{ikName:'左足ＩＫ',frame:0,enabled:true}];
    clip.ikTracks['右足ＩＫ']=[{ikName:'右足ＩＫ',frame:0,enabled:true}];
    const arms=['左腕','左ひじ','右腕','右ひじ'];
    for (const name of arms) clip.boneTracks[name]=[];
    const neutral=restPose(rig.bones,'stand',[]);
    for (let f=0;f<=last;f++) {
      // 手臂保持中立站姿，不引入上身权重
      for (const name of arms) clip.boneTracks[name].push(makeBoneKeyframe(name,f,{rotation:neutral[name]}));
      const poseClip=emptyClip();
      for (const name of arms) poseClip.boneTracks[name]=[makeBoneKeyframe(name,f,{rotation:neutral[name]})];
      // 中心下蹲：世界目标按父链换算为局部平移
      const cp=rigPose(rig.bones,poseClip,f)('センター');
      const centerTarget=add(rest('センター').p,{x:0,y:-crouch,z:0});
      poseClip.boneTracks['センター']=[makeBoneKeyframe('センター',f,{translation:turn(inv(cp.parent),sub(centerTarget,cp.p))})];
      (clip.boneTracks['センター']??=[]).push(poseClip.boneTracks['センター'][0]);
      // 右脚在奇数帧相对静止控制点水平移动 0.00002L，偶数帧回原位。
      const pose=rigPose(rig.bones,poseClip,f);
      for (const ik of ['左足ＩＫ','右足ＩＫ']) {
        const delta={x:ik==='右足ＩＫ'&&f%2?noise:0,y:0,z:0};
        const k=pose(ik);
        const local=turn(inv(k.parent),sub(add(rest(ik).p,delta),k.p));
        assert.ok(Number.isFinite(length(local)),`${ik} 第 ${f} 帧父链换算无效`);
        (clip.boneTracks[ik]??=[]).push(makeBoneKeyframe(ik,f,{translation:local}));
      }
    }
    const r=runReconstruction(parseVmd(writeVmd(clip)).clip,rig,sample);
    assert.equal(r.kind,'dense');
    assert.ok(r.contacts.length>0,JSON.stringify(r.contacts));
    assert.ok(r.locked.support.length>0&&r.lockedFrames>0,JSON.stringify({support:r.locked.support,lockedFrames:r.lockedFrames}));
    const r1a=r.reports.find(x=>x.name==='R1a')!,r1b=r.reports.find(x=>x.name==='R1b')!;
    // R1a 保留微动：中心下蹲与足部噪声尺度的水平位移都未归零
    assert.ok(Math.abs(r.ir.keys[0].center!.up!+.08)<1e-6,String(r.ir.keys[0].center?.up));
    const right=r.ir.keys.map(k=>k.rightFootIk!);
    const spread=Math.max(...right.map(p=>Math.hypot(p.right-right[0].right,p.forward-right[0].forward)));
    assert.ok(spread>0&&spread<.001,String(spread));
    assert.ok(r1a.pass,JSON.stringify(r1a));
    // R1b 锁定稳定支撑：区间内 up 归零、水平钉在区间首帧锚点
    for (const s of r.locked.support) {
      const anchor={left:r.locked.keys[s.from].leftFootIk!,right:r.locked.keys[s.from].rightFootIk!};
      for (let f=s.from;f<s.to;f++) {
        if (s.state==='both'||s.state==='right') assert.deepEqual(r.locked.keys[f].rightFootIk,{...anchor.right,up:0});
        if (s.state==='both'||s.state==='left') assert.deepEqual(r.locked.keys[f].leftFootIk,{...anchor.left,up:0});
      }
    }
    assert.ok(r.locked.support.some(s=>s.state==='both'||s.state==='right'));
    assert.ok(r1b.pass,JSON.stringify(r1b));
  });
  test(`${source} / V2 reconstruct 地面容差 0.1 模型单位精确阈值`,()=>{
    const space=calibrate(rig),L=space.L;
    const ir={version:1,fps:30,lastFrame:0,base:'neutral',space:'start_leg',interpolation:'linear',
      keys:[{frame:0,center:{up:-.08},rightFootIk:{up:-.1/L}}],support:[]};
    // reconstruct：单帧下蹲无支撑，精确阈值 -0.1/L 接受；世界高度原样保留，无夹取或取整。
    const {clip}=decodeMotionWeights(ir,rig,'reconstruct');
    const pose=rigPose(rig.bones,clip,0),ik=pose('右足ＩＫ');
    assert.ok(Math.abs(ik.p.y-space.right.anchor.y+.1)<1e-6,String(ik.p.y-space.right.anchor.y));
    // 保留绑定偏移及父链，仅去掉右足 IK 的局部平移，再验算目标。
    const base=rigPose(rig.bones,{...clip,boneTracks:{...clip.boneTracks,'右足ＩＫ':[]}},0)('右足ＩＫ');
    const local=clip.boneTracks['右足ＩＫ'][0].translation;
    assert.ok(length(sub(ik.p,add(base.p,turn(base.parent,local))))<1e-6);
    // 超出容差 0.001 模型单位即拒绝；默认 generate 模式保持 V1 严格穿地错误，协议版本不变。
    assert.throws(()=>decodeMotionWeights({...ir,keys:[{frame:0,center:{up:-.08},rightFootIk:{up:-.101/L}}]},rig,'reconstruct'),/right 第 0 帧.*容差/);
    assert.throws(()=>decodeMotionWeights(ir,rig),/足部目标穿地/);
    assert.throws(()=>decodeMotionWeights({...ir,version:2},rig,'reconstruct'),/version/);
  });
  test(`${source} / V2 补充轴 / ひじ X 独立 ±180 归一、溢出报告与不限幅重建`,()=>{
    // 补充轴只进入编解码表；V1 编辑器表保持不变。
    assert.ok(motionRotationChannels.some(c=>c.positive==='elbow_swing_up'&&c.max===180));
    assert.ok(!rotationChannels.some(c=>c.positive==='elbow_swing_up'||c.positive==='shoulder_twist_in'||c.positive==='wrist_twist_in'));
    const {clip}=decodeMotionWeights(oneStep,rig);
    // 左ひじ绕基 x（世界 -z）转 90°：独立归一化为 elbow_swing_down 0.5，不经椭圆限幅。
    const rotated=structuredClone(clip);
    const neutral=restPose(rig.bones,'stand',[]);
    for (const k of rotated.boneTracks['左ひじ']) k.rotation=mul(neutral['左ひじ']??identity,eulerDegToQuat(0,0,-90));
    const r=encodeMotionWeights(rotated,rig);
    assert.equal(r.kind,'dense');
    const w=r.ir.keys[0].weights?.left;
    assert.ok(Math.abs((w?.elbow_swing_down??0)-.5)<.01,String(w?.elbow_swing_down));
    assert.ok(r.overflow.some(o=>o.group==='left'&&o.part==='ひじ'&&o.axis==='x'&&o.bound===180));
    const net=(c:Clip)=>mul(inv(neutral['左ひじ']??identity),sampleBoneTrack(c.boneTracks['左ひじ'],10)?.rotation??identity);
    const back=decodeMotionWeights(r.ir,rig,'reconstruct').clip;
    assert.ok(angleDeg(net(rotated),net(back))<1,String(angleDeg(net(rotated),net(back))));
    // 用超过腕部摆动上限的实际短弧验证溢出，避免 200° 被等价表示为 -160°。
    const over=structuredClone(rotated);
    over.boneTracks['左手首']=[makeBoneKeyframe('左手首',0,{rotation:eulerDegToQuat(0,0,-90)})];
    const r2=encodeMotionWeights(over,rig);
    assert.equal(r2.kind,'dense');
    assert.ok(r2.overflow.some(o=>o.group==='left'&&o.part==='手首'&&o.value>o.bound),JSON.stringify(r2.overflow));
    const result=runReconstruction(over,rig,sample);
    assert.equal(result.kind,'dense');
    assert.ok(result.fallback.includes('左手首'));
    assert.ok(!result.reports[1].pass);
    assert.ok(result.reports[1].orientation.some(x=>x.bone==='左手首'&&x.p95>10));
    assert.deepEqual(result.sameModelClip.boneTracks['左手首'],over.boneTracks['左手首']);
  });
  test(`${source} / V2 躯干共享映射不漏算、不重复，素材量程不进入生成`,()=>{
    const {clip}=decodeMotionWeights(oneStep,rig);
    const alias='上半身3';
    const mapped={...rig,mapping:{[alias]:'上半身'}};
    const q=eulerDegToQuat(6,8,3);
    clip.boneTracks['上半身']=[makeBoneKeyframe('上半身',0,{rotation:q})];
    clip.boneTracks[alias]=[makeBoneKeyframe(alias,0,{rotation:q})];
    const r=encodeMotionWeights(clip,mapped);
    assert.equal(r.kind,'dense');
    assert.equal(r.ir.swingRange,'capture');
    assert.throws(()=>decodeMotionWeights({...oneStep,swingRange:'capture'},rig),/素材量程/);
    const out=decodeMotionWeights(r.ir,mapped,'reconstruct').clip;
    assert.ok(!out.boneTracks[alias]);
    assert.ok(angleDeg(out.boneTracks['上半身'][0].rotation,mul(q,q))<.01);
    assert.deepEqual(clip.boneTracks[alias][0].rotation,q);
  });
  test(`${source} / V2 逐节修正 / 躯干头部独立旋转、密集重建与 V1 拒绝`,()=>{
    const {clip}=decodeMotionWeights(oneStep,rig);
    const src=structuredClone(clip);
    // 总角度 35°，标准分配 14°/21°，两节都需要修正。
    for (const name of ['首','頭']) src.boneTracks[name]=[makeBoneKeyframe(name,0,{rotation:eulerDegToQuat(name==='首'?5:30,0,0)})];
    const r=encodeMotionWeights(src,rig);
    assert.equal(r.kind,'dense');
    for (const k of r.ir.keys) {
      assert.ok(k.corrections?.['頭'],`第 ${k.frame} 帧缺少头部修正`);
      for (const bone of Object.keys(k.corrections!))
        assert.ok(!/^(左|右)(腕|ひじ|手首|肩)$/.test(bone),`${bone} 不应有逐节修正`);
    }
    // 重建后头部局部旋转精确恢复（30° 在 ±180° 界内，不裁剪）。
    const back=decodeMotionWeights(r.ir,rig,'reconstruct').clip;
    for (const f of [0,10,20,30]) {
      const a=sampleBoneTrack(src.boneTracks['頭'],f)!.rotation;
      const b=sampleBoneTrack(back.boneTracks['頭'],f)!.rotation;
      assert.ok(angleDeg(a,b)<.1,`第 ${f} 帧头部误差 ${angleDeg(a,b)}°`);
    }
    // V1 生成模式拒绝逐节修正；重建模式拒绝臂部骨名。
    assert.throws(()=>decodeMotionWeights(r.ir,rig),/corrections/);
    assert.throws(()=>decodeMotionWeights(
      {...r.ir,keys:r.ir.keys.map(k=>({...k,corrections:{...k.corrections,左腕:{x:.5,y:0,z:0}}}))},rig,'reconstruct'),/躯干／头部/);
  });
  test(`${source} / V2 同模型复制回填 / 未重建轨保留、源不变与独立对比`,()=>{
    const {clip}=decodeMotionWeights(oneStep,rig);
    clip.morphTracks['眉']=[{morphName:'眉',frame:0,weight:.5}];
    clip.boneTracks['左ひざ']=[makeBoneKeyframe('左ひざ',0,{rotation:identity})];
    const snapshot=structuredClone(clip);
    const r=runReconstruction(clip,rig,sample);
    assert.equal(r.kind,'dense');
    assert.deepEqual(clip,snapshot,'源片段不得被修改');
    assert.deepEqual(r.reports.map(x=>x.name),['R0','R1a','R1b'],'reports 保持原样');
    assert.ok(r.sameModel.pass,JSON.stringify(r.sameModel));
    for (const report of r.reports) assert.equal(report.candidateContacts.length,r.contacts.length);
    // 未重建轨从源补回：新数组、新关键帧，不与源别名。
    assert.equal(r.sameModelClip.morphTracks['眉']?.[0].weight,.5);
    assert.deepEqual(r.sameModelClip.boneTracks['左ひざ'],clip.boneTracks['左ひざ']);
    assert.notEqual(r.sameModelClip.boneTracks['左ひざ'],clip.boneTracks['左ひざ']);
    assert.notEqual(r.sameModelClip.boneTracks['左ひざ'][0],clip.boneTracks['左ひざ'][0]);
    // 被覆盖关节保留解码平移（センター 由控制点重建，不复制源平移）。
    assert.notEqual(r.sameModelClip.boneTracks['センター'],clip.boneTracks['センター']);
  });
}
