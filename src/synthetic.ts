import { type Capture, type Packet, type Profile, type Scalar, parseCapture, parseProfile } from './contracts.js';
import type { Reference } from './reference.js';

export const touchWave = [-1, -1, 0, 4, 1, -1, -1];
export const launchWave = [0, -2, -1, 1, 4, 1, -1];

export function synthProfile(): Profile {
  return parseProfile({
    id:'relay-default',
    frequency:250,
    channels:[
      {id:'pad',gain:0.5,zero:10,validMin:-100,validMax:100},
      {id:'block',gain:-0.5,zero:10,validMin:-100,validMax:100},
      {id:'aux',gain:1,zero:-5,validMin:-100,validMax:100},
    ],
    templates:{
      touch:{minCoverage:1,minChannels:2,channels:[
        {id:'pad',taps:touchWave,weight:1,polarity:1,minEnergy:2},
        {id:'aux',taps:touchWave,weight:0.5,polarity:1,minEnergy:2},
      ]},
      launch:{minCoverage:1,minChannels:2,channels:[
        {id:'block',taps:launchWave,weight:1,polarity:1,minEnergy:2},
        {id:'aux',taps:launchWave,weight:0.5,polarity:-1,minEnergy:2},
      ]},
    },
    gates:{
      touch:{enter:.97,exit:.64,minWidth:1,maxWidth:12,refractory:5},
      launch:{enter:.97,exit:.64,minWidth:1,maxWidth:12,refractory:5},
    },
    timing:{minimumGap:-8,maximumGap:20,preferredGap:12,earlyTolerance:2},
  });
}

function embed(samples: Scalar[], wave: number[], center: number, signedAmplitude: number): void {
  const left=center-(wave.length>>1);
  for (const [offset,sample] of wave.entries()) {
    samples[left+offset]=(samples[left+offset]??0)+signedAmplitude*sample;
  }
}

function groups(frames: number): Record<'pad'|'block'|'aux',Scalar[]> {
  return {
    pad:new Array<Scalar>(frames).fill(10),
    block:new Array<Scalar>(frames).fill(10),
    aux:new Array<Scalar>(frames).fill(-5),
  };
}

function synthTouch(data: ReturnType<typeof groups>, midpoint: number, scale: number): void {
  embed(data.pad,touchWave,midpoint,2*scale);
  embed(data.aux,touchWave,midpoint,scale);
}

function synthLaunch(data: ReturnType<typeof groups>, midpoint: number, scale: number): void {
  embed(data.block,launchWave,midpoint,-2*scale);
  embed(data.aux,launchWave,midpoint,-scale);
}

function partition(name: string, data: ReturnType<typeof groups>, points: number[]): Packet[] {
  const [first,...ends]=points;
  let start=first;
  return ends.map(end => {
    const packet={
      id:name+'-'+start,
      lane:name,
      start,
      end,
      samples:Object.fromEntries(Object.entries(data).map(([channel, values]) => [channel,values.slice(start,end)])),
    };
    start=end;
    return packet;
  });
}

export function syntheticMeet(profile: Profile): {capture:Capture; references:Reference[]} {
  const frames=170;
  const a=groups(frames);
  const b=groups(frames);
  synthTouch(a,34,1.6);
  synthLaunch(a,48,1.25);
  synthTouch(a,96,1.9);
  a.aux[111]=110;
  synthTouch(b,49,2);
  synthLaunch(b,42,1.6);
  synthTouch(b,108,1);
  synthLaunch(b,121,1.25);
  b.aux[107]=null;
  const sequences=[
    ...partition('lane-1',a,[0,34,67,112,170]),
    ...partition('lane-2',b,[0,41,79,122,170]),
  ];
  const capture=parseCapture({meet:{
    id:'relay-local',
    frames,
    lanes:[
      {id:'lane-1',finishWindows:[{id:'exchange-1',start:24,end:70},{id:'exchange-2',start:87,end:141}]},
      {id:'lane-2',finishWindows:[{id:'exchange-1',start:21,end:74},{id:'exchange-2',start:89,end:148}]},
    ],
  },packets:[...sequences].reverse().concat(sequences[0])},profile);
  const references: Reference[]=[
    {lane:'lane-1',window:'exchange-1',touch:34,launch:48},
    {lane:'lane-1',window:'exchange-2',touch:96,launch:null},
    {lane:'lane-2',window:'exchange-1',touch:49,launch:42},
    {lane:'lane-2',window:'exchange-2',touch:108,launch:121},
  ];
  return {capture,references};
}

// 短间隔叠加场景使用较宽的迟滞门限，使两个相关峰都能进入抑制区，
// 从而由重叠解析阶段（而不是阈值门限）决定单源、双源或无法拆清。
export function overlapProfile(): Profile {
  return parseProfile({
    id:'relay-overlap',
    frequency:250,
    channels:[
      {id:'pad',gain:0.5,zero:10,validMin:-100,validMax:100},
      {id:'block',gain:-0.5,zero:10,validMin:-100,validMax:100},
      {id:'aux',gain:1,zero:-5,validMin:-100,validMax:100},
    ],
    templates:{
      touch:{minCoverage:1,minChannels:2,channels:[
        {id:'pad',taps:touchWave,weight:1,polarity:1,minEnergy:2},
        {id:'aux',taps:touchWave,weight:0.5,polarity:1,minEnergy:2},
      ]},
      launch:{minCoverage:1,minChannels:2,channels:[
        {id:'block',taps:launchWave,weight:1,polarity:1,minEnergy:2},
        {id:'aux',taps:launchWave,weight:0.5,polarity:-1,minEnergy:2},
      ]},
    },
    gates:{
      touch:{enter:.65,exit:.4,minWidth:1,maxWidth:20,refractory:5},
      launch:{enter:.65,exit:.4,minWidth:1,maxWidth:20,refractory:5},
    },
    timing:{minimumGap:-8,maximumGap:20,preferredGap:12,earlyTolerance:2},
  });
}

function addDeterministicNoise(data: ReturnType<typeof groups>, frames: number, amplitude: number, seed: number): void {
  let state=seed;
  const random=() => {
    state=(state*1103515245+12345)&0x7fffffff;
    return state/0x7fffffff-0.5;
  };
  for (const channel of ['pad','block','aux'] as const) {
    for (let frame=0; frame<frames; frame++) {
      data[channel][frame]=(data[channel][frame]??0)+random()*amplitude;
    }
  }
}

export type OverlapScenarioId = 'sidelobe' | 'two-events' | 'insufficient' | 'indistinguishable';

export interface OverlapScenario {
  id: OverlapScenarioId;
  description: string;
  lane: string;
  expectedResolution: 'single' | 'double' | 'unresolved';
  expectedReason?: 'indistinguishable' | 'truncated';
  centers: number[];
  windows: {id:string;start:number;end:number}[];
  partition: number[];
}

export const overlapScenarios: OverlapScenario[] = [
  {
    id:'sidelobe',
    description:'单个离台叠加弹性回弹，第二峰只在 block 通道有支持，是同一波形的旁瓣',
    lane:'lane-sidelobe',
    expectedResolution:'single',
    centers:[40,45],
    windows:[{id:'exchange-1',start:20,end:90}],
    partition:[0,23,47,71,120],
  },
  {
    id:'two-events',
    description:'两个真实近间隔离台，两条有效通道都对两个位置有独立支持',
    lane:'lane-two',
    expectedResolution:'double',
    centers:[40,45],
    windows:[{id:'exchange-1',start:20,end:43},{id:'exchange-2',start:43,end:90}],
    partition:[0,19,41,67,97,120],
  },
  {
    id:'insufficient',
    description:'双事件的第二条证据被采集末端切掉，无法判断是单源还是双源',
    lane:'lane-short',
    expectedResolution:'unresolved',
    expectedReason:'truncated',
    centers:[50,55],
    windows:[{id:'exchange-1',start:20,end:53},{id:'exchange-2',start:53,end:59}],
    partition:[0,17,31,46,59],
  },
  {
    id:'indistinguishable',
    description:'强噪声在抑制区内制造额外极大值，单源与双源解释近乎等效，无法诚实拆分',
    lane:'lane-blurred',
    expectedResolution:'unresolved',
    expectedReason:'indistinguishable',
    centers:[40,45,50],
    windows:[{id:'exchange-1',start:20,end:90}],
    partition:[0,23,47,71,120],
  },
];

export function overlapCapture(profile: Profile, scenario: OverlapScenario): Capture {
  if (scenario.id==='sidelobe') {
    const frames=120;
    const data=groups(frames);
    synthTouch(data,22,1.6);
    synthLaunch(data,40,1.25);
    embed(data.block,launchWave,45,-2.0);
    addDeterministicNoise(data,frames,0.02,11);
    return parseCapture({
      meet:{id:'overlap-'+scenario.id,frames,lanes:[
        {id:scenario.lane,finishWindows:scenario.windows},
      ]},
      packets:partition(scenario.lane,data,scenario.partition),
    },profile);
  }
  if (scenario.id==='two-events') {
    const frames=120;
    const data=groups(frames);
    synthTouch(data,22,1.6);
    synthLaunch(data,40,1.25);
    synthLaunch(data,45,1.25);
    addDeterministicNoise(data,frames,0.02,23);
    return parseCapture({
      meet:{id:'overlap-'+scenario.id,frames,lanes:[
        {id:scenario.lane,finishWindows:scenario.windows},
      ]},
      packets:partition(scenario.lane,data,scenario.partition),
    },profile);
  }
  if (scenario.id==='insufficient') {
    const frames=59;
    const data=groups(frames);
    synthTouch(data,32,1.6);
    synthLaunch(data,50,1.25);
    synthLaunch(data,55,1.25);
    addDeterministicNoise(data,frames,0.02,31);
    return parseCapture({
      meet:{id:'overlap-'+scenario.id,frames,lanes:[
        {id:scenario.lane,finishWindows:scenario.windows},
      ]},
      packets:partition(scenario.lane,data,scenario.partition),
    },profile);
  }
  // indistinguishable: two genuine close launches under strong deterministic
  // noise that lifts an extra local maximum inside the refractory chain.
  const frames=120;
  const data=groups(frames);
  synthTouch(data,22,1.6);
  synthLaunch(data,40,1.25);
  synthLaunch(data,45,1.25);
  addDeterministicNoise(data,frames,2.2,1);
  return parseCapture({
    meet:{id:'overlap-'+scenario.id,frames,lanes:[
      {id:scenario.lane,finishWindows:scenario.windows},
    ]},
    packets:partition(scenario.lane,data,scenario.partition),
  },profile);
}

