import { check, difference } from '../contracts.mjs';

const billion = 1_000_000_000n;
const million = 1_000_000n;
const clockNames = ['sensor', 'firmware'];

function clearAnchors(records, generation = null) {
  return records.filter(row => row.type === 'sync').map(row => ({
    tick: row.tick, ns: row.reference, seq: row.seq,
    card: generation?.card ?? null, generation: generation?.generation ?? null
  }));
}

function validateSegment(left, right, hz, plan) {
  if (right.ns <= left.ns) {
    return 'reference-not-increasing';
  }
  const span = right.ns - left.ns;
  if (span > plan.maxAnchorSpan) {
    return 'anchor-span-exceeded';
  }
  const elapsedTicks = right.tick - left.tick;
  const expected = elapsedTicks * billion;
  const measured = span * hz;
  if (difference(expected, measured) * million > expected * BigInt(plan.maxDriftPpm)) {
    return 'drift-exceeded';
  }
  return null;
}

function translated(record, segments) {
  let low = 0;
  let high = segments.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (segments[mid].right.tick < record.tick) low = mid + 1;
    else high = mid;
  }
  const segment = segments[low];
  if (!segment || record.tick < segment.left.tick) {
    return { ns: null, anchors: [], timingIssue: 'unbracketed' };
  }
  const anchors = [segment.left.seq, segment.right.seq];
  // 防御性核验：段两端校时与待解释记录必须同属一个采集代际，
  // 绝不允许跨代借用另一张卡的校时记录。
  if (record.generationKey &&
    (segment.left.generationKey !== record.generationKey ||
      segment.right.generationKey !== record.generationKey)) {
    return { ns: null, anchors, timingIssue: 'cross-generation-calibration' };
  }
  if (segment.problem) {
    return { ns: null, anchors, timingIssue: segment.problem };
  }
  const since = record.tick - segment.left.tick;
  const duration = segment.right.ns - segment.left.ns;
  const ticks = segment.right.tick - segment.left.tick;
  return { ns: segment.left.ns + (since * duration + ticks / 2n) / ticks, anchors, timingIssue: null };
}

function legacyGroup(source, records) {
  return {
    key: `${source}#legacy`, source, card: null, generation: null,
    generationKey: null, records
  };
}

// registry 为空时保持旧行为：每个来源一条连续时钟链，按入账顺序配对锚点。
// 有注册表时，每条采集代际只使用本代的 sync 锚点投影；旧代迟到记录仍归旧代。
export function alignCapture(capture, plan, registry = null) {
  check(capture.rate === plan.tickHz, 'scenario-mismatch', '采集频率与试验计划不同');
  const observed = [];
  const clocks = [];
  for (const name of clockNames) {
    const sourceRecords = capture.records.filter(row => row.source === name);
    const groups = registry
      ? registry.groupsForSource(name).map(group => ({ ...group,
        generationKey: group.generation ? group.key : null }))
      : [legacyGroup(name, sourceRecords)];

    const anchorViews = [];
    const invalidSpans = [];
    const unsynced = [];

    for (const group of groups) {
      const anchors = clearAnchors(group.records, group)
        .map(anchor => ({ ...anchor, generationKey: group.generationKey }));
      anchors.sort((a, b) => a.tick < b.tick ? -1 : a.tick > b.tick ? 1 : a.seq - b.seq);
      const segments = [];
      for (let index = 1; index < anchors.length; index += 1) {
        const left = anchors[index - 1];
        const right = anchors[index];
        segments.push({ left, right, problem: validateSegment(left, right, BigInt(capture.rate), plan) });
      }
      for (const segment of segments) {
        if (segment.problem) {
          invalidSpans.push({
            first: segment.left.seq, last: segment.right.seq, problem: segment.problem,
            card: group.card ?? null, generation: group.generation ?? null
          });
        }
      }
      for (const record of group.records) {
        if (record.type === 'sync') continue;
        const positioned = { ...record, generationKey: group.generationKey };
        const position = translated(positioned, segments);
        if (position.timingIssue) {
          unsynced.push(record.seq);
        }
        observed.push({
          ...record,
          ...position,
          generation: { source: name, card: group.card ?? null, generation: group.generation ?? null }
        });
      }
      anchorViews.push(...anchors);
    }

    clocks.push({
      source: name,
      anchors: anchorViews.sort((a, b) => a.seq - b.seq).map(anchor => ({
        seq: anchor.seq, tick: String(anchor.tick), ns: String(anchor.ns),
        card: anchor.card ?? null, generation: anchor.generation ?? null
      })),
      invalidSpans: invalidSpans.sort((a, b) => a.first - b.first),
      unsynced
    });
  }
  observed.sort((a, b) => a.seq - b.seq);
  return { observed, clocks };
}
