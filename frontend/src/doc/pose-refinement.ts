import { advancedWrites } from './pose-tracks.ts';
import { armChain, upperJoint, type RigBone } from './hand-refine.ts';
import { checkHandKeys } from './hand-weights.ts';
import { torsoChain } from './torso-chain.ts';
import { upperBodyEdit } from './upper-body-pose.ts';
import { checkToeKeys } from './toe-pose.ts';
import { initialPoseEdit } from './initial-pose.ts';
import { boneStatus, distance, type Point } from './motion-checks.ts';
import { wristExcursions } from './motion-events.ts';
import type { Edit } from './motion-edit.ts';
import type { Clip } from './types.ts';

export const poseWrites = new Set([...advancedWrites,'adjust_joint_pose','move_effector','orient_palm','set_hand_shape','set_toe_pose','set_upper_body_pose','set_initial_pose','retime_body_part']);
export const poseReads = new Set(['find_support_intervals','find_motion_artifacts','describe_rig','analyze_pose','find_motion_events','compare_motion']);
const sides = ['左','右'] as const;
type Side = typeof sides[number];
const fingers = (s:Side) => [...'親人中薬小'].flatMap(f=>[...(f==='親'?'０１２':'１２３')].map(i=>s+f+'指'+i));

/** 用统一的映射和祖先链检查构建工具能力，缺指不阻塞移动腕点。 */
export function poseRig(rig:RigBone[],real:string[],mapping:Record<string,string|null>={}) {
  const indices=new Map<string,number>();
  rig.forEach(({name},i)=>indices.set(name,indices.has(name)?-1:i));
  const index=(name:string)=>{
    const i=indices.get(name)??-1;
    if(i<0) return -1;
    const status=boneStatus(name,real,mapping);
    return ['identity','mapped'].includes(status.mapping)&&!status.shared.length ? i : -1;
  };
  const joints=[...indices.keys()].filter(n=>upperJoint.test(n)&&index(n)>=0);
  const arms=sides.map(side=>{
    const bones=['肩','腕','ひじ','手首'].map(n=>side+n);
    const missingFingers=fingers(side).filter(n=>index(n)<0);
    let chainError:string|undefined;
    try {
      armChain(rig,side);
      for(const n of bones.slice(1)) if(index(n)<0) throw Error(`请检查映射 ${n}`);
    } catch(error) { chainError=String(error); }
    return {side,bones:bones.filter(n=>index(n)>=0),missingFingers,chainError};
  });
  const referenceBones=['頭','腰','下半身','上半身'].filter(n=>index(n)>=0);
  const feet=sides.map(side=>({side,available:['足','ひざ','足首','足ＩＫ'].map(n=>side+n).filter(n=>index(n)>=0)}));
  const torso=()=>torsoChain(rig,real,mapping);
  let torsoBones:string[]=[],torsoError:string|undefined;
  try { torsoBones=torso().links.map(l=>l.name); } catch(error) { torsoError=String(error); }
  const description={torsoBones,torsoError,referenceBones,feet,center:index('センター')>=0,joints:joints.map(name=>({name,parent:rig[rig[index(name)].parentIndex]?.name??null})),arms,localAxes:['x','y','z'],limits:'可用控制骨，不代表已校准关节限位'};
  return {rig,index,joints,arms,description,torso};
}
export type PoseRig=ReturnType<typeof poseRig>;

/** RPC 参数不能直接透传 Edit（尤其 sourceId、额外骨轨和时间重映射参数）。 */
export function poseEdit(tool:string,args:Record<string,unknown>,model:PoseRig,clip:Clip,previous:Edit[]=[]):Edit {
  const {side,bone,axis,start,end,degrees,speed,anchor,preset}=args;
  if(!poseWrites.has(tool)||advancedWrites.some(name=>name===tool)||args.sourceId!==undefined||args.operations!==undefined) throw Error('不支持的精修操作或来源');
  if(tool==='set_initial_pose') {
    if(previous.some(e=>e.op==='set_initial_pose')) throw Error('候选中已有初始姿势，请撤掉原步骤后重试');
    return initialPoseEdit(args,model.index);
  }
  if(typeof start!=='number'||typeof end!=='number'||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start) throw Error('请指定有效起止帧');
  const fade=args.fade===undefined?Math.min(8,Math.floor((end-start)/2)):args.fade;
  if(typeof fade!=='number'||!Number.isSafeInteger(fade)||(tool!=='retime_body_part'&&(fade<1||fade*2>end-start||end-start>600))) throw Error('区间需 3–601 帧且容纳前后过渡');
  const range={start,end,fade};
  if(tool==='set_upper_body_pose') {
    const edit=upperBodyEdit(args,range,model.rig,model.index,model.torso);
    // 足ＩＫ 位移组沿用 set_toe_pose 授权：映射骨存在且原片已有足 IK 控制轨。
    for(const [group,name] of [['leftFootIk','左足ＩＫ'],['rightFootIk','右足ＩＫ']] as const) {
      if(!edit.bodyKeys?.some(k=>group in k.weights)) continue;
      if(!clip.boneTracks[name]?.length) throw Error(`请检查足 IK 控制轨 ${name}`);
    }
    return edit;
  }
  if(tool==='adjust_joint_pose'||tool==='orient_palm') {
    const limit=tool==='adjust_joint_pose'?45:30;
    if((axis!=='x'&&axis!=='y'&&axis!=='z')||typeof degrees!=='number'||!degrees||Math.abs(degrees)>limit) throw Error(`需要 x/y/z 轴和非零 ±${limit} 度`);
    if(tool==='adjust_joint_pose') {
      if(typeof bone!=='string'||!model.joints.includes(bone)) throw Error('请先用 describe_rig 核对上半身控制骨');
      return {...range,op:tool,bones:[bone],axis,rotationDeg:degrees};
    }
    if(side!=='左'&&side!=='右'&&side!=='双') throw Error('请选择左、右或双手');
    for(const s of sides) if((s===side||side==='双')&&model.index(s+'手首')<0) throw Error(`请检查映射 ${s}手首`);
    return {...range,op:tool,side,axis,rotationDeg:degrees};
  }
  if(tool==='set_toe_pose') {
    if(side!=='左'&&side!=='右'&&side!=='双') throw Error('请选择左、右或双脚');
    for(const s of sides) if(s===side||side==='双') {
      const name=s+'足ＩＫ';
      if(model.index(name)<0||!clip.boneTracks[name]?.length) throw Error(`请检查足 IK 控制轨 ${name}`);
    }
    const conflict=previous.some(e=>e.op==='set_toe_pose'&&(e.side===side||e.side==='双'||side==='双')&&start<e.end!&&end>e.start!);
    if(conflict) throw Error('与候选中已有脚尖调整重叠，请撤掉原步骤或调整区间');
    const {toeKeys}=args;
    checkToeKeys(toeKeys,start,end);
    return {...range,op:tool,side,toeKeys,...(args.toeRange===undefined?{}:{toeRange:'full' as const})};
  }
  if(side!=='左'&&side!=='右'&&side!=='双') throw Error('请选择左、右或双手');
  const selected=model.arms.filter(arm=>side==='双'||arm.side===side);
  if(tool==='set_hand_shape') {
    if(preset!=='custom'&&preset!=='thumbs_up'&&preset!=='victory'&&preset!=='open'&&preset!=='fist') throw Error('手型不支持');
    for(const arm of selected) if(arm.missingFingers.length||model.index(arm.side+'手首')<0) throw Error(`请检查${arm.side}腕及指骨 ${arm.missingFingers.join('、')}`);
    const conflict=previous.some(e=>['set_hand_shape','thumbs_up','finger_pose'].includes(e.op)&&
      (e.side===side||e.side==='双'||side==='双')&&start<e.end!&&end>e.start!);
    if(conflict) throw Error('与候选中已有手型重叠，请撤掉原步骤或调整区间');
    if(preset==='custom') {
      const {handKeys}=args;
      checkHandKeys(handKeys,start,end);
      return {...range,op:tool,side,preset,handKeys};
    }
    if(args.handKeys!==undefined) throw Error('自定义权重请使用 custom 手型');
    return {...range,op:tool,side,preset};
  }
  for(const arm of selected) if(arm.chainError) throw Error(arm.chainError);
  if(tool==='move_effector') {
    const {x=0,y=0,z=0}=args;
    if(typeof x!=='number'||typeof y!=='number'||typeof z!=='number'||![x,y,z].every(v=>Math.abs(v)<=.1)||!(x||y||z)) throw Error('腕点偏移各轴不超过臂长的 10%，不可全为零');
    return {...range,op:tool,side,vector:{x,y,z}};
  }
  if(previous.some(e=>e.op!=='retime')) throw Error('请先调整节奏再试改姿势');
  if(typeof speed!=='number'||!(speed>=.5&&speed<=2)||Math.round((end-start)/speed)===end-start||typeof anchor!=='number'||!Number.isSafeInteger(anchor)||anchor<=Math.max(end,start+Math.round((end-start)/speed))) throw Error('变速需有效的 0.5–2 倍速度，锚点应预留补偿空间');
  const bones=selected.flatMap(arm=>{
    const tracks=arm.bones.filter(n=>clip.boneTracks[n]?.length);
    if(!tracks.length) throw Error(`${arm.side}臂没有可变速的轨道`);
    return tracks;
  });
  return {op:'retime',side,start,end,bones,speed,anchor};
}

const sub=(a:Point,b:Point)=>({x:a.x-b.x,y:a.y-b.y,z:a.z-b.z});
const dot=(a:Point,b:Point)=>a.x*b.x+a.y*b.y+a.z*b.z;
const norm=(a:Point)=>Math.hypot(a.x,a.y,a.z);
const scale=(a:Point,k:number)=>({x:a.x*k,y:a.y*k,z:a.z*k});
const cross=(a:Point,b:Point)=>({x:a.y*b.z-a.z*b.y,y:a.z*b.x-a.x*b.z,z:a.x*b.y-a.y*b.x});
const round=(n:number)=>Math.round(n*100000)/100000;
const xyz=(p:Point)=>({x:round(p.x),y:round(p.y),z:round(p.z)});
const angle=(a:Point,b:Point)=>round(Math.acos(Math.min(1,Math.max(-1,dot(a,b)/(norm(a)*norm(b)))))*180/Math.PI);

/** 只使用运行时求值后的世界骨点。掌面由指根平面估计，不冒充腕骨世界四元数。 */
export function measurePose(model:PoseRig,positions:ArrayLike<number>) {
  const get=(name:string)=>{
    const i=model.index(name)*3;
    if(i<0||i+2>=positions.length) return null;
    const p={x:positions[i],y:positions[i+1],z:positions[i+2]};
    if(!Number.isFinite(norm(p))) throw Error(`骨点无效 ${name}`);
    return p;
  };
  const arm=(side:Side)=>{
    const a=get(side+'腕'),b=get(side+'ひじ'),w=get(side+'手首');
    if(!a||!b||!w||model.arms.find(m=>m.side===side)?.chainError) return null;
    const upper=sub(b,a),lower=sub(w,b);
    if(Math.min(norm(upper),norm(lower))<1e-6) return null;
    const i=get(side+'人指１'),m=get(side+'中指１'),little=get(side+'小指１');
    const normal=i&&m&&little?cross(sub(i,little),sub(m,w)):null;
    const shoulder=get(side+'肩');
    return {wrist:xyz(w),armLength:round(norm(upper)+norm(lower)),elbowFlexDeg:angle(upper,lower),
      wristFromShoulder:xyz(sub(w,shoulder??a)),shoulderReference:side+(shoulder?'肩':'腕'),
      palmNormalEstimate:normal&&norm(normal)>1e-7?xyz(scale(normal,(side==='左'?1:-1)/norm(normal))):null};
  };
  const neck=get('首'),base=get('上半身');
  const tilt=neck&&base&&distance(neck,base)>1e-5?angle(sub(neck,base),{x:0,y:1,z:0}):null;
  const points=Object.fromEntries(['頭','首','左足首','右足首'].map(n=>{const p=get(n);return [n,p?xyz(p):null];}));
  return {左:arm('左'),右:arm('右'),torsoTiltFromVerticalDeg:tilt,points};
}

type Pose=ReturnType<typeof measurePose>;
export function comparePose(before:Pose,after:Pose) {
  const arm=(s:Side)=>{
    const a=before[s],b=after[s];
    if(!a||!b) return null;
    return {wristDelta:xyz(sub(b.wrist,a.wrist)),elbowFlexDeltaDeg:round(b.elbowFlexDeg-a.elbowFlexDeg),
      palmChangeDeg:a.palmNormalEstimate&&b.palmNormalEstimate?angle(a.palmNormalEstimate,b.palmNormalEstimate):null};
  };
  const pointDrift=Object.fromEntries(Object.entries(before.points).map(([name,a])=>{
    const b=after.points[name];
    return [name,a&&b?round(distance(a,b)):null];
  }));
  return {左:arm('左'),右:arm('右'),pointDrift};
}

/** 肩高附近进入，明显低于肩才退出；只在同一举手段内统计水平往返。 */
export function findRaises(samples:{frame:number;arm:Pose[Side]}[],threshold=.08) {
  if(!Number.isFinite(threshold)||threshold<=0||threshold>1||!samples.length||samples.length>601) throw Error('需要 1–601 帧和 (0,1] 臂长比例');
  const rows=samples.map(({frame,arm},i)=>{
    if(!arm||!arm.armLength||!Number.isSafeInteger(frame)||frame!==samples[0].frame+i) throw Error('需要连续有效的肩肘腕采样');
    return {frame,...scale(arm.wristFromShoulder,1/arm.armLength)};
  });
  const gestures=[];
  let start=-1,peak=0;
  for(let i=0;i<rows.length;i++) {
    if(start<0&&rows[i].y>=-.15) start=peak=i;
    if(start<0) continue;
    if(rows[i].y>rows[peak].y) peak=i;
    const down=rows[i].y<-.32;
    if(!down&&i+1<rows.length) continue;
    const raised=rows.slice(start,down?i:i+1);
    if(raised.length>=3) {
      const span=(axis:'x'|'z')=>Math.max(...raised.map(p=>p[axis]))-Math.min(...raised.map(p=>p[axis]));
      const axis=span('x')>=span('z')?'x':'z';
      const cycles=wristExcursions(raised.map(p=>({frame:p.frame,relative:p[axis]})),raised[0].frame,raised.at(-1)!.frame,threshold);
      gestures.push({start:rows[start].frame,peak:rows[peak].frame,end:rows[i].frame,complete:start>0&&down,axis,...cycles});
    }
    start=-1;
  }
  return {gestures,completeRaises:gestures.filter(g=>g.complete).length,requiresConfirmation:true,
    basis:'腕相对肩的世界轴位移/臂长；抬手段不是语义挥手次数，转身或只转掌时请复核'};
}
