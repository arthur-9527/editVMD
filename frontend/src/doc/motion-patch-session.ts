import { clipFingerprint } from '../lib/clip-hash.ts';
import type { RigContext } from './motion-codec/decoder.ts';
import type { SampleFrame } from './motion-codec/experiment.ts';
import { parseMotionPatch } from './motion-patch-examples.ts';
import { composeMotionPatch, type MotionPatchIR } from './motion-patch.ts';
import { checkMotionCandidateAsync, type MotionQualityReport, type QualityProgress } from './motion-quality.ts';
import { readMotionReference, type MotionReference, type ReferenceWindow } from './motion-reference.ts';
import type { Clip } from './types.ts';

/** 本地会话的版本标记，不是 AI 授权凭据。read 必须读取实时状态而非渲染时快照。 */
export interface PatchContext {
  sourceId: string;
  source: Clip;
  modelVersion: string;
  mappingVersion: string;
  ikEnabled: boolean;
}

export interface PatchCandidate {
  ref: MotionReference;
  plan: MotionPatchIR;
  patch: ReturnType<typeof composeMotionPatch>;
  quality: MotionQualityReport;
}

type Job = {
  context: PatchContext;
  read: () => PatchContext | null;
  controller: AbortController;
  candidate?: PatchCandidate;
  confirming?: boolean;
};

const expired = '参考动作、模型、映射或 IK 已变化，候选已失效，请重新生成';

/** 单槽：编辑输入、切页、关闭、重试均丢弃旧任务；只有通过全片检查的对象能提交。 */
export class MotionPatchSession {
  private job?: Job;

  discard() {
    this.job?.controller.abort();
    this.job = undefined;
  }

  isCurrent() {
    if (!this.job) return false;
    const { context: a, read } = this.job;
    const b = read();
    return !!b && a.sourceId === b.sourceId && a.source === b.source &&
      a.modelVersion === b.modelVersion && a.mappingVersion === b.mappingVersion && a.ikEnabled === b.ikEnabled;
  }

  private guard(job: Job) {
    job.controller.signal.throwIfAborted();
    if (this.job !== job || !this.isCurrent()) throw Error(expired);
  }

  private async verifySource(job: Job, ref: MotionReference) {
    this.guard(job);
    // 使用新引用重新计算，不能命中原对象的 WeakMap 缓存。
    const hash = await clipFingerprint(structuredClone(job.context.source));
    this.guard(job);
    if (ref.summary.sourceVersion !== hash) throw Error(expired);
  }

  async generate(read: Job['read'], rig: RigContext, window: ReferenceWindow, text: string,
    sample: SampleFrame, progress: (status: QualityProgress) => void): Promise<PatchCandidate> {
    this.discard();
    const context = read();
    if (!context) throw Error('请先载入模型并选择参考动作');
    if (!context.ikEnabled || !rig.ikEnabled) throw Error('请先启用双足 IK');
    if (context.source.frameCount > 12000) throw Error('全片质量检查限末帧 12000 以内');
    // read 可能复用可变的上下文对象；冻结版本字段的值，但保留源 Clip 的身份。
    const job: Job = { context: { ...context }, read, controller: new AbortController() };
    this.job = job;
    try {
      const plan = parseMotionPatch(text, window);
      const ref = await readMotionReference(context.source, rig, window, context.modelVersion);
      this.guard(job);
      if (ref.kind === 'partial') throw Error(`参考不可用：${ref.missing.join('、')}`);
      const patch = composeMotionPatch(ref, plan);
      const quality = await checkMotionCandidateAsync(ref, patch.clip, patch.modifiedBones, sample,
        job.controller.signal, status => { this.guard(job); progress(status); });
      await this.verifySource(job, ref);
      this.guard(job);
      return job.candidate = { ref, plan, patch, quality };
    } catch (error) {
      if (this.job === job) this.discard();
      throw error;
    }
  }

  async confirm(candidate: PatchCandidate, add: (clip: Clip) => void) {
    const job = this.job;
    if (!job || candidate !== job.candidate || job.confirming) throw Error('没有可确认的候选或正在提交');
    job.confirming = true;
    try {
      await this.verifySource(job, candidate.ref);
      this.guard(job);
      // 清空槽位后才调用外部同步写入，重入或重复确认也只追加一次。
      this.job = undefined;
      add(candidate.patch.clip);
    } finally {
      if (this.job === job) this.discard();
    }
  }
}
