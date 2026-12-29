import type { MotionIR } from './protocol.ts';

const base={version:1,fps:30,base:'neutral',space:'start_leg',interpolation:'smooth',lastFrame:30} as const;
const both:MotionIR['support']=[{from:0,to:31,state:'both'}];

/** 计划 §4.5 的手写基准，不是自动步态生成器。 */
export const oneStep:MotionIR={
  ...base,
  keys:[
    {frame:0,center:{right:0,up:0,forward:0},leftFootIk:{right:0,up:0,forward:0},rightFootIk:{right:0,up:0,forward:0},weights:{left:{arm_forward:0},right:{arm_back:0}}},
    {frame:5,center:{right:-.035,up:-.025,forward:.02},rightFootIk:{up:0,forward:0}},
    {frame:12,center:{right:-.04,up:-.025,forward:.07},rightFootIk:{up:.065,forward:.16},weights:{left:{arm_forward:.12},right:{arm_back:.1}}},
    {frame:20,center:{right:-.01,up:-.035,forward:.14},rightFootIk:{up:0,forward:.32},weights:{left:{arm_forward:.18},right:{arm_back:.15}}},
    {frame:25,center:{right:0,up:-.025,forward:.16},weights:{left:{arm_forward:0},right:{arm_back:0}}},
    {frame:30,center:{right:0,up:-.025,forward:.16}},
  ],
  support:[{from:0,to:5,state:'both'},{from:5,to:20,state:'left'},{from:20,to:31,state:'both'}],
};

/** §11.3 四步手写对照：右、左、右、左收脚。只作为测试输入，不参与解码规则。 */
export const fourSteps:MotionIR={
  ...base,lastFrame:150,
  keys:[
    {frame:0,center:{right:0,up:0,forward:0}},
    {frame:12,center:{right:-.04,up:-.038,forward:.025}},
    {frame:24,center:{right:-.055,up:-.028,forward:.075},rightFootIk:{up:.065,forward:.15}},
    {frame:36,center:{right:-.012,up:-.046,forward:.14},rightFootIk:{up:0,forward:.3},weights:{left:{arm_forward:.14},right:{arm_back:.22}}},
    {frame:42,center:{right:.02,up:-.045,forward:.2}},
    {frame:54,center:{right:.055,up:-.028,forward:.32},leftFootIk:{up:.07,forward:.3}},
    {frame:66,center:{right:.012,up:-.046,forward:.44},leftFootIk:{up:0,forward:.6},weights:{left:{arm_back:.22},right:{arm_forward:.14}}},
    {frame:72,center:{right:-.02,up:-.045,forward:.5}},
    {frame:84,center:{right:-.055,up:-.028,forward:.62},rightFootIk:{up:.07,forward:.6}},
    {frame:96,center:{right:-.012,up:-.046,forward:.74},rightFootIk:{up:0,forward:.9},weights:{left:{arm_forward:.14},right:{arm_back:.22}}},
    {frame:102,center:{right:.02,up:-.045,forward:.8}},
    {frame:114,center:{right:.05,up:-.03,forward:.86},leftFootIk:{up:.055,forward:.75}},
    {frame:126,center:{right:.02,up:-.032,forward:.895},leftFootIk:{up:0,forward:.9},weights:{left:{arm_forward:0},right:{arm_back:0}}},
    // 收脚后先完成双脚承重，再抬高中心，避免落地窗口内膝部伸展影响足首稳定。
    {frame:130,center:{up:-.032}},
    {frame:140,center:{right:0,up:0,forward:.9}},
  ],
  support:[{from:0,to:12,state:'both'},{from:12,to:36,state:'left'},{from:36,to:42,state:'both'},
    {from:42,to:66,state:'right'},{from:66,to:72,state:'both'},{from:72,to:96,state:'left'},
    {from:96,to:102,state:'both'},{from:102,to:126,state:'right'},{from:126,to:151,state:'both'}],
};

export const experiments:Record<string,MotionIR>={
  '自然站立':{...base,keys:[],support:both},
  '右臂抬放':{...base,keys:[{frame:14,weights:{right:{arm_up:.95}}},{frame:27,weights:{right:{arm_up:0}}}],support:both},
  '双臂抬起前倾':{...base,keys:[{frame:18,weights:{left:{arm_up:.7},right:{arm_up:.7},torso:{pitch_forward:.4}}}],support:both},
  '下蹲起立':{...base,keys:[{frame:15,center:{up:-.15}},{frame:28,center:{up:0}}],support:both},
  '左脚抬放':{...base,keys:[{frame:12,leftFootIk:{up:.08}},{frame:22,leftFootIk:{up:0}}],
    support:[{from:0,to:4,state:'both'},{from:4,to:22,state:'right'},{from:22,to:31,state:'both'}]},
  '原地踏步':{...base,lastFrame:92,keys:[
    {frame:5,center:{right:-.03,up:-.02}},{frame:12,rightFootIk:{up:.07}},{frame:20,rightFootIk:{up:0}},
    {frame:27,center:{right:.03,up:-.02}},{frame:34,leftFootIk:{up:.07}},{frame:42,leftFootIk:{up:0}},
    {frame:49,center:{right:-.03,up:-.02}},{frame:56,rightFootIk:{up:.07}},{frame:64,rightFootIk:{up:0}},
    {frame:71,center:{right:.03,up:-.02}},{frame:78,leftFootIk:{up:.07}},{frame:86,leftFootIk:{up:0}},
    {frame:92,center:{right:0,up:0}},
  ],support:[{from:0,to:5,state:'both'},{from:5,to:20,state:'left'},{from:20,to:27,state:'both'},
    {from:27,to:42,state:'right'},{from:42,to:49,state:'both'},{from:49,to:64,state:'left'},
    {from:64,to:71,state:'both'},{from:71,to:86,state:'right'},{from:86,to:93,state:'both'}]},
  '向前一步':oneStep,
  '向前四步收脚':fourSteps,
};
