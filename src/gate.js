/**
 * 第 3 层：交付动作硬闸。
 *
 * 对 `present` 工具做 `tools/pre-execute` 检查，命中则 deny。这是本插件唯一
 * 能真正阻止动作的地方——纯文本回复没有硬闸，只有第 2 层的软纠正。
 *
 * @module dsh-ai-assistant/gate
 */

import { scan } from './scan.js';

/** 交付动作的工具名（dsh-tool-present 注册的 `present`）。 */
const PRESENT_TOOL = 'present';

/**
 * 安装硬闸。
 *
 * 只在 `mode === 'enforce'` 且 `gatePresent` 为真时生效。warn 模式下整个钩子
 * 直接放行，避免影响正常交付。
 *
 * @param ctx - 插件上下文。
 * @param options - mode / gatePresent / scanOptions / tracker。
 * @returns disposer。
 */
export function installGate(ctx, options) {
  const { mode, gatePresent, scanOptions, tracker } = options;

  return ctx.on('tools/pre-execute', (exec, next) => {
    if (mode !== 'enforce' || !gatePresent) return next();
    if (exec?.name !== PRESENT_TOOL) return next();

    const args = exec.arguments ?? {};
    const record = tracker.reply(exec.agent?.session);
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
}
