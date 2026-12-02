import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadCase, normalizeCase, coverageOf, calibrationContext, correctionApplies, parseReportTuple } from '../src/case-model.mjs';
import {
  possibleTrueInterval, coversAll, avgGroupFeasibleSlots, asClosedInterval,
} from '../src/intervals.mjs';
import { compareReports, assessTransfer, zoneCoverageAudit } from '../src/comparison.mjs';
import { evaluateOrder, slotErrorDomain, QUALIFICATION } from '../src/qualification.mjs';
import { InstrumentRegistry } from '../src/instruments.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const casePath = join(here, '..', 'inputs', 'case.json');
const load = () => loadCase(casePath);

test('case.json 可加载且关键配置归一化', async () => {
  const c = await load();
  assert.equal(c.devices.S.mode, 'avg');
  assert.equal(c.devices.R.mode, 'raw');
  assert.equal(c.devices.E.mark, 'v2');
  assert.deepEqual(c.devices.E.newMarkIndependentBound, [-1, 1]);
  assert.deepEqual(c.marks.v1.span, [0, 10]);
  assert.deepEqual(c.marks.v2.span, [10, 20]);
  assert.equal(c.reports.length, 4);
  assert.equal(c.corrections.length, 1);
  assert.equal(c.windows[0].capacity, 1);
});

test('闭区间全域判定：边界压上算合格', () => {
  // 读数 10，独立误差 [-1,1] → 可能真值 [9,11]，恰好等于规格 [9,11]
  const possible = possibleTrueInterval(10, [-1, 1]);
  assert.deepEqual(possible, [9, 11]);
  assert.equal(coversAll(possible, [9, 11]), true);
  // 若误差域更大则不全域成立
  assert.equal(coversAll(possibleTrueInterval(10, [-1.5, 1.5]), [9, 11]), false);
  // 读数 7 / 13 配 ±1 分别压宽规格 [6,14] 两端
  assert.equal(coversAll(possibleTrueInterval(7, [-1, 1]), [6, 14]), true);
  assert.equal(coversAll(possibleTrueInterval(13, [-1, 1]), [6, 14]), true);
});

test('avg 两槽均值不可恢复单槽：[10,10] 与 [7,13] 同均值 10', async () => {
  const c = await load();
  const feasible = avgGroupFeasibleSlots(10, c.block.edge.certified);
  const profiles = feasible.profiles.map(p => JSON.stringify(p));
  assert.ok(profiles.includes(JSON.stringify([10, 10])));
  assert.ok(profiles.includes(JSON.stringify([7, 13])));
  const order = c.orders.precise;
  const r3 = c.reports[2]; // F1 S edge avg 10
  const transfer = assessTransfer(c, r3, order);
  assert.equal(transfer.transferable, false);
  assert.equal(transfer.reasonCode, 'AVG_SMOOTHED_SLOTS_UNDERDETERMINED');
  assert.equal(transfer.candidateAmbiguity, true);
  const verdicts = transfer.candidates.map(x => x.passesEach);
  assert.deepEqual(verdicts, [true, false]);
});

test('F2 反装映射颠倒槽号：报告 [7,13] → canonical 槽0=13、槽1=7', async () => {
  const c = await load();
  const f2 = c.reports[3];
  assert.equal(f2.orientation, 'reversed');
  const cov = coverageOf(c, f2);
  const bySlot = new Map(cov.slots.map(s => [s.slot, s.value]));
  assert.equal(bySlot.get(0), 13);
  assert.equal(bySlot.get(1), 7);
});

test('更正按适用时间（半开 [4,5)）与位置匹配', async () => {
  const c = await load();
  const corr = c.corrections[0];
  assert.equal(corr.mark, 'v1');
  assert.equal(corr.zone, 'edge');
  assert.equal(correctionApplies(corr, 4, 'edge'), true);  // 起点包含
  assert.equal(correctionApplies(corr, 4.5, 'edge'), true);
  assert.equal(correctionApplies(corr, 5, 'edge'), false); // 终点半开
  assert.equal(correctionApplies(corr, 4, 'mid'), false);   // 位置不符
  const r3 = c.reports[2]; // t=4 edge
  assert.equal(calibrationContext(c, r3).basisId, 'v1#CORR-LATE-V1-EDGE');
  const r1 = c.reports[0]; // t=3 mid
  assert.equal(calibrationContext(c, r1).basisId, 'v1');
});

test('中央对照 F1 mid：S-avg 与 R-raw 同基准均值一致，槽级不可传递', async () => {
  const c = await load();
  const [sMid, rMid] = c.reports;
  const cmp = compareReports(c, sMid, rMid);
  assert.equal(cmp.verdict, 'COMPARABLE_CONSISTENT');
  assert.equal(cmp.sameUnit, true);
  assert.equal(cmp.sameZone, true);
  assert.equal(cmp.meanLevel.comparable, true);
  assert.equal(cmp.meanLevel.valueA, 10);
  assert.equal(cmp.meanLevel.valueB, 10);
  assert.equal(cmp.meanLevel.withinError, true);
  assert.equal(cmp.slotLevel.comparable, false); // 一侧 avg
  assert.equal(cmp.calibration.a.basisId, cmp.calibration.b.basisId);
  assert.match(cmp.meanLevel.errorRelation.note, /共享/);
});

test('F1 边缘只有 S avg：审计标出缺失的 S/R 同基准 raw 段', async () => {
  const c = await load();
  const audit = zoneCoverageAudit(c, 'F1', 'edge');
  const codes = audit.missingSegments.map(m => m.segment);
  assert.ok(codes.includes('edge:S-avg-vs-R-raw-same-mark'));
  //  pristine 种子中 F1 edge 只有 1 份 S 报告
  assert.equal(audit.rows.length, 1);
  assert.equal(audit.rows[0].device, 'S');

  // 把 controls.rereadF1 的 E/v2 复测纳入后，还应标出“跨更正版本不能补造同基准对照”
  const reread = parseReportTuple(c.controls.rereadF1, { id: 'RPT-CTRL-REREAD' });
  const augmented = { ...c, reports: [...c.reports, reread] };
  const audit2 = zoneCoverageAudit(augmented, 'F1', 'edge');
  assert.ok(audit2.missingSegments.some(m => m.segment === 'edge:v1-comparison-basis'));
  assert.ok(audit2.rows.some(r => r.device === 'E' && r.basisId === 'v2'));
});

test('跨单位报告不可对照：F1 S edge vs F2 E edge', async () => {
  const c = await load();
  const cmp = compareReports(c, c.reports[2], c.reports[3]);
  assert.equal(cmp.verdict, 'NOT_COMPARABLE_UNIT_MISMATCH');
  assert.equal(cmp.sameUnit, false);
  assert.ok(cmp.findings.some(f => f.code === 'UNIT_MISMATCH'));
});

test('跨更正版本对照被显式标记 v1 vs v2', async () => {
  const c = await load();
  // 构造 F1 的 E/v2 normal edge 复测草稿（controls.rereadF1）
  const reread = parseReportTuple(c.controls.rereadF1, { id: 'RPT-CTRL' });
  const cmp = compareReports(c, c.reports[2], reread);
  assert.equal(cmp.sameUnit, true);
  assert.ok(cmp.findings.some(f => f.code === 'MARK_BASIS_DIFFERENT'));
  assert.equal(cmp.calibration.a.basisId, 'v1#CORR-LATE-V1-EDGE');
  assert.equal(cmp.calibration.b.basisId, 'v2');
});

test('F2 independent 订单：反装 + ±1 全域边界合格 → FORMAL', async () => {
  const c = await load();
  const q = evaluateOrder(c, { unit: 'F2', orderId: 'independent', asOf: 18, reports: c.reports });
  assert.equal(q.state, QUALIFICATION.FORMAL);
  assert.equal(q.slots.length, 2);
  for (const s of q.slots) {
    assert.equal(s.status, 'PASS');
    assert.equal(s.terminal.pass, true);
  }
  assert.deepEqual(q.slots[0].terminal.possibleTrue, [12, 14]); // 槽0=13
  assert.deepEqual(q.slots[1].terminal.possibleTrue, [6, 8]);  // 槽1=7
  const domain = slotErrorDomain(c, c.reports[3]);
  assert.equal(domain.independent, true);
  assert.deepEqual(domain.domain, [-1, 1]);
});

test('F1 precise 仅凭旧 avg → NOT_QUALIFIED，且 F2 报告不串入', async () => {
  const c = await load();
  const q = evaluateOrder(c, { unit: 'F1', orderId: 'precise', asOf: 13, reports: c.reports });
  assert.equal(q.state, QUALIFICATION.NOT);
  assert.ok(q.blockers.every(b => b.code === 'AVG_SMOOTHED_SLOT_NOT_RECOVERABLE' ||
    b.code === 'AVG_SMOOTHED_SLOT_NOT_RECOVERABLE'));
  assert.equal(q.consideredReportIds.includes('RPT-004'), false);
  assert.equal(q.slots.every(s => s.status === 'SMOOTHED_NOT_RECOVERABLE'), true);
});

test('F1 旧 old 组均值订单由 S 记录全域满足', async () => {
  const c = await load();
  const q = evaluateOrder(c, { unit: 'F1', orderId: 'old', asOf: 13, reports: c.reports });
  assert.equal(q.formal, true);
  assert.ok(q.groups.length >= 2);
  assert.ok(q.groups.every(g => g.pass));
  // edge S 报告组值 10 ±1 → [9,11] 恰好压规格
  const edgeGroup = q.groups.find(g => g.reportId === 'RPT-003');
  assert.deepEqual(edgeGroup.possibleTrue, [9, 11]);
});

test('F1 E 复测 [10,10] 对 precise [9,11] 全域合格（脚本控制项）', async () => {
  const c = await load();
  const reread = parseReportTuple(c.controls.rereadF1, { id: 'RPT-CTRL' });
  const q = evaluateOrder(c, { unit: 'F1', orderId: 'precise', asOf: 13, reports: [...c.reports, reread] });
  assert.equal(q.state, QUALIFICATION.FORMAL);
  assert.ok(q.slots.every(s => s.terminal?.reportId === 'RPT-CTRL' && s.terminal.pass));
  assert.deepEqual(q.slots[0].terminal.possibleTrue, [9, 11]);
});

test('订单与工件绑定不一致被阻断', async () => {
  const c = await load();
  const q = evaluateOrder(c, { unit: 'F2', orderId: 'precise', asOf: 13, reports: c.reports });
  assert.equal(q.state, QUALIFICATION.NOT);
  assert.ok(q.blockers.some(b => b.code === 'ORDER_UNIT_MISMATCH'));
});

test('仪器注册表：S=avg，R/E=raw，脚本回放命中 rereadF1', async () => {
  const c = await load();
  const reg = new InstrumentRegistry(c);
  assert.equal(reg.get('S').mode, 'avg');
  assert.equal(reg.get('E').mode, 'raw');
  const draft = reg.get('E').acquire({ unit: 'F1', device: 'E', zone: 'edge', orientation: 'normal', at: 12 });
  assert.deepEqual(draft.values, [10, 10]);
  assert.equal(draft.source, 'controls.rereadF1');
  const f2 = reg.get('E').acquire({ unit: 'F2', device: 'E', zone: 'edge', orientation: 'reversed', at: 11 });
  assert.deepEqual(f2.values, [7, 13]);
  const sDraft = reg.get('S').acquire({ unit: 'F1', device: 'S', zone: 'edge', orientation: 'normal', at: 4 });
  assert.deepEqual(sDraft.values, [10]);
});

test('归一化拒绝坏 case', () => {
  assert.throws(() => normalizeCase(null), /对象/);
  assert.throws(() => normalizeCase({ devices: { S: { mode: 'weird' } } }), /mode/);
  assert.throws(() => normalizeCase({ orders: { o: {} } }), /unit/);
});

test('报告元组解析校验字段数与方向', () => {
  assert.throws(() => parseReportTuple(['F1', 'S']), /7 个字段/);
  assert.throws(() => parseReportTuple(['F1', 'S', 'v1', 'sideways', 'edge', 1, [1]]), /方向/);
  assert.throws(() => asClosedInterval([2, 1], 'x'), /端点颠倒/);
});
