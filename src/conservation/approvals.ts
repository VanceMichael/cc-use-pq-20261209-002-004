import { DeskFault, integer, text, token } from '../protocol/format.js';
import { METRICS, readingKey, type Metric } from '../protocol/survey.js';
import { Catalogue } from '../register/catalog.js';
import { CollectionDatabase } from '../register/database.js';

/** 事先经出借馆同意的清理范围，精确到物件的必测位置（区域 + 指标）。 */
export interface ApprovalPosition {
  zone: string;
  metric: Metric;
}

export interface ApprovalInput {
  id: string;
  objectId: string;
  /** 同意机构，必须是借展物件的出借馆（owner）。 */
  institution: string;
  approvedAt: number;
  evidence?: string;
  positions: ApprovalPosition[];
}

export interface ApprovalRecord extends ApprovalInput {
  evidence: string;
  recordedAt: number;
  positions: ApprovalPosition[];
}

export interface ApprovalResult {
  approval: ApprovalRecord;
  repeated: boolean;
}

function canonical(input: ApprovalInput): string {
  return JSON.stringify([
    input.id, input.objectId, input.institution, input.approvedAt,
    input.evidence ?? '',
    [...input.positions].map(position => [position.zone, position.metric]).sort(),
  ]);
}

/**
 * 登记出借馆对铜鼓口沿局部清理的事先批准。批准范围是后续返程比较
 * 选择修护见证读数作为参照的唯一依据；未覆盖的位置仍按入馆状态核对。
 */
export class Approvals {
  constructor(
    private readonly db: CollectionDatabase,
    private readonly catalogue: Catalogue,
  ) {}

  register(input: ApprovalInput): ApprovalResult {
    token(input.id, 'approval id');
    token(input.objectId, 'object id');
    token(input.institution, 'approving institution');
    integer(input.approvedAt, 'approval time', 0, 8_640_000_000_000_000);
    const evidence = input.evidence ?? '';
    if (evidence.length) {
      text(evidence, 'approval evidence', 512);
    }
    if (!Array.isArray(input.positions) || input.positions.length < 1 || input.positions.length > 255) {
      throw new DeskFault('invalid', 'approval must cover at least one measured position');
    }
    const positions: ApprovalPosition[] = input.positions.map(position => {
      const value = position as Partial<ApprovalPosition>;
      token(String(value.zone ?? ''), 'approval zone');
      const metric = value.metric as Metric;
      if (!METRICS.includes(metric)) {
        throw new DeskFault('invalid', 'unsupported approval metric');
      }
      return { zone: String(value.zone), metric };
    });
    const keys = new Set<string>();
    for (const position of positions) {
      const key = readingKey(position.zone, position.metric);
      if (keys.has(key)) {
        throw new DeskFault('invalid', `approval repeats position ${key}`);
      }
      keys.add(key);
    }
    const requestHash = canonical({ ...input, evidence, positions });

    return this.db.write(() => {
      const loan = this.catalogue.loan(input.objectId);
      this.catalogue.requireOpen(input.institution);
      if (loan.owner !== input.institution) {
        throw new DeskFault('forbidden', 'only the lending institution may approve treatment of its object');
      }
      if (input.approvedAt < loan.createdAt || input.approvedAt > loan.dueAt) {
        throw new DeskFault('conflict', 'approval time must fall inside the loan period');
      }
      const planned = new Set(this.catalogue.zones(input.objectId).map(zone => readingKey(zone.zone, zone.metric)));
      for (const position of positions) {
        if (!planned.has(readingKey(position.zone, position.metric))) {
          throw new DeskFault('invalid', `approved position ${readingKey(position.zone, position.metric)} is outside the loan plan`);
        }
      }

      const old = this.db.query.prepare('SELECT request_sha, recorded_at FROM approvals WHERE id=?').get(input.id) as
        | { request_sha: string; recorded_at: number }
        | undefined;
      if (old) {
        if (old.request_sha !== requestHash) {
          throw new DeskFault('conflict', 'approval id already identifies a different consent');
        }
        return { approval: this.get(input.id), repeated: true };
      }

      const covered = this.db.query.prepare(
        `SELECT approval_id FROM approval_positions WHERE object_id=? AND zone=? AND metric=? LIMIT 1`,
      );
      for (const position of positions) {
        const existing = covered.get(input.objectId, position.zone, position.metric) as { approval_id: string } | undefined;
        if (existing) {
          throw new DeskFault('conflict',
            `position ${readingKey(position.zone, position.metric)} is already covered by approval ${existing.approval_id}`);
        }
      }

      const recordedAt = Date.now();
      this.db.query.prepare('INSERT INTO approvals VALUES(?,?,?,?,?,?,?)')
        .run(input.id, input.objectId, input.institution, input.approvedAt, evidence, requestHash, recordedAt);
      const insertPosition = this.db.query.prepare(
        'INSERT INTO approval_positions VALUES(?,?,?,?)',
      );
      for (const position of positions) {
        insertPosition.run(input.id, input.objectId, position.zone, position.metric);
      }
      this.db.log(input.objectId, 'approval-recorded', input.id, input.approvedAt);
      return { approval: this.get(input.id), repeated: false };
    });
  }

  get(id: string): ApprovalRecord {
    token(id, 'approval id');
    const row = this.db.query.prepare(
      `SELECT id,object_id AS objectId,institution,approved_at AS approvedAt,evidence,recorded_at AS recordedAt
       FROM approvals WHERE id=?`,
    ).get(id) as ApprovalRecord | undefined;
    if (!row) {
      throw new DeskFault('missing', 'approval not found');
    }
    const positionRows = this.db.query.prepare(
      'SELECT zone,metric FROM approval_positions WHERE approval_id=? ORDER BY zone,metric',
    ).all(id) as unknown as ApprovalPosition[];
    const positions: ApprovalPosition[] = positionRows.map(position => ({
      zone: String(position.zone),
      metric: position.metric,
    }));
    return { ...row, positions };
  }

  list(objectId?: string): ApprovalRecord[] {
    if (objectId !== undefined) {
      token(objectId, 'object id');
    }
    const rows = this.db.query.prepare(
      `SELECT id,object_id AS objectId,institution,approved_at AS approvedAt,evidence,recorded_at AS recordedAt
       FROM approvals ${objectId === undefined ? '' : 'WHERE object_id=?'} ORDER BY approved_at,id`,
    ).all(...(objectId === undefined ? [] : [objectId])) as unknown as ApprovalRecord[];
    return rows.map(row => this.get(row.id));
  }

  /** 该物件所有已批准位置的 readingKey 集合，供见证包范围校验使用。 */
  approvedKeys(objectId: string): Set<string> {
    const rows = this.db.query.prepare(
      'SELECT zone,metric FROM approval_positions WHERE object_id=?',
    ).all(objectId) as unknown as ApprovalPosition[];
    return new Set(rows.map(position => readingKey(position.zone, position.metric)));
  }
}

/** 语义别名：修护批准登记处。 */
export const ApprovalRegistry = Approvals;
