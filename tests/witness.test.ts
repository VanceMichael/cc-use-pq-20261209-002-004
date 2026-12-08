import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import type { Comparison } from '../src/conservation/assessment.js';
import { createDeskServer } from '../src/desk/server.js';
import { CollectionDesk } from '../src/desk/desk.js';
import { explainReceipt } from '../src/desk/inspection.js';
import { verifyReceipt } from '../src/custody/receipt.js';
import { decodeSurvey, encodeSurvey } from '../src/protocol/survey.js';
import { arrival, acceptArrival, sampleKey, setup } from '../examples/scenario.js';
import {
  baseDamageReturn,
  beyondScopeReturn,
  cleanedReturn,
  lateRimWitness,
  lateTimedWitness,
  oldRimWitness,
  rimApproval,
  rimWitness,
  witnessDesk,
  witnessHandoffRequest,
} from '../examples/witness-scenario.js';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const cliPath = join(repoRoot, 'dist', 'src', 'main.js');

function fixture(t: TestContext) {
  const desk = witnessDesk();
  t.after(() => desk.close());
  return desk;
}

async function tempDir(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'witness-desk-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

const rimKey = { zone: 'RIM', metric: 'width' } as const;
function comparison(
  assessment: { comparisons: readonly Comparison[] },
  zone: string,
  metric: string,
): Comparison {
  const row = assessment.comparisons.find(item => item.zone === zone && item.metric === metric);
  assert.ok(row, `comparison ${zone}/${metric} missing`);
  return row;
}

test('the lender alone records the pre-approved cleaning scope, with stable replays', t => {
  const desk = fixture(t);
  const view = desk.lookup('DRUM-17');
  assert.equal(view.approvals.length, 1);
  assert.deepEqual(view.approvals[0].positions, [rimKey]);
  assert.equal(view.approvals[0].institution, 'OWNER');
  assert.ok(desk.history('DRUM-17', 0, 50).some(event =>
    event.action === 'approval-recorded' && event.reference === 'APV-RIM-CLEAN'));

  const replay = desk.approvals.register(rimApproval);
  assert.equal(replay.repeated, true);
  assert.deepEqual(replay.approval.positions, [rimKey]);
  assert.throws(() => desk.approvals.register({ ...rimApproval, evidence: '改了同意内容' }), /different consent/);
  assert.throws(() => desk.approvals.register({ ...rimApproval, id: 'APV-HOST', institution: 'HOST' }),
    /only the lending institution/);
  assert.throws(() => desk.approvals.register({
    ...rimApproval, id: 'APV-TOP', positions: [{ zone: 'TOP', metric: 'width' }],
  }), /outside the loan plan/);
  assert.throws(() => desk.approvals.register({ ...rimApproval, id: 'APV-2', evidence: '重复批准' }),
    /already covered/);
  assert.throws(() => desk.approvals.register({ ...rimApproval, id: 'APV-TIME', approvedAt: 50 }),
    /inside the loan period/);
  assert.equal(desk.approvals.list('DRUM-17').length, 1);
  assert.deepEqual(desk.approvals.list('UNKNOWN-OBJECT'), []);
});

test('witness packets are a third phase gated by approval scope, time and calibration, and replay byte-exactly', t => {
  const desk = fixture(t);
  const wire = encodeSurvey(rimWitness);
  const decoded = decodeSurvey(wire);
  assert.equal(decoded.phase, 'witness');
  assert.equal(decoded.observedAt, 300);
  assert.deepEqual(decoded.readings, rimWitness.readings);

  assert.throws(() => desk.intake.accept(wire), /requires the recorded arrival/);
  acceptArrival(desk);

  assert.throws(() => desk.intake.accept(encodeSurvey({
    ...rimWitness, id: 'WIT-MOIST', readings: [{ zone: 'RIM', metric: 'moisture', value: 120 }],
  })), /pre-approved cleaning scope/);

  const bare = setup();
  t.after(() => bare.close());
  acceptArrival(bare);
  assert.throws(() => bare.intake.accept(encodeSurvey(rimWitness)), /no recorded cleaning approval/);

  const accepted = desk.intake.accept(wire);
  assert.equal(accepted.repeated, false);
  assert.equal(accepted.assessment, null);
  assert.equal(accepted.survey.phase, 'witness');
  assert.deepEqual(desk.intake.timeline('DRUM-17').map(item => [item.id, item.phase, item.observedAt]),
    [['ARR-1', 'arrival', 200], ['WIT-RIM-1', 'witness', 300]]);

  assert.equal(desk.intake.accept(wire).repeated, true);
  assert.deepEqual(desk.intake.packet('WIT-RIM-1'), wire);
  assert.throws(() => desk.intake.accept(encodeSurvey({
    ...rimWitness, readings: [{ zone: 'RIM', metric: 'width', value: 151 }],
  })), /different packet/);

  const broken = Buffer.from(wire);
  broken[broken.length - 1] ^= 0xff;
  assert.throws(() => desk.intake.accept(broken), /checksum/);
  assert.throws(() => desk.intake.packet('WIT-BROKEN'), /not found/);

  assert.throws(() => desk.intake.accept(encodeSurvey({ ...rimWitness, id: 'WIT-EXPIRED', observedAt: 960 })),
    /does not cover/);
  assert.throws(() => desk.intake.accept(encodeSurvey({ ...rimWitness, id: 'WIT-EARLY', observedAt: 150 })),
    /follow the arrival/);
});

test('the return comparison cites the witness only for the approved position and arrival elsewhere', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(rimWitness));
  const assessment = desk.intake.accept(encodeSurvey(cleanedReturn)).assessment;
  assert.ok(assessment);
  assert.equal(assessment.state, 'clear');
  assert.equal(assessment.mismatches, 0);

  const rim = comparison(assessment, 'RIM', 'width');
  assert.equal(rim.baseline, 152);
  assert.equal(rim.arrivalValue, 160);
  assert.equal(rim.observed, 153);
  assert.equal(rim.delta, 1);
  assert.equal(rim.arrivalDelta, -7);
  assert.equal(rim.requiresReview, false);
  assert.deepEqual(rim.reference, {
    kind: 'witness',
    surveyId: 'WIT-RIM-1',
    fingerprint: decodeSurvey(encodeSurvey(rimWitness)).fingerprint,
    observedAt: 300,
  });

  const base = comparison(assessment, 'BASE', 'width');
  assert.equal(base.baseline, 22);
  assert.equal(base.arrivalValue, 22);
  assert.equal(base.delta, -4);
  assert.equal(base.reference.kind, 'arrival');
  assert.equal(base.reference.surveyId, 'ARR-1');

  const moisture = comparison(assessment, 'RIM', 'moisture');
  assert.equal(moisture.delta, 0);
  assert.equal(moisture.reference.kind, 'arrival');

  assert.deepEqual(desk.conservation.get('RET-W1'), assessment);
  const view = desk.lookup('DRUM-17');
  assert.equal(view.assessment?.surveyId, 'RET-W1');
  assert.equal(view.approvals.length, 1);
});

test('changes beyond the approved witness scope or at unapproved positions still hold for review', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(rimWitness));
  const held = desk.intake.accept(encodeSurvey(beyondScopeReturn)).assessment;
  assert.ok(held);
  assert.equal(held.state, 'hold');
  assert.equal(held.mismatches, 1);
  const rim = comparison(held, 'RIM', 'width');
  assert.equal(rim.reference.kind, 'witness');
  assert.equal(rim.baseline, 152);
  assert.equal(rim.delta, 9);
  assert.equal(rim.requiresReview, true);
  assert.throws(
    () => desk.custody.issue({ ...witnessHandoffRequest, id: 'HANDOFF-BAD', surveyId: 'RET-BAD' }),
    /review blocks/,
  );

  const reviewed = desk.conservation.recordClearance('RET-BAD', {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '口沿新增变化经复核为稳定状态，同意归还', decidedAt: 430,
  });
  assert.equal(reviewed.state, 'reviewed');
  const issued = desk.custody.issue({ ...witnessHandoffRequest, id: 'HANDOFF-BAD', surveyId: 'RET-BAD', issuedAt: 450 });
  const receipt = verifyReceipt(issued.receipt, sampleKey);
  const entry = receipt.entries.find(item => item.zone === 'RIM' && item.metric === 'width');
  assert.ok(entry?.reference);
  assert.equal(entry.reference?.kind, 'witness');
  assert.equal(entry.reference?.surveyId, 'WIT-RIM-1');
  assert.equal(entry.delta, 9);

  const other = fixture(t);
  acceptArrival(other);
  other.intake.accept(encodeSurvey(rimWitness));
  const heldBase = other.intake.accept(encodeSurvey(baseDamageReturn)).assessment;
  assert.ok(heldBase);
  assert.equal(heldBase.state, 'hold');
  assert.equal(heldBase.mismatches, 1);
  const base = comparison(heldBase, 'BASE', 'width');
  assert.equal(base.reference.kind, 'arrival');
  assert.equal(base.delta, -8);
  assert.equal(base.requiresReview, true);
  assert.equal(comparison(heldBase, 'RIM', 'width').requiresReview, false);
});

test('a late witness and old-file replays never rewrite the frozen basis or issued receipt', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const first = desk.intake.accept(encodeSurvey(cleanedReturn));
  assert.equal(first.assessment?.state, 'hold');
  const frozen = desk.conservation.get('RET-W1');
  assert.equal(comparison(frozen, 'RIM', 'width').reference.kind, 'arrival');
  assert.equal(comparison(frozen, 'RIM', 'width').baseline, 160);

  const lateWire = encodeSurvey(lateRimWitness);
  assert.equal(desk.intake.accept(lateWire).repeated, false);
  assert.equal(desk.intake.accept(lateWire).repeated, true);
  // 旧见证文件在新见证之后重放/补登，不改变已形成的判断依据。
  assert.equal(desk.intake.accept(encodeSurvey(oldRimWitness)).repeated, false);
  assert.deepEqual(desk.conservation.get('RET-W1'), frozen);

  desk.conservation.recordClearance('RET-W1', {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '迟来见证与清理记录吻合，复核放行', decidedAt: 460,
  });
  const issued = desk.custody.issue({ ...witnessHandoffRequest, issuedAt: 470 });
  const receiptBytes = issued.receipt;
  const receipt = verifyReceipt(receiptBytes, sampleKey);
  const rimEntry = receipt.entries.find(item => item.zone === 'RIM' && item.metric === 'width');
  assert.equal(rimEntry?.reference?.kind, 'arrival');
  assert.equal(rimEntry?.reference?.surveyId, 'ARR-1');
  assert.equal(rimEntry?.delta, -7);

  // 交割后又补登一份见证：已发凭据字节不变。
  desk.intake.accept(encodeSurvey({ ...rimWitness, id: 'WIT-AFTER-HANDOFF', observedAt: 380 }));
  assert.deepEqual(desk.custody.receipt(witnessHandoffRequest.id), receiptBytes);
  assert.deepEqual(verifyReceipt(desk.custody.receipt(witnessHandoffRequest.id), sampleKey), receipt);
  assert.deepEqual(
    desk.custody.issue({ ...witnessHandoffRequest, issuedAt: 470 }),
    { receipt: receiptBytes, repeated: true },
  );
  assert.equal(desk.history('DRUM-17', 0, 50).filter(event => event.action === 'handoff-issued').length, 1);
});

test('time-mismatched witnesses are stored but can never be selected as the comparison reference', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  // 见证观察时间晚于返程观察时间：上传顺序可以在前，但参照选择窗口排除它。
  desk.intake.accept(encodeSurvey(lateTimedWitness));
  const assessment = desk.intake.accept(encodeSurvey(cleanedReturn)).assessment;
  assert.ok(assessment);
  const rim = comparison(assessment, 'RIM', 'width');
  assert.equal(rim.reference.kind, 'arrival');
  assert.equal(rim.baseline, 160);

  // 见证早于批准时间：批准 240，见证 230，同样不得采用。
  const desk2 = witnessDesk();
  t.after(() => desk2.close());
  acceptArrival(desk2);
  desk2.intake.accept(encodeSurvey({ ...rimWitness, id: 'WIT-PRE-APPROVAL', observedAt: 230 }));
  const assessment2 = desk2.intake.accept(encodeSurvey(cleanedReturn)).assessment;
  assert.ok(assessment2);
  assert.equal(comparison(assessment2, 'RIM', 'width').reference.kind, 'arrival');
});

test('the latest eligible witness observation wins; replaying an old file cannot supersede it', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const oldWire = encodeSurvey(oldRimWitness); // WIT-RIM-OLD @280, value 155
  const newWire = encodeSurvey(rimWitness);   // WIT-RIM-1 @300, value 152
  assert.equal(desk.intake.accept(oldWire).repeated, false);
  assert.equal(desk.intake.accept(newWire).repeated, false);
  const assessment = desk.intake.accept(encodeSurvey(cleanedReturn)).assessment;
  assert.ok(assessment);
  const rim = comparison(assessment, 'RIM', 'width');
  assert.equal(rim.reference.kind, 'witness');
  assert.equal(rim.reference.surveyId, 'WIT-RIM-1');
  assert.equal(rim.reference.observedAt, 300);
  assert.equal(rim.baseline, 152);
  // 旧文件原字节重投只返回既有记录，不改变参照选择。
  const replay = desk.intake.accept(oldWire);
  assert.equal(replay.repeated, true);
  assert.deepEqual(desk.conservation.get('RET-W1'), assessment);
  assert.equal(desk.intake.timeline('DRUM-17').filter(item => item.phase === 'witness').length, 2);
});

test('the judgment basis and receipt survive process restart on a file database', async t => {
  const dir = await tempDir(t);
  const dbPath = join(dir, 'desk.sqlite');
  const desk1 = witnessDesk(dbPath);
  acceptArrival(desk1);
  desk1.intake.accept(encodeSurvey(rimWitness));
  desk1.intake.accept(encodeSurvey(cleanedReturn));
  const issued = desk1.custody.issue(witnessHandoffRequest);
  const bytes = issued.receipt;
  const basisJson = JSON.stringify(desk1.conservation.get('RET-W1'));
  desk1.close();

  const desk2 = new CollectionDesk(dbPath, sampleKey);
  try {
    const restored = desk2.conservation.get('RET-W1');
    assert.equal(JSON.stringify(restored), basisJson);
    const rim = comparison(restored, 'RIM', 'width');
    assert.equal(rim.reference.kind, 'witness');
    assert.equal(rim.reference.surveyId, 'WIT-RIM-1');
    assert.deepEqual(desk2.custody.receipt('HANDOFF-W1'), bytes);
    const receipt = verifyReceipt(desk2.custody.receipt('HANDOFF-W1'), sampleKey);
    assert.equal(receipt.entries.find(item => item.zone === 'RIM' && item.metric === 'width')?.reference?.surveyId,
      'WIT-RIM-1');
    assert.deepEqual(desk2.approvals.list('DRUM-17').map(approval => approval.id), ['APV-RIM-CLEAN']);
    assert.deepEqual(desk2.history('DRUM-17', 0, 50).map(event => event.action), [
      'loan-opened', 'approval-recorded', 'arrival-recorded', 'witness-recorded',
      'return-measured', 'handoff-issued',
    ]);
  } finally {
    desk2.close();
  }
});

test('offline audit distinguishes arrival and witness references and requires the witness packet', t => {
  const desk = fixture(t);
  const arrivalWire = encodeSurvey(arrival);
  acceptArrival(desk);
  desk.intake.accept(arrivalWire);
  desk.intake.accept(encodeSurvey(rimWitness));
  desk.intake.accept(encodeSurvey(cleanedReturn));
  const receipt = verifyReceipt(desk.custody.issue(witnessHandoffRequest).receipt, sampleKey);

  const arrivalPacket = decodeSurvey(arrivalWire);
  const returnPacket = decodeSurvey(encodeSurvey(cleanedReturn));
  const witnessPacket = decodeSurvey(encodeSurvey(rimWitness));

  const consistent = explainReceipt(receipt, arrivalPacket, returnPacket, witnessPacket);
  assert.deepEqual(consistent, {
    consistent: true, receipt: 'HANDOFF-W1', checkedMeasurements: 3, issues: [],
  });
  assert.equal(explainReceipt(receipt, arrivalPacket, returnPacket, [witnessPacket]).consistent, true);

  const missing = explainReceipt(receipt, arrivalPacket, returnPacket);
  assert.equal(missing.consistent, false);
  assert.ok(missing.issues.some(issue =>
    issue.scope === 'RIM/width' && (issue.kind === 'reference' || issue.kind === 'coverage')));

  const tampered = decodeSurvey(encodeSurvey({
    ...rimWitness, readings: [{ zone: 'RIM', metric: 'width', value: 150 }],
  }));
  const bad = explainReceipt(receipt, arrivalPacket, returnPacket, tampered);
  assert.equal(bad.consistent, false);
  assert.deepEqual(bad.issues.map(issue => [issue.kind, issue.scope]), [['delta', 'RIM/width']]);
});

test('check-pair CLI verifies the mixed references offline and exits 2 when the witness is absent', async t => {
  if (!await import('node:fs').then(fs => fs.existsSync(cliPath))) {
    t.skip('built CLI is unavailable');
    return;
  }
  const dir = await tempDir(t);
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(rimWitness));
  desk.intake.accept(encodeSurvey(cleanedReturn));
  const receiptBytes = desk.custody.issue(witnessHandoffRequest).receipt;

  const paths = {
    receipt: join(dir, 'receipt.bin'),
    arrival: join(dir, 'arrival.bin'),
    witness: join(dir, 'witness.bin'),
    returned: join(dir, 'return.bin'),
  };
  await writeFile(paths.receipt, receiptBytes);
  await writeFile(paths.arrival, encodeSurvey(arrival));
  await writeFile(paths.witness, encodeSurvey(rimWitness));
  await writeFile(paths.returned, encodeSurvey(cleanedReturn));
  const env = { ...process.env, DESK_KEY: sampleKey.toString('hex') };

  const good = await execFileAsync(process.execPath,
    [cliPath, 'check-pair', paths.receipt, paths.arrival, paths.returned, paths.witness], { env });
  const parsed = JSON.parse(good.stdout) as {
    consistent: boolean;
    references: Array<{ zone: string; metric: string; reference: { kind: string; surveyId: string } | null }>;
  };
  assert.equal(parsed.consistent, true);
  assert.equal(parsed.references.find(item => item.zone === 'RIM' && item.metric === 'width')?.reference?.kind,
    'witness');

  const verified = await execFileAsync(process.execPath, [cliPath, 'verify', paths.receipt], { env });
  const receiptJson = JSON.parse(verified.stdout) as {
    entries: Array<{ zone: string; metric: string; reference: { surveyId: string } | null }>;
  };
  assert.equal(receiptJson.entries.find(item => item.zone === 'RIM' && item.metric === 'width')?.reference?.surveyId,
    'WIT-RIM-1');

  await assert.rejects(
    execFileAsync(process.execPath,
      [cliPath, 'check-pair', paths.receipt, paths.arrival, paths.returned], { env }),
    (error: unknown) => {
      const failure = error as { code?: number; stdout?: string };
      assert.equal(failure.code, 2);
      assert.equal(JSON.parse(failure.stdout ?? '{}').consistent, false);
      return true;
    },
  );
});

test('HTTP exposes approval registration aliases, witness upload and the per-survey basis', async t => {
  const desk = witnessDesk();
  const listener = createDeskServer(desk);
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = (listener.address() as AddressInfo).port;
  t.after(async () => {
    const closed = once(listener, 'close');
    listener.close();
    listener.closeAllConnections();
    await closed;
    desk.close();
  });
  const base = `http://127.0.0.1:${port}`;

  const listed = await (await fetch(`${base}/approvals?objectId=DRUM-17`)).json();
  assert.equal(listed[0].id, 'APV-RIM-CLEAN');

  const alternate = await fetch(`${base}/treatments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'APV-MOIST', objectId: 'DRUM-17', approvedBy: 'OWNER', consentedAt: 245,
      zone: 'RIM', metric: 'moisture',
    }),
  });
  assert.equal(alternate.status, 201);
  assert.equal((await alternate.json()).approval.id, 'APV-MOIST');

  const replay = await fetch(`${base}/approvals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(rimApproval),
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).repeated, true);

  const upload = (bytes: Buffer) => fetch(`${base}/surveys`, {
    method: 'POST',
    body: new Uint8Array(bytes),
    headers: { 'content-type': 'application/octet-stream' },
  });
  assert.equal((await upload(encodeSurvey(arrival))).status, 201);
  assert.equal((await upload(encodeSurvey(rimWitness))).status, 201);
  const response = await upload(encodeSurvey(cleanedReturn));
  assert.equal(response.status, 201);
  assert.equal((await response.json()).assessment.state, 'clear');

  const basis = await (await fetch(`${base}/surveys/RET-W1/assessment`)).json();
  assert.equal(comparison(basis, 'RIM', 'width').reference.kind, 'witness');

  const view = await (await fetch(`${base}/loans/DRUM-17`)).json();
  assert.equal(view.approvals.length, 2);
  assert.equal(view.assessment.comparisons.length, 3);

  const missing = await fetch(`${base}/surveys/NOPE/assessment`);
  assert.equal(missing.status, 404);
});

test('a version-1 register migrates and its comparisons keep arrival references', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await tempDir(t);
  const dbPath = join(dir, 'old-register.sqlite');
  const old = new DatabaseSync(dbPath);
  old.exec(`
    CREATE TABLE institutions (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1))) STRICT;
    INSERT INTO institutions VALUES ('OWNER','出借馆',1),('HOST','展出馆',1);
    CREATE TABLE instruments (id TEXT PRIMARY KEY, institution TEXT NOT NULL REFERENCES institutions(id), valid_from INTEGER NOT NULL, valid_until INTEGER NOT NULL, width_max INTEGER NOT NULL, moisture_max INTEGER NOT NULL, CHECK(valid_until > valid_from)) STRICT;
    INSERT INTO instruments VALUES ('METER-A','HOST',50,950,1000,250);
    CREATE TABLE objects (id TEXT PRIMARY KEY, label TEXT NOT NULL, owner TEXT NOT NULL REFERENCES institutions(id), custodian TEXT NOT NULL REFERENCES institutions(id), created_at INTEGER NOT NULL, due_at INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('expected','held','returned')), CHECK(due_at > created_at)) STRICT;
    INSERT INTO objects VALUES ('DRUM-17','铜鼓甲','OWNER','HOST',100,1000,'held');
    CREATE TABLE zones (object_id TEXT NOT NULL REFERENCES objects(id), zone TEXT NOT NULL, metric TEXT NOT NULL CHECK(metric IN ('width','moisture')), tolerance INTEGER NOT NULL CHECK(tolerance >= 0), PRIMARY KEY(object_id,zone,metric)) STRICT;
    INSERT INTO zones VALUES ('DRUM-17','RIM','width',5),('DRUM-17','RIM','moisture',10),('DRUM-17','BASE','width',4);
    CREATE TABLE surveys (id TEXT PRIMARY KEY, object_id TEXT NOT NULL REFERENCES objects(id), institution TEXT NOT NULL REFERENCES institutions(id), instrument TEXT NOT NULL REFERENCES instruments(id), phase TEXT NOT NULL CHECK(phase IN ('arrival','return')), observed_at INTEGER NOT NULL, fingerprint TEXT NOT NULL, packet BLOB NOT NULL) STRICT;
    INSERT INTO surveys VALUES ('ARR-1','DRUM-17','HOST','METER-A','arrival',200,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',X'');
    INSERT INTO surveys VALUES ('RET-1','DRUM-17','HOST','METER-A','return',400,'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',X'');
    CREATE TABLE readings (id TEXT NOT NULL REFERENCES surveys(id), zone TEXT NOT NULL, metric TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY(id,zone,metric)) STRICT;
    INSERT INTO readings VALUES ('ARR-1','RIM','width',160),('ARR-1','RIM','moisture',120),('ARR-1','BASE','width',22);
    INSERT INTO readings VALUES ('RET-1','RIM','width',165),('RET-1','RIM','moisture',120),('RET-1','BASE','width',18);
    CREATE TABLE assessments (survey_id TEXT PRIMARY KEY REFERENCES surveys(id), arrival_id TEXT NOT NULL REFERENCES surveys(id), state TEXT NOT NULL CHECK(state IN ('clear','hold','reviewed')), mismatches INTEGER NOT NULL CHECK(mismatches >= 0)) STRICT;
    INSERT INTO assessments VALUES ('RET-1','ARR-1','clear',0);
    CREATE TABLE comparisons (survey_id TEXT NOT NULL REFERENCES assessments(survey_id), zone TEXT NOT NULL, metric TEXT NOT NULL, baseline INTEGER NOT NULL, observed INTEGER NOT NULL, tolerance INTEGER NOT NULL, delta INTEGER NOT NULL, requires_review INTEGER NOT NULL CHECK(requires_review IN (0,1)), PRIMARY KEY(survey_id,zone,metric)) STRICT;
    INSERT INTO comparisons VALUES ('RET-1','BASE','width',22,18,4,-4,0),('RET-1','RIM','moisture',120,120,10,0,0),('RET-1','RIM','width',160,165,5,5,0);
    PRAGMA user_version = 1;
  `);
  old.close();

  const desk = new CollectionDesk(dbPath, sampleKey);
  try {
    const assessment = desk.conservation.get('RET-1');
    const rim = comparison(assessment, 'RIM', 'width');
    assert.equal(rim.reference.kind, 'arrival');
    assert.equal(rim.reference.surveyId, 'ARR-1');
    assert.equal(rim.reference.observedAt, 200);
    assert.equal(rim.arrivalValue, 160);
    desk.approvals.register(rimApproval);
    assert.deepEqual(desk.approvals.list('DRUM-17').map(item => item.id), ['APV-RIM-CLEAN']);
    // 迁移后的 surveys 约束已包含 witness，新流程可继续写入见证包。
    const witnessResult = desk.intake.accept(encodeSurvey(rimWitness));
    assert.equal(witnessResult.repeated, false);
    assert.equal(witnessResult.survey.phase, 'witness');
    const migratedAssessment = desk.conservation.get('RET-1');
    assert.equal(comparison(migratedAssessment, 'RIM', 'width').reference.kind, 'arrival');
  } finally {
    desk.close();
  }
});
