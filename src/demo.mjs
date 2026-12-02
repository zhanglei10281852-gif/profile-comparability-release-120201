//  canonical 合成场景演练：用 controls 中的脚本化控制项驱动完整业务弧，
//  并把每条业务规则变成可核验的检查。CLI `demo` 与测试共用本模块。
import { loadCase, calibrationContext, correctionApplies } from './case-model.mjs';
import { compareReports, assessTransfer, zoneCoverageAudit } from './comparison.mjs';
import { evaluateOrder } from './qualification.mjs';
import { Project, DomainError } from './project.mjs';
import { postShipReview, comparisonAudit } from './audit.mjs';
import { inspectInputs } from '../inspect-inputs.mjs';

function check(checks, name, condition, detail) {
  checks.push({ name, pass: Boolean(condition), detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  return Boolean(condition);
}

function safe(fn) {
  try { return { threw: false, value: fn() }; }
  catch (error) { return { threw: true, code: error.code ?? 'ERROR', message: error.message }; }
}

/**
 * 运行完整 canonical 演练。
 * @param {object} [opts]
 * @param {string} [opts.casePath]
 * @param {boolean} [opts.includeInputInspection=true]
 */
export async function runDemo({ casePath, includeInputInspection = true } = {}) {
  const caseData = await loadCase(casePath);
  const checks = [];
  const inputFiles = includeInputInspection ? await inspectInputs().catch(() => null) : null;

  const [R1, R2, R3, R4] = caseData.reports; // F1 S mid / F1 R mid / F1 S edge / F2 E edge
  const late = caseData.corrections[0];

  // ---------- 1. 对照与传递性分析 ----------
  const central = compareReports(caseData, R1, R2);
  check(checks, '中央 S(avg,v1) 与 R(raw,v1) 同单位同区域同基准，均值对照一致（槽级因 avg 平滑不可传递）',
    central.verdict === 'COMPARABLE_CONSISTENT' && central.meanLevel.withinError &&
    central.meanLevel.valueA === 10 && central.meanLevel.valueB === 10 &&
    central.meanLevel.comparable === true && central.slotLevel.comparable === false,
    { verdict: central.verdict, meanDiff: central.meanLevel.meanDiff, slotComparable: central.slotLevel.comparable });

  const edgeF1 = zoneCoverageAudit(caseData, 'F1', 'edge');
  const edgeF1Missing = edgeF1.missingSegments.map(m => m.segment);
  check(checks, 'F1 边缘存在 S-avg 缺 R-raw 同基准覆盖段',
    edgeF1Missing.includes('edge:S-avg-vs-R-raw-same-mark'), edgeF1Missing);

  const transferPrecise = assessTransfer(caseData, R3, caseData.orders.precise);
  check(checks, 'F1 旧 S 边缘均值 10 不能传递给逐槽 [9,11] 订单（剖面歧义）',
    transferPrecise.transferable === false && transferPrecise.candidateAmbiguity === true,
    transferPrecise.candidates);

  const crossUnit = compareReports(caseData, R3, R4);
  check(checks, 'F1 与 F2 的边缘报告因单位不同不可对照、不可互借',
    crossUnit.verdict === 'NOT_COMPARABLE_UNIT_MISMATCH', crossUnit.findings[0]?.message);

  // 更正按适用时间+位置（半开窗 [4,5)）。
  const corrAt4 = correctionApplies(late, 4, 'edge');
  const corrAt5 = correctionApplies(late, 5, 'edge');
  const corrMid = correctionApplies(late, 4, 'mid');
  check(checks, 'v1 边缘更正 [4,5) 对 t=4 的 F1 S 边缘报告适用，t=5/中央不适用',
    corrAt4 === true && corrAt5 === false && corrMid === false, { corrAt4, corrAt5, corrMid });
  const ctxR3 = calibrationContext(caseData, R3);
  check(checks, 'R3 的实际更正基准解析为 v1#CORR-LATE-V1-EDGE',
    ctxR3.basisId === 'v1#CORR-LATE-V1-EDGE', ctxR3.basisId);

  // 后来换 v2 不追溯旧批次：F1 全部种子报告里没有 E/v2 的 F1 记录。
  const f1HasV2Seed = caseData.reports.some(r => r.unit === 'F1' && r.mark === 'v2');
  check(checks, '种子资料中 F1 没有 v2 逐槽记录（换新尺规不自动复验旧批）', f1HasV2Seed === false);

  // ---------- 2. 两个订单的误差全域核验（种子证据） ----------
  const f2Independent = evaluateOrder(caseData, { unit: 'F2', orderId: 'independent', asOf: 18, reports: caseData.reports });
  check(checks, 'F2 反装映射后槽0=13/槽1=7，±1 全域恰好压 [6,14] 边界，逐槽合格',
    f2Independent.state === 'FORMAL_QUALIFIED' &&
    f2Independent.slots.every(s => s.terminal?.pass === true) &&
    f2Independent.slots.map(s => [s.slot, s.terminal.rawValue, s.terminal.possibleTrue]),
    f2Independent.slots.map(s => ({ slot: s.slot, value: s.terminal?.rawValue, possible: s.terminal?.possibleTrue, pass: s.terminal?.pass })));

  const f1PreciseSeed = evaluateOrder(caseData, { unit: 'F1', orderId: 'precise', asOf: 13, reports: caseData.reports });
  check(checks, '仅凭旧 avg 记录，F1 对 precise 为 NOT_QUALIFIED，且 F2 报告不会串入',
    f1PreciseSeed.state === 'NOT_QUALIFIED' &&
    f1PreciseSeed.blockers.some(b => b.code === 'AVG_SMOOTHED_SLOT_NOT_RECOVERABLE') &&
    !f1PreciseSeed.consideredReportIds.includes('RPT-004'),
    f1PreciseSeed.blockers.map(b => b.code));

  const f1OldSeed = evaluateOrder(caseData, { unit: 'F1', orderId: 'old', asOf: 13, reports: caseData.reports });
  check(checks, 'F1 旧宽口径组均值 [9,11] 由 S 记录全域满足，旧放行成立于旧规格',
    f1OldSeed.formal === true && f1OldSeed.groups.every(g => g.pass),
    f1OldSeed.groups.map(g => ({ id: g.reportId, mean: g.mean, possible: g.possibleTrue })));

  const auditAll = comparisonAudit(caseData);

  // ---------- 分支 A： pristine 仓库扫描控制项 wareScan = [scan,F1,precise,13] ----------
  const projectA = Project.seed(caseData);
  const scanPreciseAt13 = projectA.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  check(checks, '控制扫描 scan F1 precise @13（复测尚未在台账执行）→ 不可收取',
    scanPreciseAt13.receivable === false && scanPreciseAt13.decision === 'NOT_RECEIVABLE',
    { decision: scanPreciseAt13.decision, reasons: scanPreciseAt13.reasons });

  const scanOldAt13 = projectA.warehouseScan({ unit: 'F1', orderId: 'old', at: 13 });
  check(checks, 'F1 旧订单 H17 已正式放行，仓库扫描 old @13 → 可收取',
    scanOldAt13.receivable === true && scanOldAt13.decision === 'RECEIVABLE_FORMAL' &&
    scanOldAt13.delivery?.deliveryId === 'H17',
    { decision: scanOldAt13.decision, delivery: scanOldAt13.delivery });

  // ---------- 分支 B：精密客户救援全流程（发起→实办复测→签发→改送→出库） ----------
  const B = Project.seed(caseData);
  const taskB = B.createTask({ unit: 'F1', device: 'E', zone: 'edge', orderId: 'precise',
    orientation: 'normal', at: 12, operator: '值班员-林', note: '精密客户逐槽申请，占用唯一额外 E 装夹窗口' });
  check(checks, '发起 F1/E/edge 复测任务并分配窗口 WIN-01（[11,13) 半开，t=12 在内）',
    taskB.id === 'TASK-001' && taskB.windowId === 'WIN-01', taskB.window);

  const capSecond = safe(() => B.createTask({ unit: 'F2', device: 'E', zone: 'edge', orderId: 'independent',
    orientation: 'reversed', at: 12, operator: '值班员-林' }));
  check(checks, '同一容量 1 的额外窗口不能再分配给第二件工件（WINDOW_CAPACITY）',
    capSecond.threw && capSecond.code === 'WINDOW_CAPACITY', capSecond);

  const beforeRunScan = B.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  check(checks, '任务已发起未实办时扫描 precise 仍不可收取（资格为 CANDIDATE_PENDING）',
    beforeRunScan.receivable === false && beforeRunScan.qualificationState === 'CANDIDATE_PENDING',
    { state: beforeRunScan.qualificationState, pending: beforeRunScan.qualification.pendingTasks });

  const runB = B.runTask('TASK-001', { operator: 'E 测头' });
  check(checks, '实办复测回放 controls.rereadF1 → [10,10]，E 独立 ±1 全域 [9,11] 压边界合格',
    runB.report.values.join(',') === '10,10' && runB.report.source === 'controls.rereadF1' &&
    runB.gate.state === 'FORMAL_QUALIFIED' && runB.gate.slots.every(s => s.terminal?.pass),
    { reportId: runB.report.id, gate: runB.gate.slots.map(s => ({ slot: s.slot, possible: s.terminal?.possibleTrue, pass: s.terminal?.pass })) });

  const afterRunScan = B.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  check(checks, '复测合格但未签发时扫描 → QUALIFIED_BUT_NOT_SIGNED，仍不可收件',
    afterRunScan.receivable === false && afterRunScan.decision === 'QUALIFIED_BUT_NOT_SIGNED', afterRunScan.decision);

  const signB = B.signRelease({ unit: 'F1', orderId: 'precise', at: 13, operator: '值班员-林' });
  check(checks, '值班员签发 F1/precise 正式放行 DEL-001（带全域核验快照）',
    signB.delivery.deliveryId === 'DEL-001' && signB.delivery.kind === 'formal', signB.delivery.deliveryId);

  const signedScan = B.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  check(checks, '签发后仓库扫描 F1/precise @13 → 可收取',
    signedScan.receivable === true && signedScan.decision === 'RECEIVABLE_FORMAL', signedScan.decision);

  const rerouteB = B.reroute({ unit: 'F1', fromOrderId: 'old', toOrderId: 'precise', at: 13,
    reason: '精密逐槽复验已全域合格，业务决定改送精密客户' });
  check(checks, '出库前改送：旧 H17 置 SUPERSEDED 但证据保留',
    rerouteB.supersededDeliveries.includes('H17'), rerouteB);

  const outB = B.scanOut({ unit: 'F1', orderId: 'precise', at: 13, scanner: '仓库扫码枪-02' });
  check(checks, 'F1 扫码出库至 precise（SHP-001）',
    outB.shipment.id === 'SHP-001' && outB.shipment.orderId === 'precise', outB.shipment.id);

  const rerouteAfterShip = safe(() => B.reroute({ unit: 'F1', fromOrderId: 'precise', toOrderId: 'old', at: 14 }));
  check(checks, '出库后再改去向被拒（ALREADY_SHIPPED，按实物处理）',
    rerouteAfterShip.threw && rerouteAfterShip.code === 'ALREADY_SHIPPED', rerouteAfterShip);

  const traceB = B.trace('F1');
  check(checks, '追溯链同时保留旧 H17 证据与新 precise 放行证据',
    traceB.evidenceBasis.some(b => b.deliveryId === 'H17' && b.status === 'SUPERSEDED') &&
    traceB.evidenceBasis.some(b => b.deliveryId === 'DEL-001' && b.status === 'SHIPPED'),
    traceB.evidenceBasis.map(b => [b.deliveryId, b.status]));

  const reviewB = postShipReview(B);
  check(checks, '出库后缺口复核能定位已出 F1→precise，且 F2 仍可换去向',
    reviewB.answer.whichShipped.some(x => x.startsWith('F1→precise')) &&
    reviewB.answer.whichCanReroute.includes('F2'), reviewB.answer);

  // ---------- 分支 C：保住旧去向 + 出库后发现对照缺段 ----------
  const C = Project.seed(caseData);
  const outOld = C.scanOut({ unit: 'F1', orderId: 'old', at: 13, scanner: '仓库扫码枪-01' });
  check(checks, '分支C：仓库按承诺下午发出宽口径批次 F1→old/H17',
    outOld.shipment.id === 'SHP-001' && outOld.delivery.deliveryId === 'H17', outOld.shipment);

  const rerouteShippedC = safe(() => C.reroute({ unit: 'F1', fromOrderId: 'old', toOrderId: 'precise', at: 13 }));
  check(checks, 'F1 已出旧去向，精密申请不能再占用该实物（ALREADY_SHIPPED）',
    rerouteShippedC.threw && rerouteShippedC.code === 'ALREADY_SHIPPED', rerouteShippedC);

  const reviewC = postShipReview(C);
  const f1Review = reviewC.shippedReviews.find(r => r.unit === 'F1');
  check(checks, '出库后审计定位 F1 原放行基于 RPT-001/RPT-003 等 v1 证据，且边缘对照缺段被标出',
    f1Review && f1Review.originalReleaseBasis.some(b => b.deliveryId === 'H17') &&
    f1Review.missingComparisonSegments.some(g => g.segment === 'edge:S-avg-vs-R-raw-same-mark'),
    { basis: f1Review?.originalReleaseBasis.map(b => b.evidenceReportIds), gaps: f1Review?.missingComparisonSegments.map(g => g.segment) });
  check(checks, '看板定位：F1 已出 old；F2 未出库、独立订单已合格、仍可换去向',
    reviewC.answer.whichShipped.includes('F1→old@13') && reviewC.answer.whichCanReroute.includes('F2'),
    reviewC.answer);

  // ---------- 分支 D：候选交付 + 待复验禁止签发/出库 ----------
  const D = Project.seed(caseData);
  D.createTask({ unit: 'F1', device: 'E', zone: 'edge', orderId: 'precise', orientation: 'normal', at: 12 });
  const cand = D.registerCandidate({ unit: 'F1', orderId: 'precise', taskId: 'TASK-001', at: 13,
    note: '向精密客户提供候选交付，明确依赖 TASK-001 后续复测' });
  check(checks, '登记候选交付 CAND-001（PENDING_REVERIFICATION）',
    cand.delivery.deliveryId === 'CAND-001' && cand.delivery.status === 'PENDING_REVERIFICATION', cand.delivery.deliveryId);

  const candScan = D.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  check(checks, '候选待复验时仓库扫描不可收取',
    candScan.receivable === false && candScan.decision === 'CANDIDATE_PENDING_REVERIFICATION', candScan.decision);

  const signPending = safe(() => D.signRelease({ unit: 'F1', orderId: 'precise', at: 13 }));
  check(checks, '待复验时签发正式放行被拒（RELEASE_GATE_FAILED）',
    signPending.threw && signPending.code === 'RELEASE_GATE_FAILED', signPending);

  const outCandidate = safe(() => D.scanOut({ unit: 'F1', orderId: 'precise', at: 13 }));
  check(checks, '候选交付不能扫码正式出库（CANDIDATE_NOT_RELEASED）',
    outCandidate.threw && outCandidate.code === 'CANDIDATE_NOT_RELEASED', outCandidate);

  // 复测实办后候选路径可转为正式签发。
  D.runTask('TASK-001');
  const signAfter = D.signRelease({ unit: 'F1', orderId: 'precise', at: 13 });
  const scanResolved = D.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  check(checks, '复测完成并签发后候选路径转为可收取（同台账证据链连续）',
    signAfter.delivery.deliveryId === 'DEL-001' && scanResolved.receivable === true,
    { sign: signAfter.delivery.deliveryId, receivable: scanResolved.receivable });

  const allPass = checks.every(c => c.pass);
  return {
    ok: allPass,
    generatedAt: new Date().toISOString(),
    inputFiles,
    checks,
    counts: { total: checks.length, pass: checks.filter(c => c.pass).length, fail: checks.filter(c => !c.pass).length },
    analysis: {
      centralVerdict: central.verdict,
      centralFindings: central.findings.map(f => ({ code: f.code, severity: f.severity, message: f.message })),
      f1EdgeAudit: edgeF1,
      f2EdgeAudit: zoneCoverageAudit(caseData, 'F2', 'edge'),
      transferPrecise,
      f2Independent: summarizeQual(f2Independent),
      f1PreciseSeed: summarizeQual(f1PreciseSeed),
      f1OldSeed: summarizeQual(f1OldSeed),
      comparisonAudit: auditAll,
      correction: { id: late.id, mark: late.mark, zone: late.zone, effective: late.effective,
        appliesAt4: corrAt4, appliesAt5: corrAt5, appliesMidAt4: corrMid },
    },
    branches: {
      pristineScanPrecise13: scanPreciseAt13,
      pristineScanOld13: scanOldAt13,
      rescue: { task: taskB, capacityViolation: capSecond, beforeRunScan, run: summarizeRun(runB),
        afterRunScan, signedScan, sign: signB.delivery, reroute: rerouteB, outbound: outB.shipment,
        postShipRerouteBlocked: rerouteAfterShip, trace: traceB, review: reviewB },
      keepOld: { outbound: outOld.shipment, rerouteBlocked: rerouteShippedC, review: reviewC, trace: C.trace('F1') },
      candidate: { candidate: cand.delivery, scan: candScan, signBlocked: signPending,
        outboundBlocked: outCandidate, resolvedSign: signAfter.delivery, resolvedScan: scanResolved },
    },
  };
}

function summarizeQual(q) {
  return { unit: q.unit, orderId: q.orderId, state: q.state, formal: q.formal,
    blockers: q.blockers.map(b => ({ code: b.code, message: b.message })),
    slots: q.slots.map(s => ({ slot: s.slot, status: s.status,
      terminal: s.terminal ? { reportId: s.terminal.reportId, rawValue: s.terminal.rawValue,
        mapped: s.terminal.rawIndex, errorDomain: s.terminal.errorDomain,
        possibleTrue: s.terminal.possibleTrue, spec: s.spec, pass: s.terminal.pass } : null })),
    groups: q.groups.map(g => ({ reportId: g.reportId, mean: g.mean, possibleTrue: g.possibleTrue, pass: g.pass })),
    pendingTasks: q.pendingTasks };
}

function summarizeRun(run) {
  return { report: run.report, gate: summarizeQual(run.gate) };
}

/** 中文人读演练报告。 */
export function renderHuman(result) {
  const lines = [];
  const w = (s = '') => lines.push(s);
  w('════════════════════════════════════════════════════════════');
  w(' 跨仪器轮廓量值交叠对照与交付核验 —— 合成工业试件演练');
  w('════════════════════════════════════════════════════════════');
  if (result.inputFiles) {
    w(`资料检查：${result.inputFiles.map(f => `${f.name}(${f.bytes}B)`).join(', ')}`);
  }
  w('');
  w('【一、量值能否传过去：实际配置 / 方向 / 范围 / 误差关系】');
  w(`• 中央对照 F1 mid：${result.analysis.centralVerdict}`);
  for (const f of result.analysis.centralFindings) w(`   - [${f.severity}] ${f.message}`);
  w(`• F1 边缘覆盖缺口：${result.analysis.f1EdgeAudit.missingSegments.map(m => m.message).join(' / ')}`);
  w(`• 均值→逐槽传递：${result.analysis.transferPrecise.message}`);
  w(`   候选剖面：${result.analysis.transferPrecise.candidates.map(c => `${JSON.stringify(c.profile)}→${c.passesEach ? '合格' : '不合格'}`).join('；')}`);
  w(`• 更正适用：${result.analysis.correction.id} ${result.analysis.correction.mark}/${result.analysis.correction.zone} 半开窗 ${JSON.stringify(result.analysis.correction.effective)}`);
  w(`   t=4 适用=${result.analysis.correction.appliesAt4}，t=5 适用=${result.analysis.correction.appliesAt5}，中央 t=4 适用=${result.analysis.correction.appliesMidAt4}`);
  w(`• F2 逐槽（反装映射）：${JSON.stringify(result.analysis.f2Independent.slots.map(s => `槽${s.slot}:${s.terminal?.rawValue}→${JSON.stringify(s.terminal?.possibleTrue)}`))} → ${result.analysis.f2Independent.state}`);
  w(`• F1 仅旧 avg 对 precise：${result.analysis.f1PreciseSeed.state}（${result.analysis.f1PreciseSeed.blockers.map(b => b.code).join(',')}）`);
  w(`• F1 旧宽口径 old：${result.analysis.f1OldSeed.state}`);
  w('');
  w('【二、控制扫描 wareScan = scan F1 precise @13（台账未执行复测时）】');
  w(`• 结果：${result.branches.pristineScanPrecise13.receivable ? '✅ 可收取' : '⛔ 不可收取'}，decision=${result.branches.pristineScanPrecise13.decision}`);
  for (const r of result.branches.pristineScanPrecise13.reasons) w(`   - ${r}`);
  w(`• 对照 scan F1 old @13：${result.branches.pristineScanOld13.receivable ? '✅ 可收取' : '⛔ 不可收取'}（${result.branches.pristineScanOld13.delivery?.deliveryId}）`);
  w('');
  w('【三、路径 B：精密客户救援（发起→实办复测→签发→改送→出库）】');
  const rc = result.branches.rescue;
  w(`• 发起任务 ${rc.task.id}：窗口 ${rc.task.windowId} ${JSON.stringify(rc.task.window?.span)}；第二件分配被拒：${rc.capacityViolation.code}`);
  w(`• 发起后扫描：${rc.beforeRunScan.qualificationState} / ${rc.beforeRunScan.receivable ? '可收取' : '不可收取'}`);
  w(`• 实办复测报告 ${rc.run.report.id}：[${rc.run.report.values}] 来源 ${rc.run.report.source}`);
  w(`   槽域核验：${rc.run.gate.slots.map(s => `槽${s.slot} ${s.status} ${JSON.stringify(s.terminal?.possibleTrue)}⊆${JSON.stringify(s.terminal?.spec)}`).join('；')}`);
  w(`• 复测后未签发扫描：${rc.afterRunScan.decision}（${rc.afterRunScan.receivable ? '可收取' : '不可收取'}）`);
  w(`• 签发：${rc.sign.deliveryId}（${rc.sign.kind}）→ 扫描${rc.signedScan.receivable ? ' ✅ 可收取' : ' ⛔ 不可收取'}`);
  w(`• 改送 ${rc.reroute.fromOrderId}→${rc.reroute.toOrderId}，废止历史放行 ${rc.reroute.supersededDeliveries.join(',')}（证据保留）`);
  w(`• 扫码出库：${rc.outbound.id} ${rc.outbound.unit}→${rc.outbound.orderId} @${rc.outbound.at}`);
  w(`• 出库后再改送被拒：${rc.postShipRerouteBlocked.code}`);
  w('');
  w('【四、路径 C：保住旧去向 + 出库后发现对照缺段】');
  const ko = result.branches.keepOld;
  w(`• 出库：${ko.outbound.id} F1→${ko.outbound.orderId} @${ko.outbound.at}`);
  w(`• 出库后改送精密被拒：${ko.rerouteBlocked.code}`);
  w(`• 复核答案：已出 [${ko.review.answer.whichShipped.join('；')}]；仍可换去向 [${ko.review.answer.whichCanReroute.join(', ')}]`);
  for (const r of ko.review.shippedReviews) {
    w(`• ${r.unit}：${r.conclusion}`);
    for (const b of r.originalReleaseBasis) {
      w(`   原放行 ${b.deliveryId}/${b.orderId}（${b.status}）证据：${b.evidence.map(e => `${e.id}[${e.device}/${e.mark}/${e.zone}@${e.time}=${JSON.stringify(e.values)}]`).join(' ')}`);
    }
  }
  w('');
  w('【五、路径 D：候选交付与待复验禁令】');
  const cd = result.branches.candidate;
  w(`• 候选 ${cd.candidate.deliveryId}（依赖 ${cd.candidate.dependsOnTaskId}）；扫描 decision=${cd.scan.decision} → ⛔ 不可收取`);
  w(`• 待复验签发被拒：${cd.signBlocked.code}；出库被拒：${cd.outboundBlocked.code}`);
  w(`• 复测完成后签发 ${cd.resolvedSign.deliveryId}，扫描${cd.resolvedScan.receivable ? ' ✅ 可收取' : ' ⛔ 不可收取'}`);
  w('');
  w(`【检查汇总】${result.counts.pass}/${result.counts.total} 通过；总体 ${result.ok ? 'OK ✅' : 'FAIL ❌'}`);
  if (!result.ok) {
    for (const c of result.checks.filter(c => !c.pass)) w(`  ✗ ${c.name} :: ${c.detail}`);
  }
  w('════════════════════════════════════════════════════════════');
  return lines.join('\n');
}
