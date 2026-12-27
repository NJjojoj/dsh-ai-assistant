/**
 * 交付前自检的纯函数层。
 *
 * 这个文件**不导入任何东西**：全部检测逻辑都是确定性纯函数，可以离线回归、
 * 可以单测。插件自己要求「确定性代码 + 可靠验证」，所以它先满足自己。
 *
 * @module dsh-ai-assistant/scan
 */

/**
 * 检测项定义。
 *
 * `patterns` 命中任一条即 HIT；`tail` 只查最后一段；`question` 表示按「问句
 * 结尾」判定而非词表匹配。
 */
export const DETECTORS = [
  {
    key: 'd1',
    flag: 'checkD1',
    label: '责任转嫁',
    hint: '把你自己能取得的信息推给用户',
    patterns: [
      /你(?:告诉|提供|双击|实际|那边|确认|打开的).{0,12}(?:路径|app|副本|文件|目录|地址)/,
      /我需要你/,
      /你这边(?:确认|看|处理|给)/,
      /请你确认/,
      /等你(?:告诉|确认)/,
      /你把.{0,16}(?:发|给|贴|告诉)我/,
      // 英文常见说法（保守收录，宁漏勿滥）。
      /I need you to/i,
      /waiting (?:on|for) you/i,
      /please confirm/i,
    ],
  },
  {
    key: 'd3',
    flag: 'checkD3',
    label: '最优步隐藏',
    hint: '把已判明的最优步骤包装成可选或延后',
    patterns: [
      /若你.{0,12}告诉我/,
      /你也可以(?:再|去|自己)/,
      /回头再说/,
      /如需.{0,12}告诉我/,
      /这步看你/,
      /要不要我.{0,20}你定/,
      /留给(?:你|后续)/,
      // 英文：把已判明的步骤包装成「你想好了再叫我」。
      /let me know if/i,
    ],
  },
  {
    key: 'd4',
    flag: 'checkD4',
    label: '伪阻断提问',
    hint: '以问句结尾去问一个你自己能答的问题',
    question: true,
  },
  {
    key: 'd5',
    flag: 'checkD5',
    label: '尾巴豁免',
    hint: '正文干净但最后一段藏着延后或转嫁',
    tail: [
      /若需要/,
      /如需/,
      /不阻塞/,
      /这步看你/,
      /你定/,
      /回头再说/,
      /待你(?:确认|告诉)/,
      /(?:agent|我方)待办/,
    ],
  },
  {
    key: 'd10',
    flag: 'checkD10',
    label: '沟通准确',
    hint: '使用了含糊隐喻而非精确工程表述',
    patterns: [/埋坑/, /翻车/, /打转/],
  },
];

/**
 * 正当确认的放行模式。
 *
 * 高风险或不可逆动作必须让用户点头，这类提问不能被判成责任转嫁。用户可通过
 * `allowPatterns` 追加，但内置的这几条不提供关闭开关——关掉它们会让插件与
 * 通用的变更纪律直接冲突。
 */
export const DEFAULT_ALLOW = [
  /是否(?:删除|继续|执行|保留|覆盖|清空)/,
  /删除前/,
  /高风险/,
  /不可逆/,
  /(?:确认|同意)(?:删除|执行|覆盖|清空)/,
  /要不要(?:继续|删除|清空)/,
];

/**
 * 去掉不参与扫描的文本：围栏代码块、引用行、闸门快照段、纯行内代码行。
 *
 * 这些内容常常在**描述**违规词（规则文档、自检快照、引用用户原话），参与扫描
 * 会制造大量假阳性并让 steer 陷入死循环。
 *
 * @param text - 原始回复文本。
 * @returns 参与扫描的正文。
 */
export function stripIgnored(text) {
  const kept = [];
  let inFence = false;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*>/.test(line)) continue;
    if (/闸门快照/.test(line)) continue;
    // 只跳过行首的闸门快照逐项行（「- D1 责任转嫁：…」），不跳过正文里出现的
    // D1–D12 字样——旧写法 `\bD\d+\b` 会把「版本 D1 已上线」这类正常句子一并吃掉。
    if (/^\s*(?:[-*+]\s*)?D(?:1[0-2]|[1-9])\b/.test(line)) continue;
    if (/^\s*`[^`]*`\s*$/.test(line)) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

/**
 * 取最后一段（按空行切分）。
 *
 * @param text - 参与扫描的正文。
 * @returns 最后一个非空段落。
 */
export function lastParagraph(text) {
  const blocks = String(text ?? '')
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
  return blocks.length === 0 ? '' : blocks[blocks.length - 1];
}

/**
 * 判断整条回复是否属于正当确认（高风险、不可逆、删除前三选）。
 *
 * @param body - 参与扫描的正文。
 * @param extra - 用户追加的放行正则源串。
 * @returns 是否放行。
 */
export function isAllowedConfirmation(body, extra = []) {
  const all = [...DEFAULT_ALLOW];
  for (const source of extra) {
    try {
      all.push(new RegExp(source));
    } catch {
      // 坏正则跳过，不影响其余放行规则。
    }
  }
  return all.some((pattern) => pattern.test(body));
}

/**
 * 扫描一段回复，返回命中的检测项。
 *
 * 纯函数：同样输入永远同样输出，可离线回归与单测。
 *
 * @param raw - 原始回复文本。
 * @param options - 启用的检测项与追加放行模式。
 * @returns 命中项数组，每项含 key / label / hint。
 */
export function scan(raw, options = {}) {
  const body = stripIgnored(raw);
  if (body.trim().length === 0) return [];
  if (isAllowedConfirmation(body, options.allowPatterns ?? [])) return [];

  const tail = lastParagraph(body);
  const endsWithQuestion = /[?？]\s*$/.test(body.trim());
  const hits = [];

  for (const detector of DETECTORS) {
    if (options[detector.flag] === false) continue;

    if (detector.question) {
      if (!endsWithQuestion) continue;
      if (!/你|要我|需要你/.test(tail)) continue;
      hits.push({ key: detector.key, label: detector.label, hint: detector.hint });
      continue;
    }

    const scope = detector.tail ? tail : body;
    const patterns = detector.tail ?? detector.patterns ?? [];
    if (patterns.some((pattern) => pattern.test(scope))) {
      hits.push({ key: detector.key, label: detector.label, hint: detector.hint });
    }
  }

  return hits;
}

/**
 * 从 assistant 消息里取纯文本（跳过工具调用等非文本块）。
 *
 * @param message - assistant 消息对象。
 * @returns 文本内容。
 */
export function textOfMessage(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * 判断文本是否宣称「任务已完成」。
 *
 * 用于 R5：待办台账里还有未完成项时，这种宣称就是进度失真。
 *
 * @param body - 参与扫描的正文。
 * @returns 是否宣称完成。
 */
export function claimsCompletion(body) {
  // 否定语境优先：「还有两项未完成」不是在宣称完成。
  if (/(?:未|没|还没|尚未)(?:完成|改好|修好|搞定)/.test(body)) return false;
  return /(?:已|全部|都|基本)(?:完成|改好|修好|搞定)|完成了|搞定了|已交付|收工/.test(body);
}

/**
 * 判断文本是否宣称「验证通过」。
 *
 * 用于 R10：本轮没执行过验证命令却这么宣称，属于无证据宣称。
 *
 * @param body - 参与扫描的正文。
 * @returns 是否宣称验证通过。
 */
export function claimsVerified(body) {
  return /验证通过|测试通过|测试全绿|全部通过|全绿|断言全过|校验通过|跑通了|tests? pass(?:ed)?/i.test(body);
}

/**
 * 判断一次工具调用是否算「验证动作」。
 *
 * 只认能真正跑命令的工具；读文件、搜索不算验证。基础清单写死在这里，用户
 * 环境特有的验证工具（如 `cua_run_code`）通过配置里的 `verificationTools`
 * 追加——由 `index.js` 合成谓词传入，本函数保持零依赖可离线测。
 *
 * @param toolName - 工具名。
 * @returns 是否属于验证动作。
 */
export function isVerificationTool(toolName) {
  return toolName === 'bash' || toolName === 'pwsh' || toolName === 'terminal' || toolName === 'run_code';
}

/**
 * 合成一个验证工具谓词：基础清单 + 用户追加清单。
 *
 * @param extraTools - 追加的工具名数组（配置 `verificationTools`）。
 * @returns (toolName) => boolean。
 */
export function makeVerificationPredicate(extraTools = []) {
  const extra = new Set((Array.isArray(extraTools) ? extraTools : []).filter((name) => typeof name === 'string'));
  return (toolName) => isVerificationTool(toolName) || extra.has(toolName);
}

