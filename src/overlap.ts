import type { Gate, Kind, Profile, TemplateChannel } from './contracts.js';
import type { LaneData } from './samples.js';
import type { Boundary, Peak, SuppressionRecord } from './events.js';
import { correlate, SampleState } from './kernel.js';

export type OverlapResolution = 'single' | 'double' | 'unresolved';
export type UnresolvedReason = 'indistinguishable' | 'truncated';

// A second component must explain at least this much more of the observed
// waveform before a two-source interpretation is allowed to replace one source.
export const fitImprovementMin = 0.12;
// Per-channel threshold: a channel only counts as independent support for the
// second component when its own residual improves by at least this fraction.
export const channelImprovementMin = 0.15;
// The second fitted amplitude must stay polarity-consistent and material.
export const amplitudeRatioMin = 0.25;
// Normal-matrix determinant below this relative floor means the two template
// positions are collinear on the available frames and cannot be separated.
export const collinearityFloor = 1e-6;

export interface InsufficientFrame {
  frame: number;
  reason: 'missing' | 'invalid' | 'outside-capture';
  channels: string[];
}

export interface FitChannel {
  channel: string;
  frames: number[];
  observed: number[];
  singleFit: number[];
  doubleFit: number[];
  residualSingle: number[];
  residualDouble: number[];
  rmsSingle: number;
  rmsDouble: number;
  improvement: number;
  amplitudeSingle: number;
  amplitudeFirst: number;
  amplitudeSecond: number;
  independent: boolean;
}

export interface ComponentEvidence {
  peakId: string;
  center: number;
  start: number;
  end: number;
  score: number;
  coverage: number;
  boundary: Boundary;
  channels: string[];
  channelResponses: {
    channel: string;
    available: boolean;
    score: number;
    coverage: number;
  }[];
}

export interface OverlapGroup {
  id: string;
  kind: Kind;
  start: number;
  end: number;
  resolution: OverlapResolution;
  unresolvedReason: UnresolvedReason | null;
  components: ComponentEvidence[];
  independentChannels: string[];
  rmsSingle: number;
  rmsDouble: number;
  relativeImprovement: number;
  fitChannels: FitChannel[];
  insufficientFrames: InsufficientFrame[];
  confirmedPeakIds: string[];
}

interface ChannelFit {
  fit: FitChannel;
  points: number;
  squareSingle: number;
  squareDouble: number;
  secondAmplitudeRatio: number;
  fullSecondFootprint: boolean;
  centerTwoCorrelation: { available: boolean; score: number; coverage: number };
}

function rms(values: number[]): number {
  if (!values.length) {
    return 0;
  }
  let total = 0;
  for (const value of values) {
    total += value * value;
  }
  return Math.sqrt(total / values.length);
}

function fitChannel(lane: LaneData, config: TemplateChannel,
                    first: number, second: number, frames: number,
                    insufficient: Map<number, InsufficientFrame>): ChannelFit | null {
  const channelId = config.id;
  const taps = config.taps;
  const radius = taps.length >> 1;
  const plane = lane.channels.get(channelId)!;
  const windowStart = Math.max(0, Math.min(first, second) - radius);
  const windowEnd = Math.min(frames, Math.max(first, second) + radius + 1);
  const tapAt = (center: number, frame: number): number => {
    const offset = frame - center;
    return Math.abs(offset) > radius ? 0 : taps[offset + radius];
  };
  const xs: number[] = [];
  const t1: number[] = [];
  const t2: number[] = [];
  const framesUsed: number[] = [];
  for (let frame = windowStart; frame < windowEnd; frame++) {
    if (plane.mask[frame] !== 1) {
      const reason = plane.mask[frame] === 2 ? 'invalid' : 'missing';
      const entry = insufficient.get(frame) ?? { frame, reason, channels: [] };
      if (!entry.channels.includes(channelId)) {
        entry.channels.push(channelId);
      }
      insufficient.set(frame, entry);
      continue;
    }
    xs.push(plane.values[frame]);
    t1.push(tapAt(first, frame));
    t2.push(tapAt(second, frame));
    framesUsed.push(frame);
  }
  // Footprint frames that the capture itself cut off.
  const footprintStart = Math.min(first, second) - radius;
  const footprintEnd = Math.max(first, second) + radius + 1;
  for (let frame = footprintStart; frame < windowStart; frame++) {
    const entry = insufficient.get(frame) ?? { frame, reason: 'outside-capture', channels: [] };
    if (!entry.channels.includes(channelId)) {
      entry.channels.push(channelId);
    }
    insufficient.set(frame, entry);
  }
  for (let frame = windowEnd; frame < footprintEnd; frame++) {
    const entry = insufficient.get(frame) ?? { frame, reason: 'outside-capture', channels: [] };
    if (!entry.channels.includes(channelId)) {
      entry.channels.push(channelId);
    }
    insufficient.set(frame, entry);
  }
  if (xs.length < 3) {
    return null;
  }
  let sumT1 = 0;
  let sumT2 = 0;
  let sumT1T1 = 0;
  let sumT2T2 = 0;
  let sumT1T2 = 0;
  let sumXT1 = 0;
  let sumXT2 = 0;
  for (let i = 0; i < xs.length; i++) {
    sumT1 += t1[i];
    sumT2 += t2[i];
    sumT1T1 += t1[i] * t1[i];
    sumT2T2 += t2[i] * t2[i];
    sumT1T2 += t1[i] * t2[i];
    sumXT1 += xs[i] * t1[i];
    sumXT2 += xs[i] * t2[i];
  }
  const amplitudeSingle = sumT1T1 > 0 ? sumXT1 / sumT1T1 : 0;
  const determinant = sumT1T1 * sumT2T2 - sumT1T2 * sumT1T2;
  const relativeDeterminant = sumT1T1 * sumT2T2 > 0 ? determinant / (sumT1T1 * sumT2T2) : 0;
  let amplitudeFirst = 0;
  let amplitudeSecond = 0;
  let collinear = false;
  if (Math.abs(relativeDeterminant) < collinearityFloor) {
    collinear = true;
    amplitudeFirst = amplitudeSingle;
  } else {
    amplitudeFirst = (sumXT1 * sumT2T2 - sumXT2 * sumT1T2) / determinant;
    amplitudeSecond = (sumT1T1 * sumXT2 - sumT1T2 * sumXT1) / determinant;
  }
  const observed = xs;
  const singleFit = t1.map(value => amplitudeSingle * value);
  const doubleFit = t1.map((value, i) => amplitudeFirst * value + amplitudeSecond * t2[i]);
  const residualSingle = observed.map((value, i) => value - singleFit[i]);
  const residualDouble = observed.map((value, i) => value - doubleFit[i]);
  const rmsSingle = rms(residualSingle);
  const rmsDouble = collinear ? rmsSingle : rms(residualDouble);
  const improvement = rmsSingle > 0 ? (rmsSingle - rmsDouble) / rmsSingle : 0;
  // The second component's own footprint must be fully observed on this channel.
  let fullSecondFootprint = true;
  for (let frame = second - radius; frame <= second + radius; frame++) {
    if (frame < 0 || frame >= frames || plane.mask[frame] !== 1) {
      fullSecondFootprint = false;
      break;
    }
  }
  const response = correlate({ ...plane, origin: 0 }, second, config, 0.5);
  return {
    fit: {
      channel: channelId,
      frames: framesUsed,
      observed,
      singleFit,
      doubleFit,
      residualSingle,
      residualDouble,
      rmsSingle,
      rmsDouble,
      improvement,
      amplitudeSingle,
      amplitudeFirst,
      amplitudeSecond,
      independent: false,
    },
    points: xs.length,
    squareSingle: residualSingle.reduce((total, value) => total + value * value, 0),
    squareDouble: residualDouble.reduce((total, value) => total + value * value, 0),
    secondAmplitudeRatio: amplitudeFirst !== 0 ? Math.abs(amplitudeSecond / amplitudeFirst) : 0,
    fullSecondFootprint,
    centerTwoCorrelation: {
      available: response.state === SampleState.Available,
      score: response.score,
      coverage: response.coverage,
    },
  };
}

function componentEvidence(peak: Peak, lane: LaneData, profile: Profile, kind: Kind): ComponentEvidence {
  const template = profile.templates[kind];
  return {
    peakId: peak.id,
    center: peak.center,
    start: peak.start,
    end: peak.end,
    score: peak.score,
    coverage: peak.coverage,
    boundary: peak.boundary,
    channels: peak.channels,
    channelResponses: template.channels.map(config => {
      const plane = lane.channels.get(config.id)!;
      const response = correlate({ ...plane, origin: 0 }, peak.center, config, template.minCoverage);
      return {
        channel: config.id,
        available: response.state === SampleState.Available,
        score: response.score,
        coverage: response.coverage,
      };
    }),
  };
}

function scanEvidenceSpan(lane: LaneData, template: Profile['templates'][Kind], peaks: Peak[],
                          frames: number, insufficient: Map<number, InsufficientFrame>): void {
  for (const config of template.channels) {
    const radius = config.taps.length >> 1;
    const plane = lane.channels.get(config.id)!;
    // A frame f evaluates the template against taps f-radius..f+radius, so the
    // evidence span of a component extends beyond its own center to every frame
    // the detector had to inspect while the component was open, including the
    // first frame that could no longer be evaluated (peak.end).
    const spanStart = Math.min(...peaks.map(peak => peak.start)) - radius;
    const spanEnd = Math.max(...peaks.map(peak => peak.end)) + radius;
    for (let frame = spanStart; frame <= spanEnd; frame++) {
      let reason: InsufficientFrame['reason'] | null = null;
      if (frame < 0 || frame >= frames) {
        reason = 'outside-capture';
      } else if (plane.mask[frame] === 0) {
        reason = 'missing';
      } else if (plane.mask[frame] === 2) {
        reason = 'invalid';
      }
      if (!reason) {
        continue;
      }
      const entry = insufficient.get(frame) ?? { frame, reason, channels: [] };
      if (!entry.channels.includes(config.id)) {
        entry.channels.push(config.id);
      }
      insufficient.set(frame, entry);
    }
  }
}

function resolvePair(records: SuppressionRecord[], lane: LaneData, profile: Profile,
                     kind: Kind, frames: number): OverlapGroup {
  const gate: Gate = profile.gates[kind];
  const template = profile.templates[kind];
  const byId = new Map<string, Peak>();
  for (const record of records) {
    byId.set(record.survivor.id, record.survivor);
    byId.set(record.suppressed.id, record.suppressed);
  }
  const peaks = [...byId.values()].sort((a, b) => a.center - b.center);
  const first = peaks[0];
  const second = peaks[peaks.length - 1];
  const insufficient = new Map<number, InsufficientFrame>();
  const channelFits = new Map<string, ChannelFit>();
  for (const config of template.channels) {
    const fitted = fitChannel(lane, config, first.center, second.center, frames, insufficient);
    if (fitted) {
      channelFits.set(config.id, fitted);
    }
  }
  scanEvidenceSpan(lane, template, peaks, frames, insufficient);
  let pooledSingle = 0;
  let pooledDouble = 0;
  let pooledPoints = 0;
  for (const fitted of channelFits.values()) {
    pooledSingle += fitted.squareSingle;
    pooledDouble += fitted.squareDouble;
    pooledPoints += fitted.points;
  }
  const rmsSingle = pooledPoints ? Math.sqrt(pooledSingle / pooledPoints) : 0;
  const rmsDouble = pooledPoints ? Math.sqrt(pooledDouble / pooledPoints) : 0;
  const relativeImprovement = rmsSingle > 0 ? (rmsSingle - rmsDouble) / rmsSingle : 0;
  const clipped = peaks.some(peak => peak.boundary !== 'threshold');
  const independentChannels: string[] = [];
  const fitChannels: FitChannel[] = [];
  for (const config of template.channels) {
    const fitted = channelFits.get(config.id);
    if (!fitted) {
      continue;
    }
    const correlationOk = fitted.centerTwoCorrelation.available
      && fitted.centerTwoCorrelation.score >= gate.enter;
    const residualOk = fitted.fit.improvement >= channelImprovementMin;
    const amplitudeOk = fitted.secondAmplitudeRatio >= amplitudeRatioMin;
    const independent = correlationOk && residualOk && amplitudeOk && fitted.fullSecondFootprint;
    fitted.fit.independent = independent;
    if (independent) {
      independentChannels.push(config.id);
    }
    fitChannels.push(fitted.fit);
  }
  let resolution: OverlapResolution;
  let unresolvedReason: UnresolvedReason | null = null;
  if (clipped || insufficient.size > 0) {
    resolution = 'unresolved';
    unresolvedReason = 'truncated';
  } else if (independentChannels.length < template.minChannels) {
    resolution = 'single';
  } else if (relativeImprovement < fitImprovementMin) {
    resolution = 'unresolved';
    unresolvedReason = 'indistinguishable';
  } else {
    resolution = 'double';
  }
  const strongest = peaks.reduce((best, peak) =>
    peak.score > best.score || (peak.score === best.score && peak.coverage > best.coverage) ? peak : best, peaks[0]);
  const confirmedPeakIds = resolution === 'double'
    ? peaks.map(peak => peak.id)
    : resolution === 'single'
      ? [strongest.id]
      : [];
  return {
    id: lane.id + ':' + kind + ':' + first.center + '-' + second.center,
    kind,
    start: first.start,
    end: Math.max(...peaks.map(peak => peak.end)),
    resolution,
    unresolvedReason,
    components: peaks.map(peak => componentEvidence(peak, lane, profile, kind)),
    independentChannels,
    rmsSingle,
    rmsDouble,
    relativeImprovement,
    fitChannels,
    insufficientFrames: [...insufficient.values()].sort((a, b) => a.frame - b.frame),
    confirmedPeakIds,
  };
}

function connectedRecords(records: SuppressionRecord[]): SuppressionRecord[][] {
  const adjacency = new Map<string, Set<string>>();
  const recordOf = new Map<string, SuppressionRecord>();
  for (const record of records) {
    const left = record.survivor.id;
    const right = record.suppressed.id;
    if (!adjacency.has(left)) {
      adjacency.set(left, new Set());
    }
    if (!adjacency.has(right)) {
      adjacency.set(right, new Set());
    }
    adjacency.get(left)!.add(right);
    adjacency.get(right)!.add(left);
    recordOf.set(left + '|' + right, record);
    recordOf.set(right + '|' + left, record);
  }
  const seen = new Set<string>();
  const result: SuppressionRecord[][] = [];
  for (const start of adjacency.keys()) {
    if (seen.has(start)) {
      continue;
    }
    const stack = [start];
    const component = new Set<string>();
    while (stack.length) {
      const node = stack.pop()!;
      if (seen.has(node)) {
        continue;
      }
      seen.add(node);
      component.add(node);
      for (const neighbor of adjacency.get(node)!) {
        if (!seen.has(neighbor)) {
          stack.push(neighbor);
        }
      }
    }
    const pair: SuppressionRecord[] = [];
    const nodes = [...component];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const record = recordOf.get(nodes[i] + '|' + nodes[j]);
        if (record) {
          pair.push(record);
        }
      }
    }
    result.push(pair);
  }
  return result;
}

export function resolveOverlaps(records: SuppressionRecord[], lane: LaneData, profile: Profile,
                                kind: Kind, frames: number): OverlapGroup[] {
  if (!records.length) {
    return [];
  }
  const groups: OverlapGroup[] = [];
  for (const pair of connectedRecords(records)) {
    const uniquePeaks = new Map<string, Peak>();
    for (const record of pair) {
      uniquePeaks.set(record.survivor.id, record.survivor);
      uniquePeaks.set(record.suppressed.id, record.suppressed);
    }
    if (uniquePeaks.size === 2) {
      groups.push(resolvePair(pair, lane, profile, kind, frames));
      continue;
    }
    // Longer refractory chains cannot be pairwise separated honestly; keep the
    // evidence visible but mark the cluster as not resolvable with this model.
    const peaks = [...uniquePeaks.values()].sort((a, b) => a.center - b.center);
    groups.push({
      id: lane.id + ':' + kind + ':' + peaks[0].center + '-' + peaks[peaks.length - 1].center,
      kind,
      start: peaks[0].start,
      end: Math.max(...peaks.map(peak => peak.end)),
      resolution: 'unresolved',
      unresolvedReason: 'indistinguishable',
      components: peaks.map(peak => componentEvidence(peak, lane, profile, kind)),
      independentChannels: [],
      rmsSingle: 0,
      rmsDouble: 0,
      relativeImprovement: 0,
      fitChannels: [],
      insufficientFrames: [],
      confirmedPeakIds: [],
    });
  }
  return groups.sort((a, b) => a.start - b.start);
}
