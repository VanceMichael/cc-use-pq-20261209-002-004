import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { HandoffReceipt, ReceiptReference } from '../custody/receipt.js';
import { DeskFault } from '../protocol/format.js';
import { readingKey, type DecodedSurvey } from '../protocol/survey.js';

export async function readOfflinePacket(path: string, budget: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const initial = await file.stat();
    if (!initial.isFile()) {
      throw new DeskFault('invalid', 'input must be a regular packet file');
    }
    if (initial.size > budget) {
      throw new DeskFault('too-large', 'offline packet exceeds the byte limit');
    }
    const data = Buffer.alloc(initial.size);
    let position = 0;
    while (position < data.length) {
      const result = await file.read(data, position, data.length - position, position);
      if (result.bytesRead === 0) {
        throw new DeskFault('conflict', 'packet changed while it was being read');
      }
      position += result.bytesRead;
    }
    const guard = Buffer.alloc(1);
    const remainder = await file.read(guard, 0, 1, position);
    const final = await file.stat();
    if (remainder.bytesRead || final.mtimeMs !== initial.mtimeMs || final.ctimeMs !== initial.ctimeMs) {
      throw new DeskFault('conflict', 'packet changed while it was being read');
    }
    return data;
  } finally {
    await file.close();
  }
}

interface AuditIssue {
  kind: 'phase' | 'object' | 'binding' | 'dates' | 'sender' | 'coverage' | 'delta' | 'reference';
  scope: string;
  detail: string;
}

function readingsMap(packet: DecodedSurvey): Map<string, number> {
  return new Map(packet.readings.map(row => [readingKey(row.zone, row.metric), row.value]));
}

function asPacketList(extra: DecodedSurvey | readonly DecodedSurvey[] | null | undefined): DecodedSurvey[] {
  if (!extra) {
    return [];
  }
  if (Array.isArray(extra)) {
    return [...extra];
  }
  return [extra as DecodedSurvey];
}

/**
 * 离线核验回执中的比较。每个回执条目按其签名时引用的参照（入馆包或某一次
 * 见证包）重算差值；见证包通过 extraReferences 提供（可多份）。旧版回执条目
 * 没有参照标记时，一律以调用方提供的入馆包为基准，保持原有核验语义。
 */
export function explainReceipt(
  receipt: HandoffReceipt,
  arrival: DecodedSurvey,
  returned: DecodedSurvey,
  extraReferences: DecodedSurvey | readonly DecodedSurvey[] | null = null,
) {
  const issues: AuditIssue[] = [];
  if (arrival.phase !== 'arrival' || returned.phase !== 'return') {
    issues.push({ kind: 'phase', scope: receipt.id, detail: 'the two packets do not record arrival and return' });
  }
  if (arrival.objectId !== receipt.objectId || returned.objectId !== receipt.objectId) {
    issues.push({ kind: 'object', scope: receipt.objectId, detail: 'both packets must describe the receipted object' });
  }
  if (receipt.surveyId !== returned.id || receipt.surveyFingerprint !== returned.fingerprint) {
    issues.push({ kind: 'binding', scope: receipt.surveyId, detail: 'return survey does not match signed identity' });
  }
  if (arrival.observedAt >= returned.observedAt || receipt.issuedAt < returned.observedAt) {
    issues.push({ kind: 'dates', scope: receipt.id, detail: 'arrival, return and receipt dates are out of sequence' });
  }
  if (returned.institution !== receipt.from || arrival.institution !== receipt.from) {
    issues.push({ kind: 'sender', scope: receipt.from, detail: 'sender differs from the original survey institution' });
  }

  const end = readingsMap(returned);
  const arrivalReadings = readingsMap(arrival);
  // 按包 id 索引所有可用于核验的参照包：入馆包 + 调用方提供的见证包。
  const referencePackets = new Map<string, DecodedSurvey>();
  referencePackets.set(arrival.id, arrival);
  for (const packet of asPacketList(extraReferences)) {
    referencePackets.set(packet.id, packet);
  }
  const claimed = new Map(receipt.entries.map(row => [readingKey(row.zone, row.metric), row]));
  const keys = [...new Set([...arrivalReadings.keys(), ...end.keys(), ...claimed.keys()])].sort();

  for (const key of keys) {
    const after = end.get(key);
    const entry = claimed.get(key);
    if (after === undefined || !entry) {
      issues.push({ kind: 'coverage', scope: key, detail: 'measurement is absent from the return packet or the receipt' });
      continue;
    }
    const cited: ReceiptReference | null = entry.reference ?? {
      kind: 'arrival',
      surveyId: arrival.id,
      observedAt: arrival.observedAt,
    };
    const referencePacket = referencePackets.get(cited.surveyId || arrival.id) ??
      (cited.kind === 'arrival' ? arrival : undefined);
    if (!referencePacket) {
      issues.push({
        kind: 'reference', scope: key,
        detail: `receipt cites ${cited.kind} reference ${cited.surveyId} but that packet was not supplied offline`,
      });
      continue;
    }
    if (referencePacket.phase !== cited.kind) {
      issues.push({
        kind: 'reference', scope: key,
        detail: `supplied reference ${referencePacket.id} is not a ${cited.kind} packet`,
      });
      continue;
    }
    if (cited.surveyId && referencePacket.id !== cited.surveyId) {
      issues.push({ kind: 'reference', scope: key, detail: 'reference packet id does not match the signed citation' });
      continue;
    }
    if (cited.observedAt && referencePacket.observedAt !== cited.observedAt) {
      issues.push({ kind: 'binding', scope: key, detail: 'reference observation time does not match the signed citation' });
    }
    const baseline = readingsMap(referencePacket).get(key);
    if (baseline === undefined) {
      issues.push({ kind: 'coverage', scope: key, detail: `cited reference ${referencePacket.id} does not contain ${key}` });
      continue;
    }
    if (cited.kind === 'witness' &&
        !(arrival.observedAt < referencePacket.observedAt && referencePacket.observedAt < returned.observedAt)) {
      issues.push({ kind: 'dates', scope: key, detail: 'witness observation time is outside the arrival-return window' });
    }
    if (after - baseline !== entry.delta) {
      issues.push({ kind: 'delta', scope: key, detail: 'signed delta differs from the supplied observations' });
    }
  }
  return { consistent: issues.length === 0, receipt: receipt.id, checkedMeasurements: keys.length, issues };
}
