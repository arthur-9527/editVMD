import { panelSize, plotSize, type HandSections, type SectionOptions } from '../doc/hand-section.ts';
import { xyz } from '../doc/pose-measurements.ts';
import { canvasToBase64 } from './skeleton-image.ts';

const colors={左:'#005ed4',右:'#d44900',other:'#253447'};
const center=panelSize/2,half=plotSize/2,grid=20,bar=100;

/** 始终绘制原始像素，不依赖视口、DPR、相机或当前模型的大小。 */
export function sectionImage(sections:HandSections,options:SectionOptions,candidate:boolean) {
  const {side,frame,pixelsPerUnit:px}=options;
  const canvas=document.createElement('canvas');
  canvas.width=panelSize*sections.panels.length;
  canvas.height=panelSize;
  const ctx=canvas.getContext('2d');
  if(!ctx) throw Error('无法绘制掌心剖面图');
  ctx.fillStyle='#fff';
  ctx.fillRect(0,0,canvas.width,canvas.height);
  const panels=sections.panels.map(({view,lines,up,clipped},i)=>{
    const cx=center+i*panelSize,cy=center;
    ctx.save();
    ctx.translate(cx,cy);
    ctx.textBaseline='middle';
    ctx.textAlign='left';
    ctx.font='bold 19px sans-serif';
    ctx.fillStyle=colors.other;
    const title=view==='longitudinal'?'纵剖 ↑ F 腕至中指根':`横剖 ↑ W 偏${side==='左'?'小':'食'}指侧`;
    ctx.fillText(`${side}手 · ${title}`, -half,-center+29);
    ctx.font='16px sans-serif';
    ctx.textAlign='right';
    ctx.fillText(`${candidate?'候选':'原件'}  f${frame}    掌向 N →`,half,-center+29);
    for(let d=-half;d<=half;d+=grid) {
      const major=d%(grid*4)===0;
      ctx.strokeStyle=d===0?'#859bb0':major?'#c4d1df':'#e8eef5';
      ctx.beginPath();
      ctx.moveTo(d+.5,-half);ctx.lineTo(d+.5,half);
      ctx.moveTo(-half,d+.5);ctx.lineTo(half,d+.5);
      ctx.stroke();
      if(major) {
        ctx.font='14px monospace';
        ctx.fillStyle='#43576b';
        ctx.textAlign='right';ctx.fillText(String(-d/px),-half-8,d);
        ctx.textAlign='center';ctx.fillText(String(d/px),d,half+13);
      }
    }
    // 按颜色一次描边，接缝不叠加线宽；不填充或推断哪一侧为实体。
    ctx.lineCap='round';
    ctx.lineWidth=2;
    for(const part of ['other','左','右'] as const) {
      ctx.strokeStyle=colors[part];
      ctx.beginPath();
      for(const line of lines) if(line.part===part) {
        ctx.moveTo(line.x1*px,-line.y1*px);
        ctx.lineTo(line.x2*px,-line.y2*px);
      }
      ctx.stroke();
    }
    const y=half+43;
    ctx.strokeStyle=colors.other;
    ctx.beginPath();
    ctx.moveTo(-half,y);ctx.lineTo(-half+bar,y);
    for(const x of [-half,-half+bar]) {ctx.moveTo(x,y-5);ctx.lineTo(x,y+5);}
    ctx.stroke();
    ctx.font='bold 15px sans-serif';
    ctx.textAlign='left';
    ctx.fillStyle=colors.other;ctx.fillText(`${bar/px} u   ·   ${px} px/u`,-half+bar+10,y);
    ctx.fillStyle=colors.左;ctx.fillText('左手',-32,y);
    ctx.fillStyle=colors.右;ctx.fillText('右手',24,y);
    ctx.fillStyle=colors.other;ctx.fillText('其他网格',80,y);
    const hasHand=lines.some(l=>l.part===side);
    ctx.textAlign='right';ctx.fillStyle='#8c4032';
    ctx.fillText(!hasHand?'未识别所选手':clipped?'边缘有裁剪':'',half,y);
    ctx.restore();
    return {view,originPixel:[cx,cy],up:xyz(up),clipped,hasHand,segments:lines.length};
  });
  return {image_base64:canvasToBase64(canvas),metadata:{...options,candidate,space:'engine-world',
    width:canvas.width,height:canvas.height,plotSize,gridUnits:grid/px,origin:xyz(sections.origin),right:xyz(sections.right),panels,
    legend:'蓝左手、橙右手、深灰其他；手按蒙皮权重估计。右为估计掌向，上为各图 up。u=模型单位，缩放后请按图中标尺读数。',
    limits:'仅掌心切面，不含纹理透明裁切与连续物理模拟；图外或切面外的情况未知，不能据此断言接触或穿模。'}};
}
