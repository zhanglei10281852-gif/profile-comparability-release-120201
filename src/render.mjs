// CLI 中文人读输出渲染（JSON 为默认机器接口）。

const line = (s = '') => s;

export function renderScan(s) {
  const L = [];
  L.push(`仓库扫描：${s.unit} ↔ 订单 ${s.order}（时间 ${s.at ?? '当前'}）`);
  L.push(`结论：${s.receivable ? '✅ 可收取（正式资格）' : '⛔ 不可按正式件收取'} —— ${s.decision}`);
  if (s.delivery) L.push(`交付记录：${s.delivery.deliveryId} [${s.delivery.kind}/${s.delivery.status}]${s.delivery.dependsOnTaskId ? `，依赖任务 ${s.delivery.dependsOnTaskId}` : ''}`);
  if (s.shipment) L.push(`出库记录：${s.shipment.id} → ${s.shipment.orderId} @${s.shipment.at}（${s.shipment.scanner}）`);
  for (const r of s.reasons) L.push(`  · ${r}`);
  const q = s.qualification;
  if (q?.slots?.length) {
    for (const slot of q.slots) {
      const t = slot.terminal;
      L.push(`  槽 ${slot.slot}：${slot.status}${t ? ` 读数=${t.rawValue} 误差域=${JSON.stringify(t.errorDomain)} 可能真值=${JSON.stringify(t.possibleTrue)} 规格=${JSON.stringify(t.spec)} ${t.pass ? '全域合格' : '全域不合格'}` : ''}`);
    }
  }
  return L.join('\n');
}

export function renderQualification(q) {
  const L = [];
  L.push(`资格核验：${q.unit} / ${q.orderId} @ ${q.asOf === Infinity ? '当前' : q.asOf} → ${q.state}`);
  if (q.deadline) L.push(`截止 ${q.deadline.deadline}：${q.deadline.ok ? '未过' : '已过'}`);
  for (const slot of q.slots ?? []) {
    const t = slot.terminal;
    L.push(`槽 ${slot.slot}：${slot.status}`);
    if (t) L.push(`   终验证据 ${t.reportId}（${t.device}/${t.mark}/${t.orientation}@${t.time}）读数 ${t.rawValue}；${t.errorBasis}`);
    if (t) L.push(`   可能真值域 ${JSON.stringify(t.possibleTrue)} ${t.pass ? '⊆' : '⊄'} 规格 ${JSON.stringify(t.spec)}`);
    for (const a of slot.avgGroupReports ?? []) L.push(`   avg 组记录 ${a.reportId}@${a.time} 组值 ${a.groupValue}：${a.note}`);
  }
  for (const g of q.groups ?? []) {
    L.push(`组均值 ${g.reportId}（${g.zone}/${g.mode}@${g.time}）：均值 ${g.mean}，可能域 ${JSON.stringify(g.possibleTrue)}，规格 ${JSON.stringify(g.spec)} → ${g.pass ? '合格' : '不合格'}`);
  }
  for (const b of q.blockers) L.push(`阻断 [${b.code}] ${b.message}`);
  for (const t of q.pendingTasks ?? []) L.push(`待办复测：${t.id} ${t.device}/${t.zone}（${t.orientation}）@${t.at}`);
  return L.join('\n');
}

export function renderCompareAudit(a) {
  const L = [];
  L.push(`对照审计：工件 ${a.unit} / 区域 ${a.zone}（canonical 槽 [${a.canonicalSlots.join(',')}]，认证界 ${JSON.stringify(a.certified)}，共享=${a.shared}）`);
  for (const r of a.rows) {
    L.push(`报告 ${r.id} ${r.sourceRef}：${r.device}/${r.mode}/${r.mark}${r.correction ? `+更正${r.correction.id}` : ''} ${r.orientation} @${r.time} 值=${JSON.stringify(r.values)}`);
    L.push(`   映射槽值：${r.mappedSlots.map(s => `槽${s.slot}=${s.value}`).join('，')}${r.groupValue != null ? `；组值=${r.groupValue}` : ''}`);
  }
  for (const m of a.missingSegments) L.push(`缺段 [${m.severity}] ${m.segment}：${m.message}`);
  for (const p of a.pairs) {
    L.push(`对照 ${p.reportA.id} ↔ ${p.reportB.id}：${p.verdict}`);
    for (const f of p.findings) L.push(`   [${f.severity}] ${f.message}`);
  }
  return L.join('\n');
}

export function renderTrace(t) {
  const L = [];
  L.push(`追溯：工件 ${t.unit}；已出库=${t.shipped}`);
  if (t.currentRoute) L.push(`当前去向：${t.currentRoute.orderId}（${t.currentRoute.status}${t.currentRoute.shipmentId ? ` ${t.currentRoute.shipmentId}@${t.currentRoute.at}` : ` ${t.currentRoute.deliveryId}`}）`);
  L.push('时间线：');
  for (const e of t.timeline) L.push(`  t=${e.at} #${e.seq} ${e.summary}`);
  L.push('放行证据基础：');
  for (const b of t.evidenceBasis) {
    L.push(`  ${b.deliveryId} → ${b.orderId} [${b.kind}/${b.status}] @${b.at} by ${b.operator}`);
    for (const e of b.evidence) {
      L.push(`    - ${e.id}${e.missing ? '（缺失）' : ` ${e.device}/${e.mark}/${e.orientation}/${e.zone}@${e.time} [${JSON.stringify(e.values)}]`}`);
    }
  }
  return L.join('\n');
}

export function renderBoard(b) {
  const L = [`调度看板（as-of ${b.asOf ?? '当前'}）`];
  for (const u of b.units) {
    L.push(`· ${u.unit}：${u.disposition}${u.shipment ? `；已出 → ${u.shipment.orderId}@${u.shipment.at}（${u.shipment.id}）` : `；可换去向=${u.reroutable}`}`);
    for (const d of u.activeDestinations) L.push(`    活跃去向 ${d.deliveryId} ${d.orderId} [${d.kind}/${d.status}] @${d.at}`);
    for (const q of u.orderQualifications) L.push(`    订单 ${q.orderId}：${q.state}（阻断 ${q.blockers}）`);
  }
  return L.join('\n');
}

export function renderAudit(a) {
  const L = ['对照缺口审计：'];
  for (const g of a.gaps) L.push(`[${g.severity}] ${g.unit}/${g.zone} ${g.segment}：${g.message}`);
  if (!a.gaps.length) L.push('未发现缺口。');
  return L.join('\n');
}

export function renderReports(reports) {
  return reports.map(r =>
    `${r.id} ${r.sourceRef} ${r.unit} ${r.device}/${r.mode ?? '?'} ${r.mark} ${r.orientation} ${r.zone} t=${r.time} [${r.values.join(',')}]`).join('\n');
}

export function renderTasks(tasks) {
  if (!tasks.length) return '（无测量任务）';
  return tasks.map(t =>
    `${t.id} ${t.status} ${t.unit} → ${t.device}/${t.zone} ${t.orientation} order=${t.orderId ?? '-'} @${t.at} window=${t.windowId ?? '-'}${t.reportId ? ` report=${t.reportId}` : ''} by ${t.operator}`).join('\n');
}

export function renderJson(obj) {
  return JSON.stringify(obj, null, 2);
}
