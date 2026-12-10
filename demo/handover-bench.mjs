import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, compile } from '../fixtures/bench-fixture.mjs';
import { populateHandover, GENERATION_OLD } from '../fixtures/handover-fixture.mjs';

// 换代验收：传感器卡在 lane1/cycle1 在途时重启，新卡计数归零，旧卡尾部
// 读数迟到。分别演示“凭据确认→跨代承接并与完整录制等价”、“凭据矛盾→
// 在途周期待核而 lane2 照常结论”、“无凭据→推断待核”三条路径，
// 并核对复核追查链（原始序号/帧偏移、采集卡代际、本代校时锚点）。

const directory = mkdtempSync(join(tmpdir(), 'lockscope-handover-'));
try {
  const stable = compile(directory, 0);
  console.log(JSON.stringify({
    scenario: 'acquisition-generation-handover',
    elf: stable.image.machine,
    build: stable.image.buildId
  }));

  // 1) 交接凭据完整且自洽：跨代承接，lane1 判定与完整录制一致。
  const confirmed = populateHandover(directory, stable, { mode: 'confirmed' });
  const ok = cli('compare', ...confirmed.args, '--candidate-handover', confirmed.credentialPath);
  assert.equal(ok.state, 'created');
  assert.equal(ok.decision.verdict, 'equivalent');
  assert.deepEqual(ok.decision.cycles.map(row => row.verdict), ['equivalent', 'equivalent']);
  assert.equal(ok.decision.cycles[0].candidateState, 'complete');
  assert.equal(ok.handovers.candidate.edges[0].state, 'confirmed');
  const okVerify = cli('verify', confirmed.output, ok.digest);
  assert.deepEqual(okVerify.decision, ok.decision);
  const inspected = cli('handover', confirmed.credentialPath, confirmed.paths.candidateCapture,
    confirmed.paths.planPath);
  assert.equal(inspected.digestMatches, true);
  assert.equal(inspected.edges[0].state, 'confirmed');

  const lateSeq = confirmed.ledger.seqs.g1.at(-1);
  const traced = cli('explain', confirmed.output, ok.digest, 'candidate', String(lateSeq));
  assert.equal(traced.trace.card.generation, GENERATION_OLD);
  assert.equal(traced.trace.calibration.sameGeneration, true);
  assert.deepEqual(traced.trace.calibration.anchors.map(anchor => anchor.generation),
    [GENERATION_OLD, GENERATION_OLD]);
  const lane1Summary = cli('summary', confirmed.output, ok.digest, '1');
  assert.deepEqual(lane1Summary.candidate.byCycle, { complete: 1 });
  console.log(JSON.stringify({
    run: 'confirmed-handover',
    digest: ok.digest,
    verdict: ok.decision.verdict,
    cycles: ok.decision.cycles.map(row => [row.lane, row.cycle, row.verdict]),
    lateRecord: {
      seq: lateSeq,
      frameOffset: traced.trace.position.frameOffset,
      card: traced.trace.card.id,
      generation: traced.trace.card.generation,
      atNs: traced.record.atNs,
      calibration: traced.trace.calibration.anchors
    },
    verified: true
  }));

  // 2) 凭据归属互相矛盾：lane1 待核，lane2 仍给出 equivalent 结论。
  const conflict = populateHandover(directory, stable, { mode: 'overlap' });
  const bad = cli('compare', ...conflict.args, '--candidate-handover', conflict.credentialPath);
  assert.equal(bad.state, 'created');
  assert.equal(bad.decision.verdict, 'inconclusive');
  assert.equal(bad.decision.cycles[0].candidateState, 'handover-pending');
  assert.deepEqual(bad.decision.cycles[0].candidateIssues,
    [{ reason: 'handover-conflict', seq: 4 }]);
  assert.equal(bad.decision.cycles[1].verdict, 'equivalent');
  const badVerify = cli('verify', conflict.output, bad.digest);
  assert.equal(badVerify.verified, true);
  const conflictSummary = cli('summary', conflict.output, bad.digest, '1');
  assert.equal(conflictSummary.candidate.byCycle['handover-pending'], 1);
  const lane2Summary = cli('summary', conflict.output, bad.digest, '2');
  assert.equal(lane2Summary.candidate.byCycle.complete, 1);
  assert.equal(lane2Summary.lanes[0].verdicts.equivalent, 1);
  const conflictInspect = cli('handover', conflict.credentialPath, conflict.paths.candidateCapture);
  assert.equal(conflictInspect.edges[0].state, 'conflict');
  console.log(JSON.stringify({
    run: 'contradictory-handover',
    digest: bad.digest,
    lane1: { state: bad.decision.cycles[0].candidateState, verdict: bad.decision.cycles[0].verdict,
      issues: bad.decision.cycles[0].candidateIssues },
    lane2: { state: bad.decision.cycles[1].candidateState, verdict: bad.decision.cycles[1].verdict },
    blockers: conflictInspect.edges[0].blockers,
    verified: true
  }));

  // 3) 没有可用交接凭据：工具识别计数逆行并把被跨越的周期留待核。
  const inferred = populateHandover(directory, stable, { mode: 'inferred' });
  assert.equal(inferred.credentialPath, null);
  const pending = cli('compare', ...inferred.args);
  assert.equal(pending.state, 'created');
  assert.equal(pending.decision.cycles[0].candidateState, 'handover-pending');
  assert.ok(pending.decision.cycles[0].candidateIssues.some(issue =>
    issue.reason === 'handover-unconfirmed'));
  assert.equal(pending.decision.cycles[1].verdict, 'equivalent');
  const pendingVerify = cli('verify', inferred.output, pending.digest);
  assert.equal(pendingVerify.verified, true);
  console.log(JSON.stringify({
    run: 'unconfirmed-restart',
    digest: pending.digest,
    lane1: { state: pending.decision.cycles[0].candidateState,
      issues: pending.decision.cycles[0].candidateIssues },
    lane2: { verdict: pending.decision.cycles[1].verdict },
    verified: true
  }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
