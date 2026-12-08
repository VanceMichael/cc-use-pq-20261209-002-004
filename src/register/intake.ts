import { Conservation, type Assessment } from '../conservation/assessment.js';
import { DeskFault, sameDigest, token } from '../protocol/format.js';
import { decodeSurvey, type DecodedSurvey, type Phase } from '../protocol/survey.js';
import { Catalogue, type LoanStatus } from './catalog.js';
import { CollectionDatabase } from './database.js';

export interface SurveySummary {
  id: string;
  phase: Phase;
  institution: string;
  instrument: string;
  observedAt: number;
  fingerprint: string;
}

export interface IntakeResult {
  survey: SurveySummary;
  assessment: Assessment | null;
  repeated: boolean;
}

function summary(survey: DecodedSurvey): SurveySummary {
  return {
    id: survey.id,
    phase: survey.phase,
    institution: survey.institution,
    instrument: survey.instrument,
    observedAt: survey.observedAt,
    fingerprint: survey.fingerprint,
  };
}

export class Intake {
  constructor(
    private readonly db: CollectionDatabase,
    private readonly catalogue: Catalogue,
    private readonly conservation: Conservation,
  ) {}

  accept(bytes: Buffer): IntakeResult {
    const survey = decodeSurvey(bytes);
    return this.db.write(() => {
      const old = this.db.query.prepare('SELECT packet FROM surveys WHERE id=?').get(survey.id);
      if (old) {
        if (!(old.packet instanceof Uint8Array) || !sameDigest(old.packet, bytes)) {
          throw new DeskFault('conflict', 'survey id already belongs to a different packet');
        }
        const assessment = survey.phase === 'return' ? this.conservation.get(survey.id) : null;
        return { survey: summary(survey), assessment, repeated: true };
      }
      const loan = this.catalogue.loan(survey.objectId);
      this.catalogue.authorizeSurvey(survey, loan);
      const arrival = this.requireStage(survey, loan);
      this.db.query.prepare('INSERT INTO surveys VALUES(?,?,?,?,?,?,?,?)')
        .run(survey.id, loan.id, survey.institution, survey.instrument, survey.phase,
          survey.observedAt, survey.fingerprint, bytes);
      const insert = this.db.query.prepare('INSERT INTO readings VALUES(?,?,?,?)');
      for (const reading of survey.readings) {
        insert.run(survey.id, reading.zone, reading.metric, reading.value);
      }
      const assessment = arrival ? this.conservation.assess(survey, arrival) : null;
      if (!arrival && survey.phase !== 'witness') {
        this.db.query.prepare("UPDATE objects SET status='held' WHERE id=?").run(loan.id);
      }
      const action = survey.phase === 'arrival' ? 'arrival-recorded'
        : survey.phase === 'witness' ? 'witness-recorded' : 'return-measured';
      this.db.log(loan.id, action, survey.id, survey.observedAt);
      return { survey: summary(survey), assessment, repeated: false };
    });
  }

  private requireStage(survey: DecodedSurvey, loan: LoanStatus): string | null {
    if (survey.phase === 'arrival') {
      if (loan.status !== 'expected') {
        throw new DeskFault('conflict', 'arrival has already been recorded');
      }
      return null;
    }
    const arrival = this.db.query.prepare("SELECT id,observed_at FROM surveys WHERE object_id=? AND phase='arrival'")
      .get(loan.id) as { id: string; observed_at: number } | undefined;
    if (survey.phase === 'witness') {
      // 见证是修护完成时的资料，必须晚于入馆观察；它不改变物件阶段，
      // 也不受返程时间线顺序约束（文件可能迟于撤展包上传）。
      if (!arrival) {
        throw new DeskFault('conflict', 'a witness requires the recorded arrival survey');
      }
      if (survey.observedAt <= Number(arrival.observed_at)) {
        throw new DeskFault('conflict', 'witness observation must follow the arrival reading');
      }
      return null;
    }
    if (loan.status !== 'held') {
      throw new DeskFault('conflict', 'return measurements require a held object');
    }
    if (!arrival || survey.observedAt <= Number(arrival.observed_at)) {
      throw new DeskFault('conflict', 'return measurements must follow the arrival survey');
    }
    const newest = this.db.query.prepare(
      "SELECT observed_at FROM surveys WHERE object_id=? AND phase='return' ORDER BY observed_at DESC LIMIT 1",
    ).get(loan.id);
    if (newest && survey.observedAt <= Number(newest.observed_at)) {
      throw new DeskFault('conflict', 'return measurements must advance the survey timeline');
    }
    return String(arrival.id);
  }

  timeline(objectId: string): SurveySummary[] {
    this.catalogue.loan(objectId);
    return this.db.query.prepare(`SELECT id,phase,institution,instrument,observed_at AS observedAt,fingerprint
      FROM surveys WHERE object_id=? ORDER BY observed_at,id`).all(objectId) as unknown as SurveySummary[];
  }

  packet(surveyId: string): Buffer {
    token(surveyId, 'survey id');
    const row = this.db.query.prepare('SELECT packet FROM surveys WHERE id=?').get(surveyId);
    if (!row || !(row.packet instanceof Uint8Array)) {
      throw new DeskFault('missing', 'survey packet not found');
    }
    return Buffer.from(row.packet);
  }
}
