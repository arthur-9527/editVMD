/** 每指 [指根, 第二关节]，指缝按拇指到小指排列。都不是模型 Morph。 */
export type HandWeights = {
  thumb: [number,number];
  index: [number,number];
  middle: [number,number];
  ring: [number,number];
  little: [number,number];
  gaps: [number,number,number,number];
};
export type HandWeightKey = {frame:number; weights:HandWeights};

export const handPresets = {
  open:      {thumb:[0,0],index:[0,0],middle:[0,0],ring:[0,0],little:[0,0],gaps:[1,1,1,1]},
  fist:      {thumb:[1,1],index:[1,1],middle:[1,1],ring:[1,1],little:[1,1],gaps:[0,0,0,0]},
  victory:   {thumb:[1,1],index:[0,0],middle:[0,0],ring:[1,1],little:[1,1],gaps:[0,1,0,0]},
  thumbs_up: {thumb:[0,0],index:[1,1],middle:[1,1],ring:[1,1],little:[1,1],gaps:[1,0,0,0]},
} satisfies Record<string,HandWeights>;
export type HandPreset = keyof typeof handPresets | 'custom';

export function checkHandWeights(value:unknown):asserts value is HandWeights {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==6) throw Error('需要五指屈伸和四个指缝权重');
  for(const [name,template] of Object.entries(handPresets.open)) {
    const row=(value as Record<string,unknown>)[name];
    if(!Array.isArray(row)||row.length!==template.length||template.some((_,i)=>!Number.isFinite(row[i])||row[i]<0||row[i]>1)) {
      throw Error(`${name} 需要 ${template.length} 个 0–1 的手型权重`);
    }
  }
}

/** 只接收完整的绝对手型，不把漏填的权重默认为零。 */
export function checkHandKeys(value:unknown,start:number,end:number):asserts value is HandWeightKey[] {
  if(!Array.isArray(value)||!value.length||value.length>end-start+1) throw Error('请提供区间内的手型权重关键帧');
  let previous=start-1;
  for(const key of value) {
    if(!Number.isSafeInteger(key?.frame)||key.frame<=previous||key.frame>end) throw Error('手型权重关键帧须在区间内严格递增');
    checkHandWeights(key.weights);
    previous=key.frame;
  }
}

/** 首尾保持，区间内逐通道线性插值，不能直接插值已合成的指根四元数。 */
export function sampleHandWeights(keys:HandWeightKey[],frame:number):HandWeights {
  const right=keys.findIndex(k=>k.frame>=frame);
  if(right<0) return keys[keys.length-1].weights;
  if(right===0||keys[right].frame===frame) return keys[right].weights;
  const a=keys[right-1],b=keys[right];
  const t=(frame-a.frame)/(b.frame-a.frame);
  const result={} as HandWeights;
  for(const name of Object.keys(a.weights) as (keyof HandWeights)[]) {
    const row=a.weights[name].map((v,i)=>v+(b.weights[name][i]-v)*t);
    Object.assign(result,{[name]:row});
  }
  return result;
}
