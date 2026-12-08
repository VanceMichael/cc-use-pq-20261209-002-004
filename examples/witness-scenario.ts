import { CollectionDesk } from '../src/desk/desk.js';
import type { ApprovalInput } from '../src/conservation/approvals.js';
import type { HandoffRequest } from '../src/custody/handoff.js';
import type { Survey } from '../src/protocol/survey.js';
import { arrival, meter, plan, sampleKey, setup } from './scenario.js';

/**
 * 铜鼓口沿（RIM/width）经出借馆 OWNER 事先批准清理：
 * 入馆读数 160 → 清理后修护见证 152（清理去除积垢造成的预期变化 -8）
 * → 撤展读数 153（相对见证 +1，在容差 5 内）。
 * 其余位置仍以入馆读数为参照。
 */
export const rimApproval: ApprovalInput = {
  id: 'APV-RIM-CLEAN',
  objectId: plan.id,
  institution: 'OWNER',
  approvedAt: 240,
  evidence: '出借馆书面同意清理铜鼓口沿局部积垢',
  positions: [{ zone: 'RIM', metric: 'width' }],
};

/** 修护完成见证：观察时间 300，晚于批准 240、早于返程 400。 */
export const rimWitness: Survey = {
  id: 'WIT-RIM-1',
  objectId: plan.id,
  institution: 'HOST',
  instrument: meter.id,
  phase: 'witness',
  observedAt: 300,
  readings: [{ zone: 'RIM', metric: 'width', value: 152 }],
};

/** 更早的旧见证（280，清理中途读数 155），可能被误当新见证重放。 */
export const oldRimWitness: Survey = {
  id: 'WIT-RIM-OLD',
  objectId: plan.id,
  institution: 'HOST',
  instrument: meter.id,
  phase: 'witness',
  observedAt: 280,
  readings: [{ zone: 'RIM', metric: 'width', value: 155 }],
};

/** 迟于撤展包上传的补登见证（观察时间仍在入馆与返程之间）。 */
export const lateRimWitness: Survey = {
  id: 'WIT-RIM-LATE',
  objectId: plan.id,
  institution: 'HOST',
  instrument: meter.id,
  phase: 'witness',
  observedAt: 305,
  readings: [{ zone: 'RIM', metric: 'width', value: 152 }],
};

/** 时点不符的见证：观察时间晚于返程读数，不能被选为该返程比较的参照。 */
export const lateTimedWitness: Survey = {
  id: 'WIT-RIM-AFTER',
  objectId: plan.id,
  institution: 'HOST',
  instrument: meter.id,
  phase: 'witness',
  observedAt: 450,
  readings: [{ zone: 'RIM', metric: 'width', value: 150 }],
};

/** 规范的撤展读数：口沿按见证核对，其他位置按入馆核对。 */
export const cleanedReturn: Survey = {
  ...arrival,
  id: 'RET-W1',
  phase: 'return',
  observedAt: 400,
  readings: [
    { zone: 'RIM', metric: 'width', value: 153 },
    { zone: 'RIM', metric: 'moisture', value: 120 },
    { zone: 'BASE', metric: 'width', value: 18 },
  ],
};

/** 超出事先批准范围的新变化：相对修护见证 +9，超过 RIM/width 容差 5。 */
export const beyondScopeReturn: Survey = {
  ...cleanedReturn,
  id: 'RET-BAD',
  observedAt: 400,
  readings: [
    { zone: 'RIM', metric: 'width', value: 161 },
    { zone: 'RIM', metric: 'moisture', value: 120 },
    { zone: 'BASE', metric: 'width', value: 18 },
  ],
};

/** 未批准位置（BASE/width）相对入馆超差的撤展读数。 */
export const baseDamageReturn: Survey = {
  ...cleanedReturn,
  id: 'RET-BASE-BAD',
  observedAt: 400,
  readings: [
    { zone: 'RIM', metric: 'width', value: 153 },
    { zone: 'RIM', metric: 'moisture', value: 120 },
    { zone: 'BASE', metric: 'width', value: 14 },
  ],
};

export const witnessHandoffRequest: HandoffRequest = {
  id: 'HANDOFF-W1',
  objectId: plan.id,
  surveyId: cleanedReturn.id,
  from: 'HOST',
  to: 'OWNER',
  issuedAt: 450,
  seal: 'SEAL-RIM-CLEAN',
};

/** 建好基础登记并登记口沿清理批准的工作台。 */
export function witnessDesk(location: string = ':memory:'): CollectionDesk {
  const desk = setup(location);
  desk.approvals.register(rimApproval);
  return desk;
}

export { sampleKey };
