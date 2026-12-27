/**
 * AI 助手 —— DSH 交付前自检闸门。
 *
 * 把「交付前自检」从「依赖 agent 自觉调用技能」改为内核侧三层机制：
 *
 *   1. systemPrompt.section()  16 条铁律常驻系统提示，生成前就在场（零噪音）
 *   2. agent/turn-stopping     轮次将关时复查最新一条回复 + 待办台账 + 验证证据
 *   3. tools/pre-execute       对 present 交付动作硬闸（唯一能真拒的点）
 *
 * 设计约束（每条都有踩坑依据，改之前先读）：
 *
 *   - 只扫**最新一条** assistant/message，不重扫历史。重扫历史会把早已交付的
 *     内容反复判违规，并让 steer 失去收敛点。
 *   - 排除代码块、引用块、闸门快照段。这类文本本身就在描述违规词（例如「无
 *     '你告诉我'」），不排除会 100% 命中每一条合规回复，直接死循环。
 *   - 每轮最多 steer 一次，超限 fail-open 放行并记日志。agent/turn-stopping 是
 *     serial 且在轮次边界 await，无限 steer 会卡死整轮。
 *   - 默认 mode=warn（只记录不纠正）。没有误报率数据就强制，等于拿用户当测试集。
 *
 * 诚实边界：R1/R2/R3/R6/R8/R9/R11/R12/R13 需要理解任务语义才能判断，正则和投影
 * 都做不到。插件只把它们写进常驻铁律让模型自查，不做自动判定，也不对外宣称
 * 「内核强制拦截」——那正是它要防的「用声明替代实际扫描」。
 *
 * @module dsh-ai-assistant
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import z from '@deepseek-ai/schemastery';
import { renderRules } from './rules.js';
import {
  claimsCompletion,
  claimsVerified,
  isVerificationTool,
  scan,
  stripIgnored,
  textOfMessage,
} from './scan.js';

/** Stable Loader identity. */
export const name = 'ai-assistant';

/** Services this plugin needs. */
export const inject = ['systemPrompt', 'sessionProjections'];

/** 交付动作的工具名（dsh-tool-present 注册的 `present`）。 */
const PRESENT_TOOL = 'present';

/** 常驻规则段的排序位，落在 PLAN_POLICY(500) 与 TEAM_POLICY(600) 之间。 */
const SECTION_ORDER = 550;

/** 该 section 的稳定名，其他插件可按名覆盖或退役。 */
const SECTION_NAME = 'plugin:ai-assistant:delivery-gate';

/** 待办台账投影的键。 */
const PROJECTION_KEY = 'aiAssistantGate';

/**
 * 插件配置。
 *
 * 默认值按「先观察后强制」设计：mode=warn，其余全开。用户在自己的 patch 层改。
 */
export const Config = z.object({
  mode: z.string().default('warn').description('off | warn | enforce'),
  maxSteersPerTurn: z.number().default(1).description('每轮最多纠正次数，超限放行'),
  gatePresent: z.boolean().default(true).description('对 present 交付动作做硬闸'),
  checkD1: z.boolean().default(true).description('R15 责任转嫁'),
  checkD3: z.boolean().default(true).description('最优步隐藏'),
  checkD4: z.boolean().default(true).description('伪阻断提问'),
  checkD5: z.boolean().default(true).description('尾巴豁免'),
  checkD10: z.boolean().default(true).description('R16 沟通准确'),
  checkProgress: z.boolean().default(true).description('R5 台账与进度对齐'),
  checkEvidence: z.boolean().default(true).description('R10 无证据宣称验证'),
  progressToolThreshold: z.number().default(5).description('R4 判据：本轮工具调用达到几次才算多步任务'),
  allowPatterns: z.array(z.string()).default([]).description('追加的正则放行模式'),
});

/**
 * 规范化 mode，认不出的值一律回落到 warn（不静默变成 enforce）。
 *
 * @param value - 配置值。
 * @returns 'off' | 'warn' | 'enforce'。
 */
function normalizeMode(value) {
  return value === 'off' || value === 'enforce' ? value : 'warn';
}

/**
 * 待办台账投影的 state schema。
 *
 * 投影层对 `stateSchema` 的运行时用法只有一个：反序列化已落盘的状态时调用
 * `.parse(value)`。插件目录解析不到 zod（它不在 DSH 的 @deepseek-ai 命名空间下），
 * 所以这里提供一个只实现 `parse` 的最小 schema——它必须自己校验，不能假设输入干净。
 */
const gateStateSchema = {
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
 * 安装三层机制。
 *
 * @param ctx - 插件上下文。
 * @param config - 已校验的配置。
 */
export function apply(ctx, config) {
  const mode = normalizeMode(config.mode);
  const maxSteers = Number.isFinite(config.maxSteersPerTurn)
    ? Math.max(0, Math.floor(config.maxSteersPerTurn))
    : 1;
  const toolThreshold = Number.isFinite(config.progressToolThreshold)
    ? Math.max(1, Math.floor(config.progressToolThreshold))
    : 5;
  const scanOptions = {
    allowPatterns: config.allowPatterns ?? [],
    checkD1: config.checkD1,
    checkD3: config.checkD3,
    checkD4: config.checkD4,
    checkD5: config.checkD5,
    checkD10: config.checkD10,
  };

  // ---- 第 1 层：16 条铁律常驻 ----
  // 无论 mode 如何都注册：这是零成本的预防，且 mode=off 也不该让模型失去准则。
  const rulesText = renderRules();
  ctx.effect(() => ctx.systemPrompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: rulesText }));

  // ---- 待办台账投影：跨会话进度从这里重建 ----
  const projectionReady = ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: gateStateSchema,
    init: () => ({ todos: null }),
    apply: (state, event) => {
      if (event.type !== 'todo/write') return state;
      const todos = Array.isArray(event.data?.todos) ? event.data.todos : [];
      return { todos };
    },
  });

  /** 每个 session 最新一条 assistant 回复。 */
  const latest = new WeakMap();
  /** 每个 session 当前轮号（由 turn/start 维护）。 */
  const currentTurn = new WeakMap();
  /** 每个 session 已执行过验证命令的轮号集合。 */
  const verifiedTurns = new WeakMap();
  /** 每个 session 当前轮的工具调用次数（R4 的判据来源）。 */
  const toolCounts = new WeakMap();
  /** 每轮已纠正次数。 */
  const steers = new WeakMap();

  ctx.effect(() => {
    const off = ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') {
        const turn = event.data?.turn;
        if (typeof turn === 'number') currentTurn.set(session, turn);
        return;
      }
      if (event.type !== 'assistant/message') return;
      const data = event.data ?? {};
      const text = textOfMessage(data.message);
      if (text.length === 0) return;
      latest.set(session, { turn: data.turn, step: data.step, text });
    });
    return off;
  });

  // 记录本轮是否真的跑过验证命令（R10 判据），以及本轮调用了多少次工具（R4 判据）。
  ctx.effect(() => {
    const off = ctx.on('tools/pre-execute', (exec, next) => {
      const session = exec.agent?.session;
      const turn = session === undefined ? undefined : currentTurn.get(session);
      if (session !== undefined && typeof turn === 'number') {
        const record = toolCounts.get(session);
        if (record !== undefined && record.turn === turn) record.count += 1;
        else toolCounts.set(session, { turn, count: 1 });

        if (isVerificationTool(exec?.name)) {
          let set = verifiedTurns.get(session);
          if (set === undefined) {
            set = new Set();
            verifiedTurns.set(session, set);
          }
          set.add(turn);
        }
      }
      return next();
    });
    return off;
  });

  // ---- 第 2 层：轮次将关时复查 ----
  ctx.effect(() => {
    const off = ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
      if (mode === 'off') return;
      const session = agent?.session;
      if (session === undefined) return;

      const record = latest.get(session);
      if (record === undefined || record.turn !== turn) return;

      const body = stripIgnored(record.text);
      if (body.trim().length === 0) return;

      const hits = scan(record.text, scanOptions);

      // R4：多步任务却没有待办台账。R5：台账还有未完成项，却在回复里说已完成。
      if (config.checkProgress) {
        let todos = null;
        try {
          const handle = await projectionReady;
          todos = handle.stateOf(session)?.todos ?? null;
        } catch {
          todos = null;
        }

        const unfinished = (todos ?? []).filter((todo) => todo.status !== 'completed');
        if (unfinished.length > 0 && claimsCompletion(body)) {
          hits.push({
            key: 'r5',
            label: '台账与进度不符',
            hint: `待办还有 ${unfinished.length} 项未完成，回复却说已完成`,
          });
        }

        const used = toolCounts.get(session);
        if (todos === null && used !== undefined && used.turn === turn && used.count >= toolThreshold) {
          hits.push({
            key: 'r4',
            label: '多步任务没有待办台账',
            hint: `本轮已调用 ${used.count} 次工具，但没用 todo_write 维护进度`,
          });
        }
      }

      // R10：宣称验证通过，但本轮没跑过验证命令。
      if (config.checkEvidence && claimsVerified(body)) {
        const verified = verifiedTurns.get(session);
        if (verified === undefined || !verified.has(turn)) {
          hits.push({
            key: 'r10',
            label: '无证据宣称验证通过',
            hint: '本轮没有执行验证命令，却宣称验证通过',
          });
        }
      }

      if (hits.length === 0) return;

      const summary = hits.map((hit) => `${hit.label}（${hit.hint}）`).join('；');

      if (mode === 'warn') {
        ctx.logger?.info?.(`ai-assistant: 第 ${turn} 轮命中 ${summary}（warn 模式，不纠正）`);
        return;
      }

      const used = steers.get(session);
      const count = used !== undefined && used.turn === turn ? used.count : 0;
      if (count >= maxSteers) {
        ctx.logger?.warn?.(`ai-assistant: 第 ${turn} 轮已达纠正上限 ${maxSteers}，放行（命中 ${summary}）`);
        return;
      }
      steers.set(session, { turn, count: count + 1 });

      ctx.logger?.info?.(`ai-assistant: 第 ${turn} 轮命中 ${summary}，已要求纠正`);
      agent.steer(
        createUserMessage({
          content: [
            {
              type: 'text',
              text: [
                `[交付前自检] 上一条回复命中：${summary}。`,
                '请修正后重新交付：把能自己做的事做完、把已判明的最优步骤直接执行、把最后一段也检查一遍；',
                '宣称验证通过时附上命令、退出码与关键输出；待办还有未完成项就不要说已完成。',
                '确实需要用户决定的高风险或不可逆动作可以保留，但要写清影响与回滚方式。',
              ].join(''),
            },
          ],
          source: { kind: 'ai-assistant' },
        }),
      );
    });
    return off;
  });

  // ---- 第 3 层：交付动作硬闸 ----
  ctx.effect(() => {
    const off = ctx.on('tools/pre-execute', (exec, next) => {
      if (mode !== 'enforce' || !config.gatePresent) return next();
      if (exec?.name !== PRESENT_TOOL) return next();

      const args = exec.arguments ?? {};
      const record = latest.get(exec.agent?.session);
      const candidates = [record?.text, args.description, args.summary].filter(
        (value) => typeof value === 'string' && value.length > 0,
      );
      for (const text of candidates) {
        const hits = scan(text, scanOptions);
        if (hits.length === 0) continue;
        const summary = hits.map((hit) => `${hit.label}（${hit.hint}）`).join('；');
        ctx.logger?.warn?.(`ai-assistant: present 被拦下，命中 ${summary}`);
        return {
          kind: 'deny',
          reason: `交付前自检未通过：${summary}。先完成被延后的步骤，或去掉转嫁表述后再交付。`,
        };
      }
      return next();
    });
    return off;
  });
}
