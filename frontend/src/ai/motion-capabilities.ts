// RPC names are versioned so an older editor cannot ignore target and export the active clip.
export const EDITOR_PREFIX = 'editor_v2/';

export function motionCapabilities(disabled = '') {
  const off = new Set(disabled.split(',').map(name => name.trim()));
  return {
    motion_inspect: !off.has('motion_inspect'),
    motion_edit_preview: !off.has('motion_edit_preview'),
    visual_capture: !off.has('visual_capture'),
    video_capture: !off.has('video_capture'),
    contact_solver: !off.has('contact_solver'),
  };
}

export const capabilities = motionCapabilities(import.meta.env?.VITE_MOTION_DISABLED);

export function checkMotionTool(tool: string, args: Record<string, unknown>, _writes: boolean, flags = capabilities) {
  if (!flags.motion_inspect && ['inspect_motion', 'motion_report', 'wrist_events', 'get_pose_at_frame'].includes(tool)) {
    throw Error('动作检查已停用');
  }
  if (!flags.motion_edit_preview && (['preview_motion', 'transfer_video_face', 'import_capture'].includes(tool) || tool === 'finish_motion' && args.action !== 'discard')) {
    throw Error('动作精修和 AI 文档写入已停用');
  }
  if (!flags.visual_capture && ['capture_pose_image', 'capture_motion_sheet', 'compare_motion'].includes(tool)) {
    throw Error('图像采集已停用，请使用数值检查');
  }
  if (!flags.video_capture && tool === 'capture_preview') throw Error('视频采集已停用');
  if (!flags.contact_solver && tool === 'spatial_proposal' && args.kind === 'support') {
    throw Error('支撑脚求解已停用');
  }
}
