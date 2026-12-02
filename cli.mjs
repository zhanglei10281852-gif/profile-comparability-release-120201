#!/usr/bin/env node
// 光学标块 / 两种仪器接入 / 交付核验 —— 本地值班与仓库 CLI。
// 默认输出 JSON（便于脚本与扫描枪集成）；--human 输出中文人读报告。
// demo 命令默认输出中文演练报告，--json 输出完整结构化结果。
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadCase, DEFAULT_CASE_PATH, REPO_ROOT, findReport,
} from './src/case-model.mjs';
import { Project, DomainError } from './src/project.mjs';
import { compareReports, zoneCoverageAudit } from './src/comparison.mjs';
import { comparisonAudit, postShipReview } from './src/audit.mjs';
import { InstrumentRegistry } from './src/instruments.mjs';
import { runDemo, renderHuman } from './src/demo.mjs';
import { createServer } from './src/server.mjs';
import {
  renderScan, renderQualification, renderCompareAudit, renderTrace,
  renderBoard, renderAudit, renderReports, renderTasks, renderJson,
} from './src/render.mjs';

const DEFAULT_STATE = resolve(REPO_ROOT, '.optics', 'ledger.json');

function parseArgs(argv) {
  const opts = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) {
        opts.flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else {
        const key = body;
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          opts.flags[key] = next;
          i++;
        } else {
          opts.flags[key] = true;
        }
      }
    } else {
      opts._.push(arg);
    }
  }
  return opts;
}

const num = (v, label) => {
  if (v === undefined || v === true) throw new DomainError('BAD_REQUEST', `缺少数值参数 ${label}`);
  const n = Number(v);
  if (!Number.isFinite(n)) throw new DomainError('BAD_REQUEST', `${label} 应为数字，收到 ${v}`);
  return n;
};
const str = (v, label, fallback) => {
  if (v === undefined || v === true) {
    if (fallback !== undefined) return fallback;
    throw new DomainError('BAD_REQUEST', `缺少参数 ${label}`);
  }
  return String(v);
};
const csvNumbers = v => String(v).split(',').map(x => Number(x.trim())).filter(x => Number.isFinite(x));

async function openProject(flags) {
  const casePath = flags.data ? resolve(String(flags.data)) : DEFAULT_CASE_PATH;
  const statePath = flags.state ? resolve(String(flags.state)) : DEFAULT_STATE;
  return Project.open(statePath, { casePath });
}

function emit(data, { human, humanText }) {
  if (human) {
    process.stdout.write((humanText ?? renderJson(data)) + '\n');
  } else {
    process.stdout.write(renderJson(data) + '\n');
  }
}

function help() {
  return `
光学标块跨仪器对照与交付核验 CLI（Node.js 22，零依赖）

用法: node cli.mjs <命令> [位置参数] [--flags] [--json|--human]

资料与状态:
  demo [--json]                 运行 canonical 合成场景全流程演练（默认中文报告）
  init [--force]                用 inputs/case.json 初始化本地台账（默认 .optics/ledger.json）
  case                          查看归一化后的 case 摘要
  instruments                   查看接入的仪器与误差配置
  corrections                   查看尺规更正记录及适用窗
  windows                       查看装夹窗口与容量
  reports [--unit F1] [--zone edge]  查看资料中的已录报告

对照与资格（只读分析）:
  compare <unit> <zone>         区域覆盖审计 + 报告两两对照（含台账新报告）
  compare-reports <a> <b>       显式比较两份报告（id / sourceRef / 序号）
  qualify <unit> <order> [at]   订单全域误差资格核验
  scan <unit> <order> [at]      仓库扫描：按当前资格回答能否收取（控制项 wareScan）
  gaps                          全部 单位×区域 对照缺段审计
  review [at]                   出库后缺段复核（已出/可换去向/原放行证据）
  board [at]                    调度看板：已出、在厂、各订单资格

值班工作流（状态写入台账）:
  task-create --unit U --device E --zone edge [--order precise]
              [--orientation normal|reversed] --at 12 [--operator 姓名] [--note ...]
  task-run <taskId> [--values 10,10] [--at T]   实办复测（回放合成脚本/显式读数）
  task-cancel <taskId> --at T
  tasks [--unit U]
  sign --unit U --order O --at T [--operator ...] [--allow-late]  正式签发（资格闸门）
  candidate --unit U --order O --task TASK-001 --at T [--note ...] 登记依赖复测的候选交付
  reroute --unit U --from old --to precise --at T [--reason ...]  出库前改去向
  outbound --unit U --order O --at T [--scanner ...]              扫码出库（须正式放行）
  trace <unit>                  单件全链追溯
  serve [--port 8787]           启动本地 HTTP API（/api/...）

全局: --data <case.json>  --state <ledger.json>  --human
`.trim();
}

async function main(argv = process.argv.slice(2)) {
  const { _, flags } = parseArgs(argv);
  const command = _[0] ?? 'help';
  const positional = _.slice(1);
  const human = Boolean(flags.human);

  if (command === 'help' || flags.help) {
    process.stdout.write(help() + '\n');
    return;
  }

  try {
    switch (command) {
      case 'demo': {
        const result = await runDemo({ casePath: flags.data ? resolve(String(flags.data)) : undefined });
        if (flags.json || !human) {
          // demo 默认人读；显式 --json 或全局 --json 出结构化结果。
          if (flags.json) emit(result, { human: false });
          else process.stdout.write(renderHuman(result) + '\n');
        } else {
          process.stdout.write(renderHuman(result) + '\n');
        }
        if (!result.ok) process.exitCode = 1;
        return;
      }

      case 'init': {
        const statePath = flags.state ? resolve(String(flags.state)) : DEFAULT_STATE;
        if (flags.force) await rm(statePath, { force: true });
        const project = await openProject(flags);
        await project.save();
        emit({ ok: true, statePath, events: project.events.length, reports: project.caseData.reports.length },
          { human, humanText: `台账已初始化：${statePath}（事件 ${project.events.length} 条，资料报告 ${project.caseData.reports.length} 份）` });
        return;
      }

      case 'case': {
        const caseData = await loadCase(flags.data ? resolve(String(flags.data)) : DEFAULT_CASE_PATH);
        const summary = {
          sourcePath: caseData.sourcePath,
          devices: caseData.devices, marks: caseData.marks, block: caseData.block,
          orders: caseData.orders, windows: caseData.windows, corrections: caseData.corrections,
          reportCount: caseData.reports.length, history: caseData.history,
        };
        emit(summary, { human, humanText: JSON.stringify(summary, null, 2) });
        return;
      }

      case 'instruments': {
        const caseData = await loadCase(flags.data ? resolve(String(flags.data)) : DEFAULT_CASE_PATH);
        const list = new InstrumentRegistry(caseData).list();
        emit({ instruments: list }, { human, humanText: list.map(d => `${d.id} [${d.kind}] mark=${d.mark}${d.independentBound ? ` 独立误差界=${JSON.stringify(d.independentBound)}` : ''}`).join('\n') });
        return;
      }

      case 'corrections': {
        const caseData = await loadCase(flags.data ? resolve(String(flags.data)) : DEFAULT_CASE_PATH);
        emit({ corrections: caseData.corrections },
          { human, humanText: caseData.corrections.map(c => `${c.id}: ${c.mark}/${c.zone} 半开窗 [${c.effective[0]},${c.effective[1]}) 来源 ${c.source}`).join('\n') || '（无更正记录）' });
        return;
      }

      case 'windows': {
        const caseData = await loadCase(flags.data ? resolve(String(flags.data)) : DEFAULT_CASE_PATH);
        emit({ windows: caseData.windows },
          { human, humanText: caseData.windows.map(w => `${w.id}: device=${w.device} 半开时间窗 [${w.span[0]},${w.span[1]}) fits=[${w.fits.join(',')}] capacity=${w.capacity}`).join('\n') });
        return;
      }

      case 'reports': {
        const caseData = await loadCase(flags.data ? resolve(String(flags.data)) : DEFAULT_CASE_PATH);
        let reports = caseData.reports;
        if (flags.unit) reports = reports.filter(r => r.unit === String(flags.unit));
        if (flags.zone) reports = reports.filter(r => r.zone === String(flags.zone));
        emit({ reports }, { human, humanText: renderReports(reports) });
        return;
      }

      case 'compare': {
        const project = await openProject(flags);
        const unit = str(positional[0] ?? flags.unit, 'unit');
        const zone = str(positional[1] ?? flags.zone, 'zone');
        const snap = project.current();
        const effectiveCase = { ...project.caseData, reports: snap.reports };
        const audit = zoneCoverageAudit(effectiveCase, unit, zone);
        emit(audit, { human, humanText: renderCompareAudit(audit) });
        return;
      }

      case 'compare-reports': {
        const project = await openProject(flags);
        const aKey = str(positional[0], '报告A');
        const bKey = str(positional[1], '报告B');
        const snap = project.current();
        const all = snap.reports;
        const pick = key => all.find(r => r.id === key || r.sourceRef === key) ??
          (Number.isInteger(Number(key)) && all[Number(key) - 1]) ?? findReport(project.caseData, key);
        const a = pick(aKey);
        const b = pick(bKey);
        if (!a || !b) throw new DomainError('REPORT_NOT_FOUND', `找不到报告 ${!a ? aKey : bKey}`);
        const result = compareReports(project.caseData, a, b);
        emit(result, { human, humanText: result.findings.map(f => `[${f.severity}] ${f.message}`).join('\n') });
        return;
      }

      case 'qualify':
      case 'assess': {
        const project = await openProject(flags);
        const unit = str(positional[0] ?? flags.unit, 'unit');
        const orderId = str(positional[1] ?? flags.order, 'order');
        const at = positional[2] !== undefined ? num(positional[2], 'at') : (flags.at !== undefined ? num(flags.at, 'at') : Infinity);
        const q = project.qualify(unit, orderId, at);
        emit(q, { human, humanText: renderQualification(q) });
        return;
      }

      case 'scan': {
        const project = await openProject(flags);
        const unit = str(positional[0] ?? flags.unit, 'unit');
        const orderId = str(positional[1] ?? flags.order, 'order');
        const at = positional[2] !== undefined ? num(positional[2], 'at') : (flags.at !== undefined ? num(flags.at, 'at') : 13);
        const result = project.warehouseScan({ unit, orderId, at });
        emit(result, { human, humanText: renderScan(result) });
        await project.save();
        return;
      }

      case 'tasks': {
        const project = await openProject(flags);
        const tasks = project.current().tasks.filter(t => !flags.unit || t.unit === String(flags.unit));
        emit({ tasks }, { human, humanText: renderTasks(tasks) });
        return;
      }

      case 'task-create': {
        const project = await openProject(flags);
        const task = project.createTask({
          unit: str(flags.unit, '--unit'),
          device: str(flags.device, '--device'),
          zone: str(flags.zone, '--zone'),
          orderId: flags.order ? String(flags.order) : null,
          orientation: (flags.orientation ? String(flags.orientation) : 'normal'),
          at: num(flags.at, '--at'),
          operator: flags.operator ? String(flags.operator) : 'duty-officer',
          note: flags.note ? String(flags.note) : '',
        });
        await project.save();
        emit({ ok: true, task }, { human, humanText: `已发起测量任务 ${task.id}：${task.unit} → ${task.device}/${task.zone}（${task.orientation}）@${task.at}，窗口 ${task.windowId ?? '无'}\n${(task.advisory ?? []).join('\n')}` });
        return;
      }

      case 'task-run': {
        const project = await openProject(flags);
        const taskId = str(positional[0] ?? flags.task, 'taskId');
        const values = flags.values ? csvNumbers(flags.values) : null;
        const at = flags.at !== undefined ? num(flags.at, '--at') : null;
        const result = project.runTask(taskId, { values, at, operator: flags.operator ? String(flags.operator) : 'instrument-E' });
        await project.save();
        emit({ ok: true, ...result }, { human, humanText:
          `任务 ${result.task.id} 实办完成 → 报告 ${result.report.id} [${result.report.values}]（${result.report.source}）\n` +
          (result.gate ? renderQualification(result.gate) : '') });
        return;
      }

      case 'task-cancel': {
        const project = await openProject(flags);
        const taskId = str(positional[0] ?? flags.task, 'taskId');
        const id = project.cancelTask(taskId, { at: flags.at !== undefined ? num(flags.at, '--at') : 0, reason: flags.note ? String(flags.note) : '' });
        await project.save();
        emit({ ok: true, cancelled: id }, { human, humanText: `任务 ${id} 已取消` });
        return;
      }

      case 'sign': {
        const project = await openProject(flags);
        const result = project.signRelease({
          unit: str(flags.unit, '--unit'),
          orderId: str(flags.order, '--order'),
          at: num(flags.at, '--at'),
          operator: flags.operator ? String(flags.operator) : 'duty-officer',
          allowLate: Boolean(flags['allow-late']),
        });
        await project.save();
        emit({ ok: true, ...result }, { human, humanText:
          `已签发正式放行 ${result.delivery.deliveryId}：${result.delivery.unit} → ${result.delivery.orderId} @${result.delivery.at}${result.idempotent ? '（幂等：已存在）' : ''}\n` + renderQualification(result.qualification) });
        return;
      }

      case 'candidate': {
        const project = await openProject(flags);
        const result = project.registerCandidate({
          unit: str(flags.unit, '--unit'),
          orderId: str(flags.order, '--order'),
          taskId: str(flags.task, '--task'),
          at: num(flags.at, '--at'),
          operator: flags.operator ? String(flags.operator) : 'duty-officer',
          note: flags.note ? String(flags.note) : '',
        });
        await project.save();
        emit({ ok: true, ...result }, { human, humanText: `已登记候选交付 ${result.delivery.deliveryId}（待复验，不得正式收取/出库），依赖任务 ${result.delivery.dependsOnTaskId}` });
        return;
      }

      case 'reroute': {
        const project = await openProject(flags);
        const result = project.reroute({
          unit: str(flags.unit, '--unit'),
          fromOrderId: str(flags.from, '--from'),
          toOrderId: str(flags.to, '--to'),
          at: num(flags.at, '--at'),
          operator: flags.operator ? String(flags.operator) : 'duty-officer',
          reason: flags.reason ? String(flags.reason) : '',
        });
        await project.save();
        emit({ ok: true, ...result }, { human, humanText: `已改送 ${result.unit}：${result.fromOrderId}→${result.toOrderId}；废止交付 ${result.supersededDeliveries.join(',') || '无'}（证据保留）` });
        return;
      }

      case 'outbound': {
        const project = await openProject(flags);
        const result = project.scanOut({
          unit: str(flags.unit, '--unit'),
          orderId: str(flags.order, '--order'),
          at: num(flags.at, '--at'),
          scanner: flags.scanner ? String(flags.scanner) : 'warehouse-scanner',
        });
        await project.save();
        emit({ ok: true, ...result }, { human, humanText:
          `扫码出库 ${result.shipment.id}：${result.shipment.unit} → ${result.shipment.orderId} @${result.shipment.at}，扫码枪 ${result.shipment.scanner}\n证据：${result.shipment.evidenceReportIds.join(', ')}` });
        return;
      }

      case 'trace': {
        const project = await openProject(flags);
        const unit = str(positional[0] ?? flags.unit, 'unit');
        const t = project.trace(unit);
        emit(t, { human, humanText: renderTrace(t) });
        return;
      }

      case 'board': {
        const project = await openProject(flags);
        const at = positional[0] !== undefined ? num(positional[0], 'at') : (flags.at !== undefined ? num(flags.at, '--at') : Infinity);
        const b = project.board(at);
        emit(b, { human, humanText: renderBoard(b) });
        return;
      }

      case 'gaps': {
        const project = await openProject(flags);
        const snap = project.current();
        const effectiveCase = { ...project.caseData, reports: snap.reports };
        const a = comparisonAudit(effectiveCase);
        emit(a, { human, humanText: renderAudit(a) });
        return;
      }

      case 'review': {
        const project = await openProject(flags);
        const at = positional[0] !== undefined ? num(positional[0], 'at') : (flags.at !== undefined ? num(flags.at, '--at') : Infinity);
        const r = postShipReview(project, { asOf: at });
        emit(r, { human, humanText: JSON.stringify(r.answer, null, 2) + '\n\n' + r.shippedReviews.map(x => `${x.unit}: ${x.conclusion}\n缺口: ${x.missingComparisonSegments.map(g => g.segment).join(',') || '无'}`).join('\n') });
        return;
      }

      case 'serve': {
        const project = await openProject(flags);
        const port = flags.port !== undefined ? Number(flags.port) : 8787;
        const host = flags.host ? String(flags.host) : '127.0.0.1';
        const server = createServer(project);
        await new Promise((resolveListen, rejectListen) => {
          server.once('error', rejectListen);
          server.listen(port, host, resolveListen);
        });
        const addr = server.address();
        process.stdout.write(JSON.stringify({ ok: true, serving: true, host: addr.address, port: addr.port,
          endpoints: ['GET /api/board', 'GET /api/scan?unit=F1&order=precise&at=13', 'POST /api/tasks', 'POST /api/tasks/:id/run',
            'POST /api/releases/sign', 'POST /api/releases/candidate', 'POST /api/reroute', 'POST /api/outbound', 'GET /api/trace/:unit', 'GET /api/gaps'] }) + '\n');
        const shutdown = () => { server.close(() => process.exit(0)); };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
        return;
      }

      default:
        throw new DomainError('UNKNOWN_COMMAND', `未知命令 ${command}\n\n${help()}`);
    }
  } catch (error) {
    const code = error instanceof DomainError ? error.code : 'INTERNAL_ERROR';
    const payload = { ok: false, error: { code, message: error.message } };
    if (error.cause) payload.error.cause = String(error.cause.message ?? error.cause);
    if (flags.human) {
      process.stderr.write(`[${code}] ${error.message}\n`);
    } else {
      process.stderr.write(renderJson(payload) + '\n');
    }
    process.exitCode = 1;
  }
}

// 仅作为脚本直接运行时启动（被测试 import 时不执行）。
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) {
  main();
}
