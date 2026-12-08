import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createDeskServer } from '../src/desk/server.js';
import { decodeSurvey, encodeSurvey } from '../src/protocol/survey.js';
import { verifyReceipt } from '../src/custody/receipt.js';
import { explainReceipt } from '../src/desk/inspection.js';
import { arrival } from './scenario.js';
import {
  cleanedReturn,
  lateRimWitness,
  rimWitness,
  witnessDesk,
  witnessHandoffRequest,
  sampleKey,
} from './witness-scenario.js';

// 完整演示叙事：出借馆事先批准清理铜鼓口沿 → 修护完成见证（带观察时间）
// → 撤展读数按位置选择参照 → 签发凭据 → 迟来见证/重放不改凭据 → 脱网核验
// 区分入馆与见证两种参照。
const desk = witnessDesk();
const server = createDeskServer(desk);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address() as AddressInfo;
const base = `http://127.0.0.1:${address.port}`;

const upload = (data: Buffer) => fetch(base + '/surveys', {
  method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' },
});
const post = (path: string, data: unknown) => fetch(base + path, {
  method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
});

try {
  const arrivalWire = encodeSurvey(arrival);
  const witnessWire = encodeSurvey(rimWitness);
  const returnWire = encodeSurvey(cleanedReturn);

  let response = await upload(arrivalWire);
  assert.equal(response.status, 201);
  response = await upload(witnessWire);
  assert.equal(response.status, 201);
  response = await upload(returnWire);
  assert.equal(response.status, 201);
  const accepted = await response.json();
  assert.equal(accepted.assessment.state, 'clear');
  const rimComparison = accepted.assessment.comparisons.find(
    (row: { zone: string; metric: string }) => row.zone === 'RIM' && row.metric === 'width',
  );
  assert.equal(rimComparison.reference.kind, 'witness');
  assert.equal(rimComparison.reference.surveyId, 'WIT-RIM-1');
  assert.equal(rimComparison.arrivalDelta, -7); // 清理造成的预期变化
  assert.equal(rimComparison.delta, 1);         // 撤展相对修护见证

  response = await post('/handoffs', witnessHandoffRequest);
  assert.equal(response.status, 201);
  const receiptBytes = Buffer.from(await response.arrayBuffer());
  const receipt = verifyReceipt(receiptBytes, sampleKey);
  const rimEntry = receipt.entries.find(entry => entry.zone === 'RIM' && entry.metric === 'width');
  assert.equal(rimEntry?.reference?.kind, 'witness');
  assert.equal(rimEntry?.reference?.surveyId, 'WIT-RIM-1');
  const baseEntry = receipt.entries.find(entry => entry.zone === 'BASE' && entry.metric === 'width');
  assert.equal(baseEntry?.reference?.kind, 'arrival');

  // 收件方脱网核验：同时提供入馆、见证、返程三份资料。
  const audit = explainReceipt(
    receipt,
    decodeSurvey(arrivalWire),
    decodeSurvey(returnWire),
    decodeSurvey(witnessWire),
  );
  assert.equal(audit.consistent, true);

  // 交割后迟来的补登见证与旧文件重放：已发凭据字节保持不变。
  const frozen = Buffer.from(await (await fetch(base + '/handoffs/HANDOFF-W1/receipt')).arrayBuffer());
  assert.deepEqual(frozen, receiptBytes);
  response = await upload(encodeSurvey(lateRimWitness));
  assert.equal(response.status, 201);
  response = await upload(encodeSurvey(lateRimWitness));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).repeated, true);
  const after = Buffer.from(await (await fetch(base + '/handoffs/HANDOFF-W1/receipt')).arrayBuffer());
  assert.deepEqual(after, receiptBytes);

  const card = await (await fetch(base + '/loans/DRUM-17')).json();
  console.log(JSON.stringify({
    handoff: receipt.id,
    custody: card.loan.custodian,
    references: receipt.entries.map(entry => ({
      zone: entry.zone, metric: entry.metric, delta: entry.delta,
      reference: entry.reference,
    })),
    audit,
    approvals: card.approvals.map((approval: { id: string; positions: unknown }) => approval.id),
  }, null, 2));
} finally {
  server.close();
  server.closeAllConnections();
  await once(server, 'close');
  desk.close();
}
