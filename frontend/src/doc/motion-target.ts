import { blendAt } from './blend.ts';
import { makeBoneKeyframe, sampleBoneTrack, sampleMorphTrack, sliceClipWithBounds } from './clip-ops.ts';
import { activeTracks, clipById, findPlacement, newId, offsetOf, outOf, placementEnd, type Project } from './project.ts';
import { emptyClip, FPS, type Clip } from './types.ts';
import { exportVmd } from '../io/export-vmd.ts';
import type { VmdTrackSelection } from '../io/vmd.ts';

export function stateAt<T extends {frame: number}>(keys: T[] | undefined, frame: number): T | undefined {
  if (!keys) return undefined;
  let lo = 0, hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid].frame <= frame) lo = mid + 1;
    else hi = mid;
  }
  return keys[lo - 1];
}

/** 返回独占结束帧。仅时间轴布局和恢复播放头允许跳过已失效的块。 */
export function compositionEnd(project: Project, strict = true) {
  let end = project.camera.reduce((n,k) => Math.max(n,k.frame+1),0);
  for (const track of activeTracks(project)) for (const p of track.placements) {
    const entry = clipById(project, p.clipId);
    if (!entry) {
      if (strict) throw new Error(`编排块 ${p.id} 的源片段已失效`);
      continue;
    }
    if ((p.weight ?? 1) > 0) end = Math.max(end, placementEnd(p, entry.clip));
  }
  return end;
}

/** 只累加实际声明该通道的片段。blendAt 从下到上，离散状态等权时上轨优先。 */
export function mixFrame(project: Project, frame: number) {
  const bones = new Map<string, {s:number; x:number;y:number;z:number; q:number[]; ref:number[]}>();
  const morphs = new Map<string, {s:number; value:number}>();
  const switches = new Map<string | null, {weight:number; value:boolean; placementId:string}>();
  const slices = blendAt(project, frame);
  for (const {time, weight, clipKey, placementId} of slices) {
    const clip = clipById(project, clipKey.slice(4))!.clip;
    const local = Math.round(time * FPS);
    for (const [name,keys] of Object.entries(clip.boneTracks)) {
      const k = sampleBoneTrack(keys, local);
      if (!k) continue;
      const {x,y,z,w} = k.rotation;
      const q = [x,y,z,w];
      const b = bones.get(name) ?? {s:0,x:0,y:0,z:0,q:[0,0,0,0],ref:q};
      const sign = q.reduce((v,c,i) => v+c*b.ref[i],0) < 0 ? -1 : 1;
      q.forEach((c,i) => b.q[i] += sign * weight * c);
      b.s += weight;
      b.x += weight * k.translation.x;
      b.y += weight * k.translation.y;
      b.z += weight * k.translation.z;
      bones.set(name,b);
    }
    for (const [name,keys] of Object.entries(clip.morphTracks)) {
      const v = sampleMorphTrack(keys, local);
      if (v === null) continue;
      const m = morphs.get(name) ?? {s:0,value:0};
      m.value += weight*v;
      m.s += weight;
      morphs.set(name,m);
    }
    const choose = (name:string|null, value?:boolean) => {
      if (value !== undefined && weight >= (switches.get(name)?.weight ?? 0)) switches.set(name,{weight,value,placementId});
    };
    for (const [name,keys] of Object.entries(clip.ikTracks)) choose(name,stateAt(keys,local)?.enabled);
    choose(null,stateAt(clip.visibility,local)?.visible);
  }
  const pose = new Map<string, ReturnType<typeof makeBoneKeyframe>>();
  for (const [name,b] of bones) {
    const s = Math.max(1,b.s);
    b.q[3] += Math.max(0,1-b.s)*(b.ref[3]<0 ? -1 : 1);
    const norm = Math.hypot(...b.q);
    const [x,y,z,w] = norm ? b.q.map(c => c/norm) : [0,0,0,1];
    pose.set(name,makeBoneKeyframe(name, frame, {rotation:{x,y,z,w}, translation:{x:b.x/s,y:b.y/s,z:b.z/s}}));
  }
  return {pose, weights:new Map(Array.from(morphs, ([n,m]) => [n,m.value/Math.max(1,m.s)])), switches, slices};
}

const baked = new WeakMap<Project, Clip>();
export function bakeComposition(project: Project): Clip {
  const cached = baked.get(project);
  if (cached) return cached;
  const end = compositionEnd(project);
  if (!end) throw new Error('编排为空');
  const out = emptyClip();
  out.camera = project.camera.slice();
  out.frameCount = end-1;
  let visibility = false;
  for (const track of activeTracks(project)) for (const p of track.placements) {
    if ((p.weight ?? 1) <= 0) continue;
    const clip = clipById(project,p.clipId)!.clip;
    for (const kind of ['boneTracks','morphTracks','ikTracks'] as const) {
      for (const [name,keys] of Object.entries(clip[kind])) if (keys.length) out[kind][name] = [];
    }
    visibility ||= clip.visibility.length > 0;
  }
  const bones = Object.keys(out.boneTracks), morphs = Object.keys(out.morphTracks), ik = Object.keys(out.ikTracks);
  if (end*(bones.length+morphs.length+ik.length+1)>1000000) throw new Error('编排采样量过大，请拆分后导出');
  for (let frame=0; frame<end; frame++) {
    const {pose,weights,switches} = mixFrame(project, frame);
    for (const n of bones) out.boneTracks[n].push(pose.get(n) ?? makeBoneKeyframe(n,frame));
    for (const n of morphs) out.morphTracks[n].push({frame,morphName:n,weight:weights.get(n) ?? 0});
    for (const n of ik) {
      const enabled = switches.get(n)?.value ?? true;
      if (out.ikTracks[n].at(-1)?.enabled !== enabled) out.ikTracks[n].push({frame,ikName:n,enabled});
    }
    const visible = switches.get(null)?.value ?? true;
    if (visibility && out.visibility.at(-1)?.visible !== visible) out.visibility.push({frame,visible});
  }
  baked.set(project,out);
  return out;
}

export type MotionTarget = {kind:'clip'|'placement'|'composition'; id?:string; version?:string; from?:number; to?:number};
export type MotionState = {rig?:import('./hand-refine.ts').RigBone[]; project:Project; activeClipId:string|null; clip:Clip; model?:object|null};
const versions = new WeakMap<object,string>();
export function versionOf(obj:object) {
  if (!versions.has(obj)) versions.set(obj,newId());
  return versions.get(obj)!;
}

export function resolveMotion(st:MotionState, target?:MotionTarget, write=false) {
  const t = target === undefined ? {kind:'clip' as const, id:st.activeClipId ?? ''} : target;
  if (!t || !['clip','placement','composition'].includes(t.kind)) throw new Error('目标类型无效');
  const project = st.project;
  const block = t.kind === 'placement' ? findPlacement(project,t.id ?? '') : null;
  if (t.kind==='placement' && !block) throw new Error('编排块已失效');
  if (t.kind==='composition' && (write || t.id !== undefined)) throw new Error('编排只支持无 ID 的只读目标');
  const entry = block?.libraryClip ?? clipById(project,t.id ?? '');
  if (!entry && t.kind!=='composition') throw new Error('片段已失效，请重新选择');
  if (write && (block?.track.locked || (!block && project.tracks.some(tr=>tr.locked && tr.placements.some(p=>p.clipId===entry?.id))))) throw new Error('目标轨道已锁定');
  const clip = entry ? (entry.id===st.activeClipId ? st.clip : entry.clip) : bakeComposition(project);
  const offset = block ? offsetOf(block.placement) : 0;
  const lo = block?.placement.in ?? 0;
  const hi = block ? outOf(block.placement,clip) : clip.frameCount+1;
  const from = t.from === undefined ? lo : t.from-offset;
  const to = t.to === undefined ? hi : t.to-offset;
  if (![t.from,t.to].every(v=>v===undefined || Number.isSafeInteger(v)) || from<lo || to>hi || from>=to || to>clip.frameCount+1) throw new Error(`范围越界，有效区间 [${lo+offset},${hi+offset})`);
  const version = versionOf(clip)+(block ? '/'+versionOf(block.placement) : '');
  const modelVersion = st.model ? versionOf(st.model) : null;
  if ('modelVersion' in t && t.modelVersion !== modelVersion) throw new Error('模型已变更，请重新检查目标');
  if (t.version !== undefined && version!==t.version) throw new Error('目标版本已过期');
  const receipt = {kind:t.kind,id:t.id,version,modelVersion,from:from+offset,to:to+offset};
  return {clip,block,entry,from,to,offset,receipt,name:entry?.name ?? project.name+'-编排'};
}

export function targetClip(r:ReturnType<typeof resolveMotion>) {
  const {clip,from,to} = r;
  if (!from && to===clip.frameCount+1) return clip;
  if ((to-from)*(1+Object.keys(clip.boneTracks).length)>1000000) throw Error('裁剪采样量过大，请缩小区间');
  const cut = sliceClipWithBounds(clip,from,to,{scene:true});
  for (const [name,keys] of Object.entries(clip.ikTracks)) {
    const first=stateAt(keys,from);
    if (first && cut.ikTracks[name]?.[0]?.frame!==0) (cut.ikTracks[name]??=[]).unshift({...first,frame:0});
  }
  cut.frameCount = to-from-1;
  const vis = stateAt(clip.visibility,from);
  if (vis && cut.visibility[0]?.frame!==0) cut.visibility.unshift({...vis,frame:0});
  // 边界落在贝塞尔段内部时，直接移植插值控制点会改变曲线。
  for (const [n,keys] of Object.entries(clip.boneTracks)) if (keys.length) {
    cut.boneTracks[n] = Array.from({length:to-from},(_,i)=>({...sampleBoneTrack(keys,from+i)!,frame:i}));
  }
  return cut;
}

export function exportMotion(st:MotionState, target:MotionTarget|undefined, mode:VmdTrackSelection, aliases?:Record<string,string>, modelName?:string) {
  const r = resolveMotion(st,target);
  const clip = targetClip(r);
  const selected = mode==='motion' ? {...clip,morphTracks:{}} : mode==='morphs' ? {...emptyClip(),frameCount:clip.frameCount,morphTracks:clip.morphTracks} : clip;
  return {name:r.name,target:r.receipt,clip:selected,buffer:exportVmd(selected,aliases,modelName).buffer};
}
