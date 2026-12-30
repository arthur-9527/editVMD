import assert from 'node:assert/strict';
import { decodeMotionWeights, type RigContext } from '../src/doc/motion-codec/decoder.ts';
import { fourSteps } from '../src/doc/motion-codec/examples.ts';
import { readMotionReference } from '../src/doc/motion-reference.ts';
import { wave } from '../src/doc/motion-patch-examples.ts';
import { skeleton } from './motion-codec-fixture.mts';

export { wave };
export const rig: RigContext = { bones: skeleton(), ikEnabled: true };
export const window = { start: 90, end: 150 };

// 合成对照在跑完四步后仍有摆臂和尾帧，不允许用末帧自动保持冒充接回。
export function walk(model = rig) {
  const { clip } = decodeMotionWeights({ ...fourSteps, lastFrame: 180,
    keys: [...fourSteps.keys, { frame: 156, weights: { right: { arm_forward: .19 } } },
      { frame: 180, weights: { right: { arm_back: .09 } } }],
    support: [...fourSteps.support, { from: 151, to: 181, state: 'both' }] }, model);
  clip.morphTracks['笑い'] = [{ morphName: '笑い', frame: 110, weight: .65 }];
  clip.visibility = [{ frame: 0, visible: true }, { frame: 168, visible: false }];
  return clip;
}

export async function reference(clip = walk(), model = rig) {
  const ref = await readMotionReference(clip, model, window, 'fixture-v1');
  assert.equal(ref.kind, 'ready');
  return ref;
}
