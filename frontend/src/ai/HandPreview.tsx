import { useEffect, useRef, useState } from 'react';
import type { MotionDraft } from '../doc/motion-draft.ts';
import type { EngineHostHandle } from '../engine/EngineHost.tsx';
import { useStudioSelector } from '../state/studio-store.tsx';
import { versionOf } from '../doc/motion-target.ts';

export type PreviewAction='apply'|'remove'|'discard';
export function HandPreview({draft,getEngine,onAction}:{
  draft:MotionDraft;getEngine:()=>EngineHostHandle|null;
  onAction:(draft:MotionDraft,action:PreviewAction)=>Promise<void>;
}) {
  const {steps,diff,target}=draft.receipt;
  const start=Math.min(...steps.map(s=>s.start)),end=Math.max(...steps.map(s=>s.end));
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
      const {image,points}=engine.sampleFrame(original?draft.original:draft.edited,frame-draft.offset,true);
      const el=canvas.current!,ctx=el.getContext('2d');
      if(!image||!ctx) throw Error('无法获取预览画面');
      let x=0,y=0,w=image.width,h=image.height;
      if(view!=='全景') {
        const names=engine.getBoneNames();
        const hand=points?.filter((p,i)=>p&&names[i].startsWith(view[0])&&/手首|指/.test(names[i])).filter(p=>p!==null);
        if(!hand?.length) throw Error('手部不在画面内，请调整主视口后刷新');
        const xs=hand.map(p=>p.x),ys=hand.map(p=>p.y);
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
  const last=draft.operations.at(-1)!;
  return <section aria-label="手部精修预览" className="fixed left-4 top-16 z-50 max-h-[85vh] w-[min(440px,90vw)] overflow-auto rounded-xl border border-white/15 bg-zinc-900 p-3 text-xs text-zinc-100 shadow-2xl [&_button]:rounded-md [&_button]:bg-white/10 [&_button]:px-2 [&_button]:py-1.5 [&_button:hover]:bg-white/20 [&_button:disabled]:opacity-40">
    <div className="mb-2 flex items-center justify-between gap-2"><strong className="truncate">{draft.name} · 手部精修</strong><span className="shrink-0">未入库 · {diff.bones.length} 条骨轨</span></div>
    <canvas ref={canvas} className="h-[min(36vh,320px)] w-full rounded-lg bg-black/40 object-contain" />
    <div className="my-2 flex items-center gap-2"><button onClick={()=>play(!playing)} disabled={stale}>{playing?'暂停':'循环'}</button>
      <input aria-label="预览帧" className="min-w-0 flex-1" type="range" min={start} max={end} value={frame} onChange={e=>{play(false);seek(+e.target.value);}}/>{frame} / {end} 帧</div>
    <div className="flex flex-wrap gap-1">
      {['原版','精修版'].map((label,i)=><button key={label} aria-pressed={original===(i===0)} className="aria-pressed:ring-1 aria-pressed:ring-sky-400" onClick={()=>showOriginal(i===0)}>{label}</button>)}
      {['全景','左手','右手'].map(v=><button key={v} aria-pressed={view===v} className="aria-pressed:ring-1 aria-pressed:ring-sky-400" onClick={()=>setView(v)}>{v}</button>)}
      <button onClick={()=>redraw(refresh+1)}>刷新视角</button>
    </div>
    <p className="my-2 text-zinc-300">第 {steps.length} 步 · {last.side}手{last.op==='lift_wrist'?'调整高度':last.op==='thumbs_up'?'点赞':'指节调整'} · {last.start}–{last.end} 帧</p>
    {(error||stale)&&<p role="alert" className="my-2 text-amber-300">{stale?'工程或角色已变化，请丢弃后重新试改':error}</p>}
    <div className="flex justify-end gap-2"><button disabled={busy} onClick={()=>act('discard')}>丢弃</button><button disabled={busy||stale} onClick={()=>act('remove')}>撤掉最后一步</button><button disabled={busy||stale||diff.bones.length===0} className="text-sky-300" onClick={()=>act('apply')}>{busy?'处理中…':'确认入库'}</button></div>
  </section>;
}
