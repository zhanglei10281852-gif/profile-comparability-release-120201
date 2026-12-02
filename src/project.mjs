// 项目台账：事件溯源 + JSON 持久化。
// 值班员在项目里发起测量、实办复测、签发；仓库扫描按当前资格查询；
// 成品扫码出库后按实物处理，台账保留完整证据链以支持定位与换去向分析。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { normalizeCase } from './case-model.mjs';
import { evaluateOrder } from './qualification.mjs';
import { InstrumentRegistry } from './instruments.mjs';
import { inHalfOpenWindow } from './case-model.mjs';

export class DomainError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const STATE_FORMAT = 'optics-ledger/1';

/**
 * 项目台账。事件为唯一事实源；实体由事件折叠得到，支持 as-of 时间查询。
 */
export class Project {
  /**
   * @param {import('./case-model').CaseData} caseData
   * @param {object} [opts]
   * @param {Array} [opts.events]
   * @param {string|null} [opts.statePath]
   */
  constructor(caseData, { events = [], statePath = null } = {}) {
    this.caseData = caseData;
    this.events = events;
    this.statePath = statePath;
    this.instruments = new InstrumentRegistry(caseData);
  }

  // ---------- 持久化 ----------

  /** 从状态文件打开；不存在则用 case 初始化并写入。 */
  static async open(statePath, { casePath, caseData } = {}) {
    let data = caseData;
    let events = [];
    try {
      const text = await readFile(statePath, 'utf8');
      const state = JSON.parse(text);
      if (state.format !== STATE_FORMAT) {
        throw new DomainError('BAD_STATE', `状态文件格式不识别：${state.format}`);
      }
      data = normalizeCase(state.caseRaw, state.caseSource ?? statePath);
      events = state.events ?? [];
      const project = new Project(data, { events, statePath });
      return project;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        if (!data) {
          const { loadCase, DEFAULT_CASE_PATH } = await import('./case-model.mjs');
          data = await loadCase(casePath ?? DEFAULT_CASE_PATH);
        }
        const project = Project.seed(data, statePath);
        await project.save();
        return project;
      }
      throw error;
    }
  }

  /** 用 case.json 的既有记录播种一个新台账。 */
  static seed(caseData, statePath = null) {
    const project = new Project(caseData, { events: [], statePath });
    let seq = 0;
    const add = (type, payload, at) => project.events.push({ seq: ++seq, type, at, payload });

    // 已录报告（交付记录，不是仓库收件）。
    for (const report of caseData.reports) {
      add('report.ingested', { report }, report.time);
    }

    // 历史：旧订单 H17 已放行（t=7 accept），t=13 出库意向。
    for (const h of caseData.history) {
      if (h.type === 'accept') {
        const [orderId, ref, at] = h.args;
        const unit = caseData.orders[orderId]?.unit ?? null;
        const evidenceReportIds = caseData.reports
          .filter(r => r.unit === unit && r.mark === 'v1')
          .map(r => r.id);
        add('release.seeded', {
          deliveryId: ref,
          unit, orderId,
          kind: 'formal',
          status: 'RELEASED',
          at,
          operator: 'line-history',
          sourceRef: h.id,
          note: `历史放行记录 ${ref}：按旧测头 S/R 的 v1 记录验收宽口径订单 ${orderId}`,
          evidenceReportIds,
        }, at);
      } else if (h.type === 'shipIntent') {
        const [orderId, at] = h.args;
        const unit = caseData.orders[orderId]?.unit ?? null;
        add('ship.intent', { unit, orderId, at, sourceRef: h.id }, at);
      } else {
        add('history.unknown', { tuple: h.raw }, h.args.at ?? 0);
      }
    }
    return project;
  }

  async save() {
    if (!this.statePath) return;
    await mkdir(dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.tmp-${process.pid}-${Date.now()}`;
    const payload = {
      format: STATE_FORMAT,
      savedAt: new Date().toISOString(),
      caseSource: this.caseData.sourcePath,
      caseRaw: this.caseData.raw,
      events: this.events,
    };
    await writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
    await rename(tmp, this.statePath);
  }

  /** 追加事件并可选落盘。 */
  append(type, payload, at) {
    const event = { seq: this.events.length + 1, type, at: typeof at === 'number' ? at : 0, payload };
    this.events.push(event);
    return event;
  }

  async commit(type, payload, at) {
    const event = this.append(type, payload, at);
    await this.save();
    return event;
  }

  // ---------- 投影 ----------

  /**
   * 折叠事件得到截至 asOf 的实体视图。
   * 事件按逻辑时间 at 过滤；状态迁移按事件顺序折叠。
   */
  projection(asOf = Number.POSITIVE_INFINITY) {
    const visible = this.events.filter(e => e.at <= asOf);
    const reports = [];
    const tasks = new Map();
    const deliveries = new Map();
    const shipments = [];
    const intents = [];
    const timeline = [];

    for (const e of visible) {
      timeline.push({ seq: e.seq, at: e.at, type: e.type, summary: summarizeEvent(e), payload: e.payload });
      switch (e.type) {
        case 'report.ingested':
        case 'report.recorded':
          reports.push(e.payload.report);
          break;
        case 'task.created':
          tasks.set(e.payload.task.id, { ...e.payload.task, status: 'requested' });
          break;
        case 'task.completed': {
          const t = tasks.get(e.payload.taskId);
          if (t) { t.status = 'done'; t.reportId = e.payload.reportId; t.completedAt = e.at; }
          break;
        }
        case 'release.seeded':
          // 播种事件的 payload 本身就是交付记录。
          deliveries.set(e.payload.deliveryId, { ...e.payload });
          break;
        case 'release.signed':
          deliveries.set(e.payload.delivery.deliveryId, { ...e.payload.delivery });
          break;
        case 'delivery.candidate':
          deliveries.set(e.payload.delivery.deliveryId,
            { ...e.payload.delivery, kind: 'candidate', status: 'PENDING_REVERIFICATION' });
          break;
        case 'delivery.promoted': {
          const c = deliveries.get(e.payload.candidateDeliveryId);
          if (c) { c.status = 'SUPERSEDED'; c.supersededBy = e.payload.formalDeliveryId; c.promotedAt = e.at; }
          break;
        }
        case 'route.rerouted': {
          const { unit, fromOrderId, deliveryIds } = e.payload;
          for (const d of deliveries.values()) {
            if (d.unit === unit && d.orderId === fromOrderId &&
                (!deliveryIds || deliveryIds.includes(d.deliveryId)) &&
                d.status !== 'SHIPPED') {
              d.status = 'SUPERSEDED';
              d.supersededBy = e.payload.toOrderId;
              d.supersededAt = e.at;
            }
          }
          break;
        }
        case 'shipment.scanned-out':
          shipments.push(e.payload.shipment);
          {
            const d = deliveries.get(e.payload.shipment.deliveryId);
            if (d) { d.status = 'SHIPPED'; d.shipmentId = e.payload.shipment.id; }
          }
          break;
        case 'ship.intent':
          intents.push(e.payload);
          break;
        default:
          break;
      }
    }
    return {
      asOf, reports,
      tasks: [...tasks.values()],
      deliveries: [...deliveries.values()],
      shipments, intents, timeline,
    };
  }

  /** 全量当前视图（动作校验用）。 */
  current() { return this.projection(Number.POSITIVE_INFINITY); }

  nextId(prefix, existing) {
    let max = 0;
    const marker = `${prefix}-`;
    for (const id of existing) {
      if (typeof id !== 'string' || !id.startsWith(marker)) continue;
      const m = /(\d+)$/.exec(id.slice(marker.length));
      if (m) max = Math.max(max, Number(m[1]));
    }
    return `${marker}${String(max + 1).padStart(3, '0')}`;
  }

  // ---------- 测量工作流 ----------

  /**
   * 值班员为工件发起测量（含装夹方向与装夹窗口校验）。
   * 窗口 capacity 约束的是“本项目新额外开的装夹窗口分配”：
   * 每条 workflow 任务占用窗口一个分配名额；case.reports 是已录交付记录，
   * 不占用本次额外窗口名额，但会在窗口审计中作为同时段 E 记录提示。
   */
  createTask({ unit, device, zone, orderId = null, orientation = 'normal', at, operator = 'duty-officer', note = '' }) {
    if (typeof unit !== 'string' || !unit) throw new DomainError('BAD_REQUEST', 'unit 必填');
    if (typeof at !== 'number' || Number.isNaN(at)) throw new DomainError('BAD_REQUEST', 'at 逻辑时间必填（整数）');
    if (!this.caseData.devices[device]) {
      throw new DomainError('UNKNOWN_DEVICE', `未接入仪器 ${device}`);
    }
    if (!this.caseData.block[zone]) {
      throw new DomainError('UNKNOWN_ZONE', `标块区域 ${zone} 不存在`);
    }
    if (orientation !== 'normal' && orientation !== 'reversed') {
      throw new DomainError('BAD_ORIENTATION', 'orientation 仅支持 normal/reversed');
    }
    if (orderId && !this.caseData.orders[orderId]) {
      throw new DomainError('UNKNOWN_ORDER', `订单 ${orderId} 不存在`);
    }

    const cur = this.current();
    const matchingWindows = this.caseData.windows.filter(w =>
      w.device === device && inHalfOpenWindow(at, w.span) && w.fits.includes(unit));

    let windowAssignment = null;
    for (const w of matchingWindows) {
      const assigned = cur.tasks.filter(t => t.windowId === w.id && t.status !== 'cancelled').length;
      if (assigned >= w.capacity) {
        throw new DomainError('WINDOW_CAPACITY',
          `装夹窗口 ${w.id}（${w.device} [${w.span.join(',')})）容量 ${w.capacity} 已被本项目任务占满；` +
          `该窗口 fits [${w.fits.join(',')}]，同一额外装夹窗口不能同时分配给两件工件`,
          { windowId: w.id, capacity: w.capacity, assigned });
      }
      if (!windowAssignment) {
        windowAssignment = { id: w.id, span: [...w.span], capacity: w.capacity, assigned: assigned + 1 };
      }
    }

    // 同窗口时段已有历史 E 报告时给提示（不阻断：那是产线已录记录）。
    const winSpan = windowAssignment?.span ?? null;
    const historicalInWindow = winSpan
      ? this.caseData.reports.filter(r =>
          r.device === device && inHalfOpenWindow(r.time, winSpan) &&
          inHalfOpenWindow(at, winSpan))
      : [];

    const id = this.nextId('TASK', cur.tasks.map(t => t.id));
    const task = {
      id, unit, device, zone, orderId, orientation, at, operator, note,
      status: 'requested',
      windowId: windowAssignment?.id ?? null,
      window: windowAssignment,
      advisory: historicalInWindow.length
        ? [`同窗口时段已有 ${historicalInWindow.map(r => `${r.id}(${r.unit}@${r.time})`).join(', ')} 的已录 E 报告；证据仍严格绑定各自工件，不得跨件借用`]
        : [],
      createdAtSeq: this.events.length + 1,
    };
    this.append('task.created', { task }, at);
    return task;
  }

  /** 实办复测：驱动仪器适配器取得合成采集并落为报告。 */
  runTask(taskId, { values = null, at = null, operator = 'duty-officer' } = {}) {
    const cur = this.current();
    const task = cur.tasks.find(t => t.id === taskId);
    if (!task) throw new DomainError('TASK_NOT_FOUND', `测量任务 ${taskId} 不存在`);
    if (task.status === 'done') {
      throw new DomainError('TASK_ALREADY_DONE', `任务 ${taskId} 已完成，报告 ${task.reportId}`);
    }
    const adapter = this.instruments.get(task.device);
    const draft = adapter.acquire({
      unit: task.unit, device: task.device, zone: task.zone,
      orientation: task.orientation, at: at ?? task.at,
      values: values ?? undefined,
    });
    const reportId = this.nextId('RPT', [...cur.reports.map(r => r.id), ...this.caseData.reports.map(r => r.id)]);
    const report = {
      id: reportId,
      sourceRef: `workflow:${task.id}`,
      source: 'workflow',
      taskId: task.id,
      operator,
      ...draft,
    };
    this.append('report.recorded', { report }, report.time);
    this.append('task.completed', { taskId: task.id, reportId, at: report.time }, report.time);

    let gate = null;
    if (task.orderId) {
      const snap = this.projection(report.time);
      gate = evaluateOrder(this.caseData, {
        unit: task.unit, orderId: task.orderId, asOf: report.time,
        reports: snap.reports, tasks: snap.tasks,
      });
    }
    return { task: { ...task, status: 'done', reportId }, report, gate };
  }

  /** 取消任务（保留事件）。 */
  cancelTask(taskId, { at = 0, reason = '' } = {}) {
    const cur = this.current();
    const task = cur.tasks.find(t => t.id === taskId);
    if (!task) throw new DomainError('TASK_NOT_FOUND', `测量任务 ${taskId} 不存在`);
    this.append('task.cancelled', { taskId, reason }, at);
    return taskId;
  }

  // ---------- 签发 / 候选 ----------

  /** 当前资格（as-of）。 */
  qualify(unit, orderId, asOf = Number.POSITIVE_INFINITY) {
    const snap = this.projection(asOf);
    return evaluateOrder(this.caseData, {
      unit, orderId, asOf, reports: snap.reports, tasks: snap.tasks,
    });
  }

  /** 正式签发：资格必须 FORMAL，否则拒绝（待复验不得签正式放行）。 */
  signRelease({ unit, orderId, at, operator = 'duty-officer', allowLate = false }) {
    if (typeof at !== 'number') throw new DomainError('BAD_REQUEST', 'at 必填');
    const order = this.caseData.orders[orderId];
    if (!order) throw new DomainError('UNKNOWN_ORDER', `订单 ${orderId} 不存在`);
    const q = this.qualify(unit, orderId, at);
    if (!q.formal) {
      throw new DomainError('RELEASE_GATE_FAILED',
        `工件 ${unit} 对订单 ${orderId} 尚未达到正式合格（${q.state}），不能签发正式放行`,
        { qualification: q });
    }
    if (at > order.deadline && !allowLate) {
      throw new DomainError('DEADLINE_PASSED',
        `签发时间 ${at} 晚于订单 ${orderId} 截止 ${order.deadline}；如确需逾期签发请显式 allowLate`);
    }
    const cur = this.projection(at);
    const shipped = cur.shipments.find(s => s.unit === unit);
    if (shipped) {
      throw new DomainError('ALREADY_SHIPPED',
        `工件 ${unit} 已于 ${shipped.at} 扫码出库（${shipped.shipmentId}，去向 ${shipped.orderId}），按实物处理，不能再签发新去向`,
        { shipment: shipped });
    }
    const existing = cur.deliveries.find(d =>
      d.unit === unit && d.orderId === orderId && d.kind === 'formal' &&
      d.status === 'RELEASED');
    if (existing) return { delivery: existing, qualification: q, idempotent: true };

    // 若此前登记过依赖复测的候选交付，正式签发后将其晋升/废止为 SUPERSEDED（留痕）。
    const pendingCandidate = cur.deliveries.find(d =>
      d.unit === unit && d.orderId === orderId && d.kind === 'candidate' &&
      d.status === 'PENDING_REVERIFICATION');

    const deliveryId = this.nextId('DEL', cur.deliveries.map(d => d.deliveryId ?? d.id));
    // 放行证据基础 = 实际支撑通过闸门的报告（逐槽终验报告 + 合格组均值报告），
    // 而不是所有被考虑过的报告；被平滑的旧记录只留在资格核验明细里。
    const gateEvidenceIds = new Set();
    for (const s of q.slots ?? []) if (s.terminal?.pass && s.terminal.reportId) gateEvidenceIds.add(s.terminal.reportId);
    for (const g of q.groups ?? []) if (g.pass && g.reportId) gateEvidenceIds.add(g.reportId);
    const evidenceReportIds = gateEvidenceIds.size ? [...gateEvidenceIds] : q.consideredReportIds;
    const delivery = {
      deliveryId, id: deliveryId,
      unit, orderId, kind: 'formal', status: 'RELEASED',
      at, operator,
      promotedFromCandidate: pendingCandidate?.deliveryId ?? null,
      evidenceReportIds,
      consideredReportIds: q.consideredReportIds,
      gate: {
        state: q.state,
        slots: q.slots.map(s => ({ slot: s.slot, status: s.status, terminalReport: s.terminal?.reportId ?? null,
          rawValue: s.terminal?.rawValue ?? null, possibleTrue: s.terminal?.possibleTrue ?? null, spec: s.spec })),
        groups: q.groups.map(g => ({ reportId: g.reportId, pass: g.pass, possibleTrue: g.possibleTrue })),
      },
      note: '值班员依据全域误差核验签发的正式放行',
    };
    this.append('release.signed', { delivery }, at);
    if (pendingCandidate) {
      this.append('delivery.promoted', {
        candidateDeliveryId: pendingCandidate.deliveryId,
        formalDeliveryId: deliveryId, unit, orderId, at,
      }, at);
    }
    return { delivery, qualification: q, idempotent: false };
  }

  /**
   * 登记候选交付：只能依赖一个仍在 requested 的复测任务；
   * 候选不是正式放行，仓库扫描不得收取。
   */
  registerCandidate({ unit, orderId, taskId, at, operator = 'duty-officer', note = '' }) {
    if (typeof at !== 'number') throw new DomainError('BAD_REQUEST', 'at 必填');
    const cur = this.projection(at);
    const task = cur.tasks.find(t => t.id === taskId);
    if (!task || task.unit !== unit || task.orderId !== orderId) {
      throw new DomainError('CANDIDATE_BAD_TASK',
        `候选交付必须绑定属于 ${unit}/${orderId} 的测量任务 ${taskId}`);
    }
    if (task.status !== 'requested') {
      throw new DomainError('CANDIDATE_RECHECK_DONE',
        `任务 ${taskId} 已完成（报告 ${task.reportId}）；请直接走正式签发核验，不再登记待复验候选`);
    }
    const formal = cur.deliveries.find(d =>
      d.unit === unit && d.orderId === orderId && d.kind === 'formal' && d.status === 'RELEASED');
    if (formal) throw new DomainError('ALREADY_FORMAL', `已存在正式放行 ${formal.deliveryId}`);
    const deliveryId = this.nextId('CAND', cur.deliveries.map(d => d.deliveryId ?? d.id));
    const delivery = {
      deliveryId, id: deliveryId,
      unit, orderId, kind: 'candidate', status: 'PENDING_REVERIFICATION',
      at, operator, dependsOnTaskId: taskId, note,
      note2: '候选交付，确实依赖后续复测；待复验期间不得签成正式放行、仓库不得按正式件收取',
    };
    this.append('delivery.candidate', { delivery }, at);
    return { delivery };
  }

  // ---------- 改去向 / 出库 ----------

  /** 改送：仅在扫码出库前允许；旧去向放行记录保留为证据，状态置 SUPERSEDED。 */
  reroute({ unit, fromOrderId, toOrderId, at, operator = 'duty-officer', reason = '' }) {
    if (typeof at !== 'number') throw new DomainError('BAD_REQUEST', 'at 必填');
    if (fromOrderId === toOrderId) throw new DomainError('BAD_REQUEST', '改送前后订单相同');
    for (const oid of [fromOrderId, toOrderId]) {
      if (!this.caseData.orders[oid]) throw new DomainError('UNKNOWN_ORDER', `订单 ${oid} 不存在`);
    }
    const cur = this.projection(at);
    const shipped = cur.shipments.find(s => s.unit === unit);
    if (shipped) {
      throw new DomainError('ALREADY_SHIPPED',
        `工件 ${unit} 已扫码出库（${shipped.at}，${shipped.orderId}），实物已按出库处理，不能再换去向；` +
        '请走质量追溯定位客户与证据', { shipment: shipped });
    }
    const targets = cur.deliveries.filter(d =>
      d.unit === unit && d.orderId === fromOrderId &&
      (d.status === 'RELEASED' || d.status === 'PENDING_REVERIFICATION'));
    const deliveryIds = targets.map(d => d.deliveryId);
    this.append('route.rerouted', {
      unit, fromOrderId, toOrderId, at, operator, reason, deliveryIds,
      preservedEvidence: targets.flatMap(d => d.evidenceReportIds ?? []),
    }, at);
    return { unit, fromOrderId, toOrderId, supersededDeliveries: deliveryIds };
  }

  /** 扫码出库：必须存在该订单的正式放行；候选/待复验一律拒绝。 */
  scanOut({ unit, orderId, at, scanner = 'warehouse-scanner' }) {
    if (typeof at !== 'number') throw new DomainError('BAD_REQUEST', 'at 必填');
    const cur = this.projection(at);
    const already = cur.shipments.find(s => s.unit === unit);
    if (already) throw new DomainError('ALREADY_SHIPPED', `工件 ${unit} 已有出库记录 ${already.shipmentId}`);
    const delivery = cur.deliveries.find(d =>
      d.unit === unit && d.orderId === orderId && d.kind === 'formal' && d.status === 'RELEASED');
    if (!delivery) {
      const candidate = cur.deliveries.find(d =>
        d.unit === unit && d.orderId === orderId && d.status === 'PENDING_REVERIFICATION');
      if (candidate) {
        throw new DomainError('CANDIDATE_NOT_RELEASED',
          `工件 ${unit} 对 ${orderId} 只是依赖复测的候选交付（${candidate.deliveryId}），待复验期间不能扫码正式出库`,
          { deliveryId: candidate.deliveryId });
      }
      throw new DomainError('NO_FORMAL_RELEASE',
        `工件 ${unit} 对订单 ${orderId} 没有正式放行记录，仓库不能扫码出库`);
    }
    const shipmentId = this.nextId('SHP', cur.shipments.map(s => s.id));
    const shipment = {
      id: shipmentId, shipmentId, unit, orderId, deliveryId: delivery.deliveryId,
      at, scanner,
      evidenceReportIds: delivery.evidenceReportIds ?? [],
      evidenceGate: delivery.gate ?? null,
    };
    this.append('shipment.scanned-out', { shipment }, at);
    return { shipment, delivery };
  }

  // ---------- 仓库扫描资格查询 ----------

  /**
   * 仓库扫描：按当前（as-of）资格回答能否收取。
   * 这是查询，不产生出库；报告本身不是仓库收件。
   */
  warehouseScan({ unit, orderId, at = Number.POSITIVE_INFINITY, scanner = 'warehouse-scanner' }) {
    const q = this.qualify(unit, orderId, at);
    const snap = this.projection(at);
    const sameOrderDeliveries = snap.deliveries
      .filter(d => d.unit === unit && d.orderId === orderId)
      .sort((a, b) => b.at - a.at);
    const formalDelivery = sameOrderDeliveries.find(d => d.kind === 'formal' && d.status === 'RELEASED') ?? null;
    const candidateDelivery = sameOrderDeliveries.find(d => d.kind === 'candidate' && d.status === 'PENDING_REVERIFICATION') ?? null;
    const delivery = formalDelivery ?? candidateDelivery ?? sameOrderDeliveries[0] ?? null;
    const shipment = snap.shipments.find(s => s.unit === unit) ?? null;
    const order = this.caseData.orders[orderId];

    let receivable = false;
    let decision = 'NOT_RECEIVABLE';
    const reasons = [];

    if (shipment) {
      decision = 'ALREADY_SHIPPED_PHYSICAL';
      reasons.push(`工件 ${unit} 已于 ${shipment.at} 扫码出库至订单 ${shipment.orderId}（${shipment.id}），按实物处理`);
    } else if (formalDelivery && q.formal) {
      receivable = true;
      decision = 'RECEIVABLE_FORMAL';
      reasons.push(`正式放行 ${formalDelivery.deliveryId} 有效，且截至 ${at === Infinity ? '当前' : at} 的全域误差核验仍为合格`);
    } else if (candidateDelivery) {
      decision = 'CANDIDATE_PENDING_REVERIFICATION';
      reasons.push(`存在候选交付 ${candidateDelivery.deliveryId}，依赖复测任务 ${candidateDelivery.dependsOnTaskId}；待复验完成并正式签发前不得按正式件收取`);
    } else if (q.state === 'FORMAL_QUALIFIED') {
      // 证据已合格但值班员尚未签发。
      decision = 'QUALIFIED_BUT_NOT_SIGNED';
      reasons.push('测量证据已达到正式合格，但尚未执行签发；仓库不能凭报告直接收件');
    } else {
      decision = 'NOT_RECEIVABLE';
      reasons.push(...q.blockers.map(b => b.message));
    }

    // 同工件已有其他去向的正式/候选在途记录时提示。
    const otherActive = snap.deliveries.filter(d =>
      d.unit === unit && d.orderId !== orderId &&
      (d.status === 'RELEASED' || d.status === 'PENDING_REVERIFICATION'));
    if (otherActive.length && !shipment) {
      reasons.push(`注意：工件 ${unit} 还有其他去向记录：${otherActive.map(d => `${d.orderId}/${d.deliveryId}/${d.status}`).join('、')}；同一实物只能确定一个去向`);
    }

    return {
      scan: 'scan', unit, order: orderId, orderUnit: order?.unit ?? null,
      at: at === Infinity ? null : at, scanner,
      receivable, decision,
      qualificationState: q.state,
      qualification: q,
      delivery: delivery ? {
        deliveryId: delivery.deliveryId, kind: delivery.kind, status: delivery.status,
        at: delivery.at, operator: delivery.operator, dependsOnTaskId: delivery.dependsOnTaskId ?? null,
      } : null,
      shipment: shipment ? { id: shipment.id, orderId: shipment.orderId, at: shipment.at, scanner: shipment.scanner } : null,
      reasons,
    };
  }

  // ---------- 追溯与看板 ----------

  trace(unit) {
    const snap = this.current();
    const reports = snap.reports.filter(r => r.unit === unit)
      .map(r => ({ id: r.id, sourceRef: r.sourceRef, source: r.source, taskId: r.taskId ?? null,
        device: r.device, mode: this.caseData.devices[r.device]?.mode, mark: r.mark,
        orientation: r.orientation, zone: r.zone, time: r.time, values: r.values }));
    const tasks = snap.tasks.filter(t => t.unit === unit);
    const deliveries = snap.deliveries.filter(d => d.unit === unit);
    const shipments = snap.shipments.filter(s => s.unit === unit);
    const intents = snap.intents.filter(i => i.unit === unit);
    const timeline = snap.timeline.filter(e => {
      const p = e.payload;
      return p.unit === unit || p.report?.unit === unit || p.task?.unit === unit ||
        p.shipment?.unit === unit || p.delivery?.unit === unit;
    });

    const shipped = shipments[0] ?? null;
    const currentRoute = shipped
      ? { orderId: shipped.orderId, shipmentId: shipped.id, at: shipped.at, status: 'SHIPPED_PHYSICAL' }
      : (deliveries.filter(d => d.status === 'RELEASED' || d.status === 'PENDING_REVERIFICATION')
          .sort((a, b) => b.at - a.at)[0]
          ? { orderId: deliveries.filter(d => d.status === 'RELEASED' || d.status === 'PENDING_REVERIFICATION')
              .sort((a, b) => b.at - a.at)[0].orderId,
              deliveryId: deliveries.filter(d => d.status === 'RELEASED' || d.status === 'PENDING_REVERIFICATION')
                .sort((a, b) => b.at - a.at)[0].deliveryId,
              status: deliveries.filter(d => d.status === 'RELEASED' || d.status === 'PENDING_REVERIFICATION')
                .sort((a, b) => b.at - a.at)[0].status }
          : null);

    // 每份放行“原来基于哪部分证据”。
    const evidenceBasis = deliveries.map(d => ({
      deliveryId: d.deliveryId, orderId: d.orderId, kind: d.kind, status: d.status, at: d.at,
      operator: d.operator,
      evidenceReportIds: d.evidenceReportIds ?? [],
      evidence: (d.evidenceReportIds ?? []).map(id => {
        const r = snap.reports.find(x => x.id === id);
        return r ? { id: r.id, device: r.device, mark: r.mark, orientation: r.orientation,
          zone: r.zone, time: r.time, values: r.values } : { id, missing: true };
      }),
      gate: d.gate ?? null,
      note: d.note ?? null,
    }));

    return { unit, shipped: Boolean(shipped), currentRoute, reports, tasks, deliveries, shipments, intents, timeline, evidenceBasis };
  }

  /** 调度看板：哪件已出、哪件还能换去向、各订单当前资格。 */
  board(asOf = Number.POSITIVE_INFINITY) {
    const snap = this.projection(asOf);
    const units = new Set();
    for (const r of this.caseData.reports) units.add(r.unit);
    for (const o of Object.values(this.caseData.orders)) units.add(o.unit);
    for (const t of snap.tasks) units.add(t.unit);
    for (const d of snap.deliveries) units.add(d.unit);
    for (const s of snap.shipments) units.add(s.unit);

    const rows = [...units].sort().map(unit => {
      const shipment = snap.shipments.find(s => s.unit === unit) ?? null;
      const activeDeliveries = snap.deliveries.filter(d =>
        d.unit === unit && (d.status === 'RELEASED' || d.status === 'PENDING_REVERIFICATION'));
      const orderQualifications = Object.entries(this.caseData.orders)
        .filter(([, o]) => !o.unit || o.unit === unit)
        .map(([orderId]) => {
          const q = evaluateOrder(this.caseData, { unit, orderId, asOf,
            reports: snap.reports, tasks: snap.tasks });
          return { orderId, state: q.state, receivableGate: q.formal, blockers: q.blockers.length };
        });
      return {
        unit,
        disposition: shipment ? 'SHIPPED' : activeDeliveries.some(d => d.kind === 'candidate') ? 'CANDIDATE_IN_PROJECT' : 'IN_FACTORY_ROUTABLE',
        shipment: shipment ? { id: shipment.id, orderId: shipment.orderId, at: shipment.at, scanner: shipment.scanner } : null,
        activeDestinations: activeDeliveries.map(d => ({ deliveryId: d.deliveryId, orderId: d.orderId,
          kind: d.kind, status: d.status, at: d.at })),
        reroutable: !shipment,
        orderQualifications,
      };
    });
    return { asOf: asOf === Infinity ? null : asOf, units: rows };
  }
}

function summarizeEvent(e) {
  const p = e.payload ?? {};
  switch (e.type) {
    case 'report.ingested':
      return `录入已录报告 ${p.report.id}：${p.report.unit}/${p.report.device}/${p.report.zone}@${p.report.time} [${p.report.values}]`;
    case 'report.recorded':
      return `复测采集完成 ${p.report.id}（任务 ${p.report.taskId ?? '-'}）：${p.report.unit}/${p.report.device}/${p.report.zone} [${p.report.values}]`;
    case 'task.created':
      return `发起测量任务 ${p.task.id}：${p.task.unit} → ${p.task.device}/${p.task.zone}（${p.task.orientation}）`;
    case 'task.completed':
      return `任务 ${p.taskId} 实办完成 → 报告 ${p.reportId}`;
    case 'task.cancelled':
      return `任务 ${p.taskId} 取消：${p.reason ?? ''}`;
    case 'release.seeded':
      return `历史放行 ${p.deliveryId}：${p.unit} → 订单 ${p.orderId}（t=${p.at}）`;
    case 'release.signed':
      return `签发正式放行 ${p.delivery.deliveryId}：${p.delivery.unit} → ${p.delivery.orderId}`;
    case 'delivery.candidate':
      return `登记候选交付 ${p.delivery.deliveryId}：${p.delivery.unit} → ${p.delivery.orderId}，依赖 ${p.delivery.dependsOnTaskId}`;
    case 'route.rerouted':
      return `改送 ${p.unit}：${p.fromOrderId} → ${p.toOrderId}（废止放行 ${p.deliveryIds.join(',') || '无'}）`;
    case 'shipment.scanned-out':
      return `扫码出库 ${p.shipment.id}：${p.shipment.unit} → ${p.shipment.orderId}（t=${p.shipment.at}，${p.shipment.scanner}）`;
    case 'ship.intent':
      return `出库意向：${p.unit} → ${p.orderId}（t=${p.at}）`;
    default:
      return e.type;
  }
}
