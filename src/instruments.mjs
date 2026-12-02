// 两种仪器接入：
//   S —— avg 模式：两槽一组，只上报一个经过平滑的组值（本资料中即组均值）；
//   R / E —— raw 模式：每个槽独立上报。
// 离线环境没有真实硬件：适配器从 case 的已录报告与 controls 脚本回放合成采集，
// 未命中脚本时用确定性合成试件生成读数（同一请求永远得到同一结果）。
import { parseReportTuple, coverageOf } from './case-model.mjs';
import { hashString, mulberry32 } from './intervals.mjs';

export class InstrumentError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'InstrumentError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * 仪器适配器基类。
 * @typedef {object} AcquisitionRequest
 * @property {string} unit
 * @property {string} device
 * @property {string} zone
 * @property {'normal'|'reversed'} orientation
 * @property {number} [at]
 * @property {string} [mark]
 * @property {number[]} [values]  值班员/模拟器显式给出的读数
 */
export class InstrumentAdapter {
  /**
   * @param {import('./case-model').CaseData} caseData
   * @param {string} deviceId
   */
  constructor(caseData, deviceId) {
    this.caseData = caseData;
    this.deviceId = deviceId;
    this.config = caseData.devices[deviceId];
    if (!this.config) throw new InstrumentError('UNKNOWN_DEVICE', `未知仪器 ${deviceId}`);
  }

  get mode() { return this.config.mode; }

  /** 脚本化采集表：case.reports + controls.rereadF1 中与请求同键的记录。 */
  scriptedRecords() {
    const records = [...this.caseData.reports];
    if (this.caseData.controls?.rereadF1) {
      records.push(parseReportTuple(this.caseData.controls.rereadF1,
        { index: 0, id: 'RPT-CTRL-REREAD-F1', source: 'controls.rereadF1' }));
    }
    return records;
  }

  /**
   * 执行一次合成采集，返回尚未分配持久 id 的报告草稿。
   * @param {AcquisitionRequest} req
   */
  acquire(req) {
    const { unit, zone, orientation = 'normal' } = req;
    const zoneDef = this.caseData.block[zone];
    if (!zoneDef) throw new InstrumentError('UNKNOWN_ZONE', `标块没有区域 ${zone}`);
    if (orientation !== 'normal' && orientation !== 'reversed') {
      throw new InstrumentError('BAD_ORIENTATION', `方向只能是 normal/reversed：${orientation}`);
    }
    const mark = req.mark ?? this.config.mark;
    if (!this.caseData.marks[mark]) throw new InstrumentError('UNKNOWN_MARK', `未知尺规版本 ${mark}`);

    // 1) 显式读数优先（值班员在仿真台录入/驱动）。
    if (Array.isArray(req.values) && req.values.length) {
      return this.draft({ req, mark, values: req.values, time: req.at ?? this.scriptedTimeHint(req), source: 'manual-synthetic' });
    }

    // 2) 回放离线脚本（严格匹配 unit/device/mark/orientation/zone）。
    const hit = this.scriptedRecords().find(r =>
      r.unit === unit && r.device === this.deviceId && r.mark === mark &&
      r.orientation === orientation && r.zone === zone);
    if (hit) {
      return this.draft({
        req, mark, values: [...hit.values],
        time: req.at ?? hit.time,
        source: hit.source === 'controls.rereadF1' ? 'controls.rereadF1' : hit.sourceRef,
        scriptedFrom: hit.id,
      });
    }

    // 3) 确定性合成试件：在区域认证界内生成槽值。
    const values = this.synthesize(zoneDef, unit, zone, orientation);
    return this.draft({ req, mark, values, time: req.at ?? 13, source: 'deterministic-synthetic' });
  }

  /** 脚本命中时默认时间提示（reread 控制元组自带时间）。 */
  scriptedTimeHint(req) {
    const hit = this.scriptedRecords().find(r =>
      r.unit === req.unit && r.device === this.deviceId &&
      r.orientation === (req.orientation ?? 'normal') && r.zone === req.zone);
    return hit ? hit.time : 13;
  }

  /**
   * @param {{req: AcquisitionRequest, mark: string, values: number[], time: number, source: string, scriptedFrom?: string}} p
   */
  draft({ req, mark, values, time, source, scriptedFrom }) {
    const expected = this.mode === 'avg' ? 1 : this.caseData.block[req.zone].slots.length;
    if (values.length !== expected) {
      throw new InstrumentError('BAD_VALUE_COUNT',
        `${this.deviceId} 为 ${this.mode} 模式，区域 ${req.zone} 应上报 ${expected} 个值，收到 ${values.length}`);
    }
    return {
      unit: req.unit, device: this.deviceId, mark,
      orientation: req.orientation ?? 'normal', zone: req.zone,
      time: typeof time === 'number' ? time : 13,
      values: values.map(v => Math.round(v * 1000) / 1000),
      source, ...(scriptedFrom ? { scriptedFrom } : {}),
    };
  }

  /**
   * 确定性合成：raw 直接给每槽一个认证界内整数高度；
   * avg 对两槽取平滑均值（保留一位小数），模拟旧探头的平滑输出。
   */
  synthesize(zoneDef, unit, zone, orientation) {
    const [lo, hi] = zoneDef.certified;
    const rng = mulberry32(hashString(`${unit}|${zone}|${this.deviceId}|${orientation}`));
    const slotCount = zoneDef.slots.length;
    const raw = zoneDef.slots.map(() => Math.round(lo + rng() * (hi - lo)));
    if (orientation === 'reversed') raw.reverse();
    if (this.mode === 'raw') return raw;
    const smoothed = raw.reduce((a, b) => a + b, 0) / raw.length;
    return [Math.round(smoothed * 10) / 10];
  }
}

/** 仪器注册表：按设备 id 取适配器。 */
export class InstrumentRegistry {
  constructor(caseData) {
    this.caseData = caseData;
    this._cache = new Map();
  }

  get(deviceId) {
    if (!this.caseData.devices[deviceId]) {
      throw new InstrumentError('UNKNOWN_DEVICE',
        `未接入仪器 ${deviceId}；已接入：${Object.keys(this.caseData.devices).join(', ')}`);
    }
    if (!this._cache.has(deviceId)) this._cache.set(deviceId, new InstrumentAdapter(this.caseData, deviceId));
    return this._cache.get(deviceId);
  }

  list() {
    return Object.entries(this.caseData.devices).map(([id, cfg]) => ({
      id, mode: cfg.mode, mark: cfg.mark,
      independentBound: cfg.newMarkIndependentBound ?? null,
      kind: cfg.mode === 'avg' ? '旧平滑测头（两槽一组）' : '新单槽 raw 测头',
    }));
  }
}

/** 便捷：对草稿做一次覆盖校验（方向映射后槽数正确）。 */
export function validateDraftCoverage(caseData, draft) {
  const report = { id: 'DRAFT', ...draft };
  return coverageOf(caseData, report);
}
