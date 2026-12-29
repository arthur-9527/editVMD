import { add, cross, length, rigPose, scale, sub, type RigBone } from './hand-refine.ts';
import { distance, type Point } from './motion-checks.ts';

type Index = (name:string)=>number;
type ReadPoint = (name:string)=>Point|null;
type Side = '左'|'右';
export const round = (n:number)=>Math.round(n*1e5)/1e5;
export const xyz = (p:Point)=>({x:round(p.x),y:round(p.y),z:round(p.z)});
const midpoint = (a:Point|null,b:Point|null)=>a&&b?scale(add(a,b),.5):null;
const span = (a:Point|null,b:Point|null)=>a&&b?round(distance(a,b)):null;

/** index 已排除重名、共享和左右冲突的映射。缺骨不回退到原点。 */
export function worldReader(index:Index,positions:ArrayLike<number>):ReadPoint {
  return name=>{
    const i=index(name)*3;
    if(i<0||i+2>=positions.length) return null;
    const p={x:positions[i],y:positions[i+1],z:positions[i+2]};
    if(!Number.isFinite(length(p))) throw Error(`骨点无效 ${name}`);
    return p;
  };
}

/** 固定地面 Y=0，不随脚的位置漂移；左右足是大腿根，不是足首或足 IK。 */
export function bodyHeights(get:ReadPoint) {
  const waist=get('腰'),hip=midpoint(get('左足'),get('右足'));
  return {waistHeight:waist?round(waist.y):null,hipHeight:hip?round(hip.y):null};
}

/** 绑定姿势在 PMX 自身坐标系中，宽度只取左右轴 X 上的跨度。 */
export function rigDimensions(rig:RigBone[],index:Index) {
  const rest=rigPose(rig);
  const get:ReadPoint=name=>{
    if(index(name)<0) return null;
    try {
      const {p}=rest(name);
      return Number.isFinite(length(p))?p:null;
    } catch { return null; } // 无效父链只影响依赖它的尺寸。
  };
  const shoulderL=get('左腕'),shoulderR=get('右腕'),hipL=get('左足'),hipR=get('右足');
  const width=(l:Point|null,r:Point|null)=>l&&r?round(Math.abs(l.x-r.x)):null;
  const sum=(a:number|null,b:number|null)=>a!==null&&b!==null?round(a+b):null;
  const average=(a:number|null,b:number|null)=>a!==null&&b!==null?round((a+b)/2):null;
  const limbs=(side:Side)=>{
    const elbow=get(side+'ひじ'),knee=get(side+'ひざ');
    const upperArmLength=span(get(side+'腕'),elbow),forearmLength=span(elbow,get(side+'手首'));
    const thighLength=span(get(side+'足'),knee),shinLength=span(knee,get(side+'足首'));
    return {upperArmLength,forearmLength,armLength:sum(upperArmLength,forearmLength),
      thighLength,shinLength,legLength:sum(thighLength,shinLength)};
  };
  const left=limbs('左'),right=limbs('右');
  return {space:'bind-model',units:'模型单位；地面 Y=0，null 表示缺少可靠骨点',...bodyHeights(get),
    shoulderWidth:width(shoulderL,shoulderR),hipWidth:width(hipL,hipR),
    torsoLength:span(midpoint(shoulderL,shoulderR),midpoint(hipL,hipR)),
    armLength:average(left.armLength,right.armLength),legLength:average(left.legLength,right.legLength),
    左:left,右:right};
}

/** 与手型求解器的掌侧方向一致；缺指根或三点退化时不能确定法向。 */
export function palmDirection(get:ReadPoint,side:Side) {
  const w=get(side+'手首'),i=get(side+'人指１'),m=get(side+'中指１'),little=get(side+'小指１');
  if(!w||!i||!m||!little) return null;
  const normal=cross(sub(i,little),sub(m,w)),size=length(normal);
  return size>1e-7?scale(normal,(side==='左'?1:-1)/size):null;
}

export function palmNormal(get:ReadPoint,side:Side) {
  const direction=palmDirection(get,side);
  return direction?xyz(direction):null;
}

const fingers=[['拇指','親'],['食指','人'],['中指','中'],['无名指','薬'],['小指','小']] as const;
const fingerNames=['左','右'].flatMap(side=>fingers.map(([label])=>side+label));
const allPairs=fingerNames.flatMap((a,i)=>fingerNames.slice(i+1).map(b=>[a,b]));
export function fingerBones(side:Side) {
  return fingers.map(([label,key])=>({label,
    bones:[...(key==='親'?'０１２':'１２３')].map(n=>side+key+'指'+n)}));
}

export function fingerPairs(value:unknown):string[][] {
  if(value===undefined) return allPairs;
  if(!Array.isArray(value)||!value.length||value.length>allPairs.length||value.some(pair=>
    !Array.isArray(pair)||pair.length!==2||pair[0]===pair[1]||!fingerNames.includes(pair[0])||!fingerNames.includes(pair[1]))) {
    throw Error('pairs 需为 1–45 对不同指名，例如 [["左食指","右食指"]]；使用左/右 + 拇指、食指、中指、无名指或小指');
  }
  return value;
}

export function measureHands(index:Index,positions:ArrayLike<number>,pairs:string[][]) {
  const read=worldReader(index,positions),missing=new Set<string>();
  const get:ReadPoint=name=>{
    const p=read(name);
    if(!p) missing.add(name);
    return p;
  };
  const tips=new Map<string,Point|null>();
  const hand=(side:Side)=>{
    const wrist=get(side+'手首'),center=midpoint(wrist,get(side+'中指１'));
    const digits=Object.fromEntries(fingerBones(side).map(({label,bones})=>{
      const joints=bones.map(get),[a,b,tip]=joints;
      tips.set(side+label,tip);
      return [label,{bones,joints:joints.map(p=>p?xyz(p):null),segmentLengths:[span(a,b),span(b,tip)],tip:tip?xyz(tip):null}];
    }));
    return {wrist:wrist?xyz(wrist):null,palmCenter:center?xyz(center):null,palmNormalEstimate:palmNormal(get,side),
      palmWidth:span(get(side+'人指１'),get(side+'小指１')),fingers:digits};
  };
  const left=hand('左'),right=hand('右');
  return {左:left,右:right,missingBones:[...missing],
    distances:pairs.map(([a,b])=>({a,b,distance:span(tips.get(a)??null,tips.get(b)??null)})),
    basis:'tip 为末节关节，segmentLengths 为相邻关节间距；掌心取腕和中指根中点，掌宽取食指根至小指根。指尖间距不是皮肤间隙，不能据此判定接触或穿模。'};
}
