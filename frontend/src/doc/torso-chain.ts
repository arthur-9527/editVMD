import { buildBoneResolver, mergeEngineBoneKeys, STANDARD_KEY_BONES } from '../lib/bone-map.ts';
import { sampleBoneTrack } from './clip-ops.ts';
import { identity, inv, mul, type RigBone } from './hand-refine.ts';
import type { Clip, Quat4, Vec3Like } from './types.ts';

export type TorsoLink={name:string;share:Vec3Like;aliases:string[]};
const spine=(name:string)=>/^上半身[123１２３]?$/.test(name);
const full={x:1,y:1,z:1};

/** getSkeleton 对外使用标准名，真实骨名用于验证写轨的正向映射。共享的躯干轨不是独立关节。 */
export function torsoChain(rig:RigBone[],real=rig.map(b=>b.name),mapping:Record<string,string|null>={}) {
  const {resolve}=buildBoneResolver(mapping);
  const root=rig.findIndex(b=>b.name==='上半身');
  if(root<0) throw Error('缺少上半身主骨');
  const anchors=rig.flatMap((b,i)=>/^(首|頭|[左右]肩P?)$/.test(b.name)?[i]:[]);
  const ancestors=new Set<number>();
  for(let i of anchors) {
    const path=new Set<number>();
    while(rig[i]&&!path.has(i)&&i!==root) {path.add(i);i=rig[i].parentIndex;}
    if(i===root) for(const id of path) ancestors.add(id);
  }
  const links:TorsoLink[]=[],warnings:string[]=[];
  const seen=new Set<number>();
  let id=root;
  while(true) {
    if(seen.has(id)) throw Error('躯干父链循环');
    seen.add(id);
    const name=rig[id].name,model=resolve(name);
    const aliases=[...new Set([name,model,...STANDARD_KEY_BONES.filter(key=>resolve(key)===model)])];
    if(rig.filter(b=>b.name===name).length!==1||real.filter(n=>n===model).length>1)
      throw Error(`躯干骨重名：${name}`);
    if(aliases.some(key=>STANDARD_KEY_BONES.includes(key)&&!spine(key))) throw Error(`躯干跨部位共享映射：${name}`);
    if(!real.includes(model)||links.some(link=>link.aliases.includes(model))) {
      if(!links.length) throw Error(`请检查映射 ${name}`);
      warnings.push(`${name} 无独立映射，使用已有躯干链`);
      break;
    }
    links.push({name,aliases:aliases.filter(n=>resolve(n)===model),share:full});
    const children=rig.flatMap((b,i)=>b.parentIndex===id&&spine(b.name)&&(!ancestors.size||ancestors.has(i))?[i]:[]);
    if(children.length!==1) {
      if(children.length>1) warnings.push('躯干分支不唯一，仅使用共同主链');
      break;
    }
    id=children[0];
  }
  const count=links.length-1;
  if(count) {
    links[0].share={x:.7,y:.5,z:.4};
    // 保持旧 2/3 组合逐骨分量；1/2 组合按 10/20 分配，额外段平分剩余份额。
    const legacy=count===2&&links.some(l=>l.name.normalize('NFKC')==='上半身3')&&links.some(l=>l.name.normalize('NFKC')==='上半身2');
    for(const [i,link] of links.slice(1).entries()) {
      const small=legacy?link.name.normalize('NFKC')==='上半身2':i===0;
      link.share={x:count===2?(small?.1:.2):.3/count,y:.5/count,z:.6/count};
    }
  }
  return {links,warnings};
}

export type TorsoPlan=ReturnType<typeof torsoChain>;
export function selectTorso(plan:TorsoPlan,bone:unknown) {
  if(bone===undefined) return plan;
  if(typeof bone!=='string'||!spine(bone)) throw Error('torsoBone 需要单根躯干骨名');
  const matches=plan.links.filter(l=>l.name.normalize('NFKC')===bone.normalize('NFKC'));
  if(matches.length!==1) throw Error(`没有唯一可控躯干段 ${bone}`);
  return {links:[{...matches[0],share:full}],warnings:plan.warnings};
}

/** 与 EngineClipStore 的来源顺序和插值一致。写入时解出唯一主轨，其他贡献轨不改。 */
export function foldedSampler(clip:Clip,name:string,aliases?:string[]) {
  if(!aliases||aliases.length<2) return;
  const names=Object.keys(clip.boneTracks).filter(n=>aliases.includes(n));
  if(!names.some(n=>n!==name&&clip.boneTracks[n].length)) return;
  if(!names.includes(name)) names.push(name);
  const sources=names.map(std=>({std,track:clip.boneTracks[std]??[]}));
  const merged=mergeEngineBoneKeys(sources,name);
  const split=names.indexOf(name);
  return (frame:number)=>{
    const product=(from:number,to:number)=>sources.slice(from,to).reduce((q,s)=>mul(q,sampleBoneTrack(s.track,frame)?.rotation??identity),identity);
    const before=inv(product(0,split)),after=inv(product(split+1,names.length));
    return {rotation:sampleBoneTrack(merged,frame)?.rotation??identity,
      primary:(q:Quat4)=>mul(mul(before,q),after)};
  };
}
