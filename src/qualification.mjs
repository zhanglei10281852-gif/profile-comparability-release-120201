// 订单资格核验：
//  - groupAvg 订单：核验区域组均值在误差全域内落在规格闭区间；
//  - each 订单：要求 slots 中每一条槽都有 raw 逐槽证据，
//    且“测量误差可能值全域”都落在该槽规格内（闭区间，边界相等算合格）。
//  - avg 平滑记录不能为单槽订单提供可恢复证据。
import {
  calibrationContext, coverageOf,
} from './case-model.mjs';
import {
  asClosedInterval, coversAll, possibleTrueInterval,
} from './intervals.mjs';

export const QUALIFICATION = {
  FORMAL: 'FORMAL_QUALIFIED',      // 证据齐备且全域合格，可签发正式放行
  CANDIDATE: 'CANDIDATE_PENDING',  // 有已发起未实办的复测任务，可做依赖复验的候选交付
  NOT: 'NOT_QUALIFIED',            // 证据不足/被平滑，不能签发
};

/**
 * 某条 raw 报告在某槽上的终验误差域。
 * E(v2) 使用设备声明的独立误差界；其余 raw 设备沿用其 mark 的共享 commonError。
 * 同一 mark 的共享偏差在“同基准对照”中相关抵消（见 comparison.errorRelation），
 * 单槽终验按题目指定的该设备独立误差界做全域包络。
 */
export function slotErrorDomain(caseData, report) {
  const device = caseData.devices[report.device];
  if (device?.newMarkIndependentBound) {
    return {
      domain: asClosedInterval(device.newMarkIndependentBound,
        `devices.${report.device}.newMarkIndependentBound`),
      basis: `devices.${report.device}.newMarkIndependentBound（E v2 独立误差界）`,
      independent: true,
    };
  }
  const ctx = calibrationContext(caseData, report);
  return { domain: ctx.commonError, basis: `marks.${report.mark}.commonError（同 mark 共享偏差）`, independent: false };
}

/**
 * 评估一个订单对某工件的当前资格。纯函数。
 * @param {import('./case-model').CaseData} caseData
 * @param {object} opts
 * @param {string} opts.unit
 * @param {string} opts.orderId
 * @param {number} [opts.asOf]
 * @param {Array} opts.reports  已按 asOf 过滤的报告
 * @param {Array} [opts.tasks]  已按 asOf 过滤的任务
 */
export function evaluateOrder(caseData, { unit, orderId, asOf = Number.POSITIVE_INFINITY, reports, tasks = [] }) {
  const order = caseData.orders[orderId];
  if (!order) throw new Error(`未知订单 ${orderId}；可选：${Object.keys(caseData.orders).join(', ')}`);

  const blockers = [];
  const warnings = [];
  const unitReports = reports.filter(r => r.unit === unit && r.time <= asOf);
  const unitTasks = tasks.filter(t => t.unit === unit && (t.at ?? t.createdAt ?? 0) <= asOf);

  const orderUnitMismatch = order.unit && order.unit !== unit;
  if (orderUnitMismatch) {
    blockers.push({ code: 'ORDER_UNIT_MISMATCH',
      message: `订单 ${orderId} 绑定工件 ${order.unit}，扫描工件是 ${unit}：不能用该订单收取此工件` });
  }

  const deadlineOk = asOf === Number.POSITIVE_INFINITY || asOf <= order.deadline;
  if (!deadlineOk) {
    warnings.push({ code: 'DEADLINE_PASSED', message: `当前时间 ${asOf} 已过订单 ${orderId} 截止 ${order.deadline}` });
  }

  /** @type {Array<object>} */
  const slotResults = [];
  /** @type {Array<object>} */
  const groupResults = [];

  if (order.each) {
    const spec = asClosedInterval(order.each, `orders.${orderId}.each`);
    for (const slot of order.slots) {
      // 找到所有覆盖该 canonical 槽的 raw 报告。
      const evidences = [];
      for (const r of unitReports) {
        const cov = coverageOf(caseData, r);
        if (cov.mode !== 'raw') continue;
        const hit = cov.slots.find(s => s.slot === slot);
        if (!hit) continue;
        const { domain, basis, independent } = slotErrorDomain(caseData, r);
        const possible = possibleTrueInterval(hit.value, domain);
        const pass = coversAll(possible, spec);
        evidences.push({
          reportId: r.id, sourceRef: r.sourceRef, device: r.device, mark: r.mark,
          orientation: r.orientation, time: r.time, rawValue: hit.value, rawIndex: hit.rawIndex,
          errorDomain: domain, errorBasis: basis, independent,
          possibleTrue: possible, spec: [...spec], pass,
        });
      }
      const avgOnly = unitReports.some(r => {
        const cov = coverageOf(caseData, r);
        return cov.mode === 'avg' && cov.zone && caseData.block[r.zone]?.slots.includes(slot);
      });

      // 终验证据取时间最新的一条 raw（“终验”）；全部证据一并列出。
      const terminal = [...evidences].sort((a, b) => b.time - a.time)[0] ?? null;
      let status;
      if (terminal?.pass) status = 'PASS';
      else if (terminal) status = 'FAIL_ERROR_DOMAIN';
      else if (avgOnly) status = 'SMOOTHED_NOT_RECOVERABLE';
      else status = 'NO_RAW_EVIDENCE';

      if (status !== 'PASS') {
        blockers.push({
          code: status === 'SMOOTHED_NOT_RECOVERABLE' ? 'AVG_SMOOTHED_SLOT_NOT_RECOVERABLE'
            : status === 'FAIL_ERROR_DOMAIN' ? 'SLOT_OUTSIDE_ERROR_DOMAIN'
            : 'MISSING_RAW_SLOT_EVIDENCE',
          slot,
          message: slotResultMessage(slot, status, terminal, spec),
        });
      }
      slotResults.push({ slot, spec: [...spec], status, terminal, evidences,
        avgGroupReports: unitReports.filter(r => coverageOf(caseData, r).mode === 'avg' &&
          caseData.block[r.zone]?.slots.includes(slot)).map(r => ({
            reportId: r.id, time: r.time, groupValue: coverageOf(caseData, r).groupValue,
            note: 'avg 平滑组值，不能恢复本槽',
          })) });
    }
  }

  if (order.groupAvg) {
    const spec = asClosedInterval(order.groupAvg, `orders.${orderId}.groupAvg`);
    for (const r of unitReports) {
      const cov = coverageOf(caseData, r);
      const mean = cov.mode === 'avg' ? cov.groupValue : cov.slots.reduce((s, x) => s + x.value, 0) / cov.slots.length;
      const ctx = calibrationContext(caseData, r);
      const domain = ctx.commonError;
      const possible = possibleTrueInterval(mean, domain);
      const pass = coversAll(possible, spec);
      groupResults.push({ reportId: r.id, time: r.time, zone: r.zone, mode: cov.mode,
        mean, errorDomain: domain, possibleTrue: possible, spec: [...spec], pass });
      if (!pass) blockers.push({ code: 'GROUP_AVG_OUTSIDE_ERROR_DOMAIN', reportId: r.id,
        message: `报告 ${r.id} 组均值 ${mean} 在误差域 ${JSON.stringify(domain)} 下可能区间 ${JSON.stringify(possible)}，不全域落在 ${JSON.stringify(spec)}` });
    }
    if (groupResults.length === 0) {
      blockers.push({ code: 'NO_GROUP_EVIDENCE', message: `工件 ${unit} 没有任何组均值报告可核验订单 ${orderId}` });
    }
  }

  // 待办复测任务：针对该订单槽位所在区域、raw 能力设备、状态 requested。
  const pendingTasks = unitTasks.filter(t =>
    t.status === 'requested' &&
    (!order.slots || caseData.block[t.zone]?.slots?.some(s => order.slots.includes(s))) &&
    (caseData.devices[t.device]?.mode === 'raw'));

  const formal = blockers.length === 0 && !orderUnitMismatch;
  let state;
  if (formal) state = QUALIFICATION.FORMAL;
  else if (pendingTasks.length > 0 && !orderUnitMismatch) state = QUALIFICATION.CANDIDATE;
  else state = QUALIFICATION.NOT;

  return {
    unit, orderId, order: JSON.parse(JSON.stringify(order)), asOf,
    state, formal,
    deadline: { at: asOf === Infinity ? null : asOf, deadline: order.deadline, ok: deadlineOk },
    slots: slotResults,
    groups: groupResults,
    blockers,
    warnings,
    pendingTasks: pendingTasks.map(t => ({ id: t.id, device: t.device, zone: t.zone, orientation: t.orientation, at: t.at })),
    consideredReportIds: unitReports.map(r => r.id),
  };
}

function slotResultMessage(slot, status, terminal, spec) {
  switch (status) {
    case 'SMOOTHED_NOT_RECOVERABLE':
      return `槽 ${slot} 只有 avg 两槽一组的平滑值：组均值可换算，但该槽真实值在误差/认证界内不唯一，无法逐槽核验 ${JSON.stringify(spec)}`;
    case 'FAIL_ERROR_DOMAIN':
      return `槽 ${slot} 的终验读数 ${terminal.rawValue}（${terminal.reportId}）在误差域 ${JSON.stringify(terminal.errorDomain)} 下可能区间 ${JSON.stringify(terminal.possibleTrue)}，未全域落入 ${JSON.stringify(spec)}`;
    case 'NO_RAW_EVIDENCE':
      return `槽 ${slot} 缺少 raw 逐槽采集证据（要求实际覆盖该槽）`;
    default:
      return `槽 ${slot} 未通过核验`;
  }
}

/** 资格状态的中文说明。 */
export function qualificationLabel(state) {
  return {
    [QUALIFICATION.FORMAL]: '已具备正式逐槽/规格合格证据',
    [QUALIFICATION.CANDIDATE]: '仅可作为依赖后续复测的候选交付',
    [QUALIFICATION.NOT]: '当前证据不足，不能收取/签发',
  }[state] ?? state;
}
