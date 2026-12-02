import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { loadCase } from '../src/case-model.mjs';
import { Project } from '../src/project.mjs';
import { createServer as createApi } from '../src/server.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'cli.mjs');
const casePath = join(root, 'inputs', 'case.json');

function runCli(args, { state } = {}) {
  const all = [cli, ...args];
  if (state) all.push('--state', state);
  const got = spawnSync(process.execPath, all, { cwd: root, encoding: 'utf8' });
  return got;
}

function jsonOut(got) {
  return JSON.parse(got.stdout);
}

test('cli demo --json 退出 0 且 33 项检查全过', () => {
  const got = runCli(['demo', '--json', '--data', casePath]);
  assert.equal(got.status, 0, got.stderr);
  const j = jsonOut(got);
  assert.equal(j.ok, true);
  assert.equal(j.counts.fail, 0);
  assert.equal(j.counts.total, 33);
});

test('cli demo --human 输出关键中文结论', () => {
  const got = runCli(['demo', '--human', '--data', casePath]);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /33\/33 通过/);
  assert.match(got.stdout, /不可收取/);
  assert.match(got.stdout, /WINDOW_CAPACITY/);
  assert.match(got.stdout, /ALREADY_SHIPPED/);
});

test('CLI 全流程：新临时台账上扫描→发起→复测→签发→扫描可收→出库→追溯', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'optics-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, 'ledger.json');

  let got = runCli(['scan', 'F1', 'precise', '13', '--data', casePath], { state });
  assert.equal(got.status, 0, got.stderr);
  assert.equal(jsonOut(got).receivable, false);

  got = runCli(['task-create', '--unit', 'F1', '--device', 'E', '--zone', 'edge',
    '--order', 'precise', '--orientation', 'normal', '--at', '12', '--operator', '值班员'], { state });
  assert.equal(got.status, 0, got.stderr);
  assert.equal(jsonOut(got).task.id, 'TASK-001');

  got = runCli(['task-run', 'TASK-001'], { state });
  assert.equal(got.status, 0, got.stderr);
  const run = jsonOut(got);
  assert.deepEqual(run.report.values, [10, 10]);
  assert.equal(run.gate.state, 'FORMAL_QUALIFIED');

  got = runCli(['sign', '--unit', 'F1', '--order', 'precise', '--at', '13', '--operator', '值班员'], { state });
  assert.equal(got.status, 0, got.stderr);
  assert.equal(jsonOut(got).delivery.deliveryId, 'DEL-001');

  got = runCli(['scan', 'F1', 'precise', '13'], { state });
  assert.equal(got.status, 0, got.stderr);
  assert.equal(jsonOut(got).receivable, true);

  got = runCli(['outbound', '--unit', 'F1', '--order', 'precise', '--at', '13', '--scanner', 'gun'], { state });
  assert.equal(got.status, 0, got.stderr);
  assert.equal(jsonOut(got).shipment.id, 'SHP-001');

  got = runCli(['trace', 'F1'], { state });
  assert.equal(got.status, 0, got.stderr);
  const trace = jsonOut(got);
  assert.equal(trace.shipped, true);
  assert.ok(trace.evidenceBasis.some(b => b.deliveryId === 'DEL-001'));

  // 出库后改送失败，退出码非 0 且错误码可机读
  got = runCli(['reroute', '--unit', 'F1', '--from', 'precise', '--to', 'old', '--at', '14'], { state });
  assert.notEqual(got.status, 0);
  assert.equal(JSON.parse(got.stderr).error.code, 'ALREADY_SHIPPED');
});

test('CLI 错误命令与坏参数返回结构化错误', () => {
  const got = runCli(['nope']);
  assert.notEqual(got.status, 0);
  assert.equal(JSON.parse(got.stderr).error.code, 'UNKNOWN_COMMAND');
});

test('HTTP API：扫描查询与任务驱动闭环', async t => {
  const c = await loadCase(casePath);
  const p = Project.seed(c);
  const server = createApi(p);
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const scan0 = await fetch(`${base}/api/scan?unit=F1&order=precise&at=13`).then(r => r.json());
  assert.equal(scan0.ok, true);
  assert.equal(scan0.data.receivable, false);

  const created = await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ unit: 'F1', device: 'E', zone: 'edge', order: 'precise', at: 12 }),
  }).then(r => r.json());
  assert.equal(created.data.id, 'TASK-001');

  const ran = await fetch(`${base}/api/tasks/TASK-001/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }).then(r => r.json());
  assert.equal(ran.data.gate.state, 'FORMAL_QUALIFIED');

  const signed = await fetch(`${base}/api/releases/sign`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ unit: 'F1', order: 'precise', at: 13 }),
  }).then(r => r.json());
  assert.equal(signed.data.delivery.deliveryId, 'DEL-001');

  const scan1 = await fetch(`${base}/api/scan?unit=F1&order=precise&at=13`).then(r => r.json());
  assert.equal(scan1.data.receivable, true);

  const trace = await fetch(`${base}/api/trace/F1`).then(r => r.json());
  assert.equal(trace.data.reports.some(r => r.id === 'RPT-005'), true);

  const notFound = await fetch(`${base}/api/nope`).then(r => ({ status: r.status, body: r.json() }));
  assert.equal(notFound.status, 404);
  assert.equal((await notFound.body).ok, false);
});

test('HTTP API 候选路径返回 409 冲突语义', async () => {
  const c = await loadCase(casePath);
  const p = Project.seed(c);
  const server = createApi(p);
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unit: 'F1', device: 'E', zone: 'edge', order: 'precise', at: 12 }) });
    const cand = await fetch(`${base}/api/releases/candidate`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unit: 'F1', order: 'precise', taskId: 'TASK-001', at: 13 }) }).then(r => r.json());
    assert.equal(cand.data.delivery.status, 'PENDING_REVERIFICATION');
    const blocked = await fetch(`${base}/api/outbound`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unit: 'F1', order: 'precise', at: 13 }) });
    assert.equal(blocked.status, 409);
    const body = await blocked.json();
    assert.equal(body.error.code, 'CANDIDATE_NOT_RELEASED');
  } finally {
    await new Promise(r => server.close(r));
  }
});
