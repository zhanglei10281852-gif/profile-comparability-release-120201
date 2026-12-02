// 跨仪器量值交叠对照与可传递性判定。
// 判定必须基于两台仪器读同一标块时“实际采用”的：
//   单位 / 区域 / 装夹方向 / 采集覆盖粒度 / 尺规更正版本与误差关系。
// 能换算区域均值 ≠ 能恢复被平滑掉的单槽；两份报告各自合格 ≠ 量到同一可比区域。
import {
  coverageOf, calibrationContext, groupMean, zoneOf,
} from './case-model.mjs';
import { addInterval, avgGroupFeasibleSlots } from './intervals.mjs';

/**
 * 误差关系描述：同一 mark 的 commonError 是共享偏差（重复 mark 偏差共享），
 * 在同 mark 两份报告的差值中相关抵消；不同 mark 属同一尺规的不同更正版本，
 * 共享偏差不互通，按独立误差合成。E(v2) 另有每槽独立误差界。
 */
export function errorRelation(caseData, a, b) {
  const ca = calibrationContext(caseData, a);
  const cb = calibrationContext(caseData, b);
  const sameBasis = ca.basisId === cb.basisId;
  return {
    sameMark: a.mark === b.mark,
    sameCorrectionBasis: sameBasis,
    sharedBias: a.mark === b.mark ? ca.commonError : null,
    differenceDomain: sameBasis
      ? ca.commonError // 共享偏差在差值中抵消；剩余视为同域相关
      : addInterval(ca.commonError, cb.commonError),
    note: sameBasis
      ? `两份报告同属更正基准 ${ca.basisId}，尺规共享偏差 ${JSON.stringify(ca.commonError)} 相关，对照差值中抵消`
      : `报告分属尺规更正版本 ${ca.basisId} 与 ${cb.basisId}，共享偏差不共享，差值误差域按 ${JSON.stringify(ca.commonError)}+${JSON.stringify(cb.commonError)} 合成`,
  };
}

function finding(code, severity, message, extra = {}) {
  return { code, severity, message, ...extra };
}

/**
 * 对两份报告做完整的同区域对照判定。
 * @returns {object} 结构化对照结论
 */
export function compareReports(caseData, a, b) {
  const findings = [];
  const covA = coverageOf(caseData, a);
  const covB = coverageOf(caseData, b);
  const ctxA = calibrationContext(caseData, a);
  const ctxB = calibrationContext(caseData, b);

  // 1) 同一实物单位（sameUnitRequired）。
  const sameUnit = a.unit === b.unit;
  if (!sameUnit) {
    findings.push(finding('UNIT_MISMATCH', 'block',
      `报告 ${a.id} 属于工件 ${a.unit}，报告 ${b.id} 属于 ${b.unit}：不是同一实物，禁止互相代用或把同一实测许给两件工件`,
      { units: [a.unit, b.unit] }));
  }

  // 2) 同一区域。
  const sameZone = a.zone === b.zone;
  if (!sameZone) {
    findings.push(finding('ZONE_MISMATCH', 'block',
      `区域不同：${a.zone}（槽 ${covA.zone.slots.join(',')}）vs ${b.zone}（槽 ${covB.zone.slots.join(',')}）`));
  }

  // 3) 装夹方向：映射回 canonical 槽号后再比较。
  const orientationHandled = a.orientation === b.orientation;
  if (a.orientation === 'reversed' || b.orientation === 'reversed') {
    findings.push(finding('ORIENTATION_MAPPED', 'info',
      `装夹方向 ${a.orientation}/${b.orientation}：reversed 报告的槽号已按反装映射回 canonical 槽号`,
      { mappingA: covA.slots.map(s => ({ slot: s.slot, rawIndex: s.rawIndex, value: s.value })),
        mappingB: covB.slots.map(s => ({ slot: s.slot, rawIndex: s.rawIndex, value: s.value })) }));
  }

  // 4) 采集范围与粒度。
  const slotsA = new Set(covA.slots.map(s => s.slot));
  const slotsB = new Set(covB.slots.map(s => s.slot));
  const sameSlotSet = slotsA.size === slotsB.size && [...slotsA].every(s => slotsB.has(s));
  const granularity = covA.mode === 'raw' && covB.mode === 'raw'
    ? 'slot-to-slot'
    : covA.mode === 'avg' && covB.mode === 'avg'
      ? 'group-to-group'
      : 'group-vs-slot';

  if (sameZone && sameSlotSet) {
    findings.push(finding('COVERAGE_OVERLAP', 'ok',
      `采集范围同为 ${a.zone} 区域槽 [${[...slotsA].join(', ')}]；粒度关系：${granularity}`));
  } else if (sameZone) {
    findings.push(finding('COVERAGE_PARTIAL', 'warn',
      `区域同名但覆盖槽集合不一致：[${[...slotsA].join(',')}] vs [${[...slotsB].join(',')}]`));
  }

  const meanA = groupMean(caseData, a);
  const meanB = groupMean(caseData, b);
  const meanDiff = round(meanA - meanB);
  const rel = errorRelation(caseData, a, b);

  // 均值层级对照（avg 值 vs raw 换算均值）。
  const meanComparable = sameUnit && sameZone && sameSlotSet;
  // 差值的可能全域：示值差 Δ 与误差域合成后是否包含 0（即差异可由误差解释）。
  const diffPossible = [
    meanA - meanB - rel.differenceDomain[1],
    meanA - meanB - rel.differenceDomain[0],
  ];
  const meanWithinError = diffPossible[0] <= 0 && diffPossible[1] >= 0;

  if (meanComparable) {
    findings.push(finding(
      meanWithinError ? 'MEAN_AGREE' : 'MEAN_DISAGREE',
      meanWithinError ? 'ok' : 'warn',
      `区域均值对照：${a.id}=${meanA}（${covA.mode}），${b.id}=${meanB}（${covB.mode}），差 ${meanDiff}；` +
      (meanWithinError
        ? `差值在误差关系 ${JSON.stringify(rel.differenceDomain)} 内可由误差解释`
        : `差值超出误差关系 ${JSON.stringify(rel.differenceDomain)}`),
      { meanA, meanB, meanDiff, differencePossible: diffPossible }));
  }

  // 5) 尺规更正版本。
  if (ctxA.basisId !== ctxB.basisId) {
    findings.push(finding('MARK_BASIS_DIFFERENT', 'warn',
      `尺规更正基准不同：${ctxA.basisId}（${a.device}/${a.mark}）vs ${ctxB.basisId}（${b.device}/${b.mark}）；` +
      '同一尺规的不同更正版本不能当作同一读入，偏差关系需独立合成',
      { basisA: ctxA, basisB: ctxB }));
  } else {
    findings.push(finding('MARK_BASIS_SAME', 'ok',
      `两份报告实际采用同一尺规更正基准 ${ctxA.basisId}`, { basis: ctxA }));
  }

  // 6) 槽级可传递性：只要任一侧是 avg 平滑组，单槽就不可恢复。
  const slotLevelComparable =
    sameUnit && sameZone && sameSlotSet &&
    covA.mode === 'raw' && covB.mode === 'raw' &&
    ctxA.basisId === ctxB.basisId;
  if (!slotLevelComparable && meanComparable && granularity === 'group-vs-slot') {
    findings.push(finding('SLOT_NOT_RECOVERABLE_FROM_AVG', 'warn',
      '一侧为 avg 两槽一组的平滑值：区域均值可以换算对照，但被平滑掉的单槽无法从该均值恢复，不能据此逐槽代用（不影响区域均值层级的对照结论）'));
  }

  const comparableRegion = meanComparable && sameSlotSet;
  return {
    kind: 'report-comparison',
    reportA: reportRef(a), reportB: reportRef(b),
    sameUnit, sameZone, sameSlotSet, granularity,
    meanLevel: { comparable: meanComparable, valueA: meanA, valueB: meanB, diff: meanDiff,
      withinError: meanWithinError, errorRelation: rel },
    slotLevel: { comparable: slotLevelComparable },
    calibration: { a: ctxA, b: ctxB },
    comparableRegion,
    conclusions: {
      meanTransferable: meanComparable,
      slotTransferable: slotLevelComparable,
      sameComparableRegion: comparableRegion && (ctxA.basisId === ctxB.basisId || granularity === 'slot-to-slot'),
    },
    findings,
    verdict: verdictFromFindings(findings, { sameUnit, sameZone }),
  };
}

function reportRef(r) {
  return { id: r.id, sourceRef: r.sourceRef, unit: r.unit, device: r.device, mark: r.mark,
    orientation: r.orientation, zone: r.zone, time: r.time, values: r.values };
}

function verdictFromFindings(findings, { sameUnit, sameZone }) {
  if (!sameUnit) return 'NOT_COMPARABLE_UNIT_MISMATCH';
  if (!sameZone) return 'NOT_COMPARABLE_ZONE_MISMATCH';
  // 均值层级的对照结论独立于“槽级是否可传递”：avg-vs-raw 仍可在均值层判定一致。
  if (findings.some(f => f.code === 'MEAN_DISAGREE')) return 'COMPARABLE_BUT_DISAGREE';
  if (findings.some(f => f.code === 'MARK_BASIS_DIFFERENT')) return 'MEAN_COMPARABLE_CROSS_CORRECTION';
  return 'COMPARABLE_CONSISTENT';
}

function round(n, digits = 6) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

/**
 * 区域对照覆盖矩阵：列出某单位某区域的全部报告，并给出两两/与缺失段的判断。
 * 同时显式指出“对照少了哪一段”。
 */
export function zoneCoverageAudit(caseData, unit, zoneName) {
  const zone = zoneOf(caseData, zoneName);
  const reports = caseData.reports.filter(r => r.unit === unit && r.zone === zoneName);
  const rows = reports.map(r => {
    const cov = coverageOf(caseData, r);
    const ctx = calibrationContext(caseData, r);
    return {
      id: r.id, sourceRef: r.sourceRef, device: r.device, mode: cov.mode,
      mark: r.mark, basisId: ctx.basisId, orientation: r.orientation, time: r.time,
      values: r.values, groupValue: cov.groupValue,
      mappedSlots: cov.slots.map(s => ({ slot: s.slot, value: s.value })),
      correction: ctx.correction,
    };
  });

  // 期望的“两台旧仪器同区域对照”：S(avg,v1) 与 R(raw,v1) 都覆盖该区域。
  const byDevice = new Map(rows.map(r => [r.device, r]));
  const hasS = byDevice.has('S');
  const hasR = byDevice.has('R');
  const hasE = byDevice.has('E');

  const missingSegments = [];
  if (zoneName === 'edge') {
    if (hasS && !hasR) {
      missingSegments.push({
        segment: 'edge:S-avg-vs-R-raw-same-mark',
        severity: 'high',
        message: `工件 ${unit} 边缘区域只有旧测头 S 的 avg 平滑记录，缺少新测头 R 在同一 mark v1 下的实际单槽覆盖；` +
          '中央区域做过的 S/R 对照不能替代边缘对照',
        needed: { device: 'R', mode: 'raw', mark: 'v1', zone: 'edge', slots: zone.slots },
      });
    }
    if (!hasS && !hasR && !hasE) {
      missingSegments.push({
        segment: 'edge:any-raw', severity: 'high',
        message: `工件 ${unit} 边缘区域没有任何报告`,
      });
    }
  } else if (zoneName === 'mid') {
    if (!(hasS && hasR)) {
      missingSegments.push({
        segment: 'mid:S-vs-R', severity: 'medium',
        message: `工件 ${unit} 中央区域的双仪器对照不完整（S=${hasS}, R=${hasR}）`,
      });
    }
  }

  // 跨更正版本的 E 复测只能作为新基准证据，不能填补“同尺规版本对照”段。
  const crossVersionRecheck = rows.filter(r => r.device === 'E');
  if (crossVersionRecheck.length && missingSegments.some(m => m.segment.startsWith('edge:S-avg-vs-R-raw'))) {
    missingSegments.push({
      segment: 'edge:v1-comparison-basis',
      severity: 'info',
      message: `E 的边缘复测使用更正版本 v2（${crossVersionRecheck.map(r => r.id).join(',')}），` +
        '属于同一尺规的不同更正版本；它可作为逐槽终验证据，但不能把 v1 时代缺失的 S/R 同基准对照“补造”出来，' +
        '也不能因后来换用 v2 就宣告旧批次当年已逐槽复验',
    });
  }

  // 两两对照摘要（最多展示全部组合）。
  const pairs = [];
  for (let i = 0; i < reports.length; i++) {
    for (let j = i + 1; j < reports.length; j++) {
      pairs.push(compareReports(caseData, reports[i], reports[j]));
    }
  }

  return { unit, zone: zoneName, canonicalSlots: zone.slots, certified: zone.certified,
    shared: zone.shared, rows, pairs, missingSegments };
}

/**
 * 把一条（或一组）记录对某个订单要求做“可传递性”判断。
 * 重点回答：旧 avg 记录能否传递给逐槽订单。
 */
export function assessTransfer(caseData, report, order) {
  const cov = coverageOf(caseData, report);
  const ctx = calibrationContext(caseData, report);

  if (order.each) {
    if (cov.mode === 'avg') {
      const feasible = avgGroupFeasibleSlots(cov.groupValue, zoneOf(caseData, report.zone).certified);
      const spec = order.each;
      const profilePass = profile => profile.every(v => v >= spec[0] && v <= spec[1]);
      const candidates = feasible.profiles.map((profile, i) => ({
        profile,
        passesEach: profilePass(profile),
        label: i === 0 ? '居中剖面' : '认证端点剖面',
      }));
      const anyPass = candidates.some(c => c.passesEach);
      const allPass = candidates.every(c => c.passesEach);
      return {
        transferable: false,
        level: 'none-slot',
        reasonCode: 'AVG_SMOOTHED_SLOTS_UNDERDETERMINED',
        message: `avg 组值 ${cov.groupValue} 只约束两槽之和；在认证界 ${JSON.stringify(zoneOf(caseData, report.zone).certified)} 内` +
          `至少存在 ${candidates.map(c => JSON.stringify(c.profile)).join('、')} 等不同单槽剖面，` +
          `对逐槽规格 ${JSON.stringify(spec)} 的结论分别为 ${candidates.map(c => c.passesEach).join('/')}，` +
          '区域均值可换算但被平滑的沟槽不可恢复',
        meanValue: cov.groupValue,
        feasibleSlots: { slot0: feasible.slot0, slot1: feasible.slot1 },
        candidates,
        candidateAmbiguity: anyPass !== allPass,
      };
    }
    // raw 记录：交给 qualification 做误差全域判定；这里只声明可按槽传递。
    return { transferable: true, level: 'slot', reasonCode: 'RAW_PER_SLOT',
      message: `raw 报告 ${report.id} 提供逐槽读数，可进入逐槽误差全域核验`,
      mappedSlots: cov.slots.map(s => ({ slot: s.slot, value: s.value })),
      basisId: ctx.basisId };
  }

  if (order.groupAvg) {
    return { transferable: true, level: 'group-mean', reasonCode: 'GROUP_AVG_SPEC',
      message: `订单 ${order.id ?? ''} 只要求组均值 ${JSON.stringify(order.groupAvg)}，avg/raw 换算均值可直接核验`,
      meanValue: cov.mode === 'avg' ? cov.groupValue : groupMean(caseData, report) };
  }

  return { transferable: false, level: 'unknown', reasonCode: 'NO_SPEC', message: '订单没有可识别的规格' };
}
