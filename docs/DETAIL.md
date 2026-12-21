# PairForge 机制说明（0.2.0）

> 当前版本 **0.2.0**；权威版本号只来自 `package.json`。更早的版本记录见 [CHANGELOG.md](../CHANGELOG.md)。

## 1. 入口与提示

- **系统提示**：插件的 `pairforge/usage` 是静态系统提示段，说明计划、审批、进度、图谱与约束规则；它不随会话状态变化。
- **运行时上下文**：`pairforge/directives` 是必需的运行时上下文，包含用户约束、未处理的面板动作、图谱漂移提示和自检纪律。约束与动态事实不进系统提示，避免本地模型因每分钟变化的系统前缀重读整段上下文。
- **审批与提问**：批准/退回/验收/决策都走 DSH 原生审批或提问卡。`approve`/`reject`/`decide` 是用户专属；AI 可以调用 `accept` 发起验收审批卡，但必须用户在卡上确认才入账。每张卡固定附带可选「补充说明」问题，选项和备注同时保留；`ask` 支持 `multi_select`，唤醒消息回显所选选项与备注；只填文字时 `ask` 记为自定义回答，批准/验收卡按备注字义判定且不明确按退回。批准/验收卡使用普通双题卡，不传 DSH 的 `approval` intent（该 intent 要求整个请求只能有一题，否则宿主报 `BAD_INTENT`）。卡片取消/跳过、只填备注没选选项、写回失败都会给明确回执（`run` 立即返回 `paused`），turn-stopping 的原生卡异常也会记审计并唤醒 AI，不再静默空等。
- **减少多轮对话**：
  - `plan` 建好后，AI 直接调用 `run` 发起 DSH 原生批准卡，不等待用户再发“开始”；`run` 本身不会自动批准。
  - 所有步骤收口、终检通过后，AI 直接调用 `accept` 发起验收审批卡，不等待用户再发消息，也不只在聊天里宣布完成。
  - 执行中需要核实事实时用 `ask` 发起 DSH 原生提问卡；**不要暂停或停止计划**。暂停/停止可能触发自动继续提示，反而浪费一轮对话。
  - 终检失败或任何决策点由插件直接弹出 DSH 原生卡；即使 AI 停止并汇报，`agent/turn-stopping` 也会兜底弹出原生卡。AI 不得把卡片/选项改写成聊天汇报（如 A/B/C 列表）。用户选「修好后重跑检查」后，AI 必须先查清原因并修复，再调用 check；插件不会自动重跑。
- **人工步骤不按文件自动收口**：`产物文件已新建` 只说明盘上有文件，不能证明这一步完成了内容或验证；前面的空骨架、共享产物都可能误判。人工步骤必须由 AI 执行 `done` 或由用户明确确认。`reconcileEvidence` 保留为兼容入口，不自动改任务完成态。

## 2. 计划与状态

- `plan` 将目标拆成 1:1 的步骤队列；每步可声明 `files`、`tool`、`args`、`verify`。步骤 1:1 进队列，不静默合并。
- `plan` 必须带四项 `self_check`（边界/失败模式/反例/验收）；参数 schema 同时接受对象或合法 JSON 字符串，解析失败会明确报“不是合法 JSON”而不是误报四项全缺。
- 计划状态：`awaiting-approval` → `approved` → `Act` → `awaiting-acceptance` → `accepted` / `rejected`；另有 `paused`、`halted`、`discarded`。
- 一个项目同一时间只有一个活动计划，余下排队；活动计划验收/退回/归档后，队首自动交棒（仍需用户批准）。
- 排队计划可激活、编辑目标、调序、删除；排队计划的步骤可用 `rework(plan_id=…)` 修改。
- 任务状态由 AI 实时 `done` 落账；工具步骤由 `run` 自动完成。`reopen` 将已完成步骤标回未完成，默认只连带退灰排在其后的同文件步骤，前面的已完成步骤保留；`cascade_steps` 可显式指定要一起退回的步骤（不存在、已作废或尚未收口会报错），并回退关联检查。

## 3. 执行与验收

- `run` 逐步执行工具步；预算限制步数、写入次数和重试次数；预算触顶、失败、检查红、高风险、约束命中等情况升 DSH 决策/审批卡。
- 所有步骤收口后插件自动跑终检；全绿进入 `awaiting-acceptance`，有红进入 `check-failed` 并由 `check`/`run` 直接弹 DSH 原生「修好后重跑/接受现状/停止」决策卡；用户选重跑后，AI 必须先找原因修复再 check，插件不会自动重跑。
- 验收由用户在 DSH 原生验收审批卡点「验收通过」或「退回修改」；AI 不能静默代验收。
- 终检支持命令、只读工具和文件断言；命令默认使用项目内 `.pairforge/tmp` 作为临时目录；判据命令由插件以系统 shell（`shell:true`）执行并重定向到 `.pairforge/last-run.log`，自测用 `pairforge check --preflight`；环境受限导致的失败标为「未判定」，不算通过也不阻断验收。
- 执行中需要确认范围、事实或选择时使用 `ask`；提问不会暂停计划。暂停/停止是用户控制动作，不是 AI 的核实手段。

## 4. 工作区与根

- **工作区隔离**：根解析以 `session.header.cwd` 为准；切工作区后旧绑定作废；新工作区没有 `.pairforge` 就返回空，不回退到上次项目或别的会话。
- 面板按会话找项目；同一项目的多个会话共享状态，不同项目不串数据。
- **无 root 的回退顺序**：（0.1.6 N10）会话已绑根 → 宿主会话目录（真实项目时）→ 仅当解析目录是 DSH profile 时，才使用最近根/有活动计划的根。全局根索引位于 DSH home 的 `pairforge-roots.json`；它不能覆盖真实工作区。
- 面板项目选择器显示有状态的项目；会话绑定优先，切换只改本会话绑定。
- 释放会话后不自动接管；只有明确的 `takeover`/面板「重新接管」才恢复绑定。

## 5. 面板

- 插件面板注册在对话视图，页签为**计划 / 地图 / 设置**。
- 计划页提供当前计划、排队计划、暂停/继续/终止、编辑与历史；审批/验收/提问不在插件面板里重复实现，统一走 DSH 原生卡。
- 地图页默认是方案 C「混合卡片工作台」：按功能域折叠卡片、按目录折叠卡片、全局搜索、关注区筛选（未归属/漂移/本次改动/缺说明/检查未过）、右侧详情面板；旧 SVG 思维导图保留为「关系」视角入口，只按需查看。
- DSH 输入框上方有并行进度条；进度每完成一步实时落盘。
- 面板路由：`/pairforge/panel/data`、`/pairforge/panel/action`、`/pairforge/panel/events`；动作需要进程 token。

## 6. 项目图谱

- `.pairforge/graph.json` 保存长期的功能 ↔ 文件图：功能有白话、术语、归属文件、父功能和分组；文件可带属性与人工说明。
- `graph get` 读图谱本次计划影响；`graph update` 整份写回（全量替换）；`graph refresh-index` 只刷新文件 mtime 基线，不改功能文字。
- 验收会留下演进记录；过期图谱在后续 `plan` 中提示或拦截，避免地图与代码脱节。
- 图谱骨架由真实目录证据生成，白话留空并标 `needsReview`；无证据不编造功能。

## 7. 安全与边界

- `systemRisk` 只保护 `C:\Windows` 全树（`C:\Windows\Temp` 例外）与盘根/清盘级不可逆命令（格式化、改引导、擦除磁盘等）；`Program Files`、`ProgramData`、用户目录、项目/临时目录的普通操作交给 DSH 沙箱与系统权限。
- 插件账本本体（`state.json`、`audit.jsonl`、`graph.json`、`panel-ui.json`、`roots.json`、`plans/`、`checkpoints/` 等）不由 AI 直接写；输入文件放 `.pairforge/` 下的非账本路径。
- 0.1.5 起不再按计划声明的文件范围硬拦；声明文件用于影响评估与验收。
- 不自动发布、不远程登录、不写生产；`git push` 等远程写操作由守卫拒绝。
- `plan` 的写类工具步骤一步只写一个文件；人工/AI 步骤可挂多个文件。

## 8. 工具与 CLI

- DSH 工具 `pairforge` 的 AI 可用动作包括：`init / status / plan / plan_edit / run / check / done / reopen / rework / rollback / checkpoints / plans / audit / budget / supersede / sync / ask / directive / graph / explain / tools / takeover / accept`。
- `approve / reject / decide` 是用户专属；AI 只能通过 DSH 原生卡让用户回答。`accept` 可由 AI 发起，但必须用户点击确认。
- CLI `pf` 提供 init / plan / approve / reject / run / check / done / status / plans / audit / decide / accept / supersede / sync / budget / rollback / checkpoints / ask 等常用动作；CLI 是 DSH 原生卡的备选路径。
- 未传 `root` 时按本会话工作区解析；显式 `root` 也会绑定会话。

## 9. 存储与验证

- `.pairforge/state.json` 保存当前计划、队列、决策、约束、预算和用户动作；写入使用锁与原子替换，并保留 `state.json.bak`。
- `.pairforge/audit.jsonl` 追加审计；`plans/` 归档历史计划；`checkpoints/` 保存任务级回滚点。
- 自测：`node test/pf-test.mjs`；联测矩阵：`node test/live-matrix.mjs`。
- 运行态、`node_modules`、临时证据不入仓库；仓库内不保留 `.pairforge`。

## 10. 已知边界

- 同一项目同一时间只执行一个计划；其余排队。
- 历史遗留的扩范围字段仍可在旧计划的地图中显示，但 0.1.5 起不再产生新的范围扩展。
- 系统保护是文本层与插件层防线，仍需 OS 权限和 DSH 沙箱兜底；不要把 DSH 以管理员权限运行。
