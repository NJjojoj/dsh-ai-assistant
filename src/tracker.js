/**
 * 会话级状态跟踪。
 *
 * 这里存的全是**内存缓存**，不是事实来源：事实来源是会话事件日志（见
 * `projection.js`）。缓存存在的理由只有一个——`turn-stopping` 在轮次边界被
 * await，此时再回放事件日志太慢，所以边收事件边记。
 *
 * 三张 WeakMap 都以 session 为键，会话销毁即回收，不会跨会话串味。
 *
 * @module dsh-ai-assistant/tracker
 */

import { isVerificationTool, textOfMessage } from './scan.js';

/**
 * 建一个空的跟踪器。
 *
 * 用闭包而不是类，是为了避免调用方解构方法后 `this` 丢失——这个模块的每个
 * 方法都会被单独传进回调。
 *
 * @returns 跟踪器实例。
 */
export function createTracker() {
  /** session → 最新一条 assistant 回复（turn / step / text）。 */
  const replies = new WeakMap();
  /** session → 当前轮号，由 turn/start 维护。 */
  const turns = new WeakMap();
  /** session → Set<轮号>，记录哪些轮跑过验证命令。 */
  const verified = new WeakMap();
  /** session → { turn, count }，当前轮的工具调用次数。 */
  const calls = new WeakMap();
  /** session → { turn, count }，当前轮已纠正次数。 */
  const steers = new WeakMap();
  /** session → count，轮号未知时的工具调用桶（见 recordTool）。 */
  const unknownCalls = new WeakMap();
  /** session → true，轮号未知时跑过验证命令（见 recordTool）。 */
  const unknownVerified = new WeakSet();

  return {
    /**
     * 消化一条会话事件。
     *
     * 只关心两类：`turn/start` 换轮号，`assistant/message` 换最新回复。
     * 其余事件直接忽略，保持 `apply` 式的零成本。
     *
     * @param session - 会话对象。
     * @param event - 会话事件。
     */
    observe(session, event) {
      if (event.type === 'turn/start') {
        const turn = event.data?.turn;
        if (typeof turn === 'number') turns.set(session, turn);
        return;
      }
      if (event.type !== 'assistant/message') return;

      const data = event.data ?? {};
      // 兜底：有些轮次没发 turn/start（比如会话恢复后接续的轮次）。assistant
      // 消息自带轮号，用它回填，否则这一轮的 R4 计数与 R10 证据会全盲。
      // 回填的同时把「未知桶」滚入这个轮号——桶里的计数发生在回填之前，
      // 全都属于这条消息揭示的轮次，滚过去才算得上完整。
      if (typeof data.turn === 'number' && turns.get(session) !== data.turn) {
        turns.set(session, data.turn);
        const carry = unknownCalls.get(session);
        if (carry !== undefined) {
          unknownCalls.delete(session);
          calls.set(session, { turn: data.turn, count: carry });
        }
        if (unknownVerified.has(session)) {
          unknownVerified.delete(session);
          let set = verified.get(session);
          if (set === undefined) {
            set = new Set();
            verified.set(session, set);
          }
          set.add(data.turn);
        }
      }
      const text = textOfMessage(data.message);
      // 纯工具调用的消息没有文本块，不覆盖上一条有内容的回复。
      if (text.length === 0) return;
      replies.set(session, { turn: data.turn, step: data.step, text });
    },

    /**
     * 记一次工具调用。
     *
     * 同时服务两个判据：R4 数调用次数，R10 判断本轮有没有真跑过验证命令。
     *
     * 若该轮连 turn 号都拿不到（turn/start 与 assistant/message 都没发过），
     * 计数落入「未知轮」桶：`toolCount` / `hasVerified` 在查不到轮号记录时会
     * 读取这个桶，避免整轮盲区。正常会话不会走到这个分支。
     *
     * @param session - 会话对象。
     * @param toolName - 工具名。
     * @param isVerification - 判断是否验证工具的谓词；缺省用 scan.js 的基础清单。
     */
    recordTool(session, toolName, isVerification = isVerificationTool) {
      const turn = turns.get(session);

      if (typeof turn !== 'number') {
        unknownCalls.set(session, (unknownCalls.get(session) ?? 0) + 1);
        if (typeof isVerification === 'function' ? isVerification(toolName) : isVerificationTool(toolName)) {
          unknownVerified.add(session);
        }
        return;
      }

      const record = calls.get(session);
      if (record !== undefined && record.turn === turn) record.count += 1;
      else calls.set(session, { turn, count: 1 });

      const verdict = typeof isVerification === 'function' ? isVerification(toolName) : isVerificationTool(toolName);
      if (!verdict) return;
      let set = verified.get(session);
      if (set === undefined) {
        set = new Set();
        verified.set(session, set);
      }
      set.add(turn);
    },

    /**
     * 读最新一条回复。
     *
     * @param session - 会话对象。
     * @returns 回复记录，或 undefined。
     */
    reply(session) {
      return replies.get(session);
    },

    /**
     * 该轮有没有跑过验证命令。
     *
     * @param session - 会话对象。
     * @param turn - 轮号。
     * @returns 是否跑过。
     */
    hasVerified(session, turn) {
      // 轮号全程未知时退回「未知桶」：只要它跑过验证命令就放行 R10。
      if (turns.get(session) === undefined) return unknownVerified.has(session);
      const set = verified.get(session);
      return set !== undefined && set.has(turn);
    },

    /**
     * 该轮的工具调用次数。
     *
     * 轮号全程未知时读「未知桶」的累计值（见 recordTool）。
     *
     * @param session - 会话对象。
     * @param turn - 轮号。
     * @returns 次数，无记录时为 0。
     */
    toolCount(session, turn) {
      if (turns.get(session) === undefined) return unknownCalls.get(session) ?? 0;
      const record = calls.get(session);
      return record !== undefined && record.turn === turn ? record.count : 0;
    },

    /**
     * 该轮已纠正次数。
     *
     * @param session - 会话对象。
     * @param turn - 轮号。
     * @returns 次数，无记录时为 0。
     */
    steerCount(session, turn) {
      const record = steers.get(session);
      return record !== undefined && record.turn === turn ? record.count : 0;
    },

    /**
     * 记一次纠正。
     *
     * @param session - 会话对象。
     * @param turn - 轮号。
     */
    bumpSteer(session, turn) {
      const record = steers.get(session);
      const count = record !== undefined && record.turn === turn ? record.count : 0;
      steers.set(session, { turn, count: count + 1 });
    },
  };
}

/**
 * 在 `tools/pre-execute` 上挂工具调用计数。
 *
 * 关键在 `await next()`：拿到的是**最终决策**。被 gate deny 或 cancel 的调用
 * 并没有真正执行，不能计入 R4 的工具调用次数——否则硬闸越严，「多步任务」的
 * 判定就越容易误报（每拦一次反而多算一次）。
 *
 * 这条监听器注册在第 3 层之前，这样它的 next() 才包含 gate 的决策。
 *
 * @param ctx - 插件上下文。
 * @param tracker - 跟踪器实例。
 * @param options - 可选项。
 * @param options.isVerification - 验证工具谓词；缺省用 scan.js 的基础清单。
 * @returns disposer。
 */
export function installToolTracker(ctx, tracker, { isVerification } = {}) {
  return ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next();
    const blocked = decision?.kind === 'deny' || decision?.kind === 'cancel';
    const session = exec.agent?.session;
    if (!blocked && session !== undefined) {
      tracker.recordTool(session, exec?.name, isVerification);
    }
    return decision;
  });
}
