import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { loadCase } from '../src/case-model.mjs';
import { Project, DomainError } from '../src/project.mjs';
import { runDemo } from '../src/demo.mjs';
import { postShipReview } from '../src/audit.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const casePath = join(here, '..', 'inputs', 'case.json');

async function freshProject() {
  const c = await loadCase(casePath);
  return { c, p: Project.seed(c) };
}

function expectCode(fn, code) {
  try { fn(); assert.fail(`应抛出 ${code}`); }
  catch (e) { assert.ok(e instanceof DomainError || e.code, '应抛出领域错误'); assert.equal(e.code, code); }
}

test('播种台账：4 份报告、H17 正式放行、old 出库意向', async () => {
  const { p } = await freshProject();
  const snap = p.current();
  assert.equal(snap.reports.length, 4);
  assert.equal(snap.deliveries.length, 1);
  assert.equal(snap.deliveries[0].deliveryId, 'H17');
  assert.equal(snap.deliveries[0].status, 'RELEASED');
  assert.equal(snap.intents.length, 1);
  assert.equal(snap.intents[0].orderId, 'old');
});

test('控制扫描 wareScan 原样语义：F1 precise @13 不可收取；F1 old @13 可收取', async () => {
  const { p } = await freshProject();
  const precise = p.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  assert.equal(precise.receivable, false);
  assert.equal(precise.decision, 'NOT_RECEIVABLE');
  assert.equal(precise.qualificationState, 'NOT_QUALIFIED');
  const old = p.warehouseScan({ unit: 'F1', orderId: 'old', at: 13 });
  assert.equal(old.receivable, true);
  assert.equal(old.decision, 'RECEIVABLE_FORMAL');
  assert.equal(old.delivery.deliveryId, 'H17');
});

test('完整救援弧：发起→候选状态→实办复测→未签发不可收→签发→可收', async () => {
  const { p } = await freshProject();
  const task = p.createTask({ unit: 'F1', device: 'E', zone: 'edge', orderId: 'precise', orientation: 'normal', at: 12 });
  assert.equal(task.id, 'TASK-001');
  assert.equal(task.windowId, 'WIN-01');

  const pending = p.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  assert.equal(pending.qualificationState, 'CANDIDATE_PENDING');
  assert.equal(pending.receivable, false);

  // 待复验时不能签发/出库
  expectCode(() => p.signRelease({ unit: 'F1', orderId: 'precise', at: 13 }), 'RELEASE_GATE_FAILED');
  expectCode(() => p.scanOut({ unit: 'F1', orderId: 'precise', at: 13 }), 'NO_FORMAL_RELEASE');

  const run = p.runTask('TASK-001');
  assert.equal(run.report.id, 'RPT-005');
  assert.deepEqual(run.report.values, [10, 10]);
  assert.equal(run.gate.state, 'FORMAL_QUALIFIED');

  const unsigned = p.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  assert.equal(unsigned.decision, 'QUALIFIED_BUT_NOT_SIGNED');
  assert.equal(unsigned.receivable, false);

  const sign = p.signRelease({ unit: 'F1', orderId: 'precise', at: 13, operator: '值班员' });
  assert.equal(sign.delivery.deliveryId, 'DEL-001');
  assert.deepEqual(sign.delivery.evidenceReportIds, ['RPT-005']);
  const signed = p.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  assert.equal(signed.receivable, true);
  assert.equal(signed.decision, 'RECEIVABLE_FORMAL');

  // 幂等签发
  const again = p.signRelease({ unit: 'F1', orderId: 'precise', at: 13 });
  assert.equal(again.idempotent, true);
});

test('唯一装夹窗口容量 1：第二个工件任务被拒，且同一实测不跨件绑定', async () => {
  const { p } = await freshProject();
  p.createTask({ unit: 'F1', device: 'E', zone: 'edge', orderId: 'precise', at: 12 });
  expectCode(() => p.createTask({ unit: 'F2', device: 'E', zone: 'edge', orderId: 'independent', orientation: 'reversed', at: 12 }),
    'WINDOW_CAPACITY');
  // 窗口时间外不分配该窗口
  const outside = p.createTask({ unit: 'F2', device: 'E', zone: 'edge', orderId: 'independent', at: 20 });
  assert.equal(outside.windowId, null);
});

test('候选交付路径：登记后扫描拒收、签发/出库被拒；复测后晋升为正式', async () => {
  const { p } = await freshProject();
  p.createTask({ unit: 'F1', device: 'E', zone: 'edge', orderId: 'precise', at: 12 });
  const cand = p.registerCandidate({ unit: 'F1', orderId: 'precise', taskId: 'TASK-001', at: 13, note: '依赖复测' });
  assert.equal(cand.delivery.deliveryId, 'CAND-001');
  const scan = p.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  assert.equal(scan.decision, 'CANDIDATE_PENDING_REVERIFICATION');
  assert.equal(scan.receivable, false);
  expectCode(() => p.signRelease({ unit: 'F1', orderId: 'precise', at: 13 }), 'RELEASE_GATE_FAILED');
  expectCode(() => p.scanOut({ unit: 'F1', orderId: 'precise', at: 13 }), 'CANDIDATE_NOT_RELEASED');
  // 候选必须绑定仍在 requested 的任务；重复登记/错误任务被拒
  expectCode(() => p.registerCandidate({ unit: 'F1', orderId: 'precise', taskId: 'TASK-999', at: 13 }), 'CANDIDATE_BAD_TASK');

  p.runTask('TASK-001');
  const sign = p.signRelease({ unit: 'F1', orderId: 'precise', at: 13 });
  assert.equal(sign.delivery.deliveryId, 'DEL-001');
  assert.equal(sign.delivery.promotedFromCandidate, 'CAND-001');
  const snap = p.projection(Infinity);
  const candidate = snap.deliveries.find(d => d.deliveryId === 'CAND-001');
  assert.equal(candidate.status, 'SUPERSEDED');
  const scan2 = p.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  assert.equal(scan2.receivable, true);
});

test('改送与出库：出库前可改送并保留旧证据；出库后拒绝改送/重复出库', async () => {
  const { p } = await freshProject();
  // 直接以旧订单出库（保住旧去向）
  const out = p.scanOut({ unit: 'F1', orderId: 'old', at: 13, scanner: 'gun-1' });
  assert.equal(out.shipment.id, 'SHP-001');
  assert.deepEqual(out.shipment.evidenceReportIds.sort(), ['RPT-001', 'RPT-002', 'RPT-003']);
  expectCode(() => p.reroute({ unit: 'F1', fromOrderId: 'old', toOrderId: 'precise', at: 13 }), 'ALREADY_SHIPPED');
  expectCode(() => p.scanOut({ unit: 'F1', orderId: 'old', at: 14 }), 'ALREADY_SHIPPED');

  const review = postShipReview(p);
  assert.ok(review.answer.whichShipped.includes('F1→old@13'));
  assert.ok(review.answer.whichCanReroute.includes('F2'));
  const f1 = review.shippedReviews.find(r => r.unit === 'F1');
  assert.ok(f1.missingComparisonSegments.some(g => g.segment === 'edge:S-avg-vs-R-raw-same-mark'));
  const trace = p.trace('F1');
  assert.equal(trace.shipped, true);
  assert.ok(trace.evidenceBasis.some(b => b.deliveryId === 'H17' && b.evidenceReportIds.includes('RPT-003')));
});

test('出库前改送精密：旧 H17 置 SUPERSEDED，新签发+出库成功，追溯链完整', async () => {
  const { p } = await freshProject();
  p.createTask({ unit: 'F1', device: 'E', zone: 'edge', orderId: 'precise', at: 12 });
  p.runTask('TASK-001');
  p.signRelease({ unit: 'F1', orderId: 'precise', at: 13 });
  const rr = p.reroute({ unit: 'F1', fromOrderId: 'old', toOrderId: 'precise', at: 13, reason: '改送' });
  assert.deepEqual(rr.supersededDeliveries, ['H17']);
  const out = p.scanOut({ unit: 'F1', orderId: 'precise', at: 13 });
  assert.equal(out.shipment.orderId, 'precise');
  const trace = p.trace('F1');
  const h17 = trace.evidenceBasis.find(b => b.deliveryId === 'H17');
  assert.equal(h17.status, 'SUPERSEDED');
  const del = trace.evidenceBasis.find(b => b.deliveryId === 'DEL-001');
  assert.equal(del.status, 'SHIPPED');
  assert.deepEqual(del.evidenceReportIds, ['RPT-005']);
  // 看板：F1 已出不可换，F2 在厂可换
  const board = p.board();
  const f1 = board.units.find(u => u.unit === 'F1');
  const f2 = board.units.find(u => u.unit === 'F2');
  assert.equal(f1.disposition, 'SHIPPED');
  assert.equal(f1.reroutable, false);
  assert.equal(f2.reroutable, true);
  const f2ind = f2.orderQualifications.find(q => q.orderId === 'independent');
  assert.equal(f2ind.state, 'FORMAL_QUALIFIED');
});

test('as-of 查询：t=12 之前看不到复测报告与签发', async () => {
  const { p } = await freshProject();
  p.createTask({ unit: 'F1', device: 'E', zone: 'edge', orderId: 'precise', at: 12 });
  p.runTask('TASK-001'); // 报告时间 12
  p.signRelease({ unit: 'F1', orderId: 'precise', at: 13 });
  const at11 = p.warehouseScan({ unit: 'F1', orderId: 'precise', at: 11 });
  assert.equal(at11.qualificationState, 'NOT_QUALIFIED');
  assert.equal(at11.delivery, null);
  const at12 = p.warehouseScan({ unit: 'F1', orderId: 'precise', at: 12 });
  assert.equal(at12.qualificationState, 'FORMAL_QUALIFIED'); // 报告在 t=12
  assert.equal(at12.decision, 'QUALIFIED_BUT_NOT_SIGNED'); // 签发事件在 13
  const at13 = p.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
  assert.equal(at13.receivable, true);
});

test('台账持久化往返：事件与状态可从 JSON 恢复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'optics-ledger-'));
  const statePath = join(dir, 'ledger.json');
  try {
    const c = await loadCase(casePath);
    const p1 = Project.seed(c, statePath);
    p1.createTask({ unit: 'F1', device: 'E', zone: 'edge', orderId: 'precise', at: 12 });
    p1.runTask('TASK-001');
    p1.signRelease({ unit: 'F1', orderId: 'precise', at: 13 });
    await p1.save();
    const raw = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(raw.format, 'optics-ledger/1');
    assert.ok(raw.events.length >= 8);

    const p2 = await Project.open(statePath, { casePath });
    const scan = p2.warehouseScan({ unit: 'F1', orderId: 'precise', at: 13 });
    assert.equal(scan.receivable, true);
    assert.equal(p2.current().reports.some(r => r.id === 'RPT-005'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('为新工件发起测量并显式录入读数：工作流可处理 case 外单位', async () => {
  const { p } = await freshProject();
  const t = p.createTask({ unit: 'F3', device: 'R', zone: 'mid', at: 10 });
  assert.equal(t.windowId, null);
  const run = p.runTask(t.id, { values: [10.2, 9.8] });
  assert.equal(run.report.unit, 'F3');
  assert.deepEqual(run.report.values, [10.2, 9.8]);
  const trace = p.trace('F3');
  assert.equal(trace.reports.length, 1);
});

test('canonical demo 全部检查通过且结论自洽', async () => {
  const result = await runDemo({ casePath });
  assert.equal(result.ok, true, result.checks.filter(c => !c.pass).map(c => c.name).join('; '));
  assert.equal(result.counts.fail, 0);
  // 关键结论快照
  assert.equal(result.analysis.f2Independent.state, 'FORMAL_QUALIFIED');
  assert.equal(result.analysis.f1PreciseSeed.state, 'NOT_QUALIFIED');
  assert.equal(result.branches.pristineScanPrecise13.receivable, false);
  assert.equal(result.branches.rescue.signedScan.receivable, true);
  assert.equal(result.branches.candidate.scan.receivable, false);
  assert.equal(result.branches.candidate.resolvedScan.receivable, true);
  assert.equal(result.branches.keepOld.review.answer.whichCanReroute.includes('F2'), true);
});
