/**
 * 第 2 层：轮次将关时复查。
 *
 * 在 `agent/turn-stopping` 里读**最新一条**回复，叠加待办台账与验证证据，
 * 命中就按 mode 决定只记日志还是要求模型重做。
 *
 * 三条硬约束，改之前先读：
 *   - 只扫最新一条，不重扫历史。重扫会把早已交付的内容反复判违规，steer 失去收敛点。
 *   - 每轮最多纠正 `maxSteers` 次，超限 fail-open 放行。这个事件在轮次边界被
 *     await，无限 steer 会卡死整轮。
 *   - 校验走 `scan()`，它会先剔除代码块、引用块与闸门快照段，否则每条合规回复
 *     都会因为描述了违规词而 100% 命中。
 *
 * @module dsh-ai-assistant/review
 */

import { readTodos } from './projection.js';
import { claimsCompletion, claimsVerified, scan, stripIgnored } from './scan.js';

/**
 * 拼一条面向模型的纠正指令。
 *
 * 不在这里直接 import `createUserMessage`：那会把整个模块绑到 DSH 运行时上，
 * 测试环境解析不到 `@deepseek-ai/dsh-llm`。消息构造由调用方注入，模块只负责
 * 判据与流程——这样它能在 `node test/run.mjs` 里被直接测。
 *
 * @param summary - 命中项摘要。
 * @returns 可注入的用户消息。
 */
export function correctionText(summary) {
  return [
    `[交付前自检] 上一条回复命中：${summary}。`,
    '请修正后重新交付：把能自己做的事做完、把已判明的最优步骤直接执行、把最后一段也检查一遍；',
    '宣称验证通过时附上命令、退出码与关键输出；待办还有未完成项就不要说已完成。',
    '确实需要用户决定的高风险或不可逆动作可以保留，但要写清影响与回滚方式。',
  ].join('');
}

/**
 * 收集一条回复命中的全部判据。
 *
 * 纯计算 + 一次投影读，不做副作用。
 *
 * @param params - 判据来源。
 * @param params.session - 会话对象。
 * @param params.turn - 轮号。
 * @param params.body - 已剔除忽略段落的正文。
 * @param params.options - 扫描开关、阈值与跟踪器。
 * @returns 命中项数组。
 */
async function collectHits({ session, turn, body, options }) {
  const { scanOptions = {}, tracker, projectionReady, config = {}, toolThreshold = 5 } = options;
  const hits = scan(body, scanOptions);

  if (config.checkProgress) {
    const todos = await readTodos(projectionReady, session);

    // R5：台账还有未完成项，回复却说已完成。
    const unfinished = (todos ?? []).filter((todo) => todo.status !== 'completed');
    if (unfinished.length > 0 && claimsCompletion(body)) {
      hits.push({
        key: 'r5',
        label: '台账与进度不符',
        hint: `待办还有 ${unfinished.length} 项未完成，回复却说已完成`,
      });
    }

    // R4：工具调用已经够多，却从没建过台账。
    const count = tracker.toolCount(session, turn);
    if (todos === null && count >= toolThreshold) {
      hits.push({
        key: 'r4',
        label: '多步任务没有待办台账',
        hint: `本轮已调用 ${count} 次工具，但没用 todo_write 维护进度`,
      });
    }
  }

  // R10：宣称验证通过，本轮却没跑过验证命令。
  if (config.checkEvidence && claimsVerified(body) && !tracker.hasVerified(session, turn)) {
    hits.push({
      key: 'r10',
      label: '无证据宣称验证通过',
      hint: '本轮没有执行验证命令，却宣称验证通过',
    });
  }

  return hits;
}

/**
 * 把一次命中交给指标层（fail-open：sink 抛错不影响复查主流程）。
 *
 * `recordHit` 由装配层注入（见 `index.js` 的 `createMetricsSink`）；没有注入时
 * 这里是零成本空操作。
 *
 * @param options - installReview 的 options（含 recordHit / tracker / mode）。
 * @param item - 命中项。
 * @param item.session - 会话对象。
 * @param item.turn - 轮号。
 * @param item.hits - 命中数组。
 * @param item.body - 已剔除忽略段落的正文。
 * @param item.steered - 是否触发了纠正。
 */
function recordHit(options, { session, turn, hits, body, steered }) {
  const record = options.recordHit;
  if (typeof record !== 'function') return;
  try {
    record({
      mode: options.mode,
      turn,
      hits,
      snippet: body,
      toolCount: options.tracker?.toolCount?.(session, turn) ?? null,
      steered,
    });
  } catch {
    // 指标失败不阻断复查。
  }
}

/**
 * 安装复查钩子。
 *
 * @param ctx - 插件上下文。
 * @param options - mode / maxSteers / toolThreshold / scanOptions / config / tracker / projectionReady / buildCorrection。
 * @returns disposer。
 */
export function installReview(ctx, options) {
  const { mode, maxSteers, tracker, buildCorrection } = options;

  return ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    if (mode === 'off') return;
    const session = agent?.session;
    if (session === undefined) return;

    const record = tracker.reply(session);
    if (record === undefined || record.turn !== turn) return;

    const body = stripIgnored(record.text);
    if (body.trim().length === 0) return;

    const hits = await collectHits({ session, turn, body, options });
    if (hits.length === 0) return;

    const summary = hits.map((hit) => `${hit.label}（${hit.hint}）`).join('；');

    if (mode === 'warn') {
      ctx.logger?.info?.(`ai-assistant: 第 ${turn} 轮命中 ${summary}（warn 模式，不纠正）`);
      recordHit(options, { session, turn, hits, body, steered: false });
      return;
    }

    if (tracker.steerCount(session, turn) >= maxSteers) {
      ctx.logger?.warn?.(`ai-assistant: 第 ${turn} 轮已达纠正上限 ${maxSteers}，放行（命中 ${summary}）`);
      recordHit(options, { session, turn, hits, body, steered: false });
      return;
    }

    tracker.bumpSteer(session, turn);
    ctx.logger?.info?.(`ai-assistant: 第 ${turn} 轮命中 ${summary}，已要求纠正`);
    recordHit(options, { session, turn, hits, body, steered: true });
    agent.steer(buildCorrection(summary));
  });
}
