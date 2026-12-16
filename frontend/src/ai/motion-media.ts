import type { EngineHostHandle } from '../engine/EngineHost.ts';
import { mainSkeleton } from './skeleton-image.ts';
import { sampleAt, videoTimeline, type FrameSource } from '../doc/motion-checks.ts';

export function captureColor(engine:EngineHostHandle,r:FrameSource,frame:number,overlay:string,focus?:string) {
  const {image,points,positions}=sampleAt(r,frame,(clip,f)=>engine.sampleFrame(clip,f,true));
  const ctx=image?.getContext('2d');
  if (!image||!ctx||!points) throw Error('没有可用的彩色画面');
  const pixels=ctx.getImageData(0,0,image.width,image.height).data;
  let min=765,max=0;
  for(let i=0;i<pixels.length;i+=16) {
    const sum=pixels[i]+pixels[i+1]+pixels[i+2];
    min=Math.min(min,sum); max=Math.max(max,sum);
  }
  if (max-min<6) throw Error('黑帧或空白画面');
  const bones=engine.getSkeleton();
  if (overlay==='main'||overlay==='all') {
    const keep=overlay==='all'?null:new Set(mainSkeleton({bones,positions}).bones.map(b=>b.name));
    ctx.lineWidth=2;
    bones.forEach(({parentIndex,name},i)=>{
      const p=points[i];
      if (!p || (keep&&!keep.has(name))) return;
      let j=parentIndex;
      for(let k=0;keep&&k<bones.length&&j>=0&&!keep.has(bones[j]?.name);k++) j=bones[j]?.parentIndex??-1;
      const parent=points[j];
      ctx.strokeStyle=name.startsWith('右')?'#ff775e':'#41d4ff';
      if (parent) {
        ctx.beginPath(); ctx.moveTo(parent.x,parent.y); ctx.lineTo(p.x,p.y); ctx.stroke();
      }
      ctx.fillStyle='#ffe282'; ctx.fillRect(p.x-2,p.y-2,4,4);
    });
  }
  if (!focus) return image;
  const center=points[bones.findIndex(b=>b.name===focus)];
  if (!center||center.x<0||center.y<0||center.x>=image.width||center.y>=image.height) throw Error('特写骨骼不在画面内');
  const crop=document.createElement('canvas'); crop.width=crop.height=512;
  const size=Math.min(image.width,image.height)/2;
  crop.getContext('2d')!.drawImage(image,Math.max(0,Math.min(image.width-size,center.x-size/2)),Math.max(0,Math.min(image.height-size,center.y-size/2)),size,size,0,0,512,512);
  return crop;
}

// WebM 单视频轨，时间单位 1 ms。最长 10 秒，一个 Cluster 即可容纳所有时间偏移。
const text=(s:string)=>new TextEncoder().encode(s);
function uint(n:number,bytes=Math.max(1,Math.ceil(Math.log2(n+1)/8))) {
  const a=new Uint8Array(bytes);
  for(let i=bytes-1;i>=0;i--){a[i]=n%256;n=Math.floor(n/256);}
  return a;
}
function element(id:number,...parts:BlobPart[]) {
  const body=new Blob(parts);
  const width=Math.max(1,Math.ceil(Math.log2(body.size+2)/7));
  return new Blob([uint(id),uint(body.size+2**(7*width),width),body]);
}
export function webm(width:number,height:number,fps:number,chunks:{timestamp:number;data:Uint8Array<ArrayBuffer>}[]) {
  const header=element(0x1a45dfa3,element(0x4286,uint(1)),element(0x42f7,uint(1)),element(0x42f2,uint(4)),element(0x42f3,uint(8)),element(0x4282,text('webm')),element(0x4287,uint(2)),element(0x4285,uint(2)));
  const duration=new DataView(new ArrayBuffer(8)); duration.setFloat64(0,chunks.length*1000/fps);
  const app=text('editVMD');
  const info=element(0x1549a966,element(0x2ad7b1,uint(1000000)),element(0x4489,duration),element(0x4d80,app),element(0x5741,app));
  const video=element(0xe0,element(0xb0,uint(width)),element(0xba,uint(height)));
  const track=element(0xae,element(0xd7,uint(1)),element(0x73c5,uint(1)),element(0x83,uint(1)),element(0x86,text('V_VP8')),element(0x23e383,uint(Math.round(1e9/fps))),video);
  const blocks=chunks.map(({timestamp,data})=>element(0xa3,uint(0x81),uint(Math.round(timestamp/1000),2),uint(0x80),data));
  const cluster=element(0x1f43b675,element(0xe7,uint(0)),...blocks);
  return new Blob([header,element(0x18538067,info,element(0x1654ae6b,track),cluster)],{type:'video/webm'});
}

export async function encodePreview(from:number,to:number,fps:number,draw:(frame:number)=>HTMLCanvasElement,signal:AbortSignal) {
  const timeline=videoTimeline(from,to,fps);
  signal.throwIfAborted();
  if (typeof VideoEncoder==='undefined') throw Error('编码器不可用，请使用图集');
  const canvas=document.createElement('canvas');
  const first=draw(from);
  canvas.width=first.width&~1; canvas.height=first.height&~1;
  const {width,height}=canvas;
  const config={codec:'vp8',width,height,framerate:fps,bitrate:3000000};
  if (!(await VideoEncoder.isConfigSupported(config)).supported) throw Error('浏览器不支持 VP8，请使用图集');
  const chunks:{timestamp:number;data:Uint8Array<ArrayBuffer>}[]=[];
  let failure:DOMException|undefined;
  const encoder=new VideoEncoder({error:e=>{failure=e;},output:c=>{
    const data=new Uint8Array(c.byteLength); c.copyTo(data);
    chunks.push({data,timestamp:c.timestamp});
  }});
  const close=()=>{if(encoder.state!=='closed') encoder.close();};
  signal.addEventListener('abort',close);
  try {
    encoder.configure(config);
    for(const {frame,timestamp} of timeline) {
      signal.throwIfAborted();
      if(failure) throw failure;
      const image=frame===from?first:draw(frame);
      canvas.getContext('2d')!.drawImage(image,0,0,width,height);
      const input=new VideoFrame(canvas,{timestamp,duration:Math.round(1e6/fps)});
      try {encoder.encode(input,{keyFrame:true});} finally {input.close();}
      if(encoder.encodeQueueSize>4) await encoder.flush();
      await new Promise(resolve=>setTimeout(resolve,0));
    }
    await encoder.flush(); signal.throwIfAborted();
    if(chunks.length!==timeline.length||chunks.some((c,i)=>c.timestamp!==timeline[i].timestamp)) throw Error('编码丢帧或时间戳异常');
    return {blob:webm(width,height,fps,chunks),frames:chunks.length};
  } finally {signal.removeEventListener('abort',close);close();}
}
