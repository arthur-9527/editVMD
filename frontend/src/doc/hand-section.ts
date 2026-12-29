import { add, cross, scale, sub, unit } from './hand-refine.ts';
import { fingerBones, palmDirection, worldReader } from './pose-measurements.ts';
import type { Point } from './motion-checks.ts';
import type { PoseRig } from './pose-refinement.ts';
import type { sectionMesh } from '../engine/section-mesh.ts';

type Side='左'|'右';
type Mesh=ReturnType<typeof sectionMesh>;
export type SectionLine={x1:number;y1:number;x2:number;y2:number;part:Side|'other'};
export const panelSize=768,plotSize=640;
const scales={overview:100,normal:200,detail:400};
export function sectionOptions({frame,side,view='both',scale='normal'}:Record<string,unknown>) {
  if(typeof frame!=='number'||!Number.isSafeInteger(frame)||frame<0) throw Error('请指定非负整数帧 frame');
  if(side!=='左'&&side!=='右') throw Error('剖面需指定左或右手');
  if(view!=='longitudinal'&&view!=='transverse'&&view!=='both') throw Error('view 仅支持 longitudinal、transverse 或 both');
  if(scale!=='overview'&&scale!=='normal'&&scale!=='detail') throw Error('scale 仅支持 overview、normal 或 detail');
  return {frame,side,view,scale,pixelsPerUnit:scales[scale]} as const;
}
export type SectionOptions=ReturnType<typeof sectionOptions>;

/** 从可靠映射的腕/指骨向下传播，覆盖手指辅助骨，不把前臂算入手部。 */
export function handLabels({rig,index}:Pick<PoseRig,'rig'|'index'>) {
  const labels=new Int8Array(rig.length);
  for(const side of ['左','右'] as const) {
    for(const name of [side+'手首',...fingerBones(side).flatMap(f=>f.bones)]) {
      const i=index(name);
      if(i>=0) labels[i]=side==='左'?1:-1;
    }
  }
  const visited=new Uint8Array(rig.length);
  for(let i=0;i<rig.length;i++) {
    if(labels[i]||visited[i]) continue;
    const chain:number[]=[];
    let j=i;
    while(rig[j]&&!visited[j]&&!labels[j]) {
      visited[j]=1;
      chain.push(j);
      j=rig[j].parentIndex;
    }
    for(const k of chain) labels[k]=labels[j]??0;
  }
  return labels;
}

/** 每个顶点只变换一次，两个切片共用局部坐标 (掌向 N, 纵向 F, 横向 W)。 */
export function handSections(mesh:Mesh,bones:Float32Array,index:PoseRig['index'],options:SectionOptions) {
  const {side,view,pixelsPerUnit}=options,get=worldReader(index,bones);
  const wrist=get(side+'手首'),middle=get(side+'中指１'),normal=palmDirection(get,side);
  if(!wrist||!middle||!normal) throw Error(`${side}手掌轴不可靠，请检查手首、人指１、中指１、小指１的映射与姿态`);
  const origin=scale(add(wrist,middle),.5),forward=unit(sub(middle,wrist)),width=unit(cross(normal,forward));
  const p=mesh.positions,local=new Float64Array(p.length);
  for(let i=0;i<p.length;i+=3) {
    const x=p[i]-origin.x,y=p[i+1]-origin.y,z=p[i+2]-origin.z;
    local[i]=normal.x*x+normal.y*y+normal.z*z;
    local[i+1]=forward.x*x+forward.y*y+forward.z*z;
    local[i+2]=width.x*x+width.y*y+width.z*z;
  }
  const plane=(name:'longitudinal'|'transverse',up:Point,vertical:1|2)=>({
    view:name,up,...slice(mesh,local,vertical,plotSize/(2*pixelsPerUnit)),
  });
  const panels=[];
  if(view!=='transverse') panels.push(plane('longitudinal',forward,1));
  if(view!=='longitudinal') panels.push(plane('transverse',width,2));
  if(!panels.some(panel=>panel.lines.length)) throw Error('掌心剖面在当前范围内没有轮廓，请用 overview 或检查手骨映射');
  return {origin,right:normal,panels};
}
export type HandSections=ReturnType<typeof handSections>;

/** 三角形与零厚度平面求交，而非把不同深度的轮廓投影在一起。坐标仍为模型单位。 */
function slice(mesh:Mesh,p:Float64Array,vertical:1|2,limit:number) {
  const {indices,hand}=mesh,depth=3-vertical,lines:SectionLine[]=[];
  const eps=1e-6;
  let clipped=false;
  const point=(i:number)=>({x:p[i*3],y:p[i*3+vertical],weight:hand[i]});
  type Hit=ReturnType<typeof point>;
  const emit=(a:Hit,b:Hit)=>{
    const dx=b.x-a.x,dy=b.y-a.y;
    if(Math.abs(dx)+Math.abs(dy)<eps) return;
    // 裁剪而不改变比例。范围外的远处独立轮廓不触发边缘截断提示。
    let lo=0,hi=1;
    for(const [start,delta] of [[a.x,dx],[a.y,dy]]) {
      if(!delta) { if(Math.abs(start)>limit) return; continue; }
      const s=(-limit-start)/delta,t=(limit-start)/delta;
      lo=Math.max(lo,Math.min(s,t)); hi=Math.min(hi,Math.max(s,t));
    }
    if(hi<=lo) return;
    if(lo>0||hi<1) clipped=true;
    const weight=a.weight+(b.weight-a.weight)*(lo+hi)*.5;
    lines.push({x1:a.x+dx*lo,y1:a.y+dy*lo,x2:a.x+dx*hi,y2:a.y+dy*hi,
      part:weight>.5?'左':weight<-.5?'右':'other'});
  };
  // 共面三角形仅保留外边界；共边和过顶点的单点相切不画内部网格线。
  const edges=new Map<number,{a:number;b:number;faces:number}>();
  function edge(a:number,b:number,coplanar:boolean) {
    const key=Math.min(a,b)*hand.length+Math.max(a,b);
    const entry=edges.get(key)??{a,b,faces:0};
    if(coplanar) entry.faces++;
    edges.set(key,entry);
  }
  const signed=(v:number)=>Math.abs(p[3*v+depth])<=eps?0:p[3*v+depth];
  for(const {start,end} of mesh.ranges) for(let k=start;k<end;k+=3) {
    const a=indices[k],b=indices[k+1],c=indices[k+2];
    if(Math.max(a,b,c)>=hand.length) throw Error('剖面三角形索引越界');
    const da=signed(a),db=signed(b),dc=signed(c);
    if(Math.min(da,db,dc)>0||Math.max(da,db,dc)<0) continue;
    if(!da&&!db&&!dc) { edge(a,b,true);edge(b,c,true);edge(c,a,true);continue; }
    const hits:Hit[]=[];
    const cut=(i:number,j:number,d:number,e:number)=>{
      if(!d&&!e) { edge(i,j,false); return; }
      if(!d) hits.push(point(i));
      if(d*e<0) {
        const t=d/(d-e),u=point(i),v=point(j);
        hits.push({x:u.x+(v.x-u.x)*t,y:u.y+(v.y-u.y)*t,weight:u.weight+(v.weight-u.weight)*t});
      }
    };
    cut(a,b,da,db); cut(b,c,db,dc); cut(c,a,dc,da);
    if(hits.length===2) emit(hits[0],hits[1]);
  }
  for(const {a,b,faces} of edges.values()) if(faces<2) emit(point(a),point(b));
  return {lines,clipped};
}
