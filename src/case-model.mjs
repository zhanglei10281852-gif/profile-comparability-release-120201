// 离线资料 case.json 的领域模型：加载、校验、报告元组解析、
// 槽位几何、装夹方向映射、物理时间窗口与尺规更正的适用判定。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { asClosedInterval } from './intervals.mjs';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_CASE_PATH = join(REPO_ROOT, 'inputs', 'case.json');

/** 物理时间窗口半开：[start, end)。 */
export function inHalfOpenWindow(t, [start, end]) {
  return typeof t === 'number' && t >= start && t < end;
}

/** 闭区间时间点（规格/认证界等数值区间不用于时间窗）。 */
export function inClosedInterval(t, [lo, hi]) {
  return typeof t === 'number' && t >= lo && t <= hi;
}

const REPORT_TUPLE_FIELDS = [
  'unit', 'device', 'mark', 'orientation', 'zone', 'time', 'values',
];

/**
 * 解析一条报告元组：[unit, device, mark, orientation, zone, time, values]
 * @param {unknown[]} tuple
 * @param {object} ctx
 * @returns {import('./types').Report}
 */
export function parseReportTuple(tuple, ctx = {}) {
  if (!Array.isArray(tuple) || tuple.length !== 7) {
    throw new Error(`报告元组应为 7 个字段：${JSON.stringify(tuple)}`);
  }
  const [unit, device, mark, orientation, zone, time, values] = tuple;
  if (typeof unit !== 'string' || typeof device !== 'string' ||
      typeof mark !== 'string' || typeof orientation !== 'string' ||
      typeof zone !== 'string') {
    throw new Error(`报告元组前 5 个字段应为字符串：${JSON.stringify(tuple)}`);
  }
  if (typeof time !== 'number' || Number.isNaN(time)) {
    throw new Error(`报告时间应为数字：${JSON.stringify(tuple)}`);
  }
  if (!Array.isArray(values) || values.length === 0 ||
      values.some(v => typeof v !== 'number' || Number.isNaN(v))) {
    throw new Error(`报告读数应为非空数字数组：${JSON.stringify(tuple)}`);
  }
  if (orientation !== 'normal' && orientation !== 'reversed') {
    throw new Error(`装夹方向只支持 normal/reversed，收到 ${orientation}`);
  }
  const index = ctx.index ?? 0;
  const source = ctx.source ?? 'case.reports';
  return {
    id: ctx.id ?? `RPT-${String(index + 1).padStart(3, '0')}`,
    sourceRef: ctx.sourceRef ?? `${source}[${index}]`,
    unit, device, mark, orientation, zone, time,
    values: [...values],
    source,
  };
}

/** 解析历史事件元组。 */
export function parseHistoryTuple(tuple, index) {
  if (!Array.isArray(tuple) || tuple.length < 2) {
    throw new Error(`历史事件元组格式错误：${JSON.stringify(tuple)}`);
  }
  const [type, ...rest] = tuple;
  return { id: `HIS-${String(index + 1).padStart(3, '0')}`, type, args: rest, raw: tuple };
}

/**
 * 加载并校验 case.json，归一化为领域模型。
 * @param {string} [path]
 * @returns {Promise<import('./types').CaseData>}
 */
export async function loadCase(path = DEFAULT_CASE_PATH) {
  const text = await readFile(path, 'utf8');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`case.json 不是合法 JSON：${error.message}`, { cause: error });
  }
  return normalizeCase(raw, path);
}

/**
 * 把原始 JSON 对象归一化；纯函数，便于测试直接构造。
 * @param {any} raw
 * @param {string} [sourcePath]
 * @returns {import('./types').CaseData}
 */
export function normalizeCase(raw, sourcePath = '<case>') {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${sourcePath}：case 应为对象`);
  }
  const errors = [];
  const require = (cond, msg) => { if (!cond) errors.push(msg); };

  for (const [key, dev] of Object.entries(raw.devices ?? {})) {
    require(dev && typeof dev.mode === 'string', `devices.${key}.mode 缺失`);
    require(dev.mode === 'avg' || dev.mode === 'raw', `devices.${key}.mode 只支持 avg/raw`);
    require(typeof dev.mark === 'string', `devices.${key}.mark 缺失`);
    if (dev.newMarkIndependentBound) {
      asClosedInterval(dev.newMarkIndependentBound, `devices.${key}.newMarkIndependentBound`);
    }
  }
  for (const [key, mark] of Object.entries(raw.marks ?? {})) {
    asClosedInterval(mark?.span, `marks.${key}.span`);
    asClosedInterval(mark?.commonError, `marks.${key}.commonError`);
  }
  for (const [zoneName, zone] of Object.entries(raw.block ?? {})) {
    require(Array.isArray(zone?.slots) && zone.slots.length === 2,
      `block.${zoneName}.slots 应为两个槽号`);
    asClosedInterval(zone?.certified, `block.${zoneName}.certified`);
    require(typeof zone?.shared === 'boolean', `block.${zoneName}.shared 应为布尔`);
  }
  for (const [id, order] of Object.entries(raw.orders ?? {})) {
    require(typeof order?.unit === 'string', `orders.${id}.unit 缺失`);
    require(typeof order?.deadline === 'number', `orders.${id}.deadline 缺失`);
    if (order.groupAvg) asClosedInterval(order.groupAvg, `orders.${id}.groupAvg`);
    if (order.each) {
      asClosedInterval(order.each, `orders.${id}.each`);
      require(Array.isArray(order.slots), `orders.${id}.slots 缺失`);
    }
  }
  if (!Array.isArray(raw.reports)) errors.push('reports 应为数组');
  if (!Array.isArray(raw.history)) errors.push('history 应为数组');
  if (!Array.isArray(raw.windows)) errors.push('windows 应为数组');
  if (errors.length) throw new Error('case 校验失败：\n- ' + errors.join('\n- '));

  /** @type {import('./types').Report[]} */
  const reports = (raw.reports ?? []).map((tuple, i) =>
    parseReportTuple(tuple, { index: i, source: 'case.reports' }));
  const history = (raw.history ?? []).map((tuple, i) => parseHistoryTuple(tuple, i));

  // controls.lateCorrection 归一化为一条尺规更正记录（按 mark + zone + 物理时间窗适用）。
  const corrections = [];
  const late = raw.controls?.lateCorrection;
  if (late) {
    asClosedInterval(late.effective, 'controls.lateCorrection.effective');
    corrections.push({
      id: 'CORR-LATE-V1-EDGE',
      mark: late.mark,
      zone: late.zone,
      effective: [late.effective[0], late.effective[1]], // 半开窗口
      kind: 'late-correction',
      source: 'controls.lateCorrection',
    });
  }

  const windows = (raw.windows ?? []).map((w, i) => ({
    id: w.id ?? `WIN-${String(i + 1).padStart(2, '0')}`,
    device: w.device,
    span: [w.span[0], w.span[1]], // 半开物理时间窗
    fits: [...(w.fits ?? [])],
    capacity: w.capacity ?? 1,
    source: 'windows',
  }));

  return {
    raw,
    sourcePath,
    devices: raw.devices,
    marks: raw.marks,
    block: raw.block,
    orders: raw.orders,
    reports,
    history,
    windows,
    corrections,
    controls: raw.controls ?? {},
  };
}

/** 按 id / sourceRef / 序号找报告。 */
export function findReport(caseData, key) {
  if (key == null) return null;
  const byId = caseData.reports.find(r => r.id === key);
  if (byId) return byId;
  const byRef = caseData.reports.find(r => r.sourceRef === key);
  if (byRef) return byRef;
  const n = Number(key);
  if (Number.isInteger(n) && n >= 1 && n <= caseData.reports.length) {
    return caseData.reports[n - 1];
  }
  return null;
}

/** 区域定义。 */
export function zoneOf(caseData, zoneName) {
  const zone = caseData.block[zoneName];
  if (!zone) throw new Error(`标块没有区域 ${zoneName}；可选：${Object.keys(caseData.block).join(', ')}`);
  return { name: zoneName, ...zone };
}

/**
 * 报告实际覆盖的槽位（按装夹方向映射回标块canonical槽号）。
 * avg 模式只有一个平滑组值，覆盖整个两槽组但不区分单槽；
 * raw 模式每个读数对应一个槽，reversed 时按扫描顺序反转槽号。
 *
 * @returns {{
 *   zone: ReturnType<zoneOf>,
 *   mode: 'avg'|'raw',
 *   groupValue: number|null,
 *   slots: Array<{ slot: number, rawIndex: number, value: number }>
 * }}
 */
export function coverageOf(caseData, report) {
  const zone = zoneOf(caseData, report.zone);
  const device = caseData.devices[report.device];
  const mode = device?.mode ?? (report.values.length === zone.slots.length ? 'raw' : 'avg');

  if (mode === 'avg') {
    if (report.values.length !== 1) {
      throw new Error(`avg 设备 ${report.device} 的 ${report.id} 应只报一个组均值，实际 ${report.values.length} 个`);
    }
    return {
      zone, mode,
      groupValue: report.values[0],
      slots: zone.slots.map((slot, i) => ({ slot, rawIndex: i, value: report.values[0] })),
    };
  }

  if (report.values.length !== zone.slots.length) {
    throw new Error(
      `raw 报告 ${report.id} 在区域 ${report.zone} 应有 ${zone.slots.length} 个单槽读数，实际 ${report.values.length}`);
  }
  const slots = zone.slots.map((canonicalSlot, j) => {
    // normal：扫描序 j ↔ zone.slots[j]；reversed：反装使扫描序与槽号反向。
    const rawIndex = report.orientation === 'reversed' ? zone.slots.length - 1 - j : j;
    return { slot: canonicalSlot, rawIndex, value: report.values[rawIndex] };
  });
  return { zone, mode, groupValue: null, slots };
}

/** raw 报告映射后的 canonical 槽值表：Map<slot, value>。 */
export function mappedSlotValues(caseData, report) {
  const cov = coverageOf(caseData, report);
  const map = new Map();
  for (const s of cov.slots) map.set(s.slot, s.value);
  return map;
}

/** 组均值（raw 可由单槽换算；avg 直接是报告值）。 */
export function groupMean(caseData, report) {
  const cov = coverageOf(caseData, report);
  if (cov.mode === 'avg') return cov.groupValue;
  const vals = cov.slots.map(s => s.value);
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

/**
 * 报告在其采集时刻实际适用的尺规更正上下文。
 * 更正按 mark + zone + 物理时间窗（半开）匹配。
 */
export function calibrationContext(caseData, report) {
  const markDef = caseData.marks[report.mark];
  if (!markDef) throw new Error(`报告 ${report.id} 引用了未知尺规版本 ${report.mark}`);
  const correction = caseData.corrections.find(c =>
    c.mark === report.mark &&
    c.zone === report.zone &&
    inHalfOpenWindow(report.time, c.effective));
  return {
    mark: report.mark,
    markSpan: [...markDef.span],
    commonError: [...markDef.commonError],
    correction: correction ? { id: correction.id, effective: [...correction.effective], source: correction.source } : null,
    basisId: correction ? `${report.mark}#${correction.id}` : report.mark,
  };
}

/** 判断某时刻某 mark/zone 是否落在某条更正的适用窗内（供命令与测试直接使用）。 */
export function correctionApplies(correction, time, zoneName = correction.zone) {
  return correction.zone === zoneName && inHalfOpenWindow(time, correction.effective);
}
