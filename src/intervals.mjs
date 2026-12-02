// 闭区间与测量误差全域判定。
// 资料中的数值区间（公差、认证界、误差界、尺规跨度）一律按闭区间处理；
// 物理时间窗口（装夹窗口、更正生效窗）在 time-window.mjs 中按半开处理。

/** @typedef {[number, number]} Interval */

/**
 * 解析并校验一个闭区间。
 * @param {unknown} value
 * @param {string} label
 * @returns {Interval}
 */
export function asClosedInterval(value, label) {
  if (!Array.isArray(value) || value.length !== 2 ||
      typeof value[0] !== 'number' || typeof value[1] !== 'number' ||
      Number.isNaN(value[0]) || Number.isNaN(value[1])) {
    throw new Error(`${label} 应为 [lo, hi] 数值区间`);
  }
  if (value[0] > value[1]) {
    throw new Error(`${label} 区间端点颠倒：[${value[0]}, ${value[1]}]`);
  }
  return [value[0], value[1]];
}

/** 区间中点。 */
export function midpoint([lo, hi]) {
  return (lo + hi) / 2;
}

/** 区间宽度。 */
export function width([lo, hi]) {
  return hi - lo;
}

/** 闭区间加法。 */
export function addInterval(a, b) {
  return [a[0] + b[0], a[1] + b[1]];
}

/** 闭区间取负。 */
export function negateInterval([lo, hi]) {
  return [-hi, -lo];
}

/**
 * 读数 y 在误差域 E（读数误差 ε ∈ E，即 示值 = 真值 + ε）下，
 * 真值的可能区间为 y - E。对称界 [-b, b] 下与 y + E 相同。
 * @param {number} reading
 * @param {Interval} errorDomain
 * @returns {Interval}
 */
export function possibleTrueInterval(reading, errorDomain) {
  const [eLo, eHi] = errorDomain;
  return [reading - eHi, reading - eLo];
}

/**
 * 全域合格：真值可能区间的每一个点都落在规格闭区间内。
 * 闭区间且边界允许相等（题目明确“区间均闭合”，边界恰好压上算合格）。
 * @param {Interval} possible
 * @param {Interval} spec
 */
export function coversAll(possible, spec) {
  return possible[0] >= spec[0] && possible[1] <= spec[1];
}

/** 两个闭区间是否相交（含端点）。 */
export function intersects(a, b) {
  return a[0] <= b[1] && b[0] <= a[1];
}

/** 闭区间交集；不相交返回 null。 */
export function intersect(a, b) {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return lo <= hi ? [lo, hi] : null;
}

/** 数值是否落在闭区间内。 */
export function containsClosed([lo, hi], x) {
  return lo <= x && x <= hi;
}

/**
 * 由一组“与均值 m 一致”的槽值，求每个槽在几何认证界内的可行域。
 * 两槽一组且只报均值 m 时：x0 + x1 = 2m，未知槽 x 与配对槽 2m-x。
 * @param {number} mean
 * @param {Interval} certified 该区域槽值的认证包络
 * @returns {{ slot0: Interval, slot1: Interval, profiles: Array<[number, number]> }}
 */
export function avgGroupFeasibleSlots(mean, certified) {
  // x0 ∈ certified 且 x1 = 2m - x0 ∈ certified
  const fromPair = [2 * mean - certified[1], 2 * mean - certified[0]];
  const slot0 = intersect(certified, fromPair);
  if (!slot0) throw new Error(`均值 ${mean} 与认证界 [${certified}] 不相容`);
  const slot1 = [2 * mean - slot0[1], 2 * mean - slot0[0]];
  return {
    slot0,
    slot1,
    // 两个代表性剖面：居中剖面与压认证端点的剖面
    profiles: [
      [mean, mean],
      [slot0[0], 2 * mean - slot0[0]],
    ],
  };
}

/** 稳定的字符串哈希（用于合成试件的确定性伪随机）。 */
export function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 确定性伪随机数生成器（mulberry32）。 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
