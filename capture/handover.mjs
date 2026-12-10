import { array, check, hex, integer, jsonBytes, key, shape } from '../contracts.mjs';
import { captureLimits, decodeCapture, decodeLedger } from './frames.mjs';

// 台架日志交接渠道给出的采集换代凭据。凭据本身是 JSON 文档，按捕获字节的
// SHA-256 与具体 LSC1 来件绑定；每条交接边把两代采集卡的记录归属到同一次
// 在途试验（线别 + 周期）。只有注册表核验通过的交接才能让周期跨代承接阶段。

export const handoverLimit = 2 * 1024 * 1024;
export const HANDOVER_KIND = 'lockscope-handover-credential';
export const HANDOVER_VERSION = 1;
const maxHandovers = 512;
const maxRanges = 256;
const maxSeqs = captureLimits.records;
const sources = new Set(['sensor', 'firmware']);

// 交接核验结论码：前两类属于关系矛盾，其余属于证据不足、无法确认。
export const BLOCK = Object.freeze({
  DIGEST: 'handover-capture-mismatch',
  CAMPAIGN: 'handover-campaign-mismatch',
  UNKNOWN_SEQ: 'handover-unknown-seq',
  SEQ_SOURCE: 'handover-seq-source-mismatch',
  OVERLAP: 'generation-overlap',
  CLOCK: 'generation-clock-conflict',
  BRIDGE: 'handover-bridge-missing',
  UNASSIGNED: 'handover-records-unassigned',
  NOT_PLANNED: 'handover-cycle-not-planned'
});

const conflictCodes = new Set([
  BLOCK.DIGEST, BLOCK.CAMPAIGN, BLOCK.UNKNOWN_SEQ, BLOCK.SEQ_SOURCE,
  BLOCK.OVERLAP, BLOCK.CLOCK, BLOCK.UNASSIGNED, BLOCK.NOT_PLANNED
]);

export function cycleId(lane, cycle) {
  return `${lane}/${cycle}`;
}

function parseGeneration(value, path) {
  shape(value, ['card', 'generation', 'ranges', 'seqs'], path);
  const card = key(value.card, `${path} 采集卡身份`);
  const generation = key(value.generation, `${path} 代际标识`);
  const ranges = array(value.ranges, 0, maxRanges, `${path} 序号区间`).map((pair, index) => {
    check(Array.isArray(pair) && pair.length === 2, 'schema',
      `${path} 区间 ${index + 1} 应为 [起点, 终点] 二元组`);
    const start = integer(pair[0], 1, maxSeqs, `${path} 区间起点`);
    const end = integer(pair[1], 1, maxSeqs, `${path} 区间终点`);
    check(start <= end, 'schema', `${path} 区间 ${index + 1} 起点不得晚于终点`);
    return [start, end];
  });
  const seqs = array(value.seqs, 0, maxSeqs, `${path} 显式序号`)
    .map(seq => integer(seq, 1, maxSeqs, `${path} 归属序号`));
  check(ranges.length + seqs.length > 0, 'schema', `${path} 必须声明至少一个归属序号或区间`);
  return Object.freeze({ card, generation, ranges: Object.freeze(ranges), seqs: Object.freeze(seqs),
    key: `${card}#${generation}` });
}

export function parseHandoverCredential(bytes) {
  const value = jsonBytes(bytes, '换代交接凭据');
  shape(value, ['kind', 'version', 'campaign', 'captureDigest', 'handovers'], '换代交接凭据');
  check(value.kind === HANDOVER_KIND, 'schema', '换代交接凭据种类未知');
  check(value.version === HANDOVER_VERSION, 'schema', '换代交接凭据版本未知');
  const campaign = key(value.campaign, '凭据试验代号');
  const captureDigest = hex(value.captureDigest, 64, '凭据绑定的采集摘要');
  const handovers = array(value.handovers, 1, maxHandovers, '交接关系');
  const ids = new Set();
  const normalized = handovers.map((edge, index) => {
    shape(edge, ['id', 'source', 'lane', 'cycle', 'old', 'next'], `交接关系 ${index + 1}`);
    const id = key(edge.id, '交接标识');
    check(!ids.has(id), 'schema', `交接标识重复 ${id}`);
    ids.add(id);
    check(sources.has(edge.source), 'schema', `交接 ${id} 的采集来源未知`);
    const lane = integer(edge.lane, 1, 32, `交接 ${id} 试验线`);
    const cycle = integer(edge.cycle, 1, 0xffffffff, `交接 ${id} 试验周期`);
    const oldGeneration = parseGeneration(edge.old, `交接 ${id} 旧代`);
    const nextGeneration = parseGeneration(edge.next, `交接 ${id} 新代`);
    check(oldGeneration.key !== nextGeneration.key, 'schema', `交接 ${id} 的新旧代际必须不同`);
    return Object.freeze({ id, source: edge.source, lane, cycle, old: oldGeneration, next: nextGeneration });
  });
  return Object.freeze({ kind: HANDOVER_KIND, version: HANDOVER_VERSION, campaign,
    captureDigest, handovers: Object.freeze(normalized) });
}

export function generationSeqSet(generation) {
  const set = new Set(generation.seqs);
  for (const [start, end] of generation.ranges) {
    for (let seq = start; seq <= end; seq += 1) set.add(seq);
  }
  return set;
}

function businessBound(record, lane, cycle) {
  return record && record.lane === lane && record.cycle === cycle &&
    record.type !== 'sync' && record.type !== 'loss';
}

// 依据凭据把帧序列归属到采集卡代际，并逐条核验交接关系是否自洽、能否支撑
// “新旧观测属于同一次在途试验”。返回的 Map 供校时与周期重建使用，view 可入报告。
export function buildGenerationRegistry(frames, credential, plan = null) {
  const records = frames.records;
  const bySeq = new Map(records.map(record => [record.seq, record]));
  const generations = new Map();
  const attribution = new Map();
  const edges = [];
  const globalBlockers = [];

  if (credential.captureDigest !== frames.digest) {
    globalBlockers.push({ code: BLOCK.DIGEST, seq: null });
  }
  if (plan && credential.campaign !== plan.snapshot().campaign) {
    globalBlockers.push({ code: BLOCK.CAMPAIGN, seq: null });
  }

  const claim = (generation, source, edgeId, seq, blockers) => {
    const record = bySeq.get(seq);
    if (!record) {
      blockers.push({ code: BLOCK.UNKNOWN_SEQ, seq });
      return;
    }
    if (record.source !== source) {
      blockers.push({ code: BLOCK.SEQ_SOURCE, seq });
      return;
    }
    const owner = attribution.get(seq);
    if (owner && owner !== generation.key) {
      blockers.push({ code: BLOCK.OVERLAP, seq });
      return;
    }
    attribution.set(seq, generation.key);
    if (!generations.has(generation.key)) {
      generations.set(generation.key, {
        key: generation.key, source, card: generation.card, generation: generation.generation,
        seqs: new Set(), edgeIds: []
      });
    }
    const group = generations.get(generation.key);
    group.seqs.add(seq);
    if (!group.edgeIds.includes(edgeId)) group.edgeIds.push(edgeId);
  };

  for (const edge of credential.handovers) {
    const blockers = globalBlockers.map(item => ({ ...item }));
    const oldSeqs = [...generationSeqSet(edge.old)].sort((a, b) => a - b);
    const nextSeqs = [...generationSeqSet(edge.next)].sort((a, b) => a - b);
    for (const seq of oldSeqs) claim(edge.old, edge.source, edge.id, seq, blockers);
    for (const seq of nextSeqs) claim(edge.next, edge.source, edge.id, seq, blockers);

    // 同一代际内本地时钟只能严格有序；跨代计数相同是正常现象，不得互相去重。
    for (const seqs of [oldSeqs, nextSeqs]) {
      const ticks = new Set();
      for (const seq of seqs) {
        const record = bySeq.get(seq);
        if (record && record.source === edge.source) {
          if (ticks.has(record.tick)) blockers.push({ code: BLOCK.CLOCK, seq });
          ticks.add(record.tick);
        }
      }
    }

    const oldBindsTrial = oldSeqs.some(seq => businessBound(bySeq.get(seq), edge.lane, edge.cycle));
    const nextBindsTrial = nextSeqs.some(seq => businessBound(bySeq.get(seq), edge.lane, edge.cycle));
    if (!oldBindsTrial || !nextBindsTrial) {
      blockers.push({ code: BLOCK.BRIDGE, seq: null });
    }
    if (plan && !plan.snapshot().cycles.some(item => item.lane === edge.lane && item.cycle === edge.cycle)) {
      blockers.push({ code: BLOCK.NOT_PLANNED, seq: null });
    }

    const blocked = blockers.length > 0;
    edges.push({
      id: edge.id, source: edge.source, lane: edge.lane, cycle: edge.cycle,
      oldCard: edge.old.card, oldGeneration: edge.old.generation,
      nextCard: edge.next.card, nextGeneration: edge.next.generation,
      state: blocked ? 'conflict' : 'confirmed',
      blockers: blockers.map(item => ({ code: item.code, seq: item.seq })),
      oldSeqs, nextSeqs
    });
  }

  // 凭据覆盖了某来源的交接，就要求该来源的每条帧都能落到声明代际，
  // 否则无法确认剩余记录属于哪一代校时链。
  const managedSources = new Set(credential.handovers.map(edge => edge.source));
  const unassigned = new Map();
  for (const record of records) {
    if (managedSources.has(record.source) && !attribution.has(record.seq)) {
      if (!unassigned.has(record.source)) unassigned.set(record.source, []);
      unassigned.get(record.source).push(record.seq);
    }
  }
  for (const edgeView of edges) {
    const missing = unassigned.get(edgeView.source);
    if (missing?.length) {
      edgeView.state = 'conflict';
      edgeView.blockers.push({ code: BLOCK.UNASSIGNED, seq: missing[0] });
    }
  }

  const cycleHandovers = new Map();
  for (const edgeView of edges) {
    const key = cycleId(edgeView.lane, edgeView.cycle);
    const pending = edgeView.state === 'conflict';
    const primary = edgeView.blockers[0]?.code ?? null;
    const reason = pending ? (conflictCodes.has(primary) ? 'handover-conflict' : 'handover-unconfirmed') : null;
    const anchorSeq = pickCycleAnchor(bySeq, edgeView);
    const existing = cycleHandovers.get(key);
    if (!existing) {
      cycleHandovers.set(key, {
        lane: edgeView.lane, cycle: edgeView.cycle,
        status: pending ? 'pending' : 'confirmed',
        reason: pending ? reason : null,
        seq: anchorSeq,
        edges: [edgeView.id],
        generations: [{ source: edgeView.source, card: edgeView.oldCard, generation: edgeView.oldGeneration },
          { source: edgeView.source, card: edgeView.nextCard, generation: edgeView.nextGeneration }]
      });
    } else {
      existing.edges.push(edgeView.id);
      for (const gen of [{ source: edgeView.source, card: edgeView.oldCard, generation: edgeView.oldGeneration },
      { source: edgeView.source, card: edgeView.nextCard, generation: edgeView.nextGeneration }]) {
        if (!existing.generations.some(item => item.source === gen.source && item.card === gen.card &&
          item.generation === gen.generation)) existing.generations.push(gen);
      }
      if (pending && existing.status === 'confirmed') {
        existing.status = 'pending';
        existing.reason = reason;
        existing.seq = existing.seq ?? anchorSeq;
      }
    }
  }

  return createRegistry(frames, 'credential', credential, generations, attribution, edges, cycleHandovers, unassigned);
}

function pickCycleAnchor(bySeq, edgeView) {
  const candidates = [...edgeView.nextSeqs, ...edgeView.oldSeqs];
  for (const seq of candidates) {
    const record = bySeq.get(seq);
    if (businessBound(record, edgeView.lane, edgeView.cycle)) return seq;
  }
  return edgeView.blockers.find(item => item.seq != null)?.seq ?? null;
}

// 没有凭据但帧流中出现同源计数逆行：按入账顺序切出候选代际段，
// 并推断被换代跨越的在途周期。推断结果一律“待核”，不自动承接。
export function inferGenerationRegistry(frames) {
  const records = frames.records;
  const runIndexBySeq = new Map();
  const runsBySource = new Map();
  const discontinuities = [];

  for (const source of ['sensor', 'firmware']) {
    const sourceRecords = records.filter(record => record.source === source);
    const runs = [];
    let current = null;
    let lastTick = null;
    for (const record of sourceRecords) {
      if (current === null || record.tick <= lastTick) {
        if (current !== null) {
          discontinuities.push({ source, seq: record.seq, prevSeq: current.seqs.at(-1),
            tick: record.tick.toString(), prevTick: lastTick.toString() });
        }
        current = { index: runs.length, seqs: [] };
        runs.push(current);
      }
      current.seqs.push(record.seq);
      runIndexBySeq.set(record.seq, current.index);
      lastTick = record.tick;
    }
    runsBySource.set(source, runs);
  }

  const generations = new Map();
  const attribution = new Map();
  const cycleHandovers = new Map();

  for (const source of ['sensor', 'firmware']) {
    const runs = runsBySource.get(source);
    runs.forEach((run, index) => {
      const key = `${source}#inferred-${index + 1}`;
      generations.set(key, { key, source, card: null, generation: `inferred-${index + 1}`,
        seqs: new Set(run.seqs), edgeIds: [] });
      for (const seq of run.seqs) attribution.set(seq, key);
    });
  }

  for (const cut of discontinuities) {
    const runs = runsBySource.get(cut.source);
    const index = runIndexBySeq.get(cut.seq);
    const before = runs[index - 1];
    const after = runs[index];
    const cyclesOf = run => new Set(run.seqs.map(seq => records[seq - 1])
      .filter(record => record.lane > 0 && record.cycle > 0)
      .map(record => cycleId(record.lane, record.cycle)));
    const beforeCycles = before ? cyclesOf(before) : new Set();
    const afterCycles = cyclesOf(after);
    const intersection = [...beforeCycles].filter(key => afterCycles.has(key));
    const targets = intersection.length ? intersection : [...afterCycles];
    for (const key of targets) {
      const [laneText, cycleText] = key.split('/');
      const lane = Number(laneText);
      const cycle = Number(cycleText);
      const anchor = after.seqs.map(seq => records[seq - 1])
        .find(record => record.lane === lane && record.cycle === cycle &&
          record.type !== 'sync' && record.type !== 'loss');
      if (!cycleHandovers.has(key)) {
        cycleHandovers.set(key, {
          lane, cycle, status: 'pending', reason: 'handover-unconfirmed',
          seq: anchor?.seq ?? cut.seq, edges: [],
          generations: [
            { source: cut.source, card: null, generation: `inferred-${index}` },
            { source: cut.source, card: null, generation: `inferred-${index + 1}` }
          ]
        });
      }
    }
  }

  return createRegistry(frames, 'inferred', null, generations, attribution, [], cycleHandovers, new Map());
}

function createRegistry(frames, mode, credential, generations, attribution, edges, cycleHandovers, unassigned) {
  const bySeq = new Map(frames.records.map(record => [record.seq, record]));
  const registry = {
    mode,
    digest: frames.digest,
    credential,
    generations,
    attribution,
    edges,
    cycleHandovers,
    unassigned,
    groupsForSource(source) {
      const groups = [];
      for (const group of generations.values()) {
        if (group.source !== source) continue;
        groups.push({
          key: group.key, source, card: group.card, generation: group.generation,
          records: [...group.seqs].sort((a, b) => a - b).map(seq => bySeq.get(seq))
        });
      }
      const leftover = frames.records.filter(record =>
        record.source === source && !attribution.has(record.seq));
      if (leftover.length) {
        groups.push({ key: `${source}#unassigned`, source, card: null, generation: null, records: leftover });
      }
      return groups;
    },
    view() {
      return {
        mode,
        captureDigest: frames.digest,
        credential: credential ? {
          kind: credential.kind, version: credential.version, campaign: credential.campaign,
          captureDigest: credential.captureDigest, handoverCount: credential.handovers.length
        } : null,
        generations: [...generations.values()].map(group => ({
          key: group.key, source: group.source, card: group.card, generation: group.generation,
          recordCount: group.seqs.size, edgeIds: [...group.edgeIds]
        })),
        edges: edges.map(edge => ({
          id: edge.id, source: edge.source, lane: edge.lane, cycle: edge.cycle,
          oldCard: edge.oldCard, oldGeneration: edge.oldGeneration,
          nextCard: edge.nextCard, nextGeneration: edge.nextGeneration,
          state: edge.state, blockers: edge.blockers
        })),
        cycles: [...cycleHandovers.values()].map(view => ({ ...view })),
        unassigned: [...unassigned.entries()].map(([source, seqs]) => ({ source, seqs }))
      };
    }
  };
  return registry;
}

// 采集侧统一入口：有凭据走凭据核验；无凭据时严格解码，仅当撞上同源计数逆行
// 才退化为代际推断（受影响周期待核，其余周期照常重建）。
export function loadCaptureRegistry(captureBytes, handoverBytes, plan) {
  if (handoverBytes) {
    const credential = parseHandoverCredential(handoverBytes);
    const frames = decodeLedger(captureBytes);
    return { capture: frames, registry: buildGenerationRegistry(frames, credential, plan) };
  }
  try {
    return { capture: decodeCapture(captureBytes), registry: null };
  } catch (error) {
    if (error?.code !== 'capture-clock-regression') throw error;
    const frames = decodeLedger(captureBytes);
    return { capture: frames, registry: inferGenerationRegistry(frames) };
  }
}
