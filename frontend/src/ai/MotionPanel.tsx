import { useState } from 'react';
import { comparisonFrames, parseFrames, type Edit } from '../doc/motion-edit.ts';
import { newId } from '../doc/project.ts';
import type { MotionDraft } from '../doc/motion-draft.ts';
import { resolveMotion } from '../doc/motion-target.ts';
import { capabilities } from './motion-capabilities.ts';
import type { StudioState } from '../state/studio-store.tsx';

type PanelProps = {
  state: StudioState;
  placementIds?: string[];
  pending?: MotionDraft;
  capturing: boolean;
  close: () => void;
  invoke: (tool: string, args: Record<string, unknown>) => Promise<
    { ok: true; data: unknown } | { ok: false; error: string }
  >;
};

const labels: Record<Edit['op'], string> = {
  retime: '区间变速', hold: '定格', reverse: '倒放', repeat: '重复',
  scale_motion: '调整挥幅', rotate: '局部旋转', mirror: '镜像', copy: '复制到另一侧',
  shift: '错峰', morph: '表情权重', repair: '插值修复', smooth: '平滑',
  bake: '逐帧补键', path: '位移路径', overlay: '姿态叠加', pin: '固定局部位移',
  seam: '接缝过渡', replace: '局部替换', reduce: '限误差减键',
};
const modes: Edit['op'][] = ['retime','scale_motion','hold','reverse','repeat','shift','morph','repair','smooth','bake','reduce','mirror','copy','pin'];
const units: Partial<Record<Edit['op'], string>> = {
  retime: '速度倍率', scale_motion: '幅度倍率', hold: '定格帧数', repeat: '总次数',
  shift: '移动帧数', morph: '权重 0–1', smooth: '强度 0–1',
};
const defaults: Partial<Record<Edit['op'], number>> = {
  retime: 2, scale_motion: 0.8, hold: 12, repeat: 2, shift: 15, morph: 0.8, smooth: 0.5,
};
const field = 'rounded border border-fg/20 bg-ground px-2 py-1 text-fg';
const button = `${field} hover:bg-fg/10 disabled:opacity-40`;

export function MotionPanel({ state, placementIds, pending, capturing, invoke, close }: PanelProps) {
  const [op, setOp] = useState<Edit['op']>('retime');
  const [span, setSpan] = useState('');
  const [scoped, setScoped] = useState(false);
  const [anchor, setAnchor] = useState('');
  const [value, setValue] = useState('2');
  const [message, setMessage] = useState('');
  const [comparison, setComparison] = useState<{version: string; url: string}>();
  const image = comparison?.version === pending?.receipt.draft.version ? comparison?.url : undefined;
  const [busy, setBusy] = useState(false);
  const receipt = pending?.receipt;
  const selection = state.selection;
  const timing = ['retime','hold','repeat','reverse'].includes(op);
  const whole = timing && !scoped;
  const lastStep = receipt?.steps.at(-1);
  const range = span || (lastStep ? `${lastStep.start}-${lastStep.end}` : '');
  const target = () => {
    if (placementIds && placementIds.length !== 1) throw Error('请先选中一个编排块');
    return resolveMotion(state, placementIds ? { kind: 'placement', id: placementIds[0] } : undefined, true);
  };
  let targetName: string;
  try {
    const r = pending ? resolveMotion(state, pending.receipt.target) : target();
    targetName = `${r.name} · ${r.block ? '编排帧' : '片段帧'} ${r.receipt.from}–${r.receipt.to - 1}`;
  } catch (error) { targetName = String(error); }

  async function run(action: string, index = 0) {
    setMessage('');
    setComparison(undefined);
    setBusy(true);
    try {
      let tool = 'finish_motion';
      let args: Record<string, unknown> = { action, index, requestId: receipt?.requestId, draftVersion: receipt?.draft.version };
      if (action === 'preview') {
        const destination = receipt?.draft ?? target().receipt;
        const operation: Edit = { op, ...parseFrames(range) };
        if (timing && op !== 'reverse' && anchor.trim()) operation.anchor = Number(anchor);
        if (!whole) {
          if (selection.kind === 'bone') operation.bones = [selection.name];
          else if (selection.kind === 'morph') operation.morphs = [selection.name];
          else throw Error('请先选择骨骼或表情');
        }
        if (units[op] && !value.trim()) throw Error('请输入操作参数');
        if (op === 'retime') operation.speed = Number(value);
        if (op === 'scale_motion' || op === 'smooth') operation.factor = Number(value);
        if (op === 'morph') operation.weight = Number(value);
        if (op === 'hold' || op === 'repeat' || op === 'shift') operation.frames = Number(value);
        if (op === 'hold' && operation.start !== operation.end) throw Error('定格请指定同一帧，例如 60-60');
        tool = 'preview_motion';
        args = { target: destination, operations: [operation], requestId: receipt?.requestId ?? newId() };
      } else if (action === 'compare' && receipt && pending) {
        const pair = comparisonFrames(pending.operations, receipt.target.from, receipt.target.to, index);
        tool = 'compare_motion';
        args = { target: receipt.target, draft: receipt.draft, ...pair, view: 'front' };
      }
      const result = await invoke(tool, args);
      if (!result.ok) throw Error(result.error);
      if (action === 'preview' || action === 'remove') { setSpan(''); setAnchor(''); }
      if (action === 'compare' && receipt) setComparison({version: receipt.draft.version, url: `data:image/png;base64,${(result.data as { image_base64: string }).image_base64}`});
      if (action === 'apply') setMessage(receipt?.noop ? '无变化，未写入历史' : pending?.block ? '已替换该块引用，可撤销' : '已在动作库新增精修版本，可撤销');
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  return <section aria-label="动作精修" className="fixed right-4 top-12 z-50 max-h-[80vh] w-[400px] max-w-[94vw] overflow-auto rounded-xl border border-fg/20 bg-ground p-4 text-xs text-fg shadow-xl" onKeyDown={event => event.stopPropagation()}>
    <div className="mb-3 flex items-center justify-between">
      <strong className="text-sm">{pending ? '动作精修 · 待应用' : '动作精修'}</strong>
      {!capabilities.motion_edit_preview && <span role="status">精修已停用</span>}
      {capturing && <button className={button} onClick={() => void invoke('cancel_capture', {})}>取消采样</button>}
      <button className={button} onClick={close}>收起</button>
    </div>
    <p className="mb-3 break-all">{targetName}</p>
    {pending && receipt ? <>
      <p>源片段末帧 {receipt.diff.before} → {receipt.diff.after}</p>
      {receipt.diff.bones.map(name => <p key={name}>{name} 关键帧 {state.project.library.find(c => c.id === pending.edited.provenance?.sourceId)?.clip.boneTracks[name]?.length ?? 0} → {pending.edited.boneTracks[name]?.length ?? 0}</p>)}
      <p className="my-2 break-all">骨骼 {receipt.diff.bones.join('、') || '不变'}<br/>表情 {receipt.diff.morphs.join('、') || '不变'}<br/>IK {receipt.diff.ik.join('、') || '不变'} · 显示 {receipt.diff.visibility ? '变化' : '不变'}</p>
      {receipt.steps.map((s, i) => <div key={i} className="my-1 flex items-center gap-2">
        <span className="flex-1">{labels[s.op]} · {s.start}–{s.end}</span>
        <button className={button} disabled={busy} onClick={() => void run('compare', i)}>对照</button>
        <button className={button} disabled={busy} onClick={() => void run('remove', i)}>移除</button>
      </div>)}
      {image && <figure className="my-2"><img src={image} alt="原件与候选骨架对照"/><figcaption>上排为原件，下排为候选。局部变速按所选轨道配对，其他轨道请按同帧核对。骨架图不显示表情。</figcaption></figure>}
      <div className="mt-4 flex gap-2">
        <button className={button} disabled={!capabilities.motion_edit_preview || busy || pending.base !== state.project} onClick={() => void run('apply')}>{pending.block ? '应用到此块' : '保存为新片段'}</button>
        <button className={button} disabled={busy} onClick={() => void run('discard')}>丢弃候选</button>
      </div>
      {pending.base !== state.project && <p className="text-warn">工程已变动，请丢弃后重新预览。</p>}
    </> : null}
    <form className="mt-3 grid gap-3 border-t border-fg/15 pt-3" onSubmit={event => { event.preventDefault(); void run('preview'); }}>
      {receipt && <p>继续编辑候选 · 可用帧 {receipt.draft.from}–{receipt.draft.to-1}</p>}
      <select aria-label="精修操作" className={field} value={op} onChange={event => {
        const mode = event.target.value as Edit['op'];
        setOp(mode); setValue(String(defaults[mode] ?? '')); setMessage('');
      }}>{modes.map(mode => <option key={mode} value={mode}>{labels[mode]}</option>)}</select>
      {timing && <label><input type="checkbox" checked={scoped} onChange={event=>setScoped(event.target.checked)}/> 仅选中轨道</label>}
      <p>{whole ? '同步骨骼、表情、IK 和显示，保留场景轨时间' : selection.kind === 'bone' || selection.kind === 'morph' ? `当前选择 ${selection.name}` : '请在左栏选择骨骼或表情'}</p>
      <label>起止帧（含两端） <input className={`${field} w-32`} value={range} placeholder={op === 'hold' ? '60-60' : '30-90'} onChange={event => setSpan(event.target.value)}/></label>
      {timing && op !== 'reverse' && <label>后续固定帧 <input className={`${field} w-32`} type="number" min="0" step="1" placeholder={scoped ? '局部变速必填' : '可选'} value={anchor} onChange={event=>setAnchor(event.target.value)}/></label>}
      {units[op] && <label>{units[op]} <input required className={`${field} w-24`} type="number" step="any" value={value} onChange={event => setValue(event.target.value)}/></label>}
      <button className={button} disabled={!capabilities.motion_edit_preview || busy || !!pending && pending.base !== state.project}>{receipt ? '追加到候选' : '预览修改'}</button>
    </form>
    {message && <p role="status" className="mt-2 break-words text-warn">{message}</p>}
  </section>;
}
