/**
 * 配置归一化。
 *
 * 这两个函数都不依赖 DSH 运行时，所以单独放一个模块：它们能被
 * `node test/run.mjs` 直接测，不用为了测一个 clamp 去启动整个宿主。
 *
 * @module dsh-ai-assistant/config
 */

/**
 * 规范化 mode，认不出的值一律回落到 warn（不静默变成 enforce）。
 *
 * 宁可少拦也不能多拦：把未知值当成 enforce 会让插件开始拒绝交付。
 *
 * @param value - 配置值。
 * @returns 'off' | 'warn' | 'enforce'。
 */
export function normalizeMode(value) {
  return value === 'off' || value === 'enforce' ? value : 'warn';
}

/**
 * 把配置里的数字收敛成安全的正整数。
 *
 * 配置层已经校验过类型，这里只是防止 NaN / 负数 / 小数漏进来。
 *
 * @param value - 配置值。
 * @param fallback - 兜底值。
 * @param min - 允许的最小值。
 * @returns 收敛后的整数。
 */
export function clampInteger(value, fallback, min) {
  return Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;
}
