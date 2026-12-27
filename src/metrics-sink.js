/**
 * 指标落盘 sink——独立于 DSH 运行时的可测实现。
 *
 * 从 `index.js` 抽出来是因为测试要直接实例化 sink：index.js 顶层 import 了
 * `@deepseek-ai/dsh-llm`，离线解析不到。这里只依赖 node:fs 与 metrics.js，
 * 文件系统操作通过参数注入，测试可以换成内存假件。
 *
 * 轮转：主文件达到 `maxBytes` 时把旧文件改名成 `.1`（已有的 `.1` 先删——
 * 只保留一份旧档，更老的直接丢弃），新写入继续追加到空出来的主文件。
 * fail-open 是硬要求：目录建不了、盘写不进、轮转失败，都不能影响复查
 * 主流程——指标是观察数据，不是闸门本身。序列化失败（hitLine 返回 null）
 * 同样跳过。
 *
 * 写入按 Promise 链串行化（`queue`）：append 与轮转中的 rename/delete 永远
 * 一次跑一个，不会出现「半个文件被改名」的竞态。
 *
 * @module dsh-ai-assistant/metrics-sink
 */

import { mkdir, appendFile, stat, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hitLine, rotatedPath, shouldRotate, normalizeMaxBytes } from './metrics.js';

/**
 * 建 metrics sink：每次命中追加一行 JSONL，文件超限时轮转。
 *
 * @param {string} path - JSONL 文件路径。
 * @param {object} [options] - 可选项。
 * @param {number} [options.maxBytes] - 轮转上限（字节），默认 1 MB。
 * @returns (entry) => void；path 为空串时返回空操作。
 */
export function createMetricsSink(path, options = {}) {
  if (typeof path !== 'string' || path.length === 0) return () => {};
  // 清洗交给纯函数：缺省/非法回落默认，显式 0/负数=关闭轮转（原样保留）。
  const maxBytes = normalizeMaxBytes(options.maxBytes);
  // 目录只需建一次：缓存 mkdir 的 Promise，后续命中直接等同一个句柄。
  const ready = mkdir(dirname(path), { recursive: true }).catch(() => {
    throw new Error(`ai-assistant metrics: cannot create ${dirname(path)}`);
  });
  // eager 挂一个空 catch：mkdir 失败且此后一次写入都没有时，避免未处理的
  // promise rejection 在 Node ≥ 15 直接崩进程——fail-open 是硬要求。
  ready.catch(() => {});
  // 串行化队列：每一步都等上一步落定，失败只丢当步、不断链。
  let queue = Promise.resolve();
  return (entry) => {
    const line = hitLine(entry);
    if (line === null) return;
    queue = queue
      .then(async () => {
        await ready;
        // 轮转判定放在写入前：拿到当前大小，超限就滚。
        const size = await stat(path).then((s) => s.size).catch(() => Number.NaN);
        if (shouldRotate(size, maxBytes)) {
          const old = rotatedPath(path);
          await unlink(old).catch(() => {});
          await rename(path, old).catch(() => {});
          // rename 失败（如被占用）就照常追加：顶多这轮不滚，下轮再试。
        }
        await appendFile(path, `${line}\n`, 'utf8');
      })
      .catch(() => {
        // 刻意的静默 fail-open：落盘或轮转失败只丢这一条指标，不抛出、不断链。
        // sink 层没有 logger（纯函数可测），调用方在 index.js 里可自行观测文件
        // 停止增长来发现异常；打点是观察数据，静默降级优于让复查流程受影响。
      });
  };
}
