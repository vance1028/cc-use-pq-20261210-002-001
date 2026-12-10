import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../contracts.mjs';
import { decodeLedger, encodeCapture } from '../capture/frames.mjs';
import { HANDOVER_KIND, HANDOVER_VERSION } from '../capture/handover.mjs';
import { plan, sample } from './bench-fixture.mjs';

// 合成“传感器采集卡换代”场景：
//   G1 旧卡（大计数原点）在 lane1/cycle1 进行到稳定采样前重启；
//   G2 新卡从很小的计数重新开始，承载 lane1 尾段与完整的 lane2；
//   G1 缓冲区最后一条水位记录在文件末尾迟到。
// 所有实验时钟读数与正常完整录制保持同一时间线，便于核对跨代承接的正确性。

export const CARD_OLD = 'CARD-SENSOR-07';
export const GENERATION_OLD = 'epoch-before-restart';
export const CARD_NEW = 'CARD-SENSOR-07';
export const GENERATION_NEW = 'epoch-after-restart';

const SENSOR_ORIGIN = 9007199254742000n;
const FIRMWARE_ORIGIN = 9007199254755000n;
const NS_ANCHOR_0 = 1_000_000_000n;
const NS_G1_END = 1_016_000_000n;
const NS_G2_START = 1_018_000_000n;
const NS_ANCHOR_75 = 1_075_000_000n;

function row(partial) {
  return {
    source: 'sensor', type: 'level', lane: 0, cycle: 0,
    tick: 0n, pc: 0n, argument: 0, reference: 0n, ...partial
  };
}

// 构造交付顺序中的换代台账。equalCounts 时两代都从 1000 附近计数，
// 用于证明跨代相同局部计数不会被互相去重或错配校时。
export function buildRestartLedger(build, { equalCounts = false } = {}) {
  const normal = sample(build).records;
  const pcOf = (type, lane) => normal.find(item => item.type === type && item.lane === lane).pc;
  const g1Base = equalCounts ? 1000n : SENSOR_ORIGIN;
  const g2Base = 1000n;

  const entries = [
    { owner: 'firmware', record: row({ source: 'firmware', type: 'sync',
      tick: FIRMWARE_ORIGIN, reference: NS_ANCHOR_0 }) },
    { owner: 'g1', record: row({ type: 'sync', tick: g1Base + 0n, reference: NS_ANCHOR_0 }) },
    { owner: 'g1', record: row({ type: 'request', lane: 1, cycle: 1,
      tick: g1Base + 5n, argument: plan.cycles[0].setpointMm }) },
    { owner: 'g1', record: row({ type: 'level', lane: 1, cycle: 1,
      tick: g1Base + 7n, argument: plan.cycles[0].setpointMm - 24 }) },
    { owner: 'g1', record: row({ type: 'sync', tick: g1Base + 16n, reference: NS_G1_END }) },
    { owner: 'firmware', record: row({ source: 'firmware', type: 'drive', lane: 1, cycle: 1,
      tick: FIRMWARE_ORIGIN + 8n, pc: pcOf('drive', 1) }) },
    { owner: 'g2', record: row({ type: 'sync', tick: g2Base + 0n, reference: NS_G2_START }) },
    { owner: 'g2', record: row({ type: 'level', lane: 1, cycle: 1,
      tick: g2Base + 5n, argument: plan.cycles[0].setpointMm }) },
    { owner: 'firmware', record: row({ source: 'firmware', type: 'settle', lane: 1, cycle: 1,
      tick: FIRMWARE_ORIGIN + 19n, pc: pcOf('settle', 1) }) },
    { owner: 'firmware', record: row({ source: 'firmware', type: 'finish', lane: 1, cycle: 1,
      tick: FIRMWARE_ORIGIN + 26n, pc: pcOf('finish', 1), argument: 0 }) },
    { owner: 'g2', record: row({ type: 'request', lane: 2, cycle: 1,
      tick: g2Base + 22n, argument: plan.cycles[1].setpointMm }) },
    { owner: 'g2', record: row({ type: 'level', lane: 2, cycle: 1,
      tick: g2Base + 24n, argument: plan.cycles[1].setpointMm - 24 }) },
    { owner: 'firmware', record: row({ source: 'firmware', type: 'drive', lane: 2, cycle: 1,
      tick: FIRMWARE_ORIGIN + 43n, pc: pcOf('drive', 2) }) },
    { owner: 'g2', record: row({ type: 'level', lane: 2, cycle: 1,
      tick: g2Base + 34n, argument: plan.cycles[1].setpointMm - 3 }) },
    { owner: 'firmware', record: row({ source: 'firmware', type: 'settle', lane: 2, cycle: 1,
      tick: FIRMWARE_ORIGIN + 54n, pc: pcOf('settle', 2) }) },
    { owner: 'g2', record: row({ type: 'level', lane: 2, cycle: 1,
      tick: g2Base + 40n, argument: plan.cycles[1].setpointMm }) },
    { owner: 'firmware', record: row({ source: 'firmware', type: 'finish', lane: 2, cycle: 1,
      tick: FIRMWARE_ORIGIN + 61n, pc: pcOf('finish', 2), argument: 0 }) },
    { owner: 'g2', record: row({ type: 'sync', tick: g2Base + 57n, reference: NS_ANCHOR_75 }) },
    { owner: 'firmware', record: row({ source: 'firmware', type: 'sync',
      tick: FIRMWARE_ORIGIN + 75n, reference: NS_ANCHOR_75 }) },
    // 旧卡缓冲区最后一条稳定前水位，重启后才迟到。
    { owner: 'g1', record: row({ type: 'level', lane: 1, cycle: 1,
      tick: g1Base + 15n, argument: plan.cycles[0].setpointMm - 3 }) }
  ];

  const bytes = encodeCapture(build.image.buildId, plan.tickHz,
    entries.map(entry => entry.record), { monotonic: false });
  const decoded = decodeLedger(bytes);
  const ownerBySeq = new Map(decoded.records.map((record, index) => [record.seq, entries[index].owner]));
  const seqs = { g1: [], g2: [], firmware: [] };
  for (const record of decoded.records) seqs[ownerBySeq.get(record.seq)].push(record.seq);
  return { bytes, digest: sha256(bytes), seqs, records: decoded.records, entries };
}

export function buildHandoverCredential(ledger, { mode = 'confirmed', campaign = plan.campaign } = {}) {
  const oldSeqs = [...ledger.seqs.g1];
  const nextSeqs = [...ledger.seqs.g2];
  let captureDigest = ledger.digest;
  if (mode === 'digest-mismatch') captureDigest = '0'.repeat(64);
  if (mode === 'overlap') {
    // 把旧代的一条 lane1 水位同时声明给新代，制造不可调和的归属矛盾。
    const contested = ledger.records.find(record =>
      ledger.seqs.g1.includes(record.seq) && record.type === 'level' && record.lane === 1);
    nextSeqs.push(contested.seq);
  }
  return {
    kind: HANDOVER_KIND,
    version: HANDOVER_VERSION,
    campaign,
    captureDigest,
    handovers: [{
      id: 'ho-lane1-cycle1',
      source: 'sensor',
      lane: 1,
      cycle: 1,
      old: { card: CARD_OLD, generation: GENERATION_OLD, ranges: [], seqs: oldSeqs },
      next: { card: CARD_NEW, generation: GENERATION_NEW, ranges: [], seqs: nextSeqs }
    }]
  };
}

// 在临时目录落盘一套可直接交给 CLI 的场景文件。
export function populateHandover(directory, build, options = {}) {
  const mode = options.mode ?? 'confirmed';
  const ledger = buildRestartLedger(build, options);
  const baseline = sample(build);
  const planPath = join(directory, 'handover-plan.json');
  const baselineCapture = join(directory, 'baseline.ltx');
  const candidateCapture = join(directory, 'candidate-generation.ltx');
  const baselineElf = build.file;
  const candidateElf = build.file;
  writeFileSync(planPath, JSON.stringify(plan));
  writeFileSync(baselineCapture, baseline.packet);
  writeFileSync(candidateCapture, ledger.bytes);
  let credentialPath = null;
  let credential = null;
  if (mode !== 'inferred') {
    credential = buildHandoverCredential(ledger, { mode, campaign: options.campaign });
    credentialPath = join(directory, `handover-${mode}.json`);
    writeFileSync(credentialPath, JSON.stringify(credential, null, 2));
  }
  const output = join(directory, `handover-${mode}.lockproof`);
  return {
    mode, ledger, credential, credentialPath,
    args: [planPath, baselineCapture, baselineElf, candidateCapture, candidateElf, output],
    output,
    paths: { planPath, baselineCapture, candidateCapture, baselineElf, candidateElf }
  };
}
