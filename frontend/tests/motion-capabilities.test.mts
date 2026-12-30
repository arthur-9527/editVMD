import test from 'node:test';
import assert from 'node:assert/strict';
import {EDITOR_PREFIX, motionCapabilities, checkMotionTool} from '../src/ai/motion-capabilities.ts';

test('editor RPC protocol is explicitly versioned', () => {
  assert.equal(EDITOR_PREFIX, 'editor_v2/');
  assert.equal(`${EDITOR_PREFIX}export_vmd`.startsWith(EDITOR_PREFIX), true);
});

test('motion feature flags independently reject disabled tools', () => {
  const flags = motionCapabilities('motion_inspect,visual_capture,contact_solver');
  assert.equal(flags.motion_edit_preview, true);
  assert.equal(flags.video_capture, true);
  assert.throws(() => checkMotionTool('inspect_motion', {}, false, flags), /停用/);
  assert.throws(() => checkMotionTool('capture_motion_sheet', {}, false, flags), /停用/);
  assert.throws(() => checkMotionTool('spatial_proposal', {kind: 'support'}, false, flags), /停用/);
  assert.doesNotThrow(() => checkMotionTool('preview_motion', {}, false, flags));
  assert.doesNotThrow(() => checkMotionTool('capture_preview', {}, false, flags));
});

test('disabled refinement blocks candidate writes while preserving ordinary editing and discard', () => {
  const flags = motionCapabilities('motion_edit_preview');
  assert.throws(() => checkMotionTool('preview_motion', {}, false, flags), /停用/);
  assert.throws(() => checkMotionTool('finish_motion', {action: 'apply'}, false, flags), /停用/);
  assert.doesNotThrow(() => checkMotionTool('finish_motion', {action: 'discard'}, false, flags));
  assert.doesNotThrow(() => checkMotionTool('set_bone_rotation', {}, true, flags));
  assert.doesNotThrow(() => checkMotionTool('export_vmd', {}, false, flags));
});

test('capture flags distinguish image and video capture', () => {
  const flags = motionCapabilities('visual_capture,video_capture');
  assert.throws(() => checkMotionTool('compare_motion', {}, false, flags), /停用/);
  assert.throws(() => checkMotionTool('capture_preview', {}, false, flags), /停用/);
  assert.throws(() => checkMotionTool('capture_hand_section', {}, false, flags), /停用/);
});
