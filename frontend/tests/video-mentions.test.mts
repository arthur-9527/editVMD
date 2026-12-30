import assert from 'node:assert/strict';
import test from 'node:test';
import { moveBindings, referenceContext, videoMentions } from '../src/ai/mentions.ts';
import { emptyClip } from '../src/doc/types.ts';
import { transferFace } from '../src/doc/video-face.ts';
import type { VideoAsset } from '../src/io/media.ts';

const upload = {id:'a'.repeat(32), name:'跳舞 01.mp4', origin:'uploaded', status:'queued', duration_ms:2350} as VideoAsset;

test('同名视频与动作混合引用，状态变化保持绑定，删除或手输不放行', () => {
  const videos = [upload, {...upload, id:'b'.repeat(32)}, {...upload, session_id:'other'}, {...upload, origin:'generated' as const}];
  const choices = videoMentions(videos);
  assert.equal(choices.length, 2);
  assert.match(choices[0].hint, /未动捕/);
  assert.notEqual(choices[0].label, choices[1].label);
  const motion = {kind:'library' as const, key:'clip:c', label:'动作', hint:'', detail:'{"kind":"clip","id":"c"}'};
  const video = choices[1];
  const text = `@${video.label} @动作 `;
  const bound = [{...video, start:0, token:`@${video.label}`}, {...motion, start:text.indexOf('@动作'), token:'@动作'}];
  const next = `参考 ${text}优化`;
  const moved = moveBindings(bound, text, next);
  const fresh = videoMentions(videos.map(v => ({...v, status:'ready'})));
  const context = referenceContext(next, moved, [...fresh, motion]);
  assert.deepEqual(JSON.parse(context).map(t => t.id), [videos[1].id, 'c']);
  assert.throws(() => referenceContext(next, moved, [fresh[0], motion]));
  assert.throws(() => referenceContext(text, [], [...choices, motion]));
  assert.throws(() => referenceContext('@视频:test 这个视频能看到吗', [], []));
  assert.equal(referenceContext('@', [], []), '');
  assert.equal(referenceContext('怎么老是 @ 过期', [], [...choices, motion]), '');
  assert.equal(referenceContext('联系 a@b.com 看看 @，没问题', [], [...choices, motion]), '');
});

test('视频表情按动作时长映射并保留峰值、骨骼与其他表情', () => {
  const clip = emptyClip();
  clip.frameCount = 10;
  clip.boneTracks['頭'] = [];
  clip.morphTracks['瞬き'] = [{frame:0, weight:0.2, morphName:'瞬き'}];
  clip.morphTracks['眉'] = [{frame:0, weight:1, morphName:'眉'}];
  const face = {channels:[['まばたき', '瞬き'], ['あ']], samples:[[0,0,0], [.5,.9,.8], [.52,.3,.2], [1,0,0]]};
  const before = structuredClone(clip);
  const result = transferFace(clip, face, ['瞬き', '眉']);
  assert.deepEqual(result.updated, ['瞬き']);
  assert.deepEqual(result.clip.morphTracks['瞬き'].map(k => [k.frame, k.weight]), [[0,0], [5,.9], [10,0]]);
  assert.equal(result.clip.boneTracks, clip.boneTracks);
  assert.equal(result.clip.morphTracks['眉'], clip.morphTracks['眉']);
  assert.throws(() => transferFace(clip, face, ['眉']));
  assert.throws(() => transferFace(clip, {...face, samples:[]}, null));
  assert.deepEqual(clip, before);
});