import type { Model } from 'reze-engine';

/** 只在 sampleFrame 的求值窗口内读取；不缓存引擎复用的矩阵或形态权重。 */
export type SectionModel=Pick<Model,'getGeometry'|'getMaterials'|'getSkinning'|'getSkinMatrices'|'getMorphing'|'getEffectiveMorphWeights'>;

export function sectionMesh(model:SectionModel,handBones:Int8Array) {
  // getGeometry 提供可写的 pre-morph 位置副本；getVertices 在 CPU morph 路径下可能已经形变。
  const {positions,indices}=model.getGeometry();
  const {joints,weights}=model.getSkinning();
  const skin=model.getSkinMatrices(),count=positions.length/3;
  if(!count||!indices.length||indices.length%3||joints.length!==count*4||weights.length!==joints.length||skin.length!==handBones.length*16)
    throw Error('无法取得一致的模型网格和蒙皮数据');
  const materials=model.getMaterials(),alpha=materials.map(m=>m.diffuse[3]);
  const {morphs}=model.getMorphing(),effective=model.getEffectiveMorphWeights();
  // 包括组表情间接驱动的顶点偏移。骨骼 morph 已在 skin 中，不能再加一次。
  for(let i=0;i<morphs.length;i++) {
    const w=effective[i],morph=morphs[i];
    if(!w) continue;
    if(morph.type===1) for(const {vertexIndex:v,positionOffset:[x,y,z]} of morph.vertexOffsets) {
      if(v<0||v>=count||Math.max(Math.abs(x),Math.abs(y),Math.abs(z))<1e-4) continue;
      positions[3*v]+=w*x;
      positions[3*v+1]+=w*y;
      positions[3*v+2]+=w*z;
    }
    if(morph.type===8) for(const offset of morph.materialOffsets??[]) {
      const target=offset.materialIndex,a=offset.diffuse[3];
      for(let j=0;j<alpha.length;j++) if(target===-1||target===j) {
        alpha[j]+=w*(offset.offsetType===0?alpha[j]*(a-1):a);
      }
    }
  }
  const ranges:{start:number;end:number}[]=[];
  let start=0;
  for(const [i,material] of materials.entries()) {
    const end=start+material.vertexCount;
    if(end<start||end>indices.length||end%3) throw Error('模型材质索引范围无效');
    if(alpha[i]>=1e-4) ranges.push({start,end});
    start=end;
  }
  if(!materials.length) ranges.push({start:0,end:indices.length});
  else if(start!==indices.length) throw Error('模型材质与网格索引不匹配');

  // reze 的列主序 skin 已包含模型根变换；与 boneMarkerPositions 同为世界空间。
  // 正值为左手权重，负值为右手。混合区域保留几何，分类只影响线色。
  const hand=new Float32Array(count);
  for(let v=0;v<count;v++) {
    const p=v*3,x=positions[p],y=positions[p+1],z=positions[p+2];
    let sx=0,sy=0,sz=0,influence=0;
    for(let k=v*4;k<v*4+4;k++) {
      if(!weights[k]) continue;
      const b=joints[k],m=b*16,w=weights[k]/255;
      sx+=w*(skin[m]*x+skin[m+4]*y+skin[m+8]*z+skin[m+12]);
      sy+=w*(skin[m+1]*x+skin[m+5]*y+skin[m+9]*z+skin[m+13]);
      sz+=w*(skin[m+2]*x+skin[m+6]*y+skin[m+10]*z+skin[m+14]);
      influence+=w*handBones[b];
    }
    if(!Number.isFinite(sx+sy+sz)) throw Error('模型蒙皮后出现无效顶点');
    positions[p]=sx; positions[p+1]=sy; positions[p+2]=sz;
    hand[v]=influence;
  }
  return {positions,indices,ranges,hand};
}
