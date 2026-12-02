// 对照缺口审计与出库后追溯复核：
// 成品扫码出库后按实物处理；当发现“对照少了一段”时，
// 定位哪件已出、哪件还能换去向、原放行基于哪部分证据。
import { zoneCoverageAudit } from './comparison.mjs';

/** 对资料中全部 单位×区域 做对照覆盖审计。 */
export function comparisonAudit(caseData) {
  const units = [...new Set(caseData.reports.map(r => r.unit))];
  const zones = Object.keys(caseData.block);
  const areas = [];
  for (const unit of units) {
    for (const zone of zones) {
      // 只审计该单位确有报告或订单涉及的区域
      const hasReport = caseData.reports.some(r => r.unit === unit && r.zone === zone);
      const orderTouches = Object.values(caseData.orders).some(o =>
        o.unit === unit && (o.slots ?? []).some(s => caseData.block[zone]?.slots.includes(s)));
      if (hasReport || orderTouches) {
        areas.push(zoneCoverageAudit(caseData, unit, zone));
      }
    }
  }
  const gaps = areas.flatMap(a => a.missingSegments.map(m => ({ ...m, unit: a.unit, zone: a.zone })));
  return { areas, gaps, hasHighGap: gaps.some(g => g.severity === 'high') };
}

/**
 * 出库后发现对照缺段的复核结论。
 * @param {import('./project.mjs').Project} project
 * @param {object} [opts]
 * @param {number} [opts.asOf]
 */
export function postShipReview(project, { asOf = Number.POSITIVE_INFINITY } = {}) {
  const audit = comparisonAudit(project.caseData);
  const board = project.board(asOf);
  const shipped = board.units.filter(u => u.disposition === 'SHIPPED');
  const routable = board.units.filter(u => u.reroutable);

  const shippedReviews = shipped.map(u => {
    const trace = project.trace(u.unit);
    const gapHits = audit.gaps.filter(g => g.unit === u.unit);
    return {
      unit: u.unit,
      location: {
        status: 'SHIPPED_PHYSICAL',
        shipment: u.shipment,
        customerOrder: u.shipment?.orderId ?? null,
        note: '已扫码出库，按实物处理；不能再换去向，只能客户/质量流程追溯',
      },
      originalReleaseBasis: trace.evidenceBasis,
      missingComparisonSegments: gapHits,
      conclusion: gapHits.some(g => g.severity === 'high')
        ? `已出工件 ${u.unit} 的原放行证据中存在高严重度对照缺段（${gapHits.filter(g => g.severity==='high').map(g=>g.segment).join('；')}）；原放行基于下述记录，需按实物批次发起质量追溯`
        : `已出工件 ${u.unit} 的对照覆盖完整`,
    };
  });

  return {
    asOf: asOf === Infinity ? null : asOf,
    shippedUnits: shipped.map(u => u.unit),
    routableUnits: routable.map(u => ({
      unit: u.unit,
      disposition: u.disposition,
      activeDestinations: u.activeDestinations,
      orderQualifications: u.orderQualifications,
    })),
    shippedReviews,
    globalGaps: audit.gaps,
    answer: {
      whichShipped: shipped.map(u => `${u.unit}→${u.shipment?.orderId}@${u.shipment?.at}`),
      whichCanReroute: routable.map(u => u.unit),
      originalEvidence: shippedReviews.flatMap(r =>
        r.originalReleaseBasis.map(b => ({ unit: r.unit, delivery: b.deliveryId, order: b.orderId, evidence: b.evidence }))),
    },
  };
}
