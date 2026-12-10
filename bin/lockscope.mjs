import { check, decimal, integer, jsonBytes, TrialError } from '../contracts.mjs';
import { reviewWindow } from '../trial/window.mjs';
import { explain } from '../vault/paired-trial.mjs';
import { archiveFile, loadFile } from '../vault/files.mjs';
import { inspectProof, planLimit, produceProof, proofLimit, replayProof } from '../vault/proof.mjs';
import { summarizeReport } from '../vault/summary.mjs';
import { captureLimits, decodeLedger } from '../capture/frames.mjs';
import { BenchImage, elfLimit } from '../capture/elf-image.mjs';
import { normalizeRecording, recordingLimit } from '../capture/recorder.mjs';
import {
  buildGenerationRegistry, handoverLimit, parseHandoverCredential
} from '../capture/handover.mjs';
import { TrialPlan } from '../trial/plan.mjs';

function loadCapture(path) {
  return loadFile(path, captureLimits.bytes);
}

function loadImage(path) {
  return loadFile(path, elfLimit);
}

const handoverOptionNames = new Map([
  ['baseline-handover', 'baselineHandover'],
  ['base-handover', 'baselineHandover'],
  ['handover-baseline', 'baselineHandover'],
  ['candidate-handover', 'candidateHandover'],
  ['cand-handover', 'candidateHandover'],
  ['handover-candidate', 'candidateHandover']
]);

function parseCompareArgs(args) {
  const positional = [];
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith('--')) {
      const name = arg.slice(2).replace(/_/g, '-');
      const target = handoverOptionNames.get(name);
      check(target, 'usage', `未知选项 ${arg}`);
      const value = args[index + 1];
      check(typeof value === 'string' && !value.startsWith('--'), 'usage', `选项 ${arg} 缺少凭据路径`);
      options[target] = value;
      index += 1;
    } else {
      positional.push(arg);
    }
  }
  check(positional.length === 6 || positional.length === 7 || positional.length === 8,
    'usage', usage());
  const [config, captureA, imageA, captureB, imageB, out, baselineHo, candidateHo] = positional;
  if (baselineHo && options.baselineHandover === undefined) options.baselineHandover = baselineHo;
  if (candidateHo && options.candidateHandover === undefined) options.candidateHandover = candidateHo;
  return { config, captureA, imageA, captureB, imageB, out, options };
}

function runCompare(args) {
  const parsed = parseCompareArgs(args);
  const plan = jsonBytes(loadFile(parsed.config, planLimit), '试验计划');
  const baselineHandover = parsed.options.baselineHandover
    ? loadFile(parsed.options.baselineHandover, handoverLimit) : undefined;
  const candidateHandover = parsed.options.candidateHandover
    ? loadFile(parsed.options.candidateHandover, handoverLimit) : undefined;
  const trial = produceProof(plan, loadCapture(parsed.captureA), loadImage(parsed.imageA),
    loadCapture(parsed.captureB), loadImage(parsed.imageB), { baselineHandover, candidateHandover });
  const save = archiveFile(parsed.out, trial.bytes, proofLimit);
  return {
    campaign: trial.report.campaign, ...save,
    decision: trial.report.decision,
    envelope: trial.report.envelope,
    lanes: trial.report.lanes,
    handovers: {
      baseline: trial.report.baseline.handovers,
      candidate: trial.report.candidate.handovers
    }
  };
}

function runVerify([file, expected]) {
  const { digest, report } = replayProof(loadFile(file, proofLimit), expected);
  return { digest, campaign: report.campaign, decision: report.decision, envelope: report.envelope, lanes: report.lanes, verified: true };
}

function runExplain([file, expected, side, input]) {
  check(/^[0-9]{1,5}$/.test(input), 'usage', '记录序号须为正整数');
  const seq = integer(Number(input), 1, captureLimits.records, '记录序号');
  const { report } = replayProof(loadFile(file, proofLimit), expected);
  return explain(report, side, seq);
}

function signedTime(input, name) {
  if (input.startsWith('-')) {
    return -decimal(input.slice(1), name);
  }
  return decimal(input, name);
}

function runWindow([file, expected, lane, cycle, first, last, tolerance]) {
  const { digest, report } = replayProof(loadFile(file, proofLimit), expected);
  const result = reviewWindow(report, integer(Number(lane), 1, 32, '线别'),
    integer(Number(cycle), 1, 0xffffffff, '周期'),
    signedTime(first, '窗口起点'), signedTime(last, '窗口结束'), decimal(tolerance, '容差'));
  return { digest, ...result };
}

function runRecord([input, file, rate, destination]) {
  check(/^[0-9]{1,10}$/.test(rate), 'usage', '采集频率应为十进制整数');
  const hz = integer(Number(rate), 1, 1_000_000_000, '采集频率');
  const { bytes, summary } = normalizeRecording(loadFile(input, recordingLimit), loadImage(file), hz);
  return { ...archiveFile(destination, bytes, captureLimits.bytes), ...summary };
}

function runSummary([file, expected, lane]) {
  const { digest, report } = replayProof(loadFile(file, proofLimit), expected);
  const chosen = lane === 'all' ? null : integer(Number(lane), 1, 32, '试验线');
  return { digest, ...summarizeReport(report, chosen) };
}

function runHandover(args) {
  check(args.length === 2 || args.length === 3, 'usage', usage());
  const [credentialFile, captureFile, planFile] = args;
  const credential = parseHandoverCredential(loadFile(credentialFile, handoverLimit));
  const frames = decodeLedger(loadCapture(captureFile));
  const plan = planFile ? new TrialPlan(jsonBytes(loadFile(planFile, planLimit), '试验计划')) : null;
  const registry = buildGenerationRegistry(frames, credential, plan);
  return {
    kind: credential.kind,
    campaign: credential.campaign,
    credentialCaptureDigest: credential.captureDigest,
    captureDigest: frames.digest,
    digestMatches: credential.captureDigest === frames.digest,
    capture: { build: frames.build, rate: frames.rate, records: frames.records.length },
    ...registry.view()
  };
}

const handoverRoute = {
  command: 'handover <换代凭据.json> <采集.ltx> [计划.json]',
  arity: 'variadic',
  run: runHandover
};

function usage() {
  return [...strategies.values()].map(x => 'node bin/lockscope.mjs ' + x.command).join('\n');
}

const strategies = new Map([
  ['record', {
    command: 'record <原始记录文本> <ELF> <采集频率Hz> <输出采集>',
    arity: 4,
    run: runRecord
  }],
  ['summary', {
    command: 'summary <档案> <外部摘要> <线别|all>',
    arity: 3,
    run: runSummary
  }],
  ['window', {
    command: 'window <档案> <外部摘要> <线别> <周期> <相对起点ns> <相对终点ns> <并排容差ns>',
    arity: 7,
    run: runWindow
  }],
  ['image', {
    command: 'image <ELF>',
    arity: 1,
    run: ([file]) => new BenchImage(loadImage(file)).describe()
  }],
  ['compare', {
    command: 'compare <计划> <基准采集> <基准ELF> <候选采集> <候选ELF> <输出档案> [基准换代凭据] [候选换代凭据] [--baseline-handover <凭据>] [--candidate-handover <凭据>]',
    arity: 'variadic',
    run: runCompare
  }],
  ['verify', {
    command: 'verify <档案> <外部摘要>',
    arity: 2,
    run: runVerify
  }],
  ['manifest', {
    command: 'manifest <档案> <外部摘要>',
    arity: 2,
    run: ([file, expected]) => inspectProof(loadFile(file, proofLimit), expected)
  }],
  ['explain', {
    command: 'explain <档案> <外部摘要> <baseline|candidate> <序号>',
    arity: 4,
    run: runExplain
  }],
  ['handover', handoverRoute],
  ['handovers', { ...handoverRoute, command: 'handover <换代凭据.json> <采集.ltx> [计划.json]（别名 handovers）' }],
  ['generation', { ...handoverRoute, command: 'handover <换代凭据.json> <采集.ltx> [计划.json]（别名 generation）' }]
]);

function run([name, ...args]) {
  if (name === '--help' && !args.length) {
    console.log(usage());
    return;
  }
  const route = strategies.get(name);
  check(route, 'usage', usage());
  if (route.arity !== 'variadic') {
    check(route.arity === args.length, 'usage', usage());
  }
  console.log(JSON.stringify(route.run(args), null, 2));
}

try {
  run(process.argv.slice(2));
} catch (error) {
  const code = error instanceof TrialError ? error.code : error.code === 'ENOENT' ? 'file-not-found' : 'io-error';
  console.error(JSON.stringify({ error: code, message: error.message }));
  process.exitCode = code === 'usage' ? 2 : 1;
}
