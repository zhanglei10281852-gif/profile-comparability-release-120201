// 本地 HTTP API（node:http，零依赖）：值班站与仓库扫描枪可经 JSON 驱动同一台账。
// 路由与 cli.mjs 的命令一一对应；变更类操作后落盘。
import { createServer as createHttpServer } from 'node:http';
import { DomainError } from './project.mjs';
import { comparisonAudit, postShipReview } from './audit.mjs';
import { zoneCoverageAudit } from './comparison.mjs';

function json(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(text);
}

async function readBody(req) {
  return await new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 1_000_000) reject(new Error('body too large')); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new DomainError('BAD_JSON', `请求体不是 JSON：${e.message}`)); }
    });
    req.on('error', reject);
  });
}

function q(url, key) {
  return url.searchParams.get(key);
}
function atOf(url, fallback = Infinity) {
  const v = url.searchParams.get('at');
  if (v === null) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 创建 HTTP server（不自动 listen，便于测试）。 */
export function createServer(project) {
  const server = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname.replace(/\/+$/, '') || '/';

      if (req.method === 'GET' && path === '/health') {
        return json(res, 200, { ok: true, service: 'optics-ledger', time: new Date().toISOString() });
      }

      if (req.method === 'GET' && path === '/api/case') {
        return json(res, 200, { ok: true, data: {
          devices: project.caseData.devices, marks: project.caseData.marks, block: project.caseData.block,
          orders: project.caseData.orders, windows: project.caseData.windows, corrections: project.caseData.corrections } });
      }

      if (req.method === 'GET' && path === '/api/board') {
        return json(res, 200, { ok: true, data: project.board(atOf(url)) });
      }

      if (req.method === 'GET' && path === '/api/gaps') {
        const snap = project.current();
        const effectiveCase = { ...project.caseData, reports: snap.reports };
        return json(res, 200, { ok: true, data: comparisonAudit(effectiveCase) });
      }

      if (req.method === 'GET' && path === '/api/review') {
        return json(res, 200, { ok: true, data: postShipReview(project, { asOf: atOf(url) }) });
      }

      const traceMatch = /^\/api\/trace\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && traceMatch) {
        return json(res, 200, { ok: true, data: project.trace(decodeURIComponent(traceMatch[1])) });
      }

      if (req.method === 'GET' && path === '/api/scan') {
        const unit = q(url, 'unit');
        const order = q(url, 'order');
        if (!unit || !order) throw new DomainError('BAD_REQUEST', '需要 unit 与 order 查询参数');
        return json(res, 200, { ok: true, data: project.warehouseScan({ unit, orderId: order, at: atOf(url, 13) }) });
      }

      if (req.method === 'GET' && path === '/api/qualification') {
        const unit = q(url, 'unit');
        const order = q(url, 'order');
        if (!unit || !order) throw new DomainError('BAD_REQUEST', '需要 unit 与 order 查询参数');
        return json(res, 200, { ok: true, data: project.qualify(unit, order, atOf(url)) });
      }

      if (req.method === 'GET' && path === '/api/compare') {
        const unit = q(url, 'unit');
        const zone = q(url, 'zone');
        if (!unit || !zone) throw new DomainError('BAD_REQUEST', '需要 unit 与 zone 查询参数');
        const snap = project.current();
        const effectiveCase = { ...project.caseData, reports: snap.reports };
        return json(res, 200, { ok: true, data: zoneCoverageAudit(effectiveCase, unit, zone) });
      }

      if (req.method === 'POST' && path === '/api/tasks') {
        const b = await readBody(req);
        const task = project.createTask({
          unit: b.unit, device: b.device, zone: b.zone, orderId: b.order ?? null,
          orientation: b.orientation ?? 'normal', at: Number(b.at), operator: b.operator ?? 'duty-officer', note: b.note ?? '',
        });
        await project.save();
        return json(res, 201, { ok: true, data: task });
      }

      const runMatch = /^\/api\/tasks\/([^/]+)\/run$/.exec(path);
      if (req.method === 'POST' && runMatch) {
        const b = await readBody(req);
        const result = project.runTask(decodeURIComponent(runMatch[1]), {
          values: Array.isArray(b.values) ? b.values : null,
          at: b.at !== undefined ? Number(b.at) : null,
          operator: b.operator ?? 'instrument',
        });
        await project.save();
        return json(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && path === '/api/releases/sign') {
        const b = await readBody(req);
        const result = project.signRelease({ unit: b.unit, orderId: b.order, at: Number(b.at),
          operator: b.operator ?? 'duty-officer', allowLate: Boolean(b.allowLate) });
        await project.save();
        return json(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && path === '/api/releases/candidate') {
        const b = await readBody(req);
        const result = project.registerCandidate({ unit: b.unit, orderId: b.order, taskId: b.taskId,
          at: Number(b.at), operator: b.operator ?? 'duty-officer', note: b.note ?? '' });
        await project.save();
        return json(res, 201, { ok: true, data: result });
      }

      if (req.method === 'POST' && path === '/api/reroute') {
        const b = await readBody(req);
        const result = project.reroute({ unit: b.unit, fromOrderId: b.from, toOrderId: b.to,
          at: Number(b.at), operator: b.operator ?? 'duty-officer', reason: b.reason ?? '' });
        await project.save();
        return json(res, 200, { ok: true, data: result });
      }

      if (req.method === 'POST' && path === '/api/outbound') {
        const b = await readBody(req);
        const result = project.scanOut({ unit: b.unit, orderId: b.order, at: Number(b.at), scanner: b.scanner ?? 'warehouse-scanner' });
        await project.save();
        return json(res, 200, { ok: true, data: result });
      }

      return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `没有路由 ${req.method} ${path}` } });
    } catch (error) {
      const code = error instanceof DomainError ? error.code : 'INTERNAL_ERROR';
      const status = code === 'BAD_REQUEST' || code === 'BAD_JSON' ? 400
        : code === 'NOT_FOUND' || code === 'TASK_NOT_FOUND' || code === 'REPORT_NOT_FOUND' ? 404
        : 409;
      return json(res, status, { ok: false, error: { code, message: error.message } });
    }
  });
  return server;
}
