# 更新记录

## 0.2.0 — 2026-12-19（审批/提问交给 DSH 原生；插件只留计划/地图/约束；并行进度条）

- **职责重排**：计划批准、退回、待决策、验收改走 DSH 原生审批/提问卡（`ctx.userQuestions.ask`），回答写回 PairForge 同一份 state/audit；插件不再提供「待审」和「进度」两个旧页面，也不再有插件内的开始/批准/退回/验收按钮。
- **插件主界面只保留**：计划与排队、文件↔功能地图、约束/边界；设置里加「功能说明（简洁版）」。
- **并行进度**：在 DSH 输入框上方挂一条 PairForge 进度条（原生 Timeline 样式：进度、状态、步骤展开），不依赖原生 Timeline 私有接口。
- **地图补标注**：图谱新增 `fileNotes`（`graph_file_notes` 合并写入），AI 可给没有文件头注释的文件补一句话，`unlabeledFiles` 不再是改不动的水印；文件/目录摘要优先用人工说明。
- **版本自证**：`getVersionInfo` 继续带源码最新 mtime；本版起版本号 0.2.0，无特殊要求不再变更。
- **使用测评 PF-01~06 修复**（版本仍 0.2.0）：
  - **PF-01**：`plan_table` 接受 Markdown 表格（表头/分隔线/首尾竖线自动跳过），`plan_md` 的 `TABLE:` 行同一套解析；报错文案讲清格式。
  - **PF-02**：`plan` 不再自动批准/转 Act；保持待批准，等用户明确说开始、AI 调 `run` 时才弹 DSH 原生审批卡。
  - **PF-03**：`plan`/`budget` 支持 `budget:{steps,writes,retries}` 对象，`budget_writes=80` 不再静默落回默认 60。
  - **PF-05**：工具输出做 lossless JSON 清理（去 undefined/非有限数/断环）；排队计划回执带 id 与队列位次。
  - **PF-06**：AI 调 `accept` 时弹 DSH 原生验收审批卡，用户点确认才入账；无原生服务仍拒绝，不能静默代验收。
  - **PF-07**：统一清理审批/验收/决策的旧面板文案；系统提示、状态下一步、计划卡、问题选项、README/DETAIL 都改为「DSH 原生审批/提问卡」为主，`pf approve/decide/accept` 只标注为 CLI 备选；`questionText` 不再让 AI 去另调 `ask_user_question`，也不再指向插件面板按钮。
  - **审批/验收卡精简**：DSH 原生批准卡、验收卡只保留一句话问题和面板指引，完整计划表/自检不再铺进卡片。
  - **申请与提问纪律**：计划后立即 `run` 发起审批、终检通过后立即 `accept` 发起验收，不再停在聊天里等用户多发一轮；执行中核实统一用 `ask`，不暂停/停止计划；README、DETAIL、locale 按 0.2.0 实际机制重写。
  - **终检决策卡**：终检失败由 `check`/`run` 直接弹 DSH 原生卡，AI 停止汇报时由 turn-stopping 兜底弹卡；AI 不得改成聊天汇报或 A/B/C 列表。用户选「修好后重跑检查」后，AI 必须先找原因修复再 check，插件不会自动重跑；`run` 在修复前也不会绕过 check 直接重跑终检。
  - **真实进度**：人工步骤不再因“产物文件已新建”自动收口（空骨架、共享产物会假完成）；必须由 AI `done` 或用户明确确认。
  - **PF-04**：无图谱仍允许建计划，但会保留“先补图谱”的明确警告（这是前置准备，不是静默通过）。
  - **PF-10～PF-14 修复（2026-12-20，版本仍 0.2.0）**：
    - **PF-10**：`validateSelfCheck` 接受合法 JSON 字符串；解析失败明确报“不是合法 JSON（可能是 ASCII 双引号未转义）”，与“缺四项”分开；`plan_file` 里的 `self_check` 也会被读取。
    - **PF-11**：`reopen` 默认只连带退灰排在被重开步骤**之后**的同文件步骤，前面的已完成步骤保留；新增 `cascade_steps` 可显式指定要一起退回的步骤，不存在的步骤直接报错。
    - **PF-12**：`status`/`check`/`run` 回执注明判据命令由插件以系统 shell（`shell:true`）执行并重定向到 `.pairforge/last-run.log`，提示自测走 `pairforge check --preflight`，不要用 pwsh/cmd 手工复刻引号。
    - **PF-13**：DSH 原生卡的提问/批准/验收/决策固定附带可选「补充说明」问题，选项与备注都能保留；`ask` 新增 `multi_select` 支持多选；只填文字时 `ask` 记为自定义回答，唤醒回显所选选项与备注（单选卡仍保证是/否只能选一个）。因 DSH 0.3 的 approval intent 要求整个请求只能有一题，批准/验收卡不再传该 intent、改用普通双题卡，避免宿主 `BAD_INTENT` 拒绝后 `run` 静默等待。
    - **PF-14**：退回、验收、决策的备注原文进入唤醒消息、工具回执和 `status` 的「用户动作（最近）」，无备注明写「（无备注）」，超长截断标「已截断」；原生卡动作也记入 `userActions`；批准/验收卡只填备注时按字义判定，不明确按退回。
  - **2026-12-20 审计修复（9 条，门禁 G2）**：
    - 非 `ask` 决策只填备注不选选项时，`check`/`run`/turn-stopping/约束卡都明确返回“仍未选择”并保留备注，不再吞答案或空等；`run` 在卡片被取消/跳过或写回失败时立即返回 `paused` 说明，不再空等；turn-stopping 原生卡异常记审计并唤醒 AI，不再静默吞掉。
    - `ask` 选项匹配兼容 DSH 去掉 `(Recommended)` / `（推荐）` 后缀；`run` 选择“接受现状”后恢复原流程，继续在同轮走验收卡。
    - 无备注统一显示为单层 `（无备注）`（含 `status` / 面板动作 / 唤醒）；原生卡无备注时计划里的 `approveNote`/`acceptNote`/`rejectNote` 统一写 `（无备注）`。
    - `cascade_steps` 指定不存在、已作废或尚未收口的步骤必须明确报错；`decide` 传空数组给出明确错误而非裸 `TypeError`。
    - 用户动作不再在 `flushUserActions` 时提前标 `delivered`，只有工具结果真正产出时才确认送达，工具中途抛错不会吃掉待处理动作。
    - `self_check` 工具参数 schema 改为 `oneOf`（对象或合法 JSON 字符串），内联字符串也能通过宿主参数校验。
  - **2026-12-20 地图方案 C + 系统保护收窄**：
    - **地图**：默认改为「混合卡片工作台」——功能视角按功能域折叠卡片，目录视角按文件夹折叠卡片，顶部全局搜索与关注区（未归属/图谱漂移/本次改动/缺说明/检查未过），右侧详情面板展示白话、术语、归属、任务状态与真实 import 依赖；原 SVG 思维导图保留为「关系」视角。
    - **卡片数据**：新增 `buildCardFiles`，面板 `explain.cards` 提供全部文件（含文档/配置/资源）的目录、类型、状态、归属功能与依赖；地图不再只依赖思维导图里可能被折叠隐藏的节点。
    - **系统保护收窄**：`systemRisk` 只全方位保护 `C:\Windows` 全树（`C:\Windows\Temp` 例外）与盘根/清盘级不可逆命令（格式化、改引导、擦除等）；`Program Files`、`ProgramData`、用户目录等不再被插件误拦；只读命令中的系统命令字样不再误伤，同时按命令段防“只读前缀夹带危险命令”绕过。
  - **2026-12-20 run 重批卡合并与备注回显**：
    - 同一计划多次作废步骤只升一张重批卡，消息列出全部作废步骤及原因；旧状态已存在的多张同义重批卡在一次确认/恢复后一起关闭，解决 `run` 回答一张又弹一张、长时间卡住的问题。
    - `run` 工具最终回执汇总本轮用户备注（计划批准、约束决策、执行中决策），不再因为后续执行或等待而让 AI 收不到备注。
    - 新增 G4 门禁覆盖重批卡合并、旧重复卡收口与 `run` 回执备注。
  - **2026-12-20 run 回复后长时间卡顿的真正原因**：
    - 普通 `run` 不再自动执行整套验收预检——验收判据可能包含整套构建/测试，用户批准后同步预检会让回执多等几十秒到几分钟；预检仍保留为显式 `check --preflight` / `run --preflight`，显式预检也写入历史。
    - 新增门禁覆盖「普通 run 不再自动预检」以及「批准后立即停在人工步时备注仍进入回执」。
  - **验证（2026-12-20 终稿）**：`node test/pf-test.mjs` **1516 通过 / 0 失败**；`node --check index.js` / `client.js` 退出 0。
  - **验证（2026-12-20 补丁）**：`node test/pf-test.mjs` **1487 通过 / 0 失败**；`node --check index.js` 退出 0。
- **验证**：`node test/pf-test.mjs` **1446 通过 / 0 失败**；`node test/live-matrix.mjs` **68 绿 / 0 红 / 13 待人点**；重载后 `status` 为 v0.2.0。

## 0.1.7 — 2026-12-13（DSH 0.3.0-rc.1 适配 / N11 计划表编辑 / N12 选项展开 / 版本自证彻底修复）

**起因**：插件追加测评 N11（计划表创建后无法编辑，和步骤描述分叉）、N12（`ask` 的 options 被印成一整条 JSON）；同时 DSH 升级到 0.3.0-rc.1，且每次重载/重启仍看到旧代码提醒。

- **DSH 0.3.0-rc.1 适配**：`package.json` 增加 `engines.dsh: ^0.3.0-rc.1`；按 DSH 0.3 的 ToolDefinition `output` / `tools.register` / `tools.guard` / `agent/turn-stopping` / `systemPrompt` / `webServer` 现状复核，补齐了 profile bundle 启用。
- **N11 计划表编辑**：`rework` 新增 `plan_row`，可按 task 覆盖计划表四列（步骤/文件/改动内容/验收；对象或 `步骤 | 文件 | 改动内容 | 验收` 字符串）。同时 `rework` 改标题/说明/文件时**自动同步**该计划表行，不再出现“步骤描述已改、计划表还旧”的两套口径。
- **N12 选项展开**：`normalizeRaiseOptions` 先还原 JSON 字符串数组，再逐项编号；回执四行 `A./B./C./D.`，不再把数组印成一整条。
- **版本自证彻底修复**：入口新增 `LOADED_VERSION = '0.1.7'` 并调用 `markLoaded()`；`version.mjs` 的 loadedVersion 可更新，解决 DSH 重载只重新求值入口、复用 version.mjs 缓存导致“重载后仍报旧代码”的问题。任意回执的 `⚠ 插件代码未重载` 只在**真正**加载版本 ≠ 磁盘版本时出现。
- **验证**：`node test/pf-test.mjs` **1397 通过 / 0 失败**；`node test/live-matrix.mjs` **68 绿 / 0 红 / 13 待人点**。

### 0.1.7 补丁（N13 / N14 / N15，版本号不变）

- **N15 进度回退**：所有 `saveState` 先过 `.pairforge/state.lock`，锁内重读磁盘；同计划 done/changes/预算用量/已答决策变少时把磁盘的新进度**合并**回旧快照（不丢旧快照自己的 directive/userAction），不再整份覆盖；写前留 `state.json.bak`；turn-stopping 的 `clearBlockStreak` / `escalateBlock` 改为每次重新读磁盘，不再拿旧快照写回；`reopen` / 含 reopen 的 `rework` 显式允许合法回退。
- **N13 释放后接管**：新增 AI 动作 `takeover` 和面板动作 `claim`；空态/释放提示加「重新接管本会话」；提示文案只列写动作（init/plan/directive/budget），不再把 `status` 写成接管方式；`status/plans` 仍不解除 release。
- **工作区隔离（会话/项目不再串）**：会话根跟随 `session.header.cwd`；切工作区后旧绑定立即作废，新工作区没有 PairForge 状态就返回空，不回落上次项目/别的会话。已删除 `lastActiveRoot`，系统提示约束、面板动作、文件变动督促、turn-stopping 续跑全都只读当前会话工作区；换绑时清理 `sessionsByRoot` 旧映射，避免旧项目动作唤醒已切走的会话。
- **进度地图连线交互**：文件↔功能连线默认隐藏；点文件或功能节点固定显示相关连线，再点同一节点隐藏；悬停仍预览。文件夹/功能分组继续负责折叠，互不冲突。
- **2026-12-16 复测补丁（版本仍 0.1.7）**：
  - **N-2 账本守卫**：shell 现在按实际写入目标判定；读 `.pairforge/graph.json` 后写仓库临时文件/`pf-input-patch.json` 不再整条被拒；真正写 state/audit/graph 的 Set-Content/Remove-Item/Copy-Item 仍拒绝，拒绝文案给出 read → write `.pairforge/inbox/*.md` → `graph update graph_md` 的正规绕法。
  - **N-3**：已 done 的步骤不进 `historical`（只对未收口步骤提示历史脏文件/可能插件外完成），补回归锁住。
  - **N-4**：`getVersionInfo` 增加源码最新 mtime/file，`status/plans` 的加载行显示“源码最新 …”，版本号不变也能区分构建。
  - **N-5**：`graph_md` 支持可选第 6 列 `id=xxx`；不写 id 时按功能同名沿用旧 id，不再无条件重编 `cap-N`。
  - **验证**：`node test/pf-test.mjs` **1426 通过 / 0 失败**；`node test/live-matrix.mjs` **68 绿 / 0 红 / 13 待人点**。
- **N14 证据时间窗**：`scanTaskReality` 传入计划时，只有声明文件 mtime 晚于 `approvedAt/reapprovedAt` 才算“可能在插件外完成”；计划开始前已在盘上的文件标历史改动、不推 sync；待批准计划不计证据；`progressLines/realityLines/syncPlan/panel/CLI` 共用。
- **验证**：`node test/pf-test.mjs` **1426 通过 / 0 失败**；`node test/live-matrix.mjs` **68 绿 / 0 红 / 13 待人点**。

## 0.1.6 — 2026-12-13（N10 根回退 / 长条约束不再逐步骤卡 / 版本自证同步）

**起因**：0.1.5 复验发现 N10：DSH 重启后无 root 调用被解析到 profile；实际复验又看到长条约束仍把 S1–S8 全标成命中，N2 的一步一卡仍在。

- **N10 根回退**：无 `root` 时 ① 本会话已绑根 → ② 宿主会话目录（真实项目时）→ ③ `roots.json` 最近根 / 有活动或排队计划的根（仅解析目录是 DSH profile 时启用）。全都没有才报错，错误列出候选根与 `root` 用法；普通空目录仍按原规则报错（保留 F4）。另在 `DSH_HOME/pairforge-roots.json` 存一份全局根索引，冷启动也能找回最近项目；测试用 `PF_ROOTS_REGISTRY` 隔离，不污染真实 DSH_HOME。代码：`index.js` 的 `resolveRootWithSession` / `rootCandidate` / `rootHasPlan` / `loadGlobalRoots`；测试 R14。
- **N2 长条约束**：长段落/多分句要求归为 `policy`——每轮注入、计划/验收核对，但不在 run 前逐步骤升卡；短约束仍按 `tool-ban / path-limit / keyword` 收敛，关键词只取 ≥4 字（ASCII ≥3）的具体词，避免“计划/文件/界面”这类通用词命中所有步骤。旧数据里存成 `keyword` 的长条/版本要求也按当前规则重算；用 8 步示例计划实测，命中数从 8/8 降到 0/8。
- **版本自证同步**：`package.json` 升 0.1.6；`index.js` 头注释、README 当前版本、CHANGELOG 首条、DETAIL 的 N10 说明统一 0.1.6；新增测试锁住这四处与 `package.json` 一致。历史条目保留当时版本号。
- 顺带补 `checks[].env` 可见断言（报告 N1 说修法 2 未见）。
- **验证**：`node test/pf-test.mjs` **1390 通过 / 0 失败**；`node test/live-matrix.mjs` **68 绿 / 0 红 / 13 待人点**。

## 0.1.5 — 2026-12-12（用户定稿：计划没开始前不锁工程文件 / 删除边界功能 / 0.1.5 测评 N1–N9）

**用户定稿**："计划没开启前，不要对修改文件做任何限制，也可以允许 AI 改计划。这样最省事方便。"

### 改了什么

- **待批准（`awaiting-approval`）不再拦工程文件**：准备阶段 AI 可以自由读写项目文件、改代码、补图谱、改计划（`rework` / `plan_edit` 本来就可以）。`run` 仍要求批准；批准后也不再按计划文件范围硬拦。
- **仍然保留的两条底线**：
  1. **账本本体任何状态都不许 AI 直接写**：`state.json`（含 `.tmp`）、`audit.jsonl`、`graph.json`、`panel-ui.json`、`roots.json`、`plans/`、`checkpoints/`、`attachments/`、`recover/`——否则 AI 一次 `write state.json` 就能把自己"批准"了。保护覆盖普通文件参数、shell 写命令与 `apply_patch` 正文；**读账本仍放行**。
  2. **已批准/执行中且还有未决决策**时仍停写（高风险/预算/检查等关键决定在人手里）。
- **批准前改动可见**：面板在待批准时会列出"计划创建后被改过的计划文件"（`panel.preApprovalChanges`，按 `intendedFiles` 的 mtime 与 `plan.createdAt` 比对），提示批准前先看 `git diff`。不是拦截，只是把"AI 已经动过"摆到人眼前。
- **文案同步**：系统提示、`statusCard`、计划回执、面板"准备阶段"提示都改成"开始前不限制工程文件，但改了要说明、让用户看 diff"。

### 边界功能删除（版本保持 0.1.5）

**用户定稿**："插件的对于边界这个功能删了吧，不要严卡改动文件的范围了……插件只在开头加载的时候保护系统文件就行，其他的还有 DSH 本身的沙箱保护。"

- **删掉计划文件范围硬门**：`planScopeFiles` / `OUT_OF_SCOPE` / `STEP_NOT_DONE` / 写命令绝对路径范围校验全部移除；计划声明的文件只用于影响评估与验收。
- **`ask(files)` 不再生成"范围扩展"决策**：只把文件作为问题附注；`DECISION_OPTIONS.scope` 与 `scope:approve-once` 副作用删除（旧数据里的 `scopeExtras` 仍照原样展示）。
- **面板「设置」移除「边界」区**：保留「约束」「动作」；「计划与现实」分叉提示保留为独立小块。
- **仍保留的硬保护**：系统关键路径（`systemRisk`，加载后即生效）、账本本体不可写、待决停写、暂停/终止停写、工具步骤产物走 `run`。
- **验证**：`node test/pf-test.mjs` **1349 通过 / 0 失败**；`node test/live-matrix.mjs` **64 绿 / 0 红 / 13 待人点**。

### 0.1.4 测评三条（本轮一并修）

- **列表与详情口径一致**：`listPlanRecords` 现在包含排队计划，`pf plans <排队id>` / 工具 `plans(plan_id=…)` / 面板详情都能查到；`planStatusLabel` 补 `queued: 排队`，`planPlace` 标"状态文件（排队）"。
- **步骤说明不再 300 字静默截断**：`STEP_DESC_LIMIT = 2000`；`plan` 的 `steps[].desc`、`rework` 的 `desc`、面板编辑超限都报错；地图小卡显示超长文本时带 `…`。
- **只读判定掩字符串字面量**：`"{0} => {1}"` 里的 `>` 不再被当重定向；先递归 `$()`/反引号，再掩字符串，最后查写动词；`bash -c "…"` / `pwsh -Command "…"` 解内层再判。
- **shell 清理 `.pairforge` 暂存享受豁免**：`Remove-Item .pairforge/tmp.json`、`cd .pairforge && Remove-Item tmp.json` 命中暂存豁免；混入工程文件、`..` 穿越、账本路径仍拦。

### 0.1.5 测评 N1–N9 修复（版本保持 0.1.5）

- **N1 终检环境**：`runShell` 默认把 `TEMP/TMP/TMPDIR` 指到 `.pairforge/tmp`；checks 支持可选 `env` / `cwd`（cwd 限项目内）；命令失败且命中 "Access is denied/EPERM + Temp/AppData/esbuild" 时标 `inconclusive`（环境受限），不计失败、不阻断验收；`checkCountLabel` / 状态卡 / CLI 单列"环境受限未判定"。`init` 在 git 仓库自动把 `.pairforge/` 写进 `.gitignore`。
- **N2 约束**：`normalize` 类（版本号固定/统一口径）只标注不升卡；约束支持可选 `scope`（文件/动作范围）；约束卡增加「本计划内同类命中都放行」（`directive:approve-plan` → `plan.directivePlanApprovals`，写审计）；卡片正文改成一句人话（将做什么 + 约束短句）。
- **N4 历史断句**：`arch` 的 `desc>300` / `part>120` / `group>60` 改为报错；`status` / `plans 详情` / 面板排队编辑对"恰好 300 字且结尾非标点"的旧数据提示用 rework 补全。
- **N6 账本只读查询**：账本文本保护只对"有写动作"的 shell 命令生效；`git check-ignore/status/log -- .pairforge/…` 不再被误拦，真正写账本仍 `LEDGER_WRITE`。
- **N8 图谱漂移**：`createPlan` 的图谱门只在"没有在办计划 / 新计划 / --replace"时硬拦；执行期新建计划照常排队；`graph refresh-index` 只刷新 mtime 基线（保留 `contentUpdatedAt`，新增/删除文件仍要求 `graph update`）。顺带修了一个潜伏 bug：`createPlan` 用了未导入的 `diffFileIndex`，导致漂移硬门实际上从未生效。
- **N9 版本提示**：`result()` 统一在"加载版本 ≠ 磁盘版本"时给任意回执加一行 `⚠ 插件代码未重载`（`status/plans` 已有详细版，自动去重）。
- N3（排队详情）、N5（字符串 `=>`）、N7（shell 删 `.pairforge` 暂存）在 0.1.5 已修，本轮补了真机/单测回归。
- **验证**：`node test/pf-test.mjs` **1376 通过 / 0 失败**；`node test/live-matrix.mjs` **68 绿 / 0 红 / 13 待人点**。

## 0.1.4 — 2026-12-12（0.1.3 实机死锁 / 待批准改成"准备阶段"）

**起因**：0.1.3 实机里出现自锁，三条规则互相咬死：

1. `status` 说图谱过期，先 `graph` 补写、未清零不许新建计划；
2. 补写要先把长清单写成 `.pairforge/graph-input.json`，这个 `write` 被待批闸门按"改文件"拦下（连 `.pairforge/` 自己也拦）；
3. 改走内联又超 3500 字符，提示"先 write 成 .pairforge/ 下的文件"——回到第 2 步。

结果：计划还没开始，AI 就被锁在"不能补图谱 / 不能继续准备"里；触发过期的文件恰是 D-2 范围扩展批准建的 `docs/插件测评-pairforge-0.1.2.md`。

### 修复

- **待批期间放开插件自己的输入/暂存写入**：`.pairforge/` 下**非账本**文件（如 `graph-input.json`、`inbox/*`）在待批准/待决时允许 `write`；账本本体仍绝不放开——`state.json`（含 `.tmp`）、`audit.jsonl`、`graph.json`、`panel-ui.json`、`roots.json`、`plans/`、`checkpoints/`、`attachments/`、`recover/` 一律继续拦。路径先 `resolve`，`../` 与目录外不算。
- **内联上限保留 3500，但文案改成可执行路径**：明确写出"可写 `.pairforge/graph-input.json` / `.pairforge/inbox/…`，待批期间也允许"，不再指回被拦的操作。
- **图谱过期文案同步**：`status`、`driftBlock`、`createPlan` 三处都写明"长清单写 `.pairforge/` 输入文件再用 graph_file 传入，这个目录不受待批限制"。
- **待批准 = 准备阶段，不是锁死**：`statusCard`、系统提示、面板「计划」页在待批准时都提示"还没开始：可以继续核对/完善计划、补图谱、改目标与步骤"；新增「让 AI 核对计划」按钮（动作 `reviewPlan`），只唤醒、不改状态。
- **正常等人不再升级成"卡住"**：`agent/turn-stopping` 不再把"计划待批准 / 待验收 / 待决策 / 已暂停"按卡住累计 `blockStreak`；只有真故障（写入失败/检查红/预算触顶等）才升级。

### 验证

- 新增 R9（真机同款死锁闭环）：待批 + 图谱过期 → 写 `.pairforge/graph-input.json` 放行 → `graph update graph_file` 成功 → drift 清零 → 新计划能继续排队；同时断言账本与 `../` 越界仍被拦。
- 新增 R10：停在待批准不催、不累计 `blockStreak`、不升"卡住"决策卡。
- 版本号 `0.1.3 → 0.1.4`。

> 0.1.5 起按用户定稿：待批准期间工程文件不再限制，0.1.4 里"工程文件要等开始"的表述已被取代。

## 0.1.3 — 2026-12-12（按 v0.1.2 测评逐条修复 / 计划页三按钮 / 开始审批迁移）

- **P0-1 `rework` 忽略 `plan_id`**：统一 `PLAN_WRITE_ACTIONS` 名单，传了 `plan_id` 必须命中目标计划；执行类只认活动计划，`rework/reopen/supersede/plan_edit` 可指向排队计划。
- **P1-2 范围扩展被待批闸门吞掉**：已进 `plan.scopeExtras` 的文件在待批窗口内放行（0.1.5 删边界后不再需要）。
- **P1-3 只读判定**：`$()`/反引号递归；剥脚本骨架；补齐只读 git 子命令；`Invoke-Expression/iex` 仍拒绝。
- **P1-4 文件说明取错文本**：`describeFile` 只认文件头注释，取不到留空。
- **P1-5 排队计划不可编辑**：`rework(plan_id=…)`、`plans(plan_op=reorder)`、面板排队项「编辑」。
- **P2-6/7/8**：层级图谱叶子优先；工具步骤单文件规则写清；新增 `plan_edit` 与面板「改目标」。
- **面板**：计划页当前执行区固定「开始 / 暂停 / 终止」三按钮；开始计划的批准从「待审」搬到计划页。
- 版本号 `0.1.2 → 0.1.3`。

## 0.1.2 — 2026-12-12（入口恢复重建 / 计划层硬门槛 / 续跑会停 / 逐项联测矩阵）

- `index.js` 在一次编辑事故中被写坏，按测试与文档重建；新增计划表四列与四项自检硬门。
- 续跑会停：`blockSignature` 识别待批准/待决策/待验收/停止/终检红/写入失败/预算触顶；同一问题连撞三次升"停在同一个问题"决策卡。
- 新增 `test/live-matrix.mjs` 逐项联测；图谱过期/文件漂移硬门（本轮 N8 修复了 `diffFileIndex` 未导入导致硬门静默失效的问题）。
- 版本号 `0.1.1 → 0.1.2`。

## 0.1.1 — 2026-12-11（名称统一 / 图谱定稿）

- 全库统一「项目图谱 / 白话说明 / 说明」措辞；工具主名 `graph`（`explain` 仅别名）。
- 功能大纲树、文件属性六类、文件说明只从代码抽、与进度地图双向跳转。
- `explain.json` → `graph.json` 自动迁移；路径统一仓库相对路径 + `/`。
- 数据保护：验收记录只改 `log`；`saveExplain` 拒绝静默清零。

## 0.1.0 — 2026-12-11（白屏修复 + 图谱重做）

- 修复进度页 `undefined.explain` 白屏；删掉说明类文字，只保留视觉信号。
- 新增 `src/pf/graph.mjs` 三层关系图（功能 / 文件夹 / 文件 + 真实 import 依赖），面板「图谱」页。
- 版本冻结；自测 941 通过 / 0 失败。

## 0.0.x — 2026-12-07 ～ 2026-12-11

- 0.0.10：面板卡死修复（共享流心跳）；`init` 自动骨架；项目选择器落盘；自测 928/0。
- 0.0.9：项目图谱 + 进度地图联动（`graph.json`、影响按文件归属、验收后提示更新、`contentUpdatedAt`）。
- 0.0.8：面板项目选择器、官方右侧栏、版本自证、视觉统一。
- 0.0.7：暂停/终止文案、范围扩展归属、URL 不当路径、内联 `>` 误判、步骤标题校验、风险词表收紧。
- 0.0.6：暂停原因跨切换、暂停期间 `done`、交棒通知按实际状态。
- 0.0.5：只读动作重绑会话项目、暂停恢复补跑终检。
- 0.0.4：排队交棒、验收由插件发起、待验收可 reopen、关键规则进 usage prompt。
- 0.0.1–0.0.3：计划-批准-执行-验收闭环、多计划、进度地图、决策/验收/暂停终止、用户约束、系统保护、预算/审计/检查点/回滚、面板。
