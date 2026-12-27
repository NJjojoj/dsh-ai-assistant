# Changelog

## 0.1.0

首个可用版本。

### 三层机制

- `systemPrompt.section()` —— 16 条铁律常驻系统提示，生成前就在场
- `agent/turn-stopping` —— 轮次将关时复查最新回复、待办台账与验证证据
- `tools/pre-execute` —— 对 `present` 交付动作做硬闸

### 16 条铁律

按拆任务 / 盯开发 / 严审查 / 测到通 / 修到好 / 通用纪律六组组织，其中 6 条由插件自动复查（R4、R5、R7、R10、R15、R16），其余 10 条只作常驻约束。

### 跨会话进度

待办台账通过 `sessionProjections` 注册成投影（键 `aiAssistantGate`，`stateVersion: 1`），状态是纯 JSON，从 `todo/write` 事件重建。

### 配置

`mode`（off / warn / enforce，默认 warn）、`maxSteersPerTurn`、`gatePresent`、六项逐条开关、`progressToolThreshold`、`allowPatterns`。

### 修复

- `stripIgnored` 的快照行过滤从 `\bD\d+\b` 收窄到行首匹配，不再误删正文中的 D1–D12 字样
- R4 的工具调用阈值改为可配置（`progressToolThreshold`，默认 5）
