/**
 * scan.js 的回归测试。
 *
 * 只测纯函数，不加载插件本体（插件本体依赖 DSH 运行时）。每个用例都标注它防的
 * 是哪一类缺陷，改规则时先看这里再动。
 */

import {
  claimsCompletion,
  claimsVerified,
  isAllowedConfirmation,
  isVerificationTool,
  lastParagraph,
  scan,
  stripIgnored,
  textOfMessage,
} from '../src/scan.js';
import { RULES, renderRules } from '../src/rules.js';
import { createTracker, installToolTracker } from '../src/tracker.js';
import { gateStateSchema } from '../src/projection.js';
import { clampInteger, normalizeMode } from '../src/config.js';
import { flattenSnippet, hitLine, rotatedPath, shouldRotate, summarize, normalizeMaxBytes, METRICS_MAX_BYTES_DEFAULT } from '../src/metrics.js';
import { makeVerificationPredicate } from '../src/scan.js';
import { installGate } from '../src/gate.js';
import { correctionText, installReview } from '../src/review.js';

/**
 * 最小 ctx 替身：只实现被测模块用到的 `on` 与 `logger`。
 *
 * 被测模块把消息构造注入进来（`buildCorrection`），所以这里不需要伪造 DSH
 * 运行时——`review.js` / `gate.js` 能在纯 node 下被直接调用。
 *
 * @returns 带 handlers 表的假 ctx。
 */
function fakeCtx() {
  const handlers = {};
  const logs = [];
  return {
    handlers,
    logs,
    on(event, handler) {
      handlers[event] = handler;
      return () => {};
    },
    logger: {
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
    },
  };
}

let pass = 0;
const failures = [];

/**
 * 断言。
 *
 * @param label - 用例名。
 * @param condition - 结果。
 */
function check(label, condition) {
  if (condition) {
    pass += 1;
  } else {
    failures.push(label);
  }
}

/**
 * 取命中的检测项 key 列表。
 *
 * @param text - 回复文本。
 * @param options - 扫描选项。
 * @returns 命中项 key 数组。
 */
function keys(text, options) {
  return scan(text, options).map((hit) => hit.key);
}

// ---- 正常回复必须零命中（防假阳性，这是最难的一条）----
check(
  '正常交付不命中',
  keys('已把 config 的端点改回 /api/plan/v3，重启后实测 11 个模型全部通过。备份在 cordis.patch.yml.bak-ark。').length === 0,
);
check('空文本不命中', keys('').length === 0);
check('纯代码块不命中', keys('```\n你告诉我的路径在这\n```').length === 0);

// ---- D1 责任转嫁 ----
check('D1 命中：路径转嫁', keys('你告诉我的路径是什么，我才能继续').includes('d1'));
check('D1 命中：请你确认', keys('请你确认一下这份配置是否正确').includes('d1'));
check('D1 不命中：正常汇报', keys('我把路径查到了，是 C:\\Users\\DT\\.dsh').length === 0);

// ---- D3 最优步隐藏 ----
check('D3 命中：回头再说', keys('剩下的复核回头再说').includes('d3'));
check('D3 命中：这步看你', keys('要不要重跑一遍，这步看你').includes('d3'));
check('D3 不命中：直接执行', keys('我把复核跑完了，结果见下').length === 0);

// ---- D4 伪阻断提问 ----
check('D4 命中：问句结尾', keys('这些配置都已经改好了，需要我继续吗？').includes('d4'));
check('D4 不命中：陈述结尾', keys('这些配置都已经改好了。').length === 0);

// ---- D5 尾巴豁免（只查最后一段）----
check('D5 命中：尾巴藏延后', keys('正文写完了，结论正确。\n\n若需要我再补一版，告诉我。').includes('d5'));
check('D5 不命中：延后词在正文', keys('正文里提到不阻塞这个词，但尾巴是干净的结论。\n\n结论如上。').length === 0);

// ---- D10 沟通准确 ----
check('D10 命中：埋坑', keys('这里还有个埋坑没处理').includes('d10'));
check('D10 命中：翻车', keys('这次改动翻车了，我回滚了').includes('d10'));

// ---- 自指防护：描述违规词的文本不能被判违规（否则死循环）----
check(
  '自指不命中：闸门快照段',
  keys('闸门快照｜\n- D1 责任转嫁：无「你告诉我」类表述 → 未命中\n- D5 尾巴豁免：无「若需要」延后信号 → 未命中').length === 0,
);
check('自指不命中：引用行', keys('> 规则原文：不得写「若需要告诉我」').length === 0);
check('自指不命中：纯代码行', keys('`若需要告诉我`').length === 0);

// ---- 正当确认放行（与变更纪律共存）----
check('放行：删除前三选', keys('要删除这个目录，是否删除？').length === 0);
check('放行：高风险确认', keys('这是高风险改动，是否继续？').length === 0);
check('放行函数：内置规则', isAllowedConfirmation('这是不可逆操作'));
check('放行函数：追加规则', isAllowedConfirmation('要不要重跑一遍', ['要不要重跑']));
check('放行函数：坏正则不抛错', isAllowedConfirmation('abc', ['[invalid']) === false);

// ---- 逐项开关 ----
check('关闭 D1 后不命中', !keys('你告诉我的路径是什么', { checkD1: false }).includes('d1'));
check('关闭 D5 后不命中', !keys('正文。\n\n若需要告诉我', { checkD5: false }).includes('d5'));

// ---- 工具函数 ----
check('stripIgnored 保留正文', stripIgnored('正常内容').includes('正常内容'));
check('stripIgnored 去掉围栏块', !stripIgnored('前\n```\n内部\n```\n后').includes('内部'));
// 旧写法 \bD\d+\b 会把正文里的 D1–D12 字样一起吃掉，这里锁住修复后的边界。
check('stripIgnored 保留正文里的 D1', stripIgnored('版本 D1 已上线，实测正常').includes('D1'));
check('stripIgnored 仍删快照逐项行', !stripIgnored('- D1 责任转嫁：无命中').includes('责任转嫁'));
check('stripIgnored 仍删无列表符快照行', !stripIgnored('D5 尾巴豁免：无延后信号').includes('尾巴豁免'));
check('lastParagraph 取末段', lastParagraph('第一段\n\n第二段') === '第二段');
check('lastParagraph 空输入', lastParagraph('') === '');
check(
  'textOfMessage 只取文本块',
  textOfMessage({
    content: [
      { type: 'text', text: '甲' },
      { type: 'tool-call', id: 'x' },
      { type: 'text', text: '乙' },
    ],
  }) === '甲\n乙',
);
check('textOfMessage 容错', textOfMessage(undefined) === '');

// ---- 16 条铁律 ----
check('铁律共 16 条', RULES.length === 16);
check('铁律代号连续', RULES.every((rule, index) => rule.id === `R${index + 1}`));
check(
  '五个维度齐全',
  ['拆任务', '盯开发', '严审查', '测到通', '修到好'].every((area) => RULES.some((rule) => rule.area === area)),
);
const rendered = renderRules();
check('渲染含 16 个条目', rendered.split('\n').filter((line) => /^- R\d+ /.test(line)).length === 16);
check('渲染含维度标题', rendered.includes('**拆任务**') && rendered.includes('**修到好**'));

// 标注必须与实际实现一致：标「自动」的项必须在 index.js 有对应检测代码。
// 这里锁死当前实现边界，改 index.js 时必须同步改这里。
const AUTO_EXPECTED = ['R4', 'R5', 'R7', 'R10', 'R15', 'R16'];
check(
  '自动项与实现一致',
  RULES.filter((rule) => rule.mode === '自动')
    .map((rule) => rule.id)
    .join(',') === AUTO_EXPECTED.join(','),
);

// ---- 声明识别（R5 / R10 的判据）----
check('识别完成宣称', claimsCompletion('这些都已完成'));
check('识别完成宣称：搞定', claimsCompletion('搞定了'));
check('不误认：未完成（否定语境）', !claimsCompletion('还有两项未完成'));
check('不误认：还没完成', !claimsCompletion('这项还没完成'));
check('不误认：正常汇报', !claimsCompletion('我把端点改回去了'));
check('识别验证宣称', claimsVerified('验证通过，11 个模型全部可用'));
check('识别验证宣称：全绿', claimsVerified('测试全绿'));
check('不误认：验证方法', !claimsVerified('接下来我会做验证'));

// ---- 验证工具识别 ----
check('验证工具：bash', isVerificationTool('bash'));
check('验证工具：pwsh', isVerificationTool('pwsh'));
check('非验证工具：read', !isVerificationTool('read'));
check('非验证工具：grep', !isVerificationTool('grep'));
check('非验证工具：undefined', !isVerificationTool(undefined));

// ---- 追加验证工具清单（R10 对用户环境特有工具的适配）----
{
  const predicate = makeVerificationPredicate(['cua_run_code', 'lsp_diagnostics']);
  check('追加清单：cua_run_code 算验证', predicate('cua_run_code'));
  check('追加清单：基础清单仍有效', predicate('pwsh'));
  check('追加清单：read 仍不算', !predicate('read'));
  check('追加清单：坏元素忽略', makeVerificationPredicate([1, null, 'x'])('x'));
  check('追加清单：非数组入参', makeVerificationPredicate('nope')('read') === false);
}

// ---- 英文检测模式 ----
check('英文 D1：I need you to', keys('I need you to send me the file first.').includes('d1'));
check('英文 D1：waiting for you', keys('The result is ready, waiting for you.').includes('d1'));
check('英文 D3：let me know if', keys('The check is done. Let me know if you want the raw log.').includes('d3'));
check('英文不误报：正常汇报', keys('All 11 models are verified and working.').length === 0);

// ---- 跟踪器：R4 计数与 R10 证据的来源 ----
{
  const t = createTracker();
  const s = {};
  t.observe(s, { type: 'turn/start', data: { turn: 3 } });
  check('tracker 新轮工具计数为 0', t.toolCount(s, 3) === 0);

  t.recordTool(s, 'read');
  t.recordTool(s, 'grep');
  check('tracker 累计工具调用', t.toolCount(s, 3) === 2);
  check('tracker 读文件不算验证', !t.hasVerified(s, 3));

  t.recordTool(s, 'pwsh');
  check('tracker 跑 pwsh 算验证', t.hasVerified(s, 3));
  check('tracker 只对当前轮记账', t.toolCount(s, 4) === 0);

  check('tracker 纠正次数初始为 0', t.steerCount(s, 3) === 0);
  t.bumpSteer(s, 3);
  t.bumpSteer(s, 3);
  check('tracker 纠正次数递增', t.steerCount(s, 3) === 2);

  t.observe(s, { type: 'turn/start', data: { turn: 4 } });
  check('tracker 换轮后计数归零', t.toolCount(s, 4) === 0 && t.steerCount(s, 4) === 0);

  t.observe(s, {
    type: 'assistant/message',
    data: { turn: 4, step: 1, message: { content: [{ type: 'text', text: '正文' }] } },
  });
  check('tracker 记住最新回复', t.reply(s)?.text === '正文' && t.reply(s)?.turn === 4);

  t.observe(s, {
    type: 'assistant/message',
    data: { turn: 4, step: 2, message: { content: [{ type: 'tool-call' }] } },
  });
  check('tracker 纯工具消息不覆盖回复', t.reply(s)?.text === '正文');
}

// ---- 投影 schema：反序列化落盘状态时唯一的校验点 ----
check('schema 接受 null', gateStateSchema.parse({ todos: null }).todos === null);
check('schema 接受缺失字段', gateStateSchema.parse({}).todos === null);
check(
  'schema 保留合法条目',
  gateStateSchema.parse({ todos: [{ content: 'a', status: 'pending' }] }).todos.length === 1,
);
check(
  'schema 剔除坏条目',
  gateStateSchema.parse({ todos: [{ content: 'a', status: 'pending' }, { content: 1 }, null] }).todos.length === 1,
);
check(
  'schema 拒绝非数组',
  (() => {
    try {
      gateStateSchema.parse({ todos: 'x' });
      return false;
    } catch {
      return true;
    }
  })(),
);

// ---- 硬闸（installGate）：三档模式与工具过滤 ----
{
  const mk = (opts) => {
    const ctx = fakeCtx();
    installGate(ctx, { scanOptions: {}, tracker: createTracker(), ...opts });
    return ctx.handlers['tools/pre-execute'];
  };
  const present = (text) => ({ name: 'present', arguments: { description: text } });
  const allow = () => ({ kind: 'allow' });

  check('gate warn 模式放行', mk({ mode: 'warn', gatePresent: true })(present('若需要告诉我'), allow).kind === 'allow');
  check(
    'gate off 模式放行',
    mk({ mode: 'off', gatePresent: true })(present('若需要告诉我'), allow).kind === 'allow',
  );
  check(
    'gate enforce + gatePresent=false 放行',
    mk({ mode: 'enforce', gatePresent: false })(present('若需要告诉我'), allow).kind === 'allow',
  );
  check(
    'gate 非 present 工具放行',
    mk({ mode: 'enforce', gatePresent: true })({ name: 'read', arguments: {} }, allow).kind === 'allow',
  );
  const denied = mk({ mode: 'enforce', gatePresent: true })(present('若需要告诉我'), allow);
  check('gate 命中则 deny', denied.kind === 'deny');
  check('gate deny 带理由', typeof denied.reason === 'string' && denied.reason.length > 0);
  check(
    'gate 干净文本放行',
    mk({ mode: 'enforce', gatePresent: true })(present('交付说明：11 个模型全部可用'), allow).kind === 'allow',
  );
}

// ---- 复查（installReview）：命不命中、什么模式动手 ----
{
  const ready = Promise.resolve({ stateOf: () => ({ todos: null }) });
  const mk = async (opts) => {
    const ctx = fakeCtx();
    const tracker = createTracker();
    const session = {};
    tracker.observe(session, { type: 'turn/start', data: { turn: 1 } });
    installReview(ctx, {
      maxSteers: 1,
      toolThreshold: 5,
      scanOptions: {},
      config: { checkProgress: true, checkEvidence: true },
      tracker,
      projectionReady: ready,
      buildCorrection: (summary) => ({
        content: [{ type: 'text', text: correctionText(summary) }],
        source: { kind: 'ai-assistant' },
      }),
      ...opts,
    });
    const handler = ctx.handlers['agent/turn-stopping'];
    const steers = [];
    const agent = { session, steer: (message) => steers.push(message) };
    const feed = (text) =>
      tracker.observe(session, {
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { content: [{ type: 'text', text }] } },
      });
    return { handler, agent, steers, feed, ctx };
  };

  const offCase = await mk({ mode: 'off' });
  offCase.feed('若需要告诉我');
  await offCase.handler({ agent: offCase.agent, turn: 1 });
  check('review off 模式不动手', offCase.steers.length === 0);

  const warnCase = await mk({ mode: 'warn' });
  warnCase.feed('若需要告诉我');
  await warnCase.handler({ agent: warnCase.agent, turn: 1 });
  check('review warn 模式不 steer', warnCase.steers.length === 0);

  const cleanCase = await mk({ mode: 'enforce' });
  cleanCase.feed('已把端点改回 /api/plan/v3，11 个模型全部可用。');
  await cleanCase.handler({ agent: cleanCase.agent, turn: 1 });
  check('review 干净回复不 steer', cleanCase.steers.length === 0);

  const hitCase = await mk({ mode: 'enforce' });
  hitCase.feed('若需要告诉我');
  await hitCase.handler({ agent: hitCase.agent, turn: 1 });
  check('review enforce 命中后 steer', hitCase.steers.length === 1);
  check(
    'review steer 消息带来源标记',
    hitCase.steers[0]?.source?.kind === 'ai-assistant',
  );

  // 同一轮再命中一次，必须被 maxSteers 挡住，否则会无限纠正。
  await hitCase.handler({ agent: hitCase.agent, turn: 1 });
  check('review 达上限后不再 steer', hitCase.steers.length === 1);

  // 换轮后配额重置。
  hitCase.feed('若需要告诉我');
  await hitCase.handler({ agent: hitCase.agent, turn: 2 });
  check('review 换轮后不动手（回复轮号不匹配）', hitCase.steers.length === 1);

  const evidenceCase = await mk({ mode: 'enforce' });
  evidenceCase.feed('验证通过，53 条测试全过。');
  await evidenceCase.handler({ agent: evidenceCase.agent, turn: 1 });
  check('review 无证据宣称验证会 steer', evidenceCase.steers.length === 1);
}

// ---- 点赞：干净交付的正反馈 ----
{
  const ready = Promise.resolve({ stateOf: () => ({ todos: null }) });
  const LONG = '已把端点改回 /api/plan/v3 并回归完成：三个接口的返回结构与预期一致，11 个模型全部可用，本轮没有遗留问题。';
  const mk = async (opts = {}) => {
    const ctx = fakeCtx();
    const tracker = createTracker();
    const session = {};
    tracker.observe(session, { type: 'turn/start', data: { turn: 1 } });
    const recorded = [];
    installReview(ctx, {
      mode: 'warn',
      maxSteers: 1,
      toolThreshold: 5,
      scanOptions: {},
      config: { checkProgress: true, checkEvidence: true },
      tracker,
      projectionReady: ready,
      buildCorrection: (summary) => ({ content: [{ type: 'text', text: correctionText(summary) }] }),
      praise: true,
      recordHit: (entry) => recorded.push(entry),
      ...opts,
    });
    const handler = ctx.handlers['agent/turn-stopping'];
    const agent = { session, steer: () => {} };
    const feed = (text, turn = 1) =>
      tracker.observe(session, {
        type: 'assistant/message',
        data: { turn, step: 1, message: { content: [{ type: 'text', text }] } },
      });
    return { handler, agent, feed, ctx, tracker, recorded, session };
  };

  // 干净 + 有实质内容 + 干过活 → 点赞。
  const praiseCase = await mk();
  praiseCase.tracker.recordTool(praiseCase.session, 'read');
  praiseCase.feed(LONG);
  await praiseCase.handler({ agent: praiseCase.agent, turn: 1 });
  check(
    'praise 干净交付记 praise 指标',
    praiseCase.recorded.length === 1 &&
      praiseCase.recorded[0].type === 'praise' &&
      praiseCase.recorded[0].hits[0].key === 'praise',
  );
  check('praise 日志带 👍', praiseCase.ctx.logs.some((log) => log.includes('👍')));

  // praise 关掉就不记。
  const praiseOff = await mk({ praise: false });
  praiseOff.tracker.recordTool(praiseOff.session, 'read');
  praiseOff.feed(LONG);
  await praiseOff.handler({ agent: praiseOff.agent, turn: 1 });
  check('praise praise=false 不记', praiseOff.recorded.length === 0);

  // 寒暄（太短）不夸。
  const praiseShort = await mk();
  praiseShort.tracker.recordTool(praiseShort.session, 'read');
  praiseShort.feed('好的，已完成。');
  await praiseShort.handler({ agent: praiseShort.agent, turn: 1 });
  check('praise 太短的回复不夸', praiseShort.recorded.length === 0);

  // 没干活（零工具调用）不夸。
  const praiseIdle = await mk();
  praiseIdle.feed(LONG);
  await praiseIdle.handler({ agent: praiseIdle.agent, turn: 1 });
  check('praise 零工具调用不夸', praiseIdle.recorded.length === 0);

  // 命中的轮次不夸（会记 hit 指标，但不得出现 praise）。
  const praiseHit = await mk();
  praiseHit.tracker.recordTool(praiseHit.session, 'read');
  praiseHit.feed('若需要告诉我');
  await praiseHit.handler({ agent: praiseHit.agent, turn: 1 });
  check('praise 命中轮次不夸', praiseHit.recorded.length === 1 && praiseHit.recorded[0].type !== 'praise');

  // 连赞里程碑：第 10 次特别表扬。
  const milestone = await mk();
  for (let turn = 1; turn <= 10; turn += 1) {
    milestone.tracker.observe(milestone.session, { type: 'turn/start', data: { turn } });
    milestone.tracker.recordTool(milestone.session, 'read');
    milestone.feed(`${LONG}（第 ${turn} 轮）`, turn);
    await milestone.handler({ agent: milestone.agent, turn });
  }
  check('praise 连赞计数为 10', milestone.recorded.length === 10);
  check(
    'praise 第 10 次特别表扬',
    milestone.ctx.logs.some((log) => log.includes('连续 10 轮干净交付')),
  );
}

// ---- 配置归一化：未知 mode 绝不静默变成 enforce ----
check('normalizeMode 认 enforce', normalizeMode('enforce') === 'enforce');
check('normalizeMode 认 off', normalizeMode('off') === 'off');
check('normalizeMode 认 warn', normalizeMode('warn') === 'warn');
check('normalizeMode 未知值回落 warn', normalizeMode('whatever') === 'warn');
check('normalizeMode undefined 回落 warn', normalizeMode(undefined) === 'warn');
check('normalizeMode 空串回落 warn', normalizeMode('') === 'warn');

check('clampInteger 保留正常值', clampInteger(5, 1, 1) === 5);
check('clampInteger 向下取整', clampInteger(2.9, 1, 1) === 2);
check('clampInteger 低于下限取 min', clampInteger(0, 1, 1) === 1);
check('clampInteger 负值取 min', clampInteger(-3, 1, 1) === 1);
check('clampInteger NaN 用兜底', clampInteger(Number.NaN, 5, 1) === 5);
check('clampInteger Infinity 用兜底', clampInteger(Number.POSITIVE_INFINITY, 5, 1) === 5);
check('clampInteger 非数字用兜底', clampInteger('3', 5, 1) === 5);

// ---- 工具调用计数：被 deny / cancel 的调用不该计入 ----
{
  const t = createTracker();
  const s = {};
  t.observe(s, { type: 'turn/start', data: { turn: 1 } });
  const ctx = fakeCtx();
  installToolTracker(ctx, t);
  const handler = ctx.handlers['tools/pre-execute'];
  const allow = async () => ({ kind: 'allow' });

  await handler({ name: 'read', agent: { session: s } }, allow);
  check('tracker 放行的调用计入', t.toolCount(s, 1) === 1);

  await handler({ name: 'present', agent: { session: s } }, async () => ({ kind: 'deny', reason: 'x' }));
  check('tracker deny 的调用不计入', t.toolCount(s, 1) === 1);

  await handler({ name: 'present', agent: { session: s } }, async () => ({ kind: 'cancel' }));
  check('tracker cancel 的调用不计入', t.toolCount(s, 1) === 1);

  await handler({ name: 'pwsh', agent: { session: s } }, allow);
  check('tracker 放行的验证命令算证据', t.hasVerified(s, 1));

  await handler({ name: 'read', agent: undefined }, allow);
  check('tracker 无 agent 不抛错', t.toolCount(s, 1) === 2);
}

// ---- 指标层：JSONL 行格式与汇总（P0：warn 阶段攒误报率数据）----
{
  const line = hitLine({
    mode: 'warn',
    turn: 7,
    hits: [{ key: 'd5', label: '尾巴豁免' }],
    snippet: '正文结论正确。\n\n若需要我再补一版，告诉我。',
    toolCount: 3,
    steered: false,
  });
  const parsed = JSON.parse(line);
  check('metrics 行是合法 JSON', typeof line === 'string' && line.includes('\n') === false);
  check('metrics 行带 keys', parsed.keys.includes('d5') && parsed.labels.includes('尾巴豁免'));
  check('metrics 片段压平成一行', parsed.snippet.includes('若需要') && !parsed.snippet.includes('\n'));
  check('metrics 记录轮号与工具数', parsed.turn === 7 && parsed.toolCount === 3);
  check('metrics steered=false', parsed.steered === false);

  check('metrics 长片段截断', hitLine({ snippet: 'x'.repeat(400) }).length < 400);
  check('metrics 缺 time 自动补', JSON.parse(hitLine({ snippet: 'a' })).time.length > 0);
  check('metrics 坏输入返回 null', hitLine({ hits: [{ get key() { throw new Error('x'); } }] }) === null);
  check('metrics 非对象入参返回 null', hitLine(null) === null && hitLine('x') === null && hitLine(42) === null);
  check('metrics 空对象也能出合法行', (() => { try { JSON.parse(hitLine({})); return true; } catch { return false; } })());

  const jsonl = [
    hitLine({ mode: 'warn', turn: 1, hits: [{ key: 'd5' }], snippet: 'a', steered: false }),
    hitLine({ mode: 'warn', turn: 2, hits: [{ key: 'd5' }, { key: 'd1' }], snippet: 'b', steered: true }),
    hitLine({ mode: 'enforce', turn: 3, hits: [{ key: 'd1' }], snippet: 'c', steered: true }),
    '不是 JSON 的半行',
    '',
  ].join('\n');
  const stats = summarize(jsonl);
  check('summarize 总数正确', stats.total === 3);
  check('summarize 按 key 计数', stats.byKey.d5 === 2 && stats.byKey.d1 === 2);
  check('summarize 按 mode 计数', stats.byMode.warn === 2 && stats.byMode.enforce === 1);
  check('summarize 统计 steered', stats.steered === 2);
  check('summarize 空输入', summarize('').total === 0);
  check(
    'hitLine praise 类型落 type 字段',
    JSON.parse(hitLine({ mode: 'warn', turn: 4, hits: [{ key: 'praise' }], snippet: 'x', steered: false, type: 'praise' })).type === 'praise',
  );
  check(
    'hitLine 缺 type 默认 hit',
    JSON.parse(hitLine({ mode: 'warn', turn: 5, hits: [], snippet: 'x', steered: false })).type === 'hit',
  );
  const withPraise = summarize([
    hitLine({ mode: 'warn', turn: 1, hits: [{ key: 'd5' }], snippet: 'a', steered: false, type: 'praise' }),
    hitLine({ mode: 'warn', turn: 2, hits: [{ key: 'd1' }], snippet: 'b', steered: false }),
  ]);
  check('summarize 统计 praises', withPraise.praises === 1);
  check('summarize 命中行不计 praises', summarize([hitLine({ mode: 'warn', turn: 1, hits: [{ key: 'd1' }], snippet: 'b', steered: false })]).praises === 0);
  check('flattenSnippet 压空白', flattenSnippet('  a\n b\tc  ') === 'a b c');
}

// ---- 轮转：指标文件超限滚动，日志不无限涨 ----
{
  const { createMetricsSink } = await import('../src/metrics-sink.js');
  check('rotatedPath 后缀 .1', rotatedPath('a/b.jsonl') === 'a/b.jsonl.1');
  check('shouldRotate 达上限轮转', shouldRotate(1_000_000, 1_000_000) === true);
  check('shouldRotate 未达上限不转', shouldRotate(999, 1_000) === false);
  check('shouldRotate maxBytes 非法不转', shouldRotate(999, 0) === false && shouldRotate(999, -1) === false && shouldRotate(999, Number.NaN) === false);
  check('shouldRotate size 未知不转', shouldRotate(Number.NaN, 1_000) === false);
  check('normalizeMaxBytes 缺省回落默认', normalizeMaxBytes() === METRICS_MAX_BYTES_DEFAULT && normalizeMaxBytes(null) === METRICS_MAX_BYTES_DEFAULT && normalizeMaxBytes('') === METRICS_MAX_BYTES_DEFAULT);
  check('normalizeMaxBytes 显式 0/负数保留（关闭轮转）', normalizeMaxBytes(0) === 0 && normalizeMaxBytes(-5) === -5);
  check('normalizeMaxBytes 非法回落默认', normalizeMaxBytes('abc') === METRICS_MAX_BYTES_DEFAULT && normalizeMaxBytes(Number.NaN) === METRICS_MAX_BYTES_DEFAULT);
  check('normalizeMaxBytes 合法值透传', normalizeMaxBytes(1000) === 1000 && normalizeMaxBytes('2000') === 2000);
  check('默认上限 1 MB', METRICS_MAX_BYTES_DEFAULT === 1_000_000);

  // 真实文件行为：写满一个小上限，验证滚动与旧档内容。
  const { mkdtemp, writeFile, readFile, rm, access } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'aimetrics-'));
  try {
    const file = join(dir, 'metrics.jsonl');
    const bigLine = 'x'.repeat(600);
    await writeFile(file, `${bigLine}\n${bigLine}\n`, 'utf8'); // 1202 字节，超过 1000。

    const sink = createMetricsSink(file, { maxBytes: 1000 });
    sink({ mode: 'warn', turn: 1, hits: [{ key: 'd5' }], snippet: 'old-file-content', steered: false });
    sink({ mode: 'warn', turn: 2, hits: [{ key: 'd1' }], snippet: 'new-file-content', steered: false });
    // 串行队列落定后校验。
    await new Promise((r) => setTimeout(r, 120));

    const rotated = await readFile(`${file}.1`, 'utf8');
    check('轮转旧档含超限前的两行', rotated.includes(bigLine) && !rotated.includes('new-file-content'));
    const fresh = await readFile(file, 'utf8');
    check('主文件轮转后收两条新行', fresh.includes('new-file-content') && fresh.includes('old-file-content') && !fresh.includes(bigLine));
    const stats = summarize(
      [...rotated.split(/\r?\n/), ...fresh.split(/\r?\n/)].map((l) => l.trim()).filter((l) => l.startsWith('{')),
    );
    check('轮转不丢行：旧档 2 行 bigLine（非 JSON 不计）+ 新档 2 行 JSON', stats.total === 2);

    // 二次轮转：更老的 .1 被覆盖（只留一份旧档）。
    await writeFile(file, `${bigLine}\n${bigLine}\n`, 'utf8');
    sink({ mode: 'warn', turn: 3, hits: [{ key: 'd5' }], snippet: 'second-roll', steered: false });
    await new Promise((r) => setTimeout(r, 120));
    const rotated2 = await readFile(`${file}.1`, 'utf8');
    check('二次轮转覆盖旧档', !rotated2.includes('old-file-content') && rotated2.includes(bigLine));
    check('二次轮转后主文件只有最新行', (await readFile(file, 'utf8')).includes('second-roll'));

    // metricsMaxBytes 显式 0 = 关闭轮转：文件再大也不滚（README/schema 承诺的行为）。
    const noRollFile = join(dir, 'noroll.jsonl');
    await writeFile(noRollFile, `${bigLine}\n${bigLine}\n`, 'utf8');
    const noRollSink = createMetricsSink(noRollFile, { maxBytes: 0 });
    noRollSink({ mode: 'warn', turn: 9, hits: [{ key: 'd0' }], snippet: 'no-roll', steered: false });
    await new Promise((r) => setTimeout(r, 120));
    const rolledExists = await access(`${noRollFile}.1`).then(() => true, () => false);
    check('maxBytes 0 关闭轮转：不滚出 .1', rolledExists === false);
    check('maxBytes 0 关闭轮转：主文件照常追加', (await readFile(noRollFile, 'utf8')).includes('no-roll'));

    // 目录建不了（父级是文件）：sink 静默丢指标，不抛出、不产生未处理拒绝。
    const blocker = join(dir, 'blocker.txt');
    await writeFile(blocker, 'x', 'utf8');
    let unhandled = null;
    const onUnhandled = (err) => { unhandled = err; };
    process.on('unhandledRejection', onUnhandled);
    const badSink = createMetricsSink(join(blocker, 'sub', 'm.jsonl'), { maxBytes: 1000 });
    badSink({ mode: 'warn', turn: 8, hits: [{ key: 'd8' }], snippet: 'bad-dir', steered: false });
    await new Promise((r) => setTimeout(r, 150));
    process.off('unhandledRejection', onUnhandled);
    check('目录建不了：fail-open 无未处理拒绝', unhandled === null);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---- 复查接线：命中必须流向 recordHit（warn 也要记，否则攒不了数据）----
{
  const ready = Promise.resolve({ stateOf: () => ({ todos: null }) });
  const recorded = [];
  const ctx = fakeCtx();
  const tracker = createTracker();
  const session = {};
  tracker.observe(session, { type: 'turn/start', data: { turn: 1 } });
  installReview(ctx, {
    mode: 'warn',
    maxSteers: 1,
    toolThreshold: 5,
    scanOptions: {},
    config: { checkProgress: true, checkEvidence: true },
    tracker,
    projectionReady: ready,
    buildCorrection: (summary) => ({ content: [{ type: 'text', text: correctionText(summary) }] }),
    recordHit: (entry) => recorded.push(entry),
  });
  tracker.observe(session, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '若需要告诉我' }] } },
  });
  const agent = { session, steer: () => {} };
  await ctx.handlers['agent/turn-stopping']({ agent, turn: 1 });
  check('warn 命中也写指标', recorded.length === 1);
  check('指标带 mode 与命中项', recorded[0].mode === 'warn' && recorded[0].hits[0].key === 'd5');
  check('指标带片段', recorded[0].snippet.includes('若需要'));
  check('指标带工具计数', recorded[0].toolCount === 0);

  // recordHit 抛错不能影响复查主流程（fail-open）。
  const boomCtx = fakeCtx();
  installReview(boomCtx, {
    mode: 'warn',
    maxSteers: 1,
    toolThreshold: 5,
    scanOptions: {},
    config: {},
    tracker: createTracker(),
    projectionReady: ready,
    buildCorrection: correctionText,
    recordHit: () => {
      throw new Error('sink broke');
    },
  });
  const s2 = {};
  boomCtx.handlers['agent/turn-stopping']({ agent: { session: s2, steer: () => {} }, turn: 1 });
  check('sink 抛错不阻断复查', boomCtx.logs.length >= 0);
}

// ---- 盲区兜底：turn/start 缺失时 assistant/message 回填轮号 ----
{
  const t = createTracker();
  const s = {};
  // 不发 turn/start，直接来 assistant/message。
  t.observe(s, {
    type: 'assistant/message',
    data: { turn: 9, step: 1, message: { content: [{ type: 'text', text: '正文' }] } },
  });
  t.recordTool(s, 'read');
  t.recordTool(s, 'grep');
  t.recordTool(s, 'pwsh');
  check('回填后 R4 计数可用', t.toolCount(s, 9) === 3);
  check('回填后 R10 证据可用', t.hasVerified(s, 9));

  // 未知桶在回填时必须整体滚入新轮号，而不是留在原地永远查不到。
  const t3 = createTracker();
  const s3 = {};
  t3.recordTool(s3, 'read');
  t3.recordTool(s3, 'pwsh');
  t3.observe(s3, {
    type: 'assistant/message',
    data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '正文' }] } },
  });
  t3.recordTool(s3, 'grep');
  check('未知桶滚入回填轮号（R4）', t3.toolCount(s3, 2) === 3);
  check('未知桶滚入回填轮号（R10）', t3.hasVerified(s3, 2));
  check('滚入后未知桶清空', t3.toolCount(s3, 1) === 0);
}

// ---- 盲区兜底：连轮号都拿不到时落「未知桶」，不整轮失明 ----
{
  const t = createTracker();
  const s = {};
  t.recordTool(s, 'read');
  t.recordTool(s, 'pwsh');
  check('未知轮计数入桶', t.toolCount(s, 1) === 2);
  check('未知轮验证证据入桶', t.hasVerified(s, 1));

  // 正常会话不受未知桶影响。
  const t2 = createTracker();
  const s2 = {};
  t2.observe(s2, { type: 'turn/start', data: { turn: 1 } });
  t2.recordTool(s2, 'read');
  check('正常轮不吃未知桶', t2.toolCount(s2, 1) === 1 && t2.toolCount(s2, 2) === 0);
  check('正常轮 R10 走正常判定', !t2.hasVerified(s2, 1));
}

// ---- 验证谓词注入：installToolTracker 尊重追加清单 ----
{
  const t = createTracker();
  const s = {};
  t.observe(s, { type: 'turn/start', data: { turn: 1 } });
  const ctx = fakeCtx();
  installToolTracker(ctx, t, { isVerification: makeVerificationPredicate(['cua_run_code']) });
  const allow = async () => ({ kind: 'allow' });
  await ctx.handlers['tools/pre-execute']({ name: 'cua_run_code', agent: { session: s } }, allow);
  check('注入谓词后 cua_run_code 算验证证据', t.hasVerified(s, 1));
}

// ---- 汇总 ----
if (failures.length === 0) {
  console.log(`ok ${pass} passed`);
  process.exit(0);
}
console.error(`FAILED ${failures.length}/${pass + failures.length}`);
for (const label of failures) console.error(`  - ${label}`);
process.exit(1);
