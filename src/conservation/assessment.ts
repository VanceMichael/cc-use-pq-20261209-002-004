import { DeskFault, integer, text, token } from '../protocol/format.js';
import { readingKey, type Metric, type ReferenceKind } from '../protocol/survey.js';
import { Catalogue } from '../register/catalog.js';
import { CollectionDatabase } from '../register/database.js';

export interface ReferenceRef {
  kind: ReferenceKind;
  /** 实际引用的那次合法读数所属检查包（入馆包或见证包）。 */
  surveyId: string;
  fingerprint: string;
  observedAt: number;
}

export interface Comparison {
  zone: string;
  metric: Metric;
  /** 被引用参照的读数（入馆值或修护完成见证值）。 */
  baseline: number;
  /** 入馆时的原始读数，始终保留，用于说明清理造成的预期变化。 */
  arrivalValue: number;
  observed: number;
  tolerance: number;
  /** observed - baseline，即本次返程比较采用的差值。 */
  delta: number;
  /** observed - arrivalValue，相对入馆状态的总变化。 */
  arrivalDelta: number;
  requiresReview: boolean;
  reference: ReferenceRef;
}

export interface Assessment {
  surveyId: string;
  arrivalId: string;
  state: 'clear' | 'hold' | 'reviewed';
  mismatches: number;
  comparisons: Comparison[];
  clearance: Clearance | null;
}

export interface Clearance {
  reviewer: string;
  institution: string;
  evidence: string;
  decidedAt: number;
}

interface ReferenceChoice {
  reference: ReferenceRef;
  baseline: number;
}

/**
 * 为一个必测位置选择同一次返程比较实际引用的合法读数。
 * 只有事先批准覆盖、观察时点严格落在入馆与本次返程之间、且不早于批准时间
 * 的最新见证才会被采用；时点不符或没有合法见证时回退到入馆读数。
 */
function chooseReference(
  db: CollectionDatabase,
  objectId: string,
  key: string,
  arrival: { id: string; fingerprint: string; observedAt: number; value: number },
  returnObservedAt: number,
): ReferenceChoice {
  const [zone, metric] = key.split('/');
  const witness = db.query.prepare(`
    SELECT s.id AS id, s.fingerprint AS fingerprint, s.observed_at AS observedAt, r.value AS value
    FROM approval_positions AS p
    JOIN approvals AS a ON a.id = p.approval_id
    JOIN surveys AS s ON s.object_id = p.object_id AND s.phase = 'witness'
      AND s.observed_at > ? AND s.observed_at < ?
      AND s.observed_at >= a.approved_at
    JOIN readings AS r ON r.id = s.id AND r.zone = p.zone AND r.metric = p.metric
    WHERE p.object_id = ? AND p.zone = ? AND p.metric = ?
    ORDER BY s.observed_at DESC, s.rowid DESC
    LIMIT 1
  `).get(arrival.observedAt, returnObservedAt, objectId, zone, metric) as
    | { id: string; fingerprint: string; observedAt: number; value: number }
    | undefined;
  if (witness) {
    return {
      baseline: Number(witness.value),
      reference: {
        kind: 'witness',
        surveyId: witness.id,
        fingerprint: String(witness.fingerprint),
        observedAt: Number(witness.observedAt),
      },
    };
  }
  return {
    baseline: arrival.value,
    reference: {
      kind: 'arrival',
      surveyId: arrival.id,
      fingerprint: arrival.fingerprint,
      observedAt: arrival.observedAt,
    },
  };
}

export class Conservation {
  constructor(private readonly db: CollectionDatabase, private readonly catalogue: Catalogue) {}

  assess(survey: DecodedSurveyLike, arrivalId: string): Assessment {
    const arrivalRow = this.db.query.prepare(
      'SELECT id,fingerprint,observed_at AS observedAt FROM surveys WHERE id=?',
    ).get(arrivalId) as { id: string; fingerprint: string; observedAt: number } | undefined;
    if (!arrivalRow) {
      throw new DeskFault('missing', 'arrival survey not found');
    }
    const baselineRows = this.db.query.prepare('SELECT zone,metric,value FROM readings WHERE id=?')
      .all(arrivalId) as unknown as { zone: string; metric: Metric; value: number }[];
    const arrivalValues = new Map(baselineRows.map(row => [readingKey(row.zone, row.metric), Number(row.value)]));
    const observed = new Map(survey.readings.map(row => [readingKey(row.zone, row.metric), row.value]));
    const comparisons = this.catalogue.zones(survey.objectId).map(({ zone, metric, tolerance }) => {
      const key = readingKey(zone, metric);
      const arrivalValue = arrivalValues.get(key);
      const after = observed.get(key);
      if (arrivalValue === undefined || after === undefined) {
        throw new DeskFault('conflict', `both surveys must cover ${key}`);
      }
      const choice = chooseReference(
        this.db,
        survey.objectId,
        key,
        { ...arrivalRow, observedAt: Number(arrivalRow.observedAt), value: arrivalValue },
        survey.observedAt,
      );
      const delta = after - choice.baseline;
      return {
        zone,
        metric,
        baseline: choice.baseline,
        arrivalValue,
        observed: after,
        tolerance,
        delta,
        arrivalDelta: after - arrivalValue,
        requiresReview: Math.abs(delta) > tolerance,
        reference: choice.reference,
      } satisfies Comparison;
    });
    const mismatches = comparisons.filter(row => row.requiresReview).length;
    const state = mismatches ? 'hold' : 'clear';
    this.db.query.prepare('INSERT INTO assessments VALUES(?,?,?,?)')
      .run(survey.id, arrivalId, state, mismatches);
    const insert = this.db.query.prepare(`INSERT INTO comparisons
      (survey_id,zone,metric,baseline,arrival_value,observed,tolerance,delta,requires_review,
       reference_kind,reference_id,reference_fingerprint,reference_observed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const row of comparisons) {
      insert.run(survey.id, row.zone, row.metric, row.baseline, row.arrivalValue, row.observed,
        row.tolerance, row.delta, Number(row.requiresReview),
        row.reference.kind, row.reference.surveyId, row.reference.fingerprint, row.reference.observedAt);
    }
    return { surveyId: survey.id, arrivalId, state, mismatches, comparisons, clearance: null };
  }

  recordClearance(surveyId: string, input: Clearance): Assessment {
    token(surveyId, 'survey id');
    token(input.reviewer, 'reviewer');
    token(input.institution, 'reviewing institution');
    text(input.evidence, 'clearance explanation', 512);
    integer(input.decidedAt, 'clearance time', 0, 8_640_000_000_000_000);
    return this.db.write(() => {
      const survey = this.db.query.prepare('SELECT * FROM surveys WHERE id=?').get(surveyId);
      if (!survey || survey.phase !== 'return') {
        throw new DeskFault('missing', 'return survey not found');
      }
      const assessment = this.get(surveyId);
      const prior = assessment.clearance;
      if (prior) {
        if (prior.reviewer === input.reviewer && prior.institution === input.institution &&
            prior.evidence === input.evidence && prior.decidedAt === input.decidedAt) {
          return assessment;
        }
        throw new DeskFault('conflict', 'different clearance already recorded');
      }
      const loan = this.catalogue.loan(String(survey.object_id));
      this.catalogue.requireOpen(input.institution);
      if (loan.owner !== input.institution || survey.instrument === input.reviewer) {
        throw new DeskFault('forbidden', 'clearance requires a separate reviewer from the owning institution');
      }
      if (loan.status !== 'held') {
        throw new DeskFault('conflict', 'loan no longer accepts review decisions');
      }
      const newest = this.db.query.prepare(
        "SELECT id FROM surveys WHERE object_id=? AND phase='return' ORDER BY observed_at DESC LIMIT 1",
      ).get(loan.id);
      if (newest?.id !== surveyId || assessment.state !== 'hold' || input.decidedAt < Number(survey.observed_at)) {
        throw new DeskFault('conflict', 'clearance requires the latest held survey and an eligible time');
      }
      this.db.query.prepare('INSERT INTO clearances VALUES(?,?,?,?,?)')
        .run(surveyId, input.reviewer, input.institution, input.evidence, input.decidedAt);
      this.db.query.prepare("UPDATE assessments SET state='reviewed' WHERE survey_id=?").run(surveyId);
      this.db.log(loan.id, 'clearance-recorded', surveyId, input.decidedAt);
      return this.get(surveyId);
    });
  }

  get(surveyId: string): Assessment {
    const row = this.db.query.prepare(`SELECT survey_id AS surveyId,arrival_id AS arrivalId,state,mismatches
      FROM assessments WHERE survey_id=?`).get(surveyId) as
      | { surveyId: string; arrivalId: string; state: Assessment['state']; mismatches: number }
      | undefined;
    if (!row) {
      throw new DeskFault('missing', 'assessment not found');
    }
    const rows = this.db.query.prepare(`SELECT zone,metric,baseline,arrival_value AS arrivalValue,observed,
      tolerance,delta,requires_review AS requiresReview,
      reference_kind AS referenceKind,reference_id AS referenceId,
      reference_fingerprint AS referenceFingerprint,reference_observed_at AS referenceObservedAt
      FROM comparisons WHERE survey_id=? ORDER BY zone,metric`)
      .all(surveyId) as unknown as Array<{
        zone: string; metric: Metric; baseline: number; arrivalValue: number; observed: number;
        tolerance: number; delta: number; requiresReview: number;
        referenceKind: ReferenceKind; referenceId: string;
        referenceFingerprint: string; referenceObservedAt: number;
      }>;
    const comparisons: Comparison[] = rows.map(item => ({
      zone: item.zone,
      metric: item.metric,
      baseline: Number(item.baseline),
      arrivalValue: Number(item.arrivalValue),
      observed: Number(item.observed),
      tolerance: Number(item.tolerance),
      delta: Number(item.delta),
      arrivalDelta: Number(item.observed) - Number(item.arrivalValue),
      requiresReview: item.requiresReview === 1,
      reference: {
        kind: item.referenceKind,
        surveyId: item.referenceId,
        fingerprint: item.referenceFingerprint,
        observedAt: Number(item.referenceObservedAt),
      },
    }));
    const clearance = this.db.query.prepare(`SELECT reviewer,institution,evidence,decided_at AS decidedAt
      FROM clearances WHERE survey_id=?`).get(surveyId) as unknown as Clearance | undefined;
    return { ...row, comparisons, clearance: clearance ?? null };
  }
}

/** assess 只需要返程检查的这些字段，便于测试与复用。 */
interface DecodedSurveyLike {
  id: string;
  objectId: string;
  observedAt: number;
  readings: { zone: string; metric: Metric; value: number }[];
}
