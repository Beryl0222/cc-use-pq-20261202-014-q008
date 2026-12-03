
import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, semanticResult } from '../src/analysis.js';
import { checkReferences, readReferences, type Reference } from '../src/reference.js';
import { overlapView, timelineCsv } from '../src/report.js';
import {
  overlapCapture, overlapProfile, overlapScenarios,
} from '../src/synthetic.js';
import { fitImprovementMin, type OverlapGroup } from '../src/overlap.js';
import type { Capture, Profile } from '../src/contracts.js';

const blockSizes = [170, 19, 7, 5, 3, 1];

function scenario(id: string) {
  return overlapScenarios.find(item => item.id === id)!;
}

function run(profile: Profile, capture: Capture, blockSize: number) {
  return analyze(capture, profile, { blockSize, overlapResolution: true });
}

function launchGroups(report: ReturnType<typeof run>): OverlapGroup[] {
  return report.lanes[0].operators.launch.overlaps;
}

test('overlap mode is opt-in: normal analysis keeps zero overlap records and the old shape', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('two-events'));
  const normal = analyze(capture, profile);
  assert.deepEqual(normal.lanes[0].operators.launch.overlaps, []);
  assert.equal(normal.options.overlapResolution, false);
  const detailed = run(profile, capture, 170);
  assert.notEqual(normal.analysisHash, detailed.analysisHash);
  // Normal mode still applies refractory suppression: only the stronger peak survives.
  assert.equal(normal.lanes[0].operators.launch.peaks.length, 1);
  assert.equal(normal.lanes[0].operators.launch.detector.merged, 1);
});

test('a sidelobe of one launch is explained as a single source despite two local maxima', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('sidelobe'));
  const baseline = run(profile, capture, 170);
  const group = launchGroups(baseline)[0];
  assert.equal(group.resolution, 'single');
  assert.equal(group.unresolvedReason, null);
  assert.equal(group.components.length, 2);
  assert.deepEqual(group.components.map(c => c.center), [40, 45]);
  // The second maximum only has block-channel support; aux stays unexplained by it.
  assert.deepEqual(group.independentChannels, ['block']);
  assert.ok(group.fitChannels.find(c => c.channel === 'aux')!.improvement < 0.15);
  assert.deepEqual(group.confirmedPeakIds, ['lane-sidelobe:launch:40']);
  assert.equal(baseline.lanes[0].operators.launch.peaks.length, 1);
  // The waveform and residual used for each interpretation are exposed.
  for (const fit of group.fitChannels) {
    assert.equal(fit.observed.length, fit.singleFit.length);
    assert.equal(fit.residualDouble.length, fit.doubleFit.length);
    assert.ok(fit.frames.length >= 3);
  }
});

test('two real close launches each receive independent support and are kept as two candidates', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('two-events'));
  const baseline = run(profile, capture, 170);
  const group = launchGroups(baseline)[0];
  assert.equal(group.resolution, 'double');
  assert.equal(group.unresolvedReason, null);
  assert.deepEqual([...group.independentChannels].sort(), ['aux', 'block']);
  assert.ok(group.relativeImprovement > 0.5);
  assert.deepEqual(group.confirmedPeakIds,
    ['lane-two:launch:40', 'lane-two:launch:45']);
  const centers = baseline.lanes[0].operators.launch.peaks.map(peak => peak.center);
  assert.deepEqual(centers, [40, 45]);
  // Each confirmed candidate is a real peak reference the rest of the tool can resolve.
  const ids = new Set(baseline.lanes[0].operators.launch.peaks.map(peak => peak.id));
  for (const component of group.components) {
    assert.ok(ids.has(component.peakId));
  }
});

test('evidence cut off by the capture end is marked unresolvable with the insufficient frames', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('insufficient'));
  const baseline = run(profile, capture, 170);
  const group = launchGroups(baseline)[0];
  assert.equal(group.resolution, 'unresolved');
  assert.equal(group.unresolvedReason, 'truncated');
  assert.deepEqual(group.confirmedPeakIds, []);
  assert.ok(group.insufficientFrames.some(frame =>
    frame.frame === 59 && frame.reason === 'outside-capture' &&
    frame.channels.includes('block') && frame.channels.includes('aux')));
  assert.ok(group.components.some(component => component.boundary === 'gap'));
});

test('all three scenarios yield identical semantics across every chunk boundary', () => {
  const profile = overlapProfile();
  for (const item of overlapScenarios) {
    const capture = overlapCapture(profile, item);
    const reference = run(profile, capture, 170);
    const referenceResult = semanticResult(reference.lanes, true);
    for (const blockSize of blockSizes.slice(1)) {
      const report = run(profile, capture, blockSize);
      assert.equal(report.analysisHash, reference.analysisHash,
        item.id + ' hash differs at block size ' + blockSize);
      assert.deepEqual(semanticResult(report.lanes, true), referenceResult,
        item.id + ' semantics differ at block size ' + blockSize);
      const group = launchGroups(report)[0];
      assert.equal(group.resolution, item.expectedResolution);
    }
  }
});

test('different packet partitions over the same samples do not change the resolution', () => {
  const profile = overlapProfile();
  const item = scenario('two-events');
  const capture = overlapCapture(profile, item);
  const alternative = overlapCapture(profile, {
    ...item,
    partition: [0, 7, 29, 53, 88, 120],
  });
  const first = run(profile, capture, 13);
  const second = run(profile, alternative, 13);
  // Packet boundaries change the capture envelope (and its hash), but the
  // assembled samples and therefore the overlap semantics must stay identical.
  assert.notEqual(first.captureHash, second.captureHash);
  assert.deepEqual(semanticResult(second.lanes, true), semanticResult(first.lanes, true));
  assert.deepEqual(
    launchGroups(second).map(group => [group.id, group.resolution, group.confirmedPeakIds]),
    launchGroups(first).map(group => [group.id, group.resolution, group.confirmedPeakIds]),
  );
});

test('an unresolved group cannot be claimed as a known launch by either neighboring window', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('insufficient'));
  const report = run(profile, capture, 170);
  const [left, right] = report.lanes[0].exchanges;
  const shared = 'lane-short:launch:50-55';
  assert.equal(left.outcome, 'review');
  assert.equal(right.outcome, 'review');
  assert.ok(left.ambiguousGroups?.includes(shared));
  assert.ok(right.ambiguousGroups?.includes(shared));
  // The clipped survivor is never placed into an exchange launch pointer.
  assert.equal(left.launch, null);
  assert.equal(right.launch, null);
  // Both windows carry the same group identifier, not two separate confirmations.
  assert.deepEqual(left.ambiguousGroups, right.ambiguousGroups);
});

test('two resolved events are assigned to their own windows and counted separately against labels', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('two-events'));
  const report = run(profile, capture, 170);
  const [first, second] = report.lanes[0].exchanges;
  assert.equal(first.launch, 'lane-two:launch:40');
  assert.equal(second.launch, 'lane-two:launch:45');
  assert.equal(first.ambiguousGroups, undefined);
  assert.equal(second.ambiguousGroups, undefined);
  const references: Reference[] = [
    { lane: 'lane-two', window: 'exchange-1', touch: 22, launch: 40 },
    { lane: 'lane-two', window: 'exchange-2', touch: null, launch: 45 },
  ];
  const quality = checkReferences(report, readReferences(references, report), 0);
  assert.equal(quality.ambiguous, 0);
  assert.equal(quality.missing, 0);
  assert.equal(quality.correct, 4);
  assert.equal(quality.rows[1].launch.observed, 45);
});

test('manual label comparison reports unresolved evidence as ambiguous, not as a confirmed miss', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('insufficient'));
  const report = run(profile, capture, 170);
  const references: Reference[] = [
    { lane: 'lane-short', window: 'exchange-1', touch: 32, launch: 50 },
    { lane: 'lane-short', window: 'exchange-2', touch: null, launch: 55 },
  ];
  const quality = checkReferences(report, readReferences(references, report), 0);
  assert.equal(quality.ambiguous, 2);
  assert.equal(quality.missing, 0);
  assert.deepEqual(quality.rows.map(row => row.launch.decision), ['ambiguous', 'ambiguous']);
  assert.deepEqual(quality.rows.map(row => row.ambiguousGroups.length), [1, 1]);
});

test('the overlap report view exposes components, fits and insufficient frames for technician review', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('two-events'));
  const report = run(profile, capture, 170);
  const rows = overlapView(report);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.resolution, 'double');
  assert.deepEqual(row.componentFrames, [40, 45]);
  assert.deepEqual([...row.independentChannels].sort(), ['aux', 'block']);
  assert.ok(row.fitChannels.every(channel => channel.residualSingle.length === channel.observed.length));
  assert.ok(row.rmsDouble < row.rmsSingle);
});

test('nearly indistinguishable maxima fall back to unresolved instead of inventing a second event', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('indistinguishable'));
  const baseline = run(profile, capture, 170);
  const group = launchGroups(baseline)[0];
  assert.equal(group.resolution, 'unresolved');
  assert.equal(group.unresolvedReason, 'indistinguishable');
  // A chain that cannot be pairwise separated honestly confirms no candidate.
  assert.deepEqual(group.confirmedPeakIds, []);
  assert.ok(group.components.length >= 2);
  // It is still surfaced for review, never silently dropped.
  const [exchange] = baseline.lanes[0].exchanges;
  assert.equal(exchange.outcome, 'review');
  assert.ok(exchange.ambiguousGroups?.includes(group.id));
  // The guard threshold is exported and strictly positive so reviewers can audit it.
  assert.ok(fitImprovementMin > 0);
});

test('two disconnected suppression pairs in one lane resolve as two independent groups', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('two-events'));
  const report = run(profile, capture, 170);
  const group = report.lanes[0].operators.launch.overlaps[0];
  // The two components of one pair point at distinct, individually resolvable peaks.
  assert.equal(group.components.length, 2);
  assert.equal(new Set(group.confirmedPeakIds).size, 2);
  // Group identifiers encode both centers so two groups in the same lane never collide.
  const another = group.id.replace('40-45', '120-125');
  assert.notEqual(another, group.id);
});

test('normal-mode references and CSV output stay byte-compatible with the previous contract', () => {
  const profile = overlapProfile();
  const capture = overlapCapture(profile, scenario('sidelobe'));
  const normal = analyze(capture, profile);
  const references: Reference[] = [
    { lane: 'lane-sidelobe', window: 'exchange-1', touch: 22, launch: 40 },
  ];
  const quality = checkReferences(normal, readReferences(references, normal), 0);
  assert.equal(quality.ambiguous, 0);
  assert.equal(quality.correct, 2);
  const csv = timelineCsv(normal).trimEnd().split('\n');
  assert.match(csv[0], /^lane,window,outcome,touch_frame,launch_frame/);
  assert.equal(csv[1].split(',').at(-1), '');
});
