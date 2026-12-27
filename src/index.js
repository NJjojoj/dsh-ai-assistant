/**
 * AI 助手 —— DSH 交付前自检闸门。
 *
 * 把「交付前自检」从「依赖 agent 自觉调用技能」改为内核侧三层机制：
 *
 *   1. systemPrompt.section()  16 条铁律常驻系统提示，生成前就在场（零噪音）
 *   2. agent/turn-stopping     轮次将关时复查最新一条回复 + 待办台账 + 验证证据
 *   3. tools/pre-execute       对 present 交付动作硬闸（唯一能真拒的点）
 *
 * 本文件只做装配：三层各自的实现在 `review.js` / `gate.js`，会话状态缓存在
 * `tracker.js`，跨会话进度的事实来源在 `projection.js`。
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
 * 诚实边界：R1/R2/R3/R6/R8/R9/R11/R12/R13/R14 需要理解任务语义才能判断，正则
 * 和投影都做不到。插件只把它们写进常驻铁律让模型自查，不做自动判定，也不对外
 * 宣称「内核强制拦截」——那正是它要防的「用声明替代实际扫描」。
 *
 * @module dsh-ai-assistant
 */

import { mkdir, appendFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import z from '@deepseek-ai/schemastery';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { clampInteger, normalizeMode } from './config.js';
import { installGate } from './gate.js';
import { hitLine } from './metrics.js';
import { registerProjection } from './projection.js';
import { correctionText, installReview } from './review.js';
import { renderRules } from './rules.js';
import { makeVerificationPredicate } from './scan.js';
import { createTracker, installToolTracker } from './tracker.js';

/** Stable Loader identity. */
export const name = 'ai-assistant';

/** Services this plugin needs. */
export const inject = ['systemPrompt', 'sessionProjections'];

/** 常驻规则段的排序位，落在 PLAN_POLICY(500) 与 TEAM_POLICY(600) 之间。 */
const SECTION_ORDER = 550;

/** 该 section 的稳定名，其他插件可按名覆盖或退役。 */
const SECTION_NAME = 'plugin:ai-assistant:delivery-gate';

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
  verificationTools: z
    .array(z.string())
    .default([])
    .description('追加的验证工具名（如 cua_run_code）；验证命令证据（R10）认这些工具'),
  metrics: z.boolean().default(true).description('命中记录写入 JSONL，供 warn 阶段攒误报率数据'),
  metricsPath: z
    .string()
    .default('')
    .description('指标文件路径；留空用 ~/.dsh/metrics/ai-assistant.jsonl'),
  praise: z.boolean().default(true).description('干净交付点赞：零命中且有实质内容的回复记一条 praise 指标'),
});

/**
 * 建 metrics sink：每次命中追加一行 JSONL。
 *
 * fail-open 是硬要求：目录建不了、盘写不进，都不能影响复查主流程——指标是
 * 观察数据，不是闸门本身。序列化失败（hitLine 返回 null）同样跳过。
 *
 * @param {string} path - JSONL 文件路径。
 * @returns (entry) => void；path 为空串时返回空操作。
 */
export function createMetricsSink(path) {
  if (typeof path !== 'string' || path.length === 0) return () => {};
  // 目录只需建一次：缓存 mkdir 的 Promise，后续命中直接等同一个句柄。
  const ready = mkdir(dirname(path), { recursive: true }).catch(() => {
    throw new Error(`ai-assistant metrics: cannot create ${dirname(path)}`);
  });
  return (entry) => {
    const line = hitLine(entry);
    if (line === null) return;
    void ready
      .then(() => appendFile(path, `${line}\n`, 'utf8'))
      .catch(() => {
        // 落盘失败只丢这一条指标，不抛出。
      });
  };
}

/** metricsPath 留空时的默认落点。 */
export function defaultMetricsPath() {
  return resolve(homedir(), '.dsh', 'metrics', 'ai-assistant.jsonl');
}

/**
 * 安装三层机制。
 *
 * @param ctx - 插件上下文。
 * @param config - 已校验的配置。
 */
export function apply(ctx, config) {
  const mode = normalizeMode(config.mode);
  const maxSteers = clampInteger(config.maxSteersPerTurn, 1, 0);
  const toolThreshold = clampInteger(config.progressToolThreshold, 5, 1);

  const scanOptions = {
    allowPatterns: config.allowPatterns ?? [],
    checkD1: config.checkD1,
    checkD3: config.checkD3,
    checkD4: config.checkD4,
    checkD5: config.checkD5,
    checkD10: config.checkD10,
  };

  const tracker = createTracker();

  // ---- 第 1 层：16 条铁律常驻 ----
  // 无论 mode 如何都注册：这是零成本的预防，且 mode=off 也不该让模型失去准则。
  const rulesText = renderRules();
  ctx.effect(() => ctx.systemPrompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: rulesText }));

  // ---- 跨会话进度：从会话事件日志重建，不靠插件内存 ----
  const projectionReady = registerProjection(ctx);

  // ---- 会话事件 → 跟踪器（最新回复、当前轮号）----
  ctx.effect(() => ctx.on('session/event', (session, event) => tracker.observe(session, event)));

  // ---- 工具调用 → 跟踪器（R4 计数、R10 证据）----
  // 这条永远注册，与 mode 无关：warn 模式也要能把数据攒起来供日志判断。
  // 注册在第 3 层之前，这样它的 await next() 才包含 gate 的最终决策——
  // 被 deny 的调用没有真正执行，不计入 R4 的调用次数。
  // 验证谓词 = 基础清单 + 用户追加的 verificationTools。
  ctx.effect(() =>
    installToolTracker(ctx, tracker, {
      isVerification: makeVerificationPredicate(config.verificationTools ?? []),
    }),
  );

  // ---- 第 2 层：轮次将关时复查 ----
  ctx.effect(() =>
    installReview(ctx, {
      mode,
      maxSteers,
      toolThreshold,
      scanOptions,
      config,
      tracker,
      projectionReady,
      // 消息构造放在这里，让 review.js 不依赖 DSH 运行时、可被离线测试。
      buildCorrection: (summary) =>
        createUserMessage({
          content: [{ type: 'text', text: correctionText(summary) }],
          source: { kind: 'ai-assistant' },
        }),
      // 命中指标：warn 阶段攒误报率数据，enforce 阶段同样记录（对比拦截效果）。
      recordHit: config.metrics
        ? createMetricsSink(config.metricsPath ? config.metricsPath : defaultMetricsPath())
        : undefined,
      praise: config.praise !== false,
    }),
  );

  // ---- 第 3 层：交付动作硬闸 ----
  ctx.effect(() => installGate(ctx, { mode, gatePresent: config.gatePresent, scanOptions, tracker }));
}
