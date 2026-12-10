import { asHex } from '../contracts.mjs';
import { cycleKey } from './plan.mjs';

function track(context, reason, row = null) {
  context.issues.push({ reason, seq: row?.seq ?? null });
}

function observedRecord(row, image, plan) {
  const info = row.pc ? image.identify(row.pc) : null;
  let attributionIssue = null;
  if (info && info.state !== 'resolved') {
    attributionIssue = info.state;
  }
  if (info?.state === 'resolved' && !plan.expected(row.type, info.name)) {
    attributionIssue = 'wrong-feedback-symbol';
  }
  const generation = row.generation && (row.generation.card || row.generation.generation)
    ? { source: row.generation.source, card: row.generation.card ?? null, generation: row.generation.generation ?? null }
    : null;
  return {
    seq: row.seq,
    source: row.source,
    type: row.type,
    rawTick: String(row.tick),
    atNs: row.ns === null ? null : String(row.ns),
    anchors: row.anchors,
    argument: row.argument,
    generation,
    image: info ? { ...info, build: image.buildId, digest: image.digest, pc: asHex(row.pc) } : null,
    timingIssue: row.timingIssue,
    attributionIssue
  };
}

function time(row) {
  return BigInt(row.atNs);
}

function sequence(rows) {
  return rows.slice().sort((a, b) => {
    if (a.atNs === null && b.atNs !== null) return 1;
    if (b.atNs === null && a.atNs !== null) return -1;
    if (a.atNs !== null && b.atNs !== null) {
      const left = time(a);
      const right = time(b);
      if (left !== right) return left < right ? -1 : 1;
    }
    return a.seq - b.seq;
  });
}

function lone(context, type, trace, required) {
  const matching = trace.filter(row => row.type === type);
  if (!matching.length && required) {
    track(context, `missing-${type}`);
  }
  for (const duplicate of matching.slice(1)) {
    track(context, `duplicate-${type}`, duplicate);
  }
  return matching[0];
}

function verifyOrder(context, ordered) {
  for (let index = 1; index < ordered.length; index += 1) {
    const current = ordered[index];
    const prior = ordered[index - 1];
    if (current && prior && current.atNs !== null && prior.atNs !== null && time(current) <= time(prior)) {
      track(context, 'stage-order-uncertain', current);
    }
  }
}

function firstLossAtOrAfter(sorted, from) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (time(sorted[middle]) < from) low = middle + 1;
    else high = middle;
  }
  return sorted[low];
}

function verifyLosses(context, losses, start, stop) {
  if (losses.unlocated) {
    track(context, 'source-loss', losses.unlocated);
  }
  if (start?.atNs == null || stop?.atNs == null) {
    if (losses.sorted.length) track(context, 'source-loss', losses.sorted[0]);
    return;
  }
  const first = firstLossAtOrAfter(losses.sorted, time(start));
  if (first && time(first) <= time(stop)) {
    track(context, 'source-loss', first);
  }
}

function levelAt(observations, before) {
  if (before?.atNs == null) return null;
  let latest = null;
  for (const row of observations) {
    if (row.type === 'level' && row.atNs !== null && time(row) <= time(before)) {
      latest = row;
    }
  }
  return latest;
}

function validateLevels(context, observations, request, finish) {
  for (const row of observations.filter(item => item.type === 'level')) {
    if (row.atNs !== null && request?.atNs != null && finish?.atNs != null &&
      (time(row) < time(request) || time(row) > time(finish))) {
      track(context, 'level-outside-cycle', row);
    }
  }
}

function buildCycle(spec, trace, losses, overlap, handover = null) {
  const context = { ...spec, issues: [] };
  const observations = sequence(trace);
  for (const row of observations) {
    if (row.timingIssue) track(context, row.timingIssue, row);
    if (row.attributionIssue) track(context, row.attributionIssue, row);
    if (overlap.has(row.seq)) track(context, 'same-lane-overlap', row);
  }
  const request = lone(context, 'request', observations, true);
  const finish = lone(context, 'finish', observations, true);
  const cancel = finish?.argument === 1;
  const drive = lone(context, 'drive', observations, !cancel);
  const settle = lone(context, 'settle', observations, !cancel);
  if (settle && !drive && cancel) {
    track(context, 'settle-without-drive', settle);
  }
  if (request && request.argument !== spec.setpointMm) {
    track(context, 'different-setpoint', request);
  }
  verifyOrder(context, [request, drive, settle, finish].filter(Boolean));
  verifyLosses(context, losses, request, finish);
  validateLevels(context, observations, request, finish);
  const level = levelAt(observations, settle);
  if (settle && !level) {
    track(context, 'level-before-settle-missing', settle);
  }
  let state = context.issues.length ? 'uncertain' : cancel ? 'cancelled' : 'complete';
  // 换代交接是跨代承接阶段的唯一闸门：关系矛盾或无法确认时，
  // 该在途周期保留“待核”，但不影响其他完整周期继续给出结论。
  if (handover?.status === 'pending') {
    track(context, handover.reason ?? 'handover-unconfirmed',
      observations.find(row => row.seq === handover.seq) ?? null);
    state = 'handover-pending';
  }
  return {
    ...context,
    state,
    handover: handover ? {
      status: handover.status,
      reason: handover.reason ?? null,
      seq: handover.seq ?? null,
      edges: handover.edges ?? [],
      generations: handover.generations ?? []
    } : null,
    request: request?.seq ?? null,
    stages: {
      drive: drive?.seq ?? null,
      settle: settle?.seq ?? null,
      finish: finish?.seq ?? null
    },
    sample: level?.seq ?? null,
    observations
  };
}

function checkLaneOverlap(groups) {
  const timeline = [];
  for (const group of groups.values()) {
    timeline.push(...group.filter(row => row.atNs !== null &&
      (row.type === 'request' || row.type === 'finish')));
  }
  const active = new Map();
  const flagged = new Set();
  for (const row of sequence(timeline)) {
    if (!active.has(row.lane)) active.set(row.lane, new Map());
    const open = active.get(row.lane);
    if (row.type === 'finish') {
      open.delete(row.cycle);
      continue;
    }
    for (const prior of open.values()) {
      if (prior.cycle !== row.cycle) {
        flagged.add(prior.seq);
        flagged.add(row.seq);
      }
    }
    open.set(row.cycle, row);
  }
  return flagged;
}

function groupObservations(observed, image, plan) {
  const groups = new Map(plan.snapshot().cycles.map(item => [cycleKey(item.lane, item.cycle), []]));
  const losses = [];
  const unmanaged = [];
  for (const row of observed) {
    const item = observedRecord(row, image, plan);
    if (row.type === 'loss') {
      losses.push(item);
      continue;
    }
    const group = groups.get(cycleKey(row.lane, row.cycle));
    if (!group) {
      unmanaged.push({ lane: row.lane, cycle: row.cycle, ...item });
      continue;
    }
    group.push({ ...item, lane: row.lane, cycle: row.cycle });
  }
  return { groups, losses, unmanaged };
}

export function reconstruct(plan, image, alignment, cycleHandovers = null) {
  const { groups, losses, unmanaged } = groupObservations(alignment.observed, image, plan);
  const conflicts = checkLaneOverlap(groups);
  const lossIndex = {
    sorted: sequence(losses.filter(row => row.atNs !== null)),
    unlocated: losses.find(row => row.atNs === null)
  };
  return {
    cycles: plan.snapshot().cycles.map(spec =>
      buildCycle(spec, groups.get(cycleKey(spec.lane, spec.cycle)), lossIndex, conflicts,
        cycleHandovers?.get(cycleKey(spec.lane, spec.cycle)) ?? null)),
    unmanaged,
    losses
  };
}
