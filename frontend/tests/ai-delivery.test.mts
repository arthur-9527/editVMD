import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyClip} from '../src/doc/types.ts';
import {newProjectWith} from '../src/doc/project.ts';
import {resolveMotion, exportMotion} from '../src/doc/motion-target.ts';
import {prepareMotion, applyMotion} from '../src/doc/motion-draft.ts';
import {moveBindings, referenceContext} from '../src/ai/mentions.ts';
import {parseVmd} from '../src/io/vmd.ts';

test('selected identity survives a duplicate label but editing or typing text cannot bind it', () => {
  const choices = ['one', 'two'].map(key => ({key, label:'挥手', detail:JSON.stringify({kind:'clip',id:key})}));
  const selected = [{...choices[1], start:0, token:'@挥手'}];
  const bindings = moveBindings(selected, '@挥手 ', '请把@挥手 调慢');
  assert.equal(referenceContext('请把@挥手 调慢', bindings, choices), `[${choices[1].detail}]`);
  assert.throws(() => referenceContext('请把@挥手 调慢', bindings, choices.slice(0,1)));
  assert.throws(() => referenceContext('@挥手 ', [], choices));
  assert.deepEqual(moveBindings(selected, '@挥手 ', '@招手 '), []);
  assert.equal(referenceContext('生成挥手', [], choices), '');
});

test('edits and branches add numbered files, leaving the original, active clip and placements untouched', () => {
  const clip = emptyClip();
  clip.frameCount = 90;
  clip.morphTracks['あ'] = [{morphName:'あ',frame:4,weight:0.5}];
  const project = newProjectWith('招手.vmd', clip);
  const original = project.library[0].id;
  const st = {project, clip, activeClipId:original, model:null};
  const tracks = structuredClone(project.tracks);
  function edit(id:string, weight:number, label:string) {
    const target = resolveMotion(st, {kind:'clip',id}).receipt;
    const draft = prepareMotion(st, target, [{op:'morph',morphs:['笑い'],weight,start:15,end:25}], `edit-${weight}`);
    const result = applyMotion(st, draft, label);
    st.project = result.project;
    return result.target.id!;
  }
  const first = edit(original, 0.4, '精修');
  edit(first, 0.7, '调整');
  const branch = edit(first, 0.8, '修复');
  assert.deepEqual(st.project.library.slice(1).map(e=>e.name), ['01_精修_招手','02_调整_招手','03_修复_招手']);
  assert.deepEqual(st.project.tracks, tracks);
  assert.equal(st.activeClipId, original);
  assert.equal(clip.morphTracks['笑い'], undefined);
  const final = resolveMotion(st, {kind:'clip', id:branch}).receipt;
  const result = exportMotion(st, final, 'all', {});
  assert.equal(result.name.replace(/\.vmd$/i,''), '03_修复_招手');
  const parsed = parseVmd(result.buffer).clip;
  assert.equal(parsed.morphTracks['あ'][0].weight, 0.5);
  assert.ok(parsed.morphTracks['笑い'].some(k => Math.abs(k.weight - 0.8) < 0.001));
});
