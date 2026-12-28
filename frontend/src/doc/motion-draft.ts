import { addClip, clipById, type Project } from './project.ts';
import { resolveMotion, versionOf, type MotionState, type MotionTarget } from './motion-target.ts';
import { editMotion, type Edit } from './motion-edit.ts';
import type { InitialPreset } from './initial-pose.ts';
import type { Clip } from './types.ts';
import { advancedWrites, applyPatch } from './pose-tracks.ts';
import { videoSourceOf } from './motion-source.ts';

function changed(a:Record<string,unknown>,b:Record<string,unknown>) {
  return [...new Set([...Object.keys(a),...Object.keys(b)])].filter(n=>a[n]!==b[n] && JSON.stringify(a[n])!==JSON.stringify(b[n]));
}
/** 回执步骤。初始姿势额外给出保留帧（原时间线绝对帧）、实际过渡帧数与预设。 */
export interface DraftStep {
  op:Edit['op'];start:number;end:number;delta:number;
  warnings?:string[];
  preserveFrom?:number;transitionFrames?:number;preset?:InitialPreset;
}
export function prepareMotion(st:MotionState,target:MotionTarget,operations:Edit[],requestId:string) {
  if (!target?.version || !requestId || typeof requestId!=='string') throw Error('请提供目标版本与请求 ID');
  if (!Array.isArray(operations)||!operations.length||operations.length>24) throw Error('每批需要 1 到 24 个操作');
  const r=resolveMotion(st,target,true);
  const source=r.entry!;
  let clip=r.clip;
  let hi=r.to;
  operations=structuredClone(operations);
  const steps:DraftStep[]=operations.map(raw=>{
    const op={...raw};
    for (const f of ['start','end','anchor','beat','reference'] as const) if (op[f]!==undefined) {
      if (!Number.isSafeInteger(op[f])) throw Error('无效帧号');
      op[f]!-=r.offset;
    }
    if(op.op==='set_hand_shape'&&op.handKeys) {
      op.handKeys=op.handKeys.map(key=>({...key,frame:key.frame-r.offset}));
    }
    if(op.op==='set_upper_body_pose'&&op.bodyKeys) {
      op.bodyKeys=op.bodyKeys.map(key=>({...key,frame:key.frame-r.offset}));
    }
    if(op.op==='set_toe_pose'&&op.toeKeys) {
      op.toeKeys=op.toeKeys.map(key=>({...key,frame:key.frame-r.offset}));
    }
    op.start??=r.from;
    op.end??=hi-1;
    if (op.start<r.from||op.end>=hi||(op.anchor??0)>=hi) {
      throw Error(`操作越界，当前可用帧为 ${r.from+r.offset}–${hi-1+r.offset}（含两端）`);
    }
    if (op.op==='shift' && (op.start+Number(op.frames)<r.from||op.end+Number(op.frames)>=hi)) throw Error('错峰超出目标区间');
    if(advancedWrites.some(n=>n===op.op)) {
      if(!op.patch) throw Error('请通过专用姿势工具试改');
      if(op.op==='transfer_body_part') {
        if(!op.sourceReceipt?.version) throw Error('缺少来源版本');
        resolveMotion(st,op.sourceReceipt);
      }
      clip=applyPatch(clip,op.start,op.end,op.patch);
      return {op:op.op,start:op.start+r.offset,end:op.end+r.offset,delta:0};
    }
    const res=editMotion(clip,op,op.sourceId?clipById(st.project,op.sourceId)?.clip:undefined,st.rig);
    hi+=res.delta;
    clip=res.clip;
    return op.op==='set_initial_pose'
      ? {op:op.op,start:res.start+r.offset,end:res.end+r.offset,delta:res.delta,
         preserveFrom:res.end+r.offset-res.delta,transitionFrames:res.end-res.start,preset:op.initialPreset}
      : {op:op.op,start:res.start+r.offset,end:res.end+r.offset,delta:res.delta,
         ...('warnings' in res ? {warnings:res.warnings} : {})};
  });
  const diff={bones:changed(r.clip.boneTracks,clip.boneTracks),morphs:changed(r.clip.morphTracks,clip.morphTracks),
    ik:changed(r.clip.ikTracks,clip.ikTracks),visibility:JSON.stringify(clip.visibility)!==JSON.stringify(r.clip.visibility),
    before:r.clip.frameCount,after:clip.frameCount};
  const noop=!diff.bones.length&&!diff.morphs.length&&!diff.ik.length&&!diff.visibility&&diff.before===diff.after;
  const videoSource = clip.videoSource ?? videoSourceOf(source);
  const edited:Clip={...clip,...(videoSource ? {videoSource} : {}),
    provenance:{sourceId:source.id,version:r.receipt.version,requestId,operations:operations.map(({patch:_,...summary})=>summary)}};
  const draft={kind:'draft' as const,id:requestId,version:versionOf(edited),from:r.receipt.from,to:hi+r.offset};
  const receipt={requestId,target:r.receipt,draft,steps,diff,noop};
  return {receipt,edited,original:r.clip,offset:r.offset,base:st.project,operations,block:r.block,delta:hi-r.to,name:source.name};
}
export type MotionDraft=ReturnType<typeof prepareMotion>;
export function applyMotion(st:MotionState,draft:MotionDraft,operationName='调整') {
  const {receipt,base,edited,name}=draft;
  if (st.project!==base) throw Error('工程已变动，请重新预览');
  resolveMotion(st,receipt.target,true);
  for(const op of draft.operations) if(op.sourceReceipt) resolveMotion(st,op.sourceReceipt);
  if (receipt.noop) return {project:base,target:receipt.target};
  const sourceEntry=draft.block?.libraryClip ?? clipById(base,receipt.target.id!)!;
  const sourceSeries=sourceEntry.clip.provenance?.series;
  const rootId=sourceSeries?.rootId ?? sourceEntry.id;
  const baseName=(sourceSeries?.name ?? name).replace(/\.vmd$/i,'');
  const number=base.library.reduce((max,entry)=>{
    const series=entry.clip.provenance?.series;
    return series?.rootId===rootId ? Math.max(max,series.number) : max;
  },0)+1;
  const label=['精简','精修','调整','修复'].includes(operationName) ? operationName : '调整';
  const newName=`${String(number).padStart(2,'0')}_${label}_${baseName}`;
  const copy={...edited,provenance:{...edited.provenance!,series:{rootId,name:baseName,number}}};
  const {project,clipId}=addClip(base,newName,copy);
  return {project,target:{kind:'clip' as const,id:clipId,version:versionOf(copy)}};
}

/** 每个编辑器自己的候选和短期回执。重试提交不再次写历史。 */
export class DraftSession {
  pending?: MotionDraft;
  private applied=new Map<string,{target:MotionTarget; version:string}>();
  read(st:MotionState,target?:MotionTarget | {kind:'draft';id:string;version:string}) {
    if (target?.kind!=='draft') return resolveMotion(st,target);
    const d=this.pending;
    if (!d || d.base!==st.project || d.receipt.requestId!==target.id || d.receipt.draft.version!==target.version) throw Error('候选已失效');
    const r=resolveMotion(st,d.receipt.target);
    return {...r,clip:d.edited,to:r.to+d.delta,receipt:d.receipt.draft};
  }
  private lastAppend?: {signature:string; version:string};
  preview(st:MotionState,target:MotionTarget | MotionDraft['receipt']['draft'],operations:Edit[],id:string) {
    if (this.applied.has(id)||st.project.library.some(c=>c.clip.provenance?.requestId===id)) throw Error('请求已应用');
    if (target?.kind==='draft') {
      const previous=this.pending;
      if (!previous || previous.receipt.requestId!==id || target.id!==id) throw Error('追加操作需要当前候选的请求 ID');
      if (!Array.isArray(operations)||!operations.length) throw Error('请提供追加操作');
      const signature=JSON.stringify([id,target.version,operations]);
      if (this.lastAppend?.signature===signature && this.lastAppend.version===previous.receipt.draft.version) {
        this.read(st,previous.receipt.draft);
        return previous.receipt;
      }
      this.read(st,target);
      // 从同一原件重算，失败时原候选仍可用。新增操作的帧号属于上次输出。
      const next=prepareMotion(st,previous.receipt.target,[...previous.operations,...operations],id);
      this.pending=next;
      this.lastAppend={signature,version:next.receipt.draft.version};
      return next.receipt;
    }
    if (this.pending?.receipt.requestId===id) {
      if (JSON.stringify([this.pending.receipt.target,this.pending.operations])!==JSON.stringify([resolveMotion(st,target,true).receipt,operations])) throw Error('同一请求 ID 不可更换内容');
      this.read(st,this.pending.receipt.draft);
      return this.pending.receipt;
    }
    if (this.pending) throw Error('已有待确认的候选，请先应用或丢弃');
    const draft=prepareMotion(st,target,operations,id);
    this.pending=draft;
    return draft.receipt;
  }
  run(st:MotionState,id:string,version:string,action:string,commit:(p:Project)=>void,index?:number) {
    const applied=this.applied.get(id);
    if (action==='apply' && applied && applied.version===version) return {target:applied.target,replayed:true};
    const d=this.pending;
    if (!d||d.receipt.requestId!==id) throw Error('候选已失效');
    if (d.receipt.draft.version!==version) throw Error('候选版本已变更，请重新核对差异');
    if (action==='discard') { this.pending=undefined; return {discarded:true}; }
    if (st.project!==d.base) throw Error('工程已过期，请重新预览');
    if (action==='remove') {
      if (index===undefined||!Number.isInteger(index)||!d.operations[index]) throw Error('操作索引无效');
      const changesTime = d.receipt.steps[index].delta!==0 || ['retime','hold','repeat','reverse','shift'].includes(d.operations[index].op);
      if(d.operations.slice(index+1).some(op=>op.patch)) throw Error('后续精修依赖本步骤，请从末步撤销');
      if (changesTime && index<d.operations.length-1) throw Error('后续操作依赖时间映射，请重新选择范围');
      if (d.operations.length===1) { this.pending=undefined; return {discarded:true}; }
      this.pending=prepareMotion(st,d.receipt.target,d.operations.filter((_,i)=>index!==i),id);
      return this.pending.receipt;
    }
    if (action!=='apply') throw Error('未知候选操作');
    const {project,target}=applyMotion(st,d);
    if (project!==st.project) commit(project);
    this.pending=undefined;
    this.applied.set(id,{target,version});
    if (this.applied.size>100) this.applied.delete(this.applied.keys().next().value!);
    return {target,noop:d.receipt.noop};
  }
}
