/**
 * 待办台账投影——跨会话进度的唯一事实来源。
 *
 * 状态是纯 JSON，从 `todo/write` 事件重建。换会话、换模型、重启都不丢，
 * 因为它不是插件自己攒的，而是从会话事件日志推导出来的。
 *
 * @module dsh-ai-assistant/projection
 */

/** 投影键。同一 profile 里必须唯一。 */
export const PROJECTION_KEY = 'aiAssistantGate';

/** 当前状态版本。改字段或改 fold 语义时必须 +1。 */
export const PROJECTION_STATE_VERSION = 1;

/**
 * 状态 schema。
 *
 * 投影层对 `stateSchema` 的运行时用法只有一个：反序列化已落盘的状态时调用
 * `.parse(value)`。插件目录解析不到 zod（它不在 DSH 的 @deepseek-ai 命名空间下），
 * 所以这里提供一个只实现 `parse` 的最小 schema——它必须自己校验，不能假设输入干净。
 *
 * @type {{ parse: (value: unknown) => { todos: Array<{content: string, status: string}> | null } }}
 */
export const gateStateSchema = {
  parse(value) {
    const raw = value?.todos;
    if (raw === null || raw === undefined) return { todos: null };
    if (!Array.isArray(raw)) {
      throw new TypeError('aiAssistantGate: todos must be an array or null');
    }
    const todos = raw
      .filter((item) => item && typeof item.content === 'string' && typeof item.status === 'string')
      .map((item) => ({ content: item.content, status: item.status }));
    return { todos };
  },
};

/**
 * 注册待办台账投影。
 *
 * `apply` 是纯函数：非 `todo/write` 事件一律原样返回同一引用，投影缓存因此可以
 * 跳过未变化的节点。
 *
 * @param ctx - 插件上下文。
 * @returns 投影句柄（thenable，可 await）。
 */
export function registerProjection(ctx) {
  return ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateVersion: PROJECTION_STATE_VERSION,
    stateSchema: gateStateSchema,
    init: () => ({ todos: null }),
    apply: (state, event) => {
      if (event.type !== 'todo/write') return state;
      const todos = Array.isArray(event.data?.todos) ? event.data.todos : [];
      return { todos };
    },
  });
}

/**
 * 读当前待办台账。
 *
 * 投影还没就绪或读失败时返回 null——调用方据此按「没有台账」处理，不抛出。
 *
 * @param projectionReady - registerProjection 的返回值。
 * @param session - 会话对象。
 * @returns 待办数组，或 null。
 */
export async function readTodos(projectionReady, session) {
  try {
    const handle = await projectionReady;
    return handle.stateOf(session)?.todos ?? null;
  } catch {
    return null;
  }
}
