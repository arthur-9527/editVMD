import { useEffect, useRef, useState } from 'react';
import type { MotionDraft } from '../doc/motion-draft.ts';
import type { Edit } from '../doc/motion-edit.ts';
import { initialPoses } from '../doc/initial-pose.ts';
import type { EngineHostHandle } from '../engine/EngineHost.tsx';
import { useStudioSelector } from '../state/studio-store.tsx';
import { versionOf } from '../doc/motion-target.ts';

export type PreviewAction='apply'|'remove'|'discard';
function stepDescription(edit:Edit) {
  const side=edit.side==='双'?'双手':edit.side?`${edit.side}手`:'';
  switch(edit.op) {
    case 'lift_wrist': return `${side}抬腕`;
    case 'thumbs_up': return `${side}点赞`;
    case 'finger_pose': return `${side}指节调整`;
    case 'follow_body_point': return `${side}跟随 · ${edit.report?.referenceBone}`;
    case 'contact_hands': return '双掌接触（骨点近似）';
    case 'stabilize_contact': return `${edit.side}足稳定${edit.report?.pelvis?' · 联动重心':''}`;
    case 'transfer_body_part': return `${side}迁移 · 来源 ${edit.sourceStart}–${edit.sourceEnd} 帧`;
    case 'repair_motion_artifacts': return `去抖修复 · ${edit.bones?.join('、')}`;
    case 'move_effector': return `${side}移腕`;
    case 'orient_palm': return `${side}转掌`;
    case 'set_hand_shape': {
      if(edit.preset==='custom') return `${side}自定义手型（${edit.handKeys?.length} 个权重关键帧）`;
      return `${side}${edit.preset==='victory'?'比耶':edit.preset==='fist'?'握拳':edit.preset==='open'?'张开':'点赞手型'}`;
    }
    case 'set_upper_body_pose': {
      const ik=edit.bodyKeys?.some(k=>'leftFootIk' in k.weights||'rightFootIk' in k.weights);
      return `上身${edit.mode==='add'?'增量':'设姿'}（${edit.bodyKeys?.length} 个权重关键帧${ik?' · 含足ＩＫ位移':''}）`;
    }
    case 'set_toe_pose': return `${edit.side??''}脚尖调整（${edit.toeKeys?.length} 个权重关键帧）`;
    case 'set_initial_pose': return `初始姿势 · ${edit.initialPreset?initialPoses[edit.initialPreset]:''}`;
    case 'adjust_joint_pose': return `关节旋转 · ${(edit.bones??[]).join('、')}`;
    case 'retime': return `${side||'目标'}部位局部变速`;
    default: return `${side}${edit.op} 精修`;
  }
}

export function HandPreview({draft,getEngine,onAction}:{
  draft:MotionDraft;getEngine:()=>EngineHostHandle|null;
  onAction:(draft:MotionDraft,action:PreviewAction)=>Promise<void>;
}) {
  const {steps,diff,target}=draft.receipt;
  const start=Math.min(...steps.map(s=>s.start)),last=Math.max(...steps.map(s=>s.end));
  const join=steps.find(s=>s.op==='set_initial_pose');
  // 初始姿势在开头插帧：允许循环越过过渡衔接点几帧查看落位，但不超出候选帧域。
  const end=join?Math.max(last,Math.min(join.end+5,draft.receipt.draft.to-1)):last;
  const [frame,seek]=useState(Math.floor((start+end)/2));
  const [original,showOriginal]=useState(false);
  const [view,setView]=useState('全景');
  const [playing,play]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [refresh,redraw]=useState(0);
  const canvas=useRef<HTMLCanvasElement>(null);
  const stale=useStudioSelector(s=>s.project!==draft.base||(s.model?versionOf(s.model):null)!==target.modelVersion);
  const engine=getEngine();
  useEffect(()=>{
    if(!playing||stale) return;
    const since=performance.now(),initial=frame;
    const timer=setInterval(()=>seek(start+(initial-start+Math.floor((performance.now()-since)*.03))%(end-start+1)),1000/30);
    return ()=>clearInterval(timer);
    // 仅开始播放时读取起始帧，拖动时暂停。
  },[playing,start,end,stale]);
  useEffect(()=>{
    if(stale) return;
    try {
      if(!engine) throw Error('请先载入模型');
      const clip=original?draft.original:draft.edited;
      // 编排块可能裁掉了片头，过渡期间只对照该块首帧。
      const aligned=original&&join?Math.max(join.start,frame-join.delta):frame;
      const local=aligned-draft.offset;
      const {image,points}=engine.sampleFrame(clip,local,true);
      const el=canvas.current!,ctx=el.getContext('2d');
      if(!image||!ctx) throw Error('无法获取预览画面');
      let x=0,y=0,w=image.width,h=image.height;
      if(view!=='全景') {
        const names=engine.getBoneNames();
        const changed=new Set(diff.bones);
        const focus=points?.filter((p,i)=>{
          if(!p) return false;
          const name=names[i];
          if(view==='改动骨骼') return changed.has(name);
          const side=view==='左手'?'左':'右';
          return name.startsWith(side)&&/手首|指/.test(name);
        }).filter(p=>p!==null);
        if(!focus?.length) throw Error('所选骨骼不在当前视野内，请调整主视口后刷新');
        const xs=focus.map(p=>p.x),ys=focus.map(p=>p.y);
        const l=Math.min(...xs),r=Math.max(...xs),t=Math.min(...ys),b=Math.max(...ys);
        w=h=Math.min(w,h,Math.max(64,Math.max(r-l,b-t)*1.6));
        x=Math.max(0,Math.min(image.width-w,(l+r-w)/2));
        y=Math.max(0,Math.min(image.height-h,(t+b-h)/2));
      }
      el.width=Math.round(w);el.height=Math.round(h);
      ctx.drawImage(image,x,y,w,h,0,0,el.width,el.height);
      setError('');
    } catch(err) {play(false);setError(String(err));}
  },[draft,engine,frame,original,view,refresh,stale]);
  async function act(action:PreviewAction) {
    play(false);setBusy(true);
    try {await onAction(draft,action);} catch(err) {setError(String(err));} finally {setBusy(false);}
  }

  return <section aria-label="动作精修预览" className="fixed left-4 top-16 z-50 max-h-[85vh] w-[min(440px,90vw)] overflow-auto rounded-xl border border-white/15 bg-zinc-900 p-3 text-xs text-zinc-100 shadow-2xl [&_button]:rounded-md [&_button]:bg-white/10 [&_button]:px-2 [&_button]:py-1.5 [&_button:hover]:bg-white/20 [&_button]:disabled:opacity-40">
    <div className="mb-2 flex items-center justify-between gap-2"><strong className="truncate">{draft.name} · 动作精修</strong><span className="shrink-0">未入库 · {diff.bones.length} 条骨轨</span></div>
    <canvas ref={canvas} className="h-[min(36vh,320px)] w-full rounded-lg bg-black/40 object-contain" />
    <div className="my-2 flex items-center gap-2"><button onClick={()=>play(!playing)} disabled={stale}>{playing?'暂停':'循环'}</button>
      <input aria-label="预览帧" className="min-w-0 flex-1" type="range" min={start} max={end} value={frame} onChange={e=>{play(false);seek(+e.target.value);}}/>{frame} / {end} 帧</div>
    <div className="flex flex-wrap gap-1">
      {['原版','精修版'].map((label,i)=><button key={label} aria-pressed={original===(i===0)} className="aria-pressed:ring-1 aria-pressed:ring-sky-400" onClick={()=>showOriginal(i===0)}>{label}</button>)}
      {['全景','左手','右手','改动骨骼'].map(v=><button key={v} aria-pressed={view===v} className="aria-pressed:ring-1 aria-pressed:ring-sky-400" onClick={()=>setView(v)}>{v}</button>)}
      <button onClick={()=>redraw(refresh+1)}>刷新视角</button>
    </div>
    <ol className="my-2 max-h-32 space-y-1 overflow-auto text-zinc-300">
      {steps.map((step,i)=>{
        const op=draft.operations[i],full=op.report?.fullStrength;
        return <li key={i}>第 {i+1} 步 · {stepDescription(op)} · {step.start}–{step.end} 帧
          {Array.isArray(full)&&<span>（完全约束 {full.join('–')} 帧）</span>}
          {op.op==='retime'&&<span>（含追赶段）</span>}
          {step.op==='set_initial_pose'&&<span>（保留自第 {step.preserveFrom} 帧 · 插入 {step.delta} 帧）</span>}
        </li>;
      })}
    </ol>
    {draft.operations.some(op=>op.op==='stabilize_contact'||op.op==='contact_hands')&&<p className="my-2 text-amber-200">仅约束骨点，首尾为过渡。请检查完整动作有无穿插、滑动或重心异常。</p>}
    {(error||stale)&&<p role="alert" className="my-2 text-amber-300">{stale?'工程或角色已变化，请丢弃后重新试改':error}</p>}
    <div className="flex justify-end gap-2"><button disabled={busy} onClick={()=>act('discard')}>丢弃</button><button disabled={busy||stale} onClick={()=>act('remove')}>撤掉最后一步</button><button disabled={busy||stale||diff.bones.length===0} className="text-sky-300" onClick={()=>act('apply')}>{busy?'处理中…':'确认入库'}</button></div>
  </section>;
}
