import { check, hex, jsonBytes, sha256, stable } from '../contracts.mjs';
import { decodeLedger, captureLimits } from '../capture/frames.mjs';
import { elfLimit } from '../capture/elf-image.mjs';
import { handoverLimit, parseHandoverCredential } from '../capture/handover.mjs';
import { TrialPlan } from '../trial/plan.mjs';
import { comparePair } from './paired-trial.mjs';

const headerTag = Buffer.from('LPR1');
const trailerSize = 32;
export const planLimit = 256 * 1024;
const reportLimit = 52 * 1024 * 1024;
const legacyNames = ['plan', 'baselineCapture', 'baselineElf', 'candidateCapture', 'candidateElf', 'report'];
const legacyCaps = [planLimit, captureLimits.bytes, elfLimit, captureLimits.bytes, elfLimit, reportLimit];
const names = [...legacyNames, 'baselineHandover', 'candidateHandover'];
const caps = [...legacyCaps, handoverLimit, handoverLimit];
const optionalParts = new Set(['baselineHandover', 'candidateHandover']);
const headerSize = 8 + names.length * 4;
export const proofLimit = headerSize + trailerSize + caps.reduce((a, b) => a + b);

function digestCheck(bytes, expected) {
  if (expected !== undefined) {
    hex(expected, 64, '独立保存的证据摘要');
    check(sha256(bytes) === expected, 'proof-mismatch', '文件与独立保存的证据摘要不一致');
  }
}

function encodeProof(parts) {
  const header = Buffer.alloc(headerSize);
  headerTag.copy(header);
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(names.length, 6);
  const payload = names.map((name, index) => {
    const bytes = parts[name];
    const optional = optionalParts.has(name);
    check(Buffer.isBuffer(bytes) && (optional ? bytes.length <= caps[index]
      : bytes.length > 0 && bytes.length <= caps[index]), 'proof-limit',
      `档案字段 ${name} 超过大小上限`);
    header.writeUInt32LE(bytes.length, 8 + index * 4);
    return bytes;
  });
  const body = Buffer.concat([header, ...payload]);
  return Buffer.concat([body, Buffer.from(sha256(body), 'hex')]);
}

function decodeProof(bytes) {
  check(Buffer.isBuffer(bytes) && bytes.length > 8 + trailerSize && bytes.length <= proofLimit,
    'invalid-proof', '档案文件大小无效');
  check(bytes.subarray(0, 4).equals(headerTag) && bytes.readUInt16LE(4) === 1,
    'invalid-proof', '档案格式未知');
  const count = bytes.readUInt16LE(6);
  let layoutNames;
  let layoutCaps;
  let layoutHeaderSize;
  if (count === names.length) {
    layoutNames = names; layoutCaps = caps; layoutHeaderSize = headerSize;
  } else if (count === legacyNames.length) {
    // 换代功能之前冻结的六段档案仍可独立复验。
    layoutNames = legacyNames; layoutCaps = legacyCaps; layoutHeaderSize = 8 + legacyNames.length * 4;
  } else {
    check(false, 'invalid-proof', '档案段数未知');
  }
  const stop = bytes.length - trailerSize;
  check(sha256(bytes.subarray(0, stop)) === bytes.toString('hex', stop),
    'invalid-proof', '档案内部摘要不符');
  let begin = layoutHeaderSize;
  const file = {};
  for (const [index, name] of layoutNames.entries()) {
    const size = bytes.readUInt32LE(8 + index * 4);
    const optional = optionalParts.has(name) && count === names.length;
    check((optional ? size <= layoutCaps[index] : size > 0 && size <= layoutCaps[index]) &&
      begin + size <= stop, 'invalid-proof', `档案字段 ${name} 的长度无效`);
    file[name] = bytes.subarray(begin, begin + size);
    begin += size;
  }
  check(begin === stop, 'invalid-proof', '档案含多余数据');
  return file;
}

function runPair(parts) {
  return comparePair(jsonBytes(parts.plan, '试验计划'), parts.baselineCapture,
    parts.baselineElf, parts.candidateCapture, parts.candidateElf, {
      baselineHandover: parts.baselineHandover?.length ? parts.baselineHandover : undefined,
      candidateHandover: parts.candidateHandover?.length ? parts.candidateHandover : undefined
    });
}

export function produceProof(planInput, baselineCapture, baselineElf, candidateCapture, candidateElf, options = {}) {
  const plan = new TrialPlan(planInput);
  const parts = {
    plan: Buffer.from(stable(plan.snapshot())),
    baselineCapture, baselineElf, candidateCapture, candidateElf,
    baselineHandover: options.baselineHandover ?? Buffer.alloc(0),
    candidateHandover: options.candidateHandover ?? Buffer.alloc(0)
  };
  const report = runPair(parts);
  const bytes = encodeProof({ ...parts, report: Buffer.from(stable(report)) });
  return { bytes, digest: sha256(bytes), report };
}

export function replayProof(bytes, expectedDigest) {
  digestCheck(bytes, expectedDigest);
  const parts = decodeProof(bytes);
  const freshlyComputed = runPair(parts);
  check(Buffer.from(stable(freshlyComputed)).equals(parts.report),
    'proof-report-mismatch', '档案保存的判定与独立重放不一致');
  return { digest: sha256(bytes), report: freshlyComputed };
}

function handoverManifest(part) {
  if (!part || part.length === 0) return null;
  const credential = parseHandoverCredential(part);
  return {
    digest: sha256(part),
    campaign: credential.campaign,
    captureDigest: credential.captureDigest,
    handovers: credential.handovers.map(edge => ({
      id: edge.id, source: edge.source, lane: edge.lane, cycle: edge.cycle
    }))
  };
}

export function inspectProof(bytes, expectedDigest) {
  digestCheck(bytes, expectedDigest);
  const parts = decodeProof(bytes);
  return {
    digest: sha256(bytes),
    plan: sha256(parts.plan),
    baseline: {
      build: decodeLedger(parts.baselineCapture).build,
      capture: sha256(parts.baselineCapture), elf: sha256(parts.baselineElf)
    },
    candidate: {
      build: decodeLedger(parts.candidateCapture).build,
      capture: sha256(parts.candidateCapture), elf: sha256(parts.candidateElf)
    },
    baselineHandover: handoverManifest(parts.baselineHandover),
    candidateHandover: handoverManifest(parts.candidateHandover)
  };
}
