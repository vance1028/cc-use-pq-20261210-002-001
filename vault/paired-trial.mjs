import { BenchImage } from '../capture/elf-image.mjs';
import { check } from '../contracts.mjs';
import { alignCapture } from '../timing/registration.mjs';
import { TrialPlan } from '../trial/plan.mjs';
import { reconstruct } from '../trial/cycles.mjs';
import { summarizeLanes } from '../decision/lane-summary.mjs';
import { evaluateEnvelope } from '../decision/envelope.mjs';
import { compareTrials } from '../decision/contrast.mjs';
import { loadCaptureRegistry } from '../capture/handover.mjs';

function summarize(plan, captureBytes, imageBytes, handoverBytes = null) {
  const image = new BenchImage(imageBytes);
  const { capture, registry } = loadCaptureRegistry(captureBytes, handoverBytes, plan);
  check(capture.build === image.buildId, 'build-mismatch', '采集构建 ID 与提交的 ELF 不相符');
  const alignment = alignCapture(capture, plan, registry);
  return {
    capture: capture.digest,
    records: capture.records.length,
    image: image.describe(),
    clocks: alignment.clocks,
    handovers: registry ? registry.view() : null,
    ...reconstruct(plan, image, alignment, registry?.cycleHandovers ?? null)
  };
}

export function comparePair(input, baselineCapture, baselineImage, candidateCapture, candidateImage, options = {}) {
  // 第六参也允许直接传候选侧凭据 Buffer，便于库调用的简写形式。
  const opts = Buffer.isBuffer(options) ? { candidateHandover: options } : options;
  const plan = new TrialPlan(input);
  const baseline = summarize(plan, baselineCapture, baselineImage, opts.baselineHandover ?? null);
  const candidate = summarize(plan, candidateCapture, candidateImage, opts.candidateHandover ?? null);
  const decision = compareTrials(plan, baseline, candidate);
  const envelope = {
    baseline: evaluateEnvelope(plan, baseline),
    candidate: evaluateEnvelope(plan, candidate)
  };
  return {
    version: 1,
    campaign: plan.snapshot().campaign,
    plan: plan.digest,
    baseline,
    candidate,
    decision,
    envelope,
    lanes: summarizeLanes(decision, envelope.baseline, envelope.candidate)
  };
}

function sourceAt(side, seq) {
  const anchor = side.clocks.flatMap(clock =>
    clock.anchors.map(anchor => ({ source: clock.source, type: 'sync', ...anchor }))
  ).find(row => row.seq === seq);
  if (anchor) return { scope: 'clock', record: anchor };
  const loss = side.losses.find(row => row.seq === seq);
  if (loss) return { scope: 'loss', record: loss };
  const outside = side.unmanaged.find(row => row.seq === seq);
  if (outside) return { scope: 'outside-plan', record: outside };
  for (const row of side.cycles) {
    const record = row.observations.find(item => item.seq === seq);
    if (record) {
      return { scope: 'cycle', lane: row.lane, cycle: row.cycle, state: row.state,
        handover: row.handover, record };
    }
  }
  return null;
}

function traceFor(side, selected) {
  if (selected.scope !== 'cycle') return null;
  const record = selected.record;
  const anchorIndex = new Map(side.clocks.flatMap(clock =>
    clock.anchors.map(anchor => [anchor.seq, { source: clock.source, ...anchor }])));
  const calibration = record.anchors.map(seq => {
    const anchor = anchorIndex.get(seq);
    return anchor ? {
      seq, tick: anchor.tick, ns: anchor.ns, source: anchor.source,
      card: anchor.card ?? null, generation: anchor.generation ?? null
    } : { seq, missing: true };
  });
  const generation = record.generation ?? null;
  const sameGeneration = calibration.every(anchor => anchor.missing ||
    (anchor.card === (generation?.card ?? null) &&
      anchor.generation === (generation?.generation ?? null)));
  return {
    position: {
      seq: record.seq,
      // LSC1 头 40 字节、每条定长 40 字节，序号即原始入账位置。
      frameOffset: 40 + (record.seq - 1) * 40,
      capture: side.capture
    },
    card: generation ? { source: generation.source, id: generation.card, generation: generation.generation } : null,
    calibration: { anchors: calibration, sameGeneration },
    handover: selected.handover ?? null
  };
}

export function explain(report, name, seq) {
  check(name === 'baseline' || name === 'candidate', 'usage', '请选择 baseline 或 candidate');
  const side = report[name];
  const selected = sourceAt(side, seq);
  check(selected, 'record-not-found', '记录序号超出本次试验的证据范围');
  const mention = [];
  if (selected.scope === 'cycle') {
    const cycle = report.decision.cycles.find(row => row.lane === selected.lane && row.cycle === selected.cycle);
    for (const part of cycle.comparison) {
      if (part[`${name}Evidence`]?.seq === seq) {
        mention.push({ stage: part.stage, state: part.state });
      }
    }
  }
  return {
    campaign: report.campaign,
    side: name,
    capture: side.capture,
    build: side.image.build,
    ...selected,
    trace: traceFor(side, selected),
    decisionEvidence: mention
  };
}
