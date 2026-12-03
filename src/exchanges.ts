import type { Interval, Profile, Window } from './contracts.js';
import { toMillis } from './contracts.js';
import type { Peak } from './events.js';
import type { OverlapGroup } from './overlap.js';

export type Outcome = 'matched' | 'early' | 'review' | 'missing-touch' | 'missing-launch';

export interface Exchange {
  window: string;
  touch: string | null;
  launch: string | null;
  gapFrames: number | null;
  gapMillis: number | null;
  outcome: Outcome;
  reason: string;
  ambiguousGroups?: string[];
}

export interface OverlapIndex {
  touch: OverlapGroup[];
  launch: OverlapGroup[];
}

interface EvidencePair {
  touchIndex: number;
  launchIndex: number;
  score: number;
}

function inWindow(peak: Peak, window: Interval): boolean {
  return window.start <= peak.center && peak.center < window.end;
}

function ambiguousPeakIds(groups: OverlapGroup[] | undefined): Set<string> {
  const ids = new Set<string>();
  for (const group of groups ?? []) {
    if (group.resolution === 'unresolved') {
      for (const component of group.components) {
        ids.add(component.peakId);
      }
    }
  }
  return ids;
}

function ambiguousInWindow(groups: OverlapGroup[] | undefined, window: Interval): OverlapGroup[] {
  return (groups ?? []).filter(group => group.resolution === 'unresolved'
    && group.start < window.end && group.end > window.start);
}

function lowerBound(peaks: Peak[], value: number): number {
  let start = 0;
  let end = peaks.length;
  while (start < end) {
    const center = start + ((end - start) >> 1);
    if (peaks[center].center < value) {
      start = center + 1;
    } else {
      end = center;
    }
  }
  return start;
}

function windowPeers(touches: Peak[], launches: Peak[], window: Window,
                     timing: Profile['timing'], blocked: Set<string>): EvidencePair[] {
  const pairs: EvidencePair[] = [];
  for (let i = lowerBound(touches, window.start); i < touches.length && inWindow(touches[i], window); i++) {
    const touch = touches[i];
    if (blocked.has(touch.id)) {
      continue;
    }
    const first = Math.max(window.start, touch.center + timing.minimumGap);
    const last = Math.min(window.end - 1, touch.center + timing.maximumGap);
    for (let j = lowerBound(launches, first); j < launches.length && launches[j].center <= last; j++) {
      const launch = launches[j];
      if (blocked.has(launch.id)) {
        continue;
      }
      const clipped = Number(touch.boundary !== 'threshold') + Number(launch.boundary !== 'threshold');
      const distance = Math.abs(launch.center - touch.center - timing.preferredGap);
      pairs.push({
        touchIndex: i,
        launchIndex: j,
        score: touch.score + launch.score + 0.1 * (touch.coverage + launch.coverage)
          - 0.25 * clipped - 0.2 * distance / Math.max(1, timing.maximumGap - timing.minimumGap),
      });
      if (pairs.length > 10000) {
        throw new RangeError('交接窗口候选过多，请收窄窗口或提高事件阈值');
      }
    }
  }
  return pairs;
}

function choose(options: EvidencePair[]): EvidencePair | null {
  let best: EvidencePair | null = null;
  for (const option of options) {
    if (best === null || option.score > best.score + 1e-12) {
      best = option;
    }
  }
  return best;
}

function bestInWindow(events: Peak[], window: Window, blocked: Set<string>): Peak | null {
  let best: Peak | null = null;
  for (let i = lowerBound(events, window.start); i < events.length && inWindow(events[i], window); i++) {
    const event = events[i];
    if (blocked.has(event.id)) {
      continue;
    }
    if (!best || event.score > best.score || (event.score === best.score && event.coverage > best.coverage)) {
      best = event;
    }
  }
  return best;
}

function unmatched(window: Window, touches: Peak[], launches: Peak[], blocked: Set<string>,
                   ambiguousGroups: string[]): Exchange {
  const touch = bestInWindow(touches, window, blocked);
  const launch = bestInWindow(launches, window, blocked);
  const base = { window: window.id, gapFrames: null, gapMillis: null };
  if (ambiguousGroups.length) {
    return {
      ...base,
      touch: touch?.id ?? null,
      launch: launch?.id ?? null,
      outcome: 'review',
      reason: '短间隔证据无法拆清（可能被采集末端截断或两解释近乎不可区分），不能作为已确知离台用于交接',
      ambiguousGroups,
    };
  }
  if (!touch) {
    return {
      ...base,
      touch: null,
      launch: launch?.id ?? null,
      outcome: 'missing-touch',
      reason: '窗口内未检测到触板候选',
    };
  }
  if (!launch) {
    return {
      ...base,
      touch: touch.id,
      launch: null,
      outcome: 'missing-launch',
      reason: '窗口内未检测到离台候选',
    };
  }
  return {
    ...base,
    touch: touch.id,
    launch: launch.id,
    outcome: 'review',
    reason: '窗口内候选无法在规定间隔内形成可信的交接配对',
  };
}

function matched(window: Window, touch: Peak, launch: Peak, profile: Profile): Exchange {
  const gapFrames = launch.center - touch.center;
  let outcome: Outcome = 'matched';
  let reason = '触板与离台形成可比较的交接证据';
  if (touch.boundary !== 'threshold' || launch.boundary !== 'threshold') {
    outcome = 'review';
    reason = '至少一个事件在采样中断或边界被截断';
  } else if (gapFrames < -profile.timing.earlyTolerance) {
    outcome = 'early';
    reason = '估计离台时间早于触板，且超过分析容差';
  }
  return {
    window: window.id,
    touch: touch.id,
    launch: launch.id,
    gapFrames,
    gapMillis: toMillis(gapFrames, profile.frequency),
    outcome,
    reason,
  };
}

export function assignExchanges(windows: Window[], touches: Peak[], launches: Peak[],
                                profile: Profile, overlaps: OverlapIndex | null = null): Exchange[] {
  const blocked = new Set<string>([
    ...ambiguousPeakIds(overlaps?.touch),
    ...ambiguousPeakIds(overlaps?.launch),
  ]);
  const groups = windows.map(window => windowPeers(touches, launches, window, profile.timing, blocked));
  const selected = groups.map(choose);
  return windows.map((window, index) => {
    const pair = selected[index];
    if (pair) {
      return matched(window, touches[pair.touchIndex], launches[pair.launchIndex], profile);
    }
    const ambiguousGroups = [
      ...ambiguousInWindow(overlaps?.touch, window),
      ...ambiguousInWindow(overlaps?.launch, window),
    ].map(group => group.id);
    return unmatched(window, touches, launches, blocked, ambiguousGroups);
  });
}

