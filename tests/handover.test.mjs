import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256, stable } from '../contracts.mjs';
import { decodeCapture, decodeLedger, encodeCapture, captureLimits } from '../capture/frames.mjs';
import {
  buildGenerationRegistry, inferGenerationRegistry, parseHandoverCredential
} from '../capture/handover.mjs';
import { alignCapture } from '../timing/registration.mjs';
import { TrialPlan } from '../trial/plan.mjs';
import { reviewWindow } from '../trial/window.mjs';
import { comparePair, explain } from '../vault/paired-trial.mjs';
import { inspectProof, produceProof, replayProof } from '../vault/proof.mjs';
import { summarizeReport } from '../vault/summary.mjs';
import { cli, compile, plan, sample } from '../fixtures/bench-fixture.mjs';
import {
  buildRestartLedger, buildHandoverCredential, populateHandover,
  CARD_OLD, GENERATION_OLD, CARD_NEW, GENERATION_NEW
} from '../fixtures/handover-fixture.mjs';
import { elfLimit } from '../capture/elf-image.mjs';

let root;
let build;
let baselinePacket;
let trialPlan;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'handover-native-'));
  build = compile(root, 0);
  baselinePacket = sample(build).packet;
  trialPlan = new TrialPlan(plan);
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function compareCandidate(ledger, credential = null, extra = {}) {
  const handover = credential ? Buffer.from(JSON.stringify(credential)) : undefined;
  return comparePair(plan, baselinePacket, build.bytes, ledger.bytes, build.bytes,
    { candidateHandover: handover, ...extra });
}

test('确认的换代凭据让同一在途周期跨代承接阶段，二线结论不受影响', () => {
  const ledger = buildRestartLedger(build);
  const credential = buildHandoverCredential(ledger);
  const report = compareCandidate(ledger, credential);

  assert.equal(report.decision.verdict, 'equivalent');
  assert.deepEqual(report.decision.cycles.map(row => [row.lane, row.cycle, row.verdict, row.firstDifference]),
    [[1, 1, 'equivalent', null], [2, 1, 'equivalent', null]]);
  const lane1 = report.candidate.cycles[0];
  assert.equal(lane1.state, 'complete');
  assert.equal(lane1.handover.status, 'confirmed');
  assert.deepEqual(lane1.handover.edges, ['ho-lane1-cycle1']);
  assert.equal(report.candidate.handovers.mode, 'credential');
  assert.equal(report.candidate.handovers.edges[0].state, 'confirmed');

  // 旧代缓冲区迟到的稳定前水位仍按旧代校时解释，并被选为稳定样本。
  const lateSeq = ledger.seqs.g1.at(-1);
  assert.equal(lateSeq, 20);
  const late = lane1.observations.find(row => row.seq === lateSeq);
  assert.equal(late.type, 'level');
  assert.equal(late.atNs, '1015000000');
  assert.equal(late.generation.card, CARD_OLD);
  assert.equal(late.generation.generation, GENERATION_OLD);
  assert.deepEqual(late.anchors, [2, 5]);
  assert.equal(lane1.sample, lateSeq);
  assert.equal(lane1.stages.drive, 6);
  assert.equal(lane1.stages.settle, 9);
  assert.equal(lane1.stages.finish, 10);

  // 换代后的 lane1 尾段与完整 lane2 使用新代自己的校时链。
  const g2Lane1 = ledger.seqs.g2.find(seq => {
    const record = ledger.records.find(item => item.seq === seq);
    return record.type === 'level' && record.lane === 1;
  });
  const g2Level = lane1.observations.find(row => row.seq === g2Lane1);
  assert.equal(g2Level.atNs, '1023000000');
  assert.equal(g2Level.generation.card, CARD_NEW);
  assert.equal(g2Level.generation.generation, GENERATION_NEW);
  assert.deepEqual(g2Level.anchors, [7, 18]);

  assert.equal(report.envelope.candidate.status, 'within-envelope');
  assert.deepEqual(report.envelope.candidate.cycles.map(row => row.status),
    ['within-envelope', 'within-envelope']);

  const summary = summarizeReport(report, 1);
  assert.deepEqual(summary.candidate.byCycle, { complete: 1 });
  assert.equal(summary.candidate.handovers.cycles[0].status, 'confirmed');
});

test('复核追查可定位原始位置、采集卡代际与实际适用的本代校时证据', () => {
  const ledger = buildRestartLedger(build);
  const credential = buildHandoverCredential(ledger);
  const report = compareCandidate(ledger, credential);
  const lateSeq = ledger.seqs.g1.at(-1);
  const g2Lane1 = ledger.seqs.g2.find(seq => {
    const record = ledger.records.find(item => item.seq === seq);
    return record.type === 'level' && record.lane === 1;
  });

  const late = explain(report, 'candidate', lateSeq);
  assert.equal(late.scope, 'cycle');
  assert.equal(late.trace.position.seq, lateSeq);
  assert.equal(late.trace.position.frameOffset, 40 + (lateSeq - 1) * 40);
  assert.equal(late.trace.position.capture, report.candidate.capture);
  assert.deepEqual(late.trace.card, { source: 'sensor', id: CARD_OLD, generation: GENERATION_OLD });
  assert.equal(late.trace.calibration.sameGeneration, true);
  assert.deepEqual(late.trace.calibration.anchors.map(anchor => [anchor.seq, anchor.card, anchor.generation]),
    [[2, CARD_OLD, GENERATION_OLD], [5, CARD_OLD, GENERATION_OLD]]);
  assert.equal(late.trace.handover.status, 'confirmed');
  assert.deepEqual(late.decisionEvidence, [{ stage: 'level-at-settle', state: 'matched' }]);

  const post = explain(report, 'candidate', g2Lane1);
  assert.equal(post.trace.card.generation, GENERATION_NEW);
  assert.equal(post.trace.calibration.sameGeneration, true);
  assert.deepEqual(post.trace.calibration.anchors.map(anchor => anchor.generation),
    [GENERATION_NEW, GENERATION_NEW]);

  // 窗口并排视图同样携带代际与校时锚点身份。
  const window = reviewWindow(report, 1, 1, 0n, 30000000n, 2000000n);
  const lateEvent = window.candidate.events.find(row => row.seq === lateSeq);
  assert.equal(lateEvent.generation.generation, GENERATION_OLD);
  assert.ok(window.candidate.anchors.some(anchor =>
    anchor.card === CARD_OLD && anchor.generation === GENERATION_OLD));
  assert.ok(window.candidate.anchors.every(anchor => anchor.card === null ||
    anchor.generation === GENERATION_OLD || anchor.generation === GENERATION_NEW ||
    anchor.generation === null));
});

test('跨代相同局部计数各自保留，绝不互相去重或错配校时', () => {
  const ledger = buildRestartLedger(build, { equalCounts: true });
  const credential = buildHandoverCredential(ledger);
  const report = compareCandidate(ledger, credential);

  // 帧级 identity 始终是全局序号：两条同 tick 记录都在台账中。
  assert.equal(ledger.records.length, 20);
  assert.equal(decodeLedger(ledger.bytes).records.length, 20);

  const lane1 = report.candidate.cycles[0];
  const g1Request = lane1.observations.find(row => row.seq === 3);
  const g2Level = lane1.observations.find(row => row.seq === 8);
  assert.equal(g1Request.rawTick, '1005');
  assert.equal(g2Level.rawTick, '1005');
  assert.notEqual(g1Request.seq, g2Level.seq);
  assert.equal(g1Request.atNs, '1005000000');
  assert.equal(g2Level.atNs, '1023000000');
  assert.equal(g1Request.generation.generation, GENERATION_OLD);
  assert.equal(g2Level.generation.generation, GENERATION_NEW);
  assert.equal(report.decision.cycles[0].verdict, 'equivalent');
  assert.equal(report.decision.cycles[1].verdict, 'equivalent');
});

test('归属矛盾的凭据把在途周期置为待核，完整二线继续给出结论', () => {
  const ledger = buildRestartLedger(build);
  const conflict = buildHandoverCredential(ledger, { mode: 'overlap' });
  const report = compareCandidate(ledger, conflict);

  assert.equal(report.decision.verdict, 'inconclusive');
  const lane1 = report.decision.cycles[0];
  assert.equal(lane1.verdict, 'inconclusive');
  assert.equal(lane1.candidateState, 'handover-pending');
  assert.deepEqual(lane1.candidateIssues, [{ reason: 'handover-conflict', seq: 4 }]);
  assert.equal(report.candidate.cycles[0].state, 'handover-pending');
  assert.equal(report.candidate.cycles[0].handover.status, 'pending');
  assert.equal(report.candidate.cycles[0].handover.reason, 'handover-conflict');

  assert.equal(report.decision.cycles[1].verdict, 'equivalent');
  assert.equal(report.candidate.cycles[1].state, 'complete');
  assert.deepEqual(report.envelope.candidate.cycles.map(row => row.status),
    ['insufficient-evidence', 'within-envelope']);

  const summary = summarizeReport(report);
  assert.equal(summary.candidate.byCycle['handover-pending'], 1);
  assert.equal(summary.candidate.byIssue['handover-conflict'], 1);
  assert.equal(summary.lanes.find(row => row.lane === 2).verdicts.equivalent, 1);
});

test('摘要不绑定或试验代号不符时交接无法确认，周期待核', () => {
  const ledger = buildRestartLedger(build);
  const digestBad = buildHandoverCredential(ledger, { mode: 'digest-mismatch' });
  const reportA = compareCandidate(ledger, digestBad);
  assert.equal(reportA.candidate.cycles[0].state, 'handover-pending');
  assert.equal(reportA.candidate.cycles[0].handover.reason, 'handover-conflict');
  assert.ok(reportA.candidate.handovers.edges[0].blockers.some(
    blocker => blocker.code === 'handover-capture-mismatch'));
  assert.equal(reportA.decision.cycles[1].verdict, 'equivalent');

  const campaignBad = buildHandoverCredential(ledger, { campaign: 'other-campaign' });
  const reportB = compareCandidate(ledger, campaignBad);
  assert.equal(reportB.candidate.cycles[0].handover.reason, 'handover-conflict');
  assert.ok(reportB.candidate.handovers.edges[0].blockers.some(
    blocker => blocker.code === 'handover-campaign-mismatch'));
});

test('没有凭据但帧流出现计数逆行时推断待核，且不误伤完整二线', () => {
  const ledger = buildRestartLedger(build);
  assert.throws(() => decodeCapture(ledger.bytes), { code: 'capture-clock-regression' });
  assert.equal(decodeLedger(ledger.bytes).records.length, 20);

  const report = compareCandidate(ledger, null);
  assert.equal(report.candidate.handovers.mode, 'inferred');
  const lane1 = report.candidate.cycles[0];
  assert.equal(lane1.state, 'handover-pending');
  assert.equal(lane1.handover.status, 'pending');
  assert.equal(lane1.handover.reason, 'handover-unconfirmed');
  assert.ok(lane1.issues.some(issue => issue.reason === 'handover-unconfirmed'));
  assert.equal(report.decision.cycles[0].verdict, 'inconclusive');
  assert.equal(report.decision.cycles[1].verdict, 'equivalent');
  assert.equal(report.candidate.cycles[1].state, 'complete');

  const registry = inferGenerationRegistry(decodeLedger(ledger.bytes));
  assert.equal(registry.cycleHandovers.get('1/1').reason, 'handover-unconfirmed');
  assert.equal(registry.cycleHandovers.has('2/1'), false);
});

test('校时链按代际隔离：本代锚点不足时不外借另一代校时记录', () => {
  const pcDrive = sample(build).records.find(item => item.type === 'drive' && item.lane === 1).pc;
  const records = [
    { source: 'sensor', type: 'sync', lane: 0, cycle: 0, tick: 0n, pc: 0n, argument: 0, reference: 1000000000n },
    { source: 'sensor', type: 'sync', lane: 0, cycle: 0, tick: 10n, pc: 0n, argument: 0, reference: 1010000000n },
    { source: 'sensor', type: 'request', lane: 1, cycle: 1, tick: 5n, pc: 0n, argument: 180, reference: 0n },
    { source: 'sensor', type: 'sync', lane: 0, cycle: 0, tick: 1000n, pc: 0n, argument: 0, reference: 1020000000n },
    { source: 'sensor', type: 'level', lane: 1, cycle: 1, tick: 1005n, pc: 0n, argument: 180, reference: 0n },
    // 一条合法固件反馈，保证另一来源链路不被场景构造污染。
    { source: 'firmware', type: 'drive', lane: 1, cycle: 1, tick: 5000n, pc: pcDrive, argument: 0, reference: 0n }
  ];
  const bytes = encodeCapture(build.image.buildId, plan.tickHz, records, { monotonic: false });
  const frames = decodeLedger(bytes);
  const credential = {
    kind: 'lockscope-handover-credential', version: 1, campaign: plan.campaign,
    captureDigest: sha256(bytes),
    handovers: [{
      id: 'iso', source: 'sensor', lane: 1, cycle: 1,
      old: { card: 'CARD-A', generation: 'g1', ranges: [], seqs: [1, 2, 3] },
      next: { card: 'CARD-B', generation: 'g2', ranges: [], seqs: [4, 5] }
    }]
  };
  const registry = buildGenerationRegistry(frames, credential, trialPlan);
  assert.equal(registry.edges[0].state, 'confirmed');
  const alignment = alignCapture(frames, trialPlan, registry);
  const bySeq = new Map(alignment.observed.map(row => [row.seq, row]));
  assert.equal(bySeq.get(3).ns, 1005000000n);
  assert.equal(bySeq.get(5).ns, null);
  assert.equal(bySeq.get(5).timingIssue, 'unbracketed');

  // 不变量：每条被解释记录引用的校时锚点都属于它自己的代际。
  const anchorGeneration = new Map(alignment.clocks[0].anchors.map(anchor => [anchor.seq, anchor.generation]));
  for (const row of alignment.observed) {
    for (const seq of row.anchors) {
      assert.equal(anchorGeneration.get(seq), row.generation.generation);
    }
  }
});

test('凭据 schema 严格：种类、版本、摘要、归属都不可含糊', () => {
  const ledger = buildRestartLedger(build);
  const valid = buildHandoverCredential(ledger);
  assert.doesNotThrow(() => parseHandoverCredential(Buffer.from(JSON.stringify(valid))));
  const badKind = { ...valid, kind: 'other' };
  assert.throws(() => parseHandoverCredential(Buffer.from(JSON.stringify(badKind))), { code: 'schema' });
  const badDigest = { ...valid, captureDigest: 'zzzz' };
  assert.throws(() => parseHandoverCredential(Buffer.from(JSON.stringify(badDigest))), /十六进制/);
  const missing = { ...valid };
  delete missing.handovers;
  assert.throws(() => parseHandoverCredential(Buffer.from(JSON.stringify(missing))), /字段不匹配/);
  const contradictoryShape = structuredClone(valid);
  contradictoryShape.handovers[0].old.seqs = [500];
  // 序号在格式上限内但超出本采集实际条数：凭据可解析，交接被核验阻断。
  const registry = buildGenerationRegistry(decodeLedger(ledger.bytes),
    parseHandoverCredential(Buffer.from(JSON.stringify(contradictoryShape))), trialPlan);
  assert.equal(registry.edges[0].state, 'conflict');
  assert.ok(registry.edges[0].blockers.some(item => item.code === 'handover-unknown-seq'));
});

test('凭据序号超出实际采集时全链路不崩溃，受影响周期待核', () => {
  const ledger = buildRestartLedger(build);
  const shape = buildHandoverCredential(ledger);
  shape.handovers[0].old.seqs = [500];
  const report = compareCandidate(ledger, shape);
  assert.equal(report.candidate.cycles[0].state, 'handover-pending');
  assert.equal(report.decision.cycles[0].verdict, 'inconclusive');
  assert.equal(report.decision.cycles[1].verdict, 'equivalent');
  assert.ok(report.candidate.handovers.edges[0].blockers.some(
    blocker => blocker.code === 'handover-unknown-seq'));
});

test('CLI 全流程：凭据 compare、封存重放、manifest、handover 辨认与 explain 追查', () => {
  const scenario = populateHandover(root, build, { mode: 'confirmed' });
  const current = cli('compare', ...scenario.args, '--candidate-handover', scenario.credentialPath);
  assert.equal(current.state, 'created');
  assert.equal(current.decision.verdict, 'equivalent');
  assert.deepEqual(current.decision.cycles.map(row => row.verdict), ['equivalent', 'equivalent']);
  assert.equal(current.handovers.candidate.edges[0].state, 'confirmed');

  const verified = cli('verify', scenario.output, current.digest);
  assert.equal(verified.verified, true);
  assert.deepEqual(verified.decision, current.decision);

  const manifest = cli('manifest', scenario.output, current.digest);
  assert.equal(manifest.candidateHandover.digest, sha256(readFileSync(scenario.credentialPath)));
  assert.equal(manifest.candidateHandover.handovers[0].id, 'ho-lane1-cycle1');

  const inspected = inspectProof(readFileSync(scenario.output), current.digest);
  assert.equal(inspected.candidateHandover.campaign, plan.campaign);
  const replayed = replayProof(readFileSync(scenario.output), current.digest);
  assert.equal(replayed.report.candidate.handovers.edges[0].state, 'confirmed');

  const handover = cli('handover', scenario.credentialPath, scenario.paths.candidateCapture,
    scenario.paths.planPath);
  assert.equal(handover.digestMatches, true);
  assert.equal(handover.edges[0].state, 'confirmed');
  assert.deepEqual(handover.generations.map(row => row.generation),
    [GENERATION_OLD, GENERATION_NEW]);

  const lateSeq = scenario.ledger.seqs.g1.at(-1);
  const traced = cli('explain', scenario.output, current.digest, 'candidate', String(lateSeq));
  assert.equal(traced.trace.card.id, CARD_OLD);
  assert.equal(traced.trace.card.generation, GENERATION_OLD);
  assert.equal(traced.trace.calibration.sameGeneration, true);
  assert.equal(traced.trace.position.frameOffset, 40 + (lateSeq - 1) * 40);

  const window = cli('window', scenario.output, current.digest, '1', '1', '0', '30000000', '2000000');
  const lateEvent = window.candidate.events.find(row => row.seq === lateSeq);
  assert.equal(lateEvent.generation.generation, GENERATION_OLD);

  // 第七位置参数把凭据交给基准侧：交换两侧采集顺序，验证位置参数解析与
  // 基准侧换代同样被承接（候选侧是无凭据的完整录制）。
  const swappedOutput = join(root, 'swapped-handover.lockproof');
  const swapped = cli('compare', scenario.paths.planPath, scenario.paths.candidateCapture,
    scenario.paths.candidateElf, scenario.paths.baselineCapture, scenario.paths.baselineElf,
    swappedOutput, scenario.credentialPath);
  assert.equal(swapped.state, 'created');
  assert.equal(swapped.decision.verdict, 'equivalent');
  assert.equal(swapped.handovers.baseline.edges[0].state, 'confirmed');
  assert.equal(swapped.handovers.candidate, null);
  assert.equal(swapped.decision.cycles[0].baselineState, 'complete');
  assert.equal(cli('verify', swappedOutput, swapped.digest).verified, true);
});

test('CLI 矛盾场景退出码为 0 且待核周期与二线结论同时可读', () => {
  const conflict = populateHandover(root, build, { mode: 'overlap' });
  const current = cli('compare', ...conflict.args, '--candidate-handover', conflict.credentialPath);
  assert.equal(current.state, 'created');
  assert.equal(current.decision.verdict, 'inconclusive');
  assert.equal(current.decision.cycles[0].candidateState, 'handover-pending');
  assert.equal(current.decision.cycles[1].verdict, 'equivalent');

  const verified = cli('verify', conflict.output, current.digest);
  assert.equal(verified.verified, true);
  assert.deepEqual(verified.decision.cycles[0].candidateIssues,
    [{ reason: 'handover-conflict', seq: 4 }]);

  const lane1 = cli('summary', conflict.output, current.digest, '1');
  assert.equal(lane1.candidate.byCycle['handover-pending'], 1);
  assert.equal(lane1.candidate.byIssue['handover-conflict'], 1);
  const lane2 = cli('summary', conflict.output, current.digest, '2');
  assert.equal(lane2.candidate.byCycle.complete, 1);
  assert.equal(lane2.lanes[0].verdicts.equivalent, 1);

  const inspected = cli('handover', conflict.credentialPath, conflict.paths.candidateCapture);
  assert.equal(inspected.digestMatches, true);
  assert.equal(inspected.edges[0].state, 'conflict');
  assert.ok(inspected.edges[0].blockers.some(row => row.code === 'generation-overlap'));
});

test('换代凭据随档案封存，重放报告与首次判定逐字段一致', () => {
  const ledger = buildRestartLedger(build);
  const credential = buildHandoverCredential(ledger);
  const hoBytes = Buffer.from(JSON.stringify(credential));
  const proof = produceProof(plan, baselinePacket, build.bytes, ledger.bytes, build.bytes,
    { candidateHandover: hoBytes });
  const replay = replayProof(proof.bytes, proof.digest);
  assert.deepEqual(replay.report, proof.report);
  assert.equal(sha256(proof.bytes), proof.digest);
  const manifest = inspectProof(proof.bytes, proof.digest);
  assert.equal(manifest.candidateHandover.digest, sha256(hoBytes));
});

test('冻结前的六段 LPR1 布局仍可解析并用旧 LSC1 来件复验', () => {
  const proof = produceProof(plan, baselinePacket, build.bytes, baselinePacket, build.bytes);
  const legacyNames = ['plan', 'baselineCapture', 'baselineElf', 'candidateCapture', 'candidateElf', 'report'];
  const legacyCaps = [256 * 1024, captureLimits.bytes, elfLimit, captureLimits.bytes, elfLimit, 52 * 1024 * 1024];
  const planBytes = Buffer.from(stable(trialPlan.snapshot()));
  const reportBytes = Buffer.from(stable(proof.report));
  const parts = [planBytes, baselinePacket, build.bytes, baselinePacket, build.bytes, reportBytes];
  const headerSize = 8 + legacyNames.length * 4;
  const header = Buffer.alloc(headerSize);
  Buffer.from('LPR1').copy(header);
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(legacyNames.length, 6);
  parts.forEach((part, index) => header.writeUInt32LE(part.length, 8 + index * 4));
  const body = Buffer.concat([header, ...parts]);
  const legacyArchive = Buffer.concat([body, Buffer.from(sha256(body), 'hex')]);

  const manifest = inspectProof(legacyArchive);
  assert.equal(manifest.baseline.build, build.image.buildId);
  assert.equal(manifest.candidate.build, build.image.buildId);
  assert.equal(manifest.baselineHandover, null);
  const replay = replayProof(legacyArchive);
  assert.deepEqual(replay.report, proof.report);
});
