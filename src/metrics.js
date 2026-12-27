/**
 * 命中指标——warn 阶段攒误报率数据的纯函数层。
 *
 * 这个文件不导入任何东西，也不碰文件系统：落盘由 `index.js` 注入的 sink 负责。
 * 「记录什么」与「怎么写」分离，是为了让 JSONL 的行格式与汇总逻辑能离线回归。
 *
 * 设计要点：
 *   - 每条命中一行 JSON，追加写。不建索引、不建库——两周的量不到 1 MB。
 *   - 记录「命中的原始片段」而不是只记 key：事后判断误报，靠的是原文而不是计数。
 *   - 片段截断到 160 字符并去掉换行，保证一行一条，`summarize` 能逐行 parse。
 *
 * @module dsh-ai-assistant/metrics
 */

/** 单条记录里片段的最大长度。 */
export const SNIPPET_MAX = 160;

/** 指标文件默认轮转上限（字节）：约两周中等强度的量。 */
export const METRICS_MAX_BYTES_DEFAULT = 1_000_000;

/**
 * 轮转目标路径：主文件超限时滚动到这里。
 *
 * @param path - 主 JSONL 路径。
 * @returns `${path}.1`。
 */
export function rotatedPath(path) {
  return `${path}.1`;
}

/**
 * 是否该轮转。达到或超过上限就滚——边界上宁可早滚，避免长期贴着上限。
 *
 * fail-safe：maxBytes 非正数或非法、size 未知（NaN），一律不轮转，照常追加。
 *
 * @param size - 当前文件字节数；读不到时传 NaN。
 * @param maxBytes - 轮转上限。
 * @returns 是否轮转。
 */
export function shouldRotate(size, maxBytes) {
  const max = Number(maxBytes);
  if (!Number.isFinite(max) || max <= 0) return false;
  return Number.isFinite(size) && size >= max;
}

/**
 * 归一化轮转上限。
 *
 * 三种输入三种去向：
 *   - 缺省（undefined/null/空串）→ 回落默认值；
 *   - 显式 0 或负数 → 原样保留：这是「关闭轮转」，`shouldRotate` 对非正数恒 false；
 *   - 其余非法值（NaN、非数字串等）→ 回落默认值。
 *
 * @param value - 配置传入的上限。
 * @returns 清洗后的数字。
 */
export function normalizeMaxBytes(value) {
  if (value === undefined || value === null || value === '') return METRICS_MAX_BYTES_DEFAULT;
  const n = Number(value);
  return Number.isFinite(n) ? n : METRICS_MAX_BYTES_DEFAULT;
}

/**
 * 压平一段文本为一行：去换行、去首尾空白、截断。
 *
 * @param text - 原始文本。
 * @returns 单行安全字符串。
 */
export function flattenSnippet(text) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > SNIPPET_MAX ? `${flat.slice(0, SNIPPET_MAX)}…` : flat;
}

/**
 * 构造一条 JSONL 行（不含结尾换行符）。
 *
 * @param entry - 命中信息。
 * @param entry.time - ISO 时间串。
 * @param entry.mode - 'warn' | 'enforce'。
 * @param entry.turn - 轮号。
 * @param entry.hits - 命中项数组（scan() 的返回值形状）。
 * @param entry.snippet - 命中回复的原始片段。
 * @param entry.toolCount - 该轮工具调用次数。
 * @param entry.steered - 本条是否触发了 steer。
 * @param entry.type - 记录类型：'hit'（默认，命中）或 'praise'（干净交付点赞）。
 * @returns JSON 字符串；entry 无法序列化时返回 null（调用方跳过）。
 */
export function hitLine(entry) {
  // 整体不是对象时直接 null：调用方（sink）按「丢一条指标」处理，不抛错。
  if (entry === null || typeof entry !== 'object') return null;
  const { time, mode, turn, hits, snippet, toolCount, steered, type } = entry;
  try {
    const list = Array.isArray(hits)
      ? hits.filter((hit) => hit && typeof hit === 'object')
      : [];
    return JSON.stringify({
      time: typeof time === 'string' ? time : new Date().toISOString(),
      mode: mode ?? 'unknown',
      turn: Number.isFinite(turn) ? turn : null,
      keys: list.map((hit) => hit?.key).filter(Boolean),
      labels: list.map((hit) => hit?.label).filter(Boolean),
      snippet: flattenSnippet(snippet),
      toolCount: Number.isFinite(toolCount) ? toolCount : null,
      steered: steered === true,
      type: type === 'praise' ? 'praise' : 'hit',
    });
  } catch {
    return null;
  }
}

/**
 * 汇总 JSONL 行：按 key 出命中次数、按 mode 出分布。
 *
 * 坏行（无法 parse、非对象）跳过不抛错——落盘侧可能出现半行写入。
 *
 * @param lines - JSONL 文本或行数组。
 * @returns { total, byKey, byMode, steered, praises } 汇总对象；praises 是干净交付点赞条数。
 */
export function summarize(lines) {
  const rows = [];
  const raw = Array.isArray(lines) ? lines : String(lines ?? '').split(/\r?\n/);
  for (const line of raw) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row === 'object') rows.push(row);
    } catch {
      // 半行写入或手改坏行，跳过。
    }
  }

  const byKey = {};
  const byMode = {};
  let steered = 0;
  let praises = 0;
  for (const row of rows) {
    byMode[row.mode] = (byMode[row.mode] ?? 0) + 1;
    if (row.steered === true) steered += 1;
    // 点赞行与命中行同一行格式，靠 type 区分：只计 praise 行，命中行不计。
    if (row.type === 'praise') praises += 1;
    for (const key of Array.isArray(row.keys) ? row.keys : []) {
      byKey[key] = (byKey[key] ?? 0) + 1;
    }
  }

  return { total: rows.length, byKey, byMode, steered, praises };
}
