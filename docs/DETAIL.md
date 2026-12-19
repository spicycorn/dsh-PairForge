# PairForge 机制说明

## 1. 状态与生命周期

```
Idle → Plan → AwaitPlanApproval → Act ⇄ AwaitManualWork / AwaitHumanDecision
      → AwaitAcceptance → Accepted / Rejected
                    ↘ Paused（暂停） / Stopped（终止）
```

- **计划（plan）**：`tasks[]`，每步 `{ id, title, tool?, manual, risk, args, intendedFiles[], verify? }`；另有 `checks[]`（验收判据）。
- **多计划**：`state.plans = { active, queued[], recent[] }`，`state.plan` 始终是 `active` 的别名。
  - 已有活动计划时新建计划 → **进排队**（`status=queued`，计划卡写「已排队」，并明确此刻不要 `approve`——approve 只作用于活动计划）；
  - **自动交棒**：活动计划被验收 / 退回 / 归档清理后，队首计划自动回到活动位（审计 `plan.queue.promote`），不需要 AI 或用户额外操作；交棒后按实际状态提示——待批准 / 暂停中请点「恢复」/ 暂停且步骤全收口则恢复后自动跑终检进待验收；
  - **跨切换保留执行上下文**：`plan.runtime` 存 `phase/reason/halted/haltedReason/stopped/budget/decisions/changes/history`，切走原样塞回、切回原样恢复；状态卡把两者分开写「已暂停：<原因>」「已终止：<原因>」，暂停且步骤全收口时下一步提示「点恢复 → 自动跑终检进待验收」；
  - 激活：`plans --plan-op activate --plan-id <id>`；切换时把当前执行上下文（阶段/原因/暂停/预算/决策/改动/历史）存进旧计划的 `runtime`，再装回新计划的；同时同步 `goal/domain/mode`，排队计划转为待批准；
  - 删除：只能删排队计划，记入 `recent`（最多 50 条）；
  - 调序：`plans --plan-op reorder`、工具 `plans(plan_op="reorder", plan_order=[…])`（顺序即优先级；必须列出全部排队 id），或面板「计划」页 ↑↓。
  - 编辑：排队计划可改目标与步骤标题/说明（工具 `plan_edit` 改目标、`rework(plan_id=…)` 改步骤、面板排队项「编辑」）；文件清单仍走 `rework`（`ask` 的 `files` 只作问题附注，不再作为范围硬门）。
- 同一时刻只有一个计划在执行；执行中的计划不能直接切换（先暂停/终止）。

## 2. 谁在什么时候需要点头

| 事件 | 谁处理 | 形式 |
|---|---|---|
| 计划是否开工 | 用户 | 计划保持待批准；用户明确说开始后 AI 调 run，在 DSH 原生审批卡批准/退回（CLI 备选 pf approve/reject） |
| 高风险步骤 | 用户 | 决策卡（批准本次 / 跳过 / 停止） |
| 改计划外文件 | 不拦（0.1.5 边界功能删除） | 守卫不再按计划范围拦截；系统关键路径仍保护，其余交给 DSH 沙箱；回执里说明改动即可 |
| 失败 / 检查未过 / 预算触顶 / 步骤改动 | 用户 | 决策卡（重试 / 接受现状 / 停止 / 重批） |
| 人工步完成 | AI 当场 `done`（用户可 ✓/✕/↺ 覆盖） | 「进度」页 |
| 验收 / 退回 | 用户 | DSH 原生验收审批卡（或 CLI 备选 pf accept/reject） |
| 进度标记 | AI（硬约束，每步立即标） | `done`；工具步由 run 自动 |

**用户专属动作**：`approve / reject / accept / decide` 只能从面板或 CLI 发起，AI 调用会被拒。
**待批准 = 准备阶段（0.1.5 定稿）**：计划还没开始执行，**不对工程文件做任何限制**——AI 可以继续读代码/图谱核对、补写项目图谱、用 `rework` / `plan_edit` 改目标与步骤，也可以改工程文件；但改过工程文件必须在对话里说明、让用户批准前看 diff（面板会列出计划创建后被改过的计划文件）；批准后 `run` / 待决 / 暂停终止闸门才接管。
**用户动作互通**：面板每个动作写入 `state.userActions`（最近 20 条，带 `delivered`）。AI 忙时**不**额外排队 followup；下一次工具结果开头会带「用户动作（刚刚处理）…」并标记已读（消费掉，不重复）。AI 空闲时用 followup 即时唤醒。
**同工作区多会话**：状态在项目 `.pairforge/`，同一工作区的不同会话看到同一份计划/进度；面板动作会唤醒绑定到同一项目的所有会话（多 agent 协同）。

## 3. 执行引擎

`runPlan` 循环：取下一步 → 预算检查 → 约束/高风险闸门 → 执行 → 观测/反思 → 标记 done → 落盘。

**终检闸门（`completePlan`）由插件自动触发，不依赖 AI 想起 `check`**：`run` 收尾、`sync` 入账、人工步 `done`、闸门跳过、接受现状、人工确认、重批确认之后，只要所有步骤都收口（done/skipped/superseded）就跑终检——全绿 → `awaiting-acceptance`（红点 + 待验收卡），有红 → `check-failed` + 决策卡。用户点验收之前 `reopen` 仍能把步骤拉回（计划自动退回执行态）；`accepted` 之后锁死。
**仓库证据时间窗（0.1.7 N14）**：只有声明文件 mtime 晚于计划 `approvedAt/reapprovedAt`，才算“可能在插件外完成”（可 `sync`）；计划开始前已在盘上的文件只标历史改动（`historical`），不推 sync；待批准计划不计证据。`status/realityLines/syncPlan/panel/CLI` 共用同一判定。
- **检查运行环境**：命令检查默认把 `TEMP/TMP/TMPDIR` 指到项目内 `.pairforge/tmp`（DSH 沙箱下系统临时目录常不可写，vite/esbuild 会假红）；checks 可声明可选 `env` 与 `cwd`（`cwd` 必须在项目内）。
- **未判定 ≠ 失败**：命令失败且输出命中"Access is denied/EPERM + Temp/AppData/esbuild"时标 `inconclusive`（环境受限），不计入通过、不阻断进入验收，卡片写"本地未判定，交由 CI"；普通类型错误/断言失败仍是真红。`checkCountLabel` 单独列"环境受限未判定"。

- **工具步**：`execTool` 执行，成功即 `doneBy=executor`。
- **人工步**：只暂停（`manual-work`），不升审批卡；AI 完成后 `done`，或产物落盘自动收口（`doneBy=evidence`，只认批准时还不存在、之后新建的产物）。
- **检查**：命令、只读工具、文件断言；记耗时；预检不作为门禁，终检作为放行条件。
- **预算**：步/写/重试三个计数器，触顶升决策卡；可一次性加预算。
- **重批**：批准时记录步骤指纹；步骤被改/作废 → 升重批决策。
- 命令在 worker 线程执行（`src/pf/worker.mjs`），不阻塞宿主。

## 4. 约束（用户规则）

- 来源：用户在聊天里说，AI 用 `directive` 动作记入（也可面板「约束」页增删）。
- 分类判定：**工具禁令**（"不要用 Blender"）、**路径限制**（"只改 docs/"）、其余按中文 4 字滑窗关键词匹配。
- 命中：`run` 在派发 worker **之前**于主线程预检，命中且未批准的步骤先升「约束审批卡」（批准这一次 / **本计划内同类都放行** / 跳过 / 停止）；状态卡显示"约束命中"点名步骤。卡片正文是一句人话（这一步将做什么 + 约束短句），不贴几百字原文。
- **执行要求类不升卡**："版本号一律固定 1.0.0 / 统一口径"这类是执行要求，不是禁令；按 `normalize` 分类只标注、不拦。约束可带可选 `scope`（文件/动作范围），只在范围内的步骤命中，减少一步一卡。
- 注入：约束随系统提示每轮注入（含上下文压缩后），AI 必须自觉遵守。

## 5. 守卫与系统保护

- 文件范围：**0.1.5 起不再硬拦**（边界功能删除）。计划声明文件只用于影响评估/验收；系统关键路径由 `systemRisk` 保护，其余交给 DSH 沙箱。
- 守卫顺序：系统保护 → 只读放行 → **账本本体拒绝** → **计划待批准：工程文件不拦** → 已批准/执行中 + 待决停写（`.pairforge` 输入文件放行）→ 暂停/终止停写 → 工具步骤产物必须走 `run`。
  - 0.1.5 用户定稿：`awaiting-approval` 不再拦工程文件（准备阶段不锁权限）；AI 可以为验证/准备修改文件，但要在对话里说明，面板会列出计划创建后被改过的计划文件。批准后也**不按计划范围**拦。
  - 已批准/执行中且还有**未决决策**时仍停写（关键决定在人手里）；`.pairforge/` 下非账本输入文件在这个窗口内仍放行（图谱补写不死锁）。
  - **账本本体任何时候都不许 AI 直接写**：`state.json`（含 `.tmp`）、`audit.jsonl`、`graph.json`、`panel-ui.json`、`roots.json`、`plans/`、`checkpoints/`、`attachments/`、`recover/`；路径先 `resolve`，`../` 绕回账本也算。普通文件参数、shell 写命令、`apply_patch` 正文都做检查；读账本仍放行。shell 现在按**实际写入目标**判断：读 `graph.json` 后写仓库临时文件/`pf-input-patch.json` 放行；真正写账本仍拒绝，并提示 read → write `.pairforge/inbox/*.md` → `graph update graph_md` 的正规路径。
  - 只删 `.pairforge/` 下非账本暂存的 shell 命令（`Remove-Item` / `del` / `rm` / `rmdir` 等）命中暂存豁免（不再被 USE_RUN/待决闸门拦）；混入工程文件、`..` 穿越、账本路径（含 `cd .pairforge && Remove-Item state.json`）仍拦。
  - 只读判定：`$()`/反引号里的内容递归判定（全只读才放行），然后**掩掉字符串字面量**再查写动词（`"{0} => {1}"` 里的 `>` 不是重定向）；`bash -c "…"` / `pwsh -Command "…"` 解内层再判；`git tag` 只放 `-l/--list`，`git branch/remote/config` 按参数收紧；`Invoke-Expression / iex` 仍硬拒绝。
- 写命令的路径核对只看 **shell 骨架**：先剔掉 pwsh here-string / bash heredoc 的脚本体（JS 里的 `a > 0.5` 不是重定向），再剔除 `scheme://…` URL，然后才匹配盘符并要求边界（否则 `file:///C:/x` 会被截成 `e:///C:/x` 的假越界）。写命令里出现 `..` 目录穿越（含 `cd ..` 后接删除）直接拒绝，避免改到工作区外。
- 只读判定先**掩字符串字面量**再查 `>` 之类写提示（`"{0} => {1}"` 不是重定向）；`bash -c "…"` / `pwsh -Command "…"` 会解出内层再判。删除类 shell 命令只动 `.pairforge/` 下非账本暂存时命中暂存豁免，`.pairforge` 根、通配、账本、`..` 一律不豁免。
- 系统保护层（独立于项目）：关键路径 `Windows / Program Files* / ProgramData / 系统盘根 / 引导 / 恢复`，系统级命令（format/diskpart/bcdedit/bootrec/vssadmin/wbadmin/takeown/icacls/reg delete/sc delete/netsh advfirewall/Set-MpPreference/cipher /w/fsutil…），以及编码/动态执行；只读命令与项目/临时目录放行。
- 路径判定会展开环境变量、跟随链接、识别 8.3 短名；拿不到真实路径的破坏性命令从保守。
- 显式 `root` 也绑定会话（否则待审拦不住写）；`run/check/done/reopen/rework/supersede/ask/budget/sync/plan_edit` 带 `plan_id` 时统一校验：执行类必须命中当前 active，只有 `rework/reopen/supersede/plan_edit` 允许指向排队计划；回执回显落地计划 id。

## 6. 面板

- **工作区隔离**：会话根以 `session.header.cwd` 为准；切工作区后旧绑定作废，新工作区没有 PairForge 状态就返回空（不回到上次项目/别的会话）。系统提示约束、面板动作、变动督促、turn-stopping 续跑都只读当前会话根；不再有全局 `lastActiveRoot` 兜底，换绑同步清理 `sessionsByRoot`。
- **会话↔项目根**：面板只显示"本会话绑定的那个项目"的计划。绑定在写动作时写入；只读动作（`status`/`plans` 等）也重绑（不因此接管会话，已释放的会话除外）——否则 DSH 重启后映射清空，面板退回会话 cwd 兜底，会显示成另一个项目。`status` 回执带「面板项目根 …」便于发现错绑。
- **释放与重新接管（0.1.7 N13）**：释放后 `status/plans` 只读，不会偷偷重新接管（保留 release 语义）；AI 可用显式 `takeover`，人可点面板空态/释放提示里的「重新接管本会话」（动作 `claim`），找回最近有状态的项目并绑定。提示只列 init/plan/directive/budget 等写动作，不把 `status` 写成接管方式。
- **无 root 的回退顺序（0.1.6 N10）**：① 本会话已绑根 → ② 宿主会话目录（真实项目时）→ ③ `roots.json` 最近根 / 有活动或排队计划的根（仅在解析目录是 DSH profile 时启用）。另在 `DSH_HOME/pairforge-roots.json` 存一份全局根索引，冷启动可找回最近项目；测试用 `PF_ROOTS_REGISTRY` 隔离。只有全都找不到才报错，错误里列出候选根和 `root` 用法；普通空目录仍按原规则报错，不会静默带到旧项目。
- **项目选择器**：面板头部是下拉（数据来自 `panelSnapshot.projects`：`{path,name,current,bound,plan}`，只列有状态目录），选择走面板专用动作 `switchRoot`——token 校验、只改本会话 `sessionRoots`、不接管会话、不碰文件，并写审计 `panel.switch-root`。
- **单一入口（对话标签）**：面板只注册在 `conversation.view`（id `pairforge`，与 image-gen「画廊」同级）。**为什么不做右侧栏 tab**：宿主把自己的客户端服务目录只暴露 layout/locale/sessions/slots/theme/timer/uiWorkspace/workspaces —— **没有 `sidebarRightTabs`**；image-gen 能用是因为它把 `@deepseek-ai/dsh-client-ui-sidebar-right` 打成依赖随包安装，本地 `include:` 目录装不了。尝试过声明该包，结果整块客户端半区加载失败（两个入口一起消失）。自绘浮层的第三条路也已删除——只留一份实现，避免两处显示各改一遍。

- 注册在**对话视图**（`conversation.view`，与 image-gen 的「画廊」同一行、同级）：一个 `PairForge` 标签，占满整个对话区；审批/决策/验收已移到 DSH 原生卡，插件标签不再挂旧 ● 红点。会话 id 由宿主直接给；`conversation.composer.dock` 探针只作兜底；输入框上方 `conversation.input.dock` 挂并行进度条。
- 标签：**计划**（当前执行卡片 + 暂停/继续/终止 + 待批准时的准备提示与「让 AI 核对计划」按钮（动作 `reviewPlan`，只唤醒、不改状态）+ 排队激活·编辑·删除·↑↓ + 历史折叠；不再有开始/批准/退回/验收按钮）、**地图**（文件↔功能地图；点节点看详情和文件关系）、**设置**（功能说明简洁版 / 约束 / 动作；有现实分叉时多一块「计划与现实」）。
- 数据路由：`/pairforge/panel/data`、`/pairforge/panel/action`、`/pairforge/panel/events`（SSE）。
- 动作需要进程 token（`x-pairforge-token`）+ JSON；SSE 帧携带 token；403 时客户端**自动取新 token 重试一次**（网页标签页跨宿主重启时无感）。动作结果作为用户消息写回会话；会话忙时不重复排队，改为下一次工具结果送达。
- 同一工作区的不同会话共享同一个项目状态（面板可见、动作互通、AI 互相唤醒）；不同工作区不串项目。

## 7. 工具与命令

- **版本自证**：权威版本只有一个 = `package.json` 当前内容。`version.mjs` 在模块加载时记下当时的版本与 mtime（`loadedAt`），两者对不上时报的是「加载后 package.json 又被改过：加载时 vX（T0）→ 现在 vY（T1）」或「mtime 没变」，并给出重载出口；**不**断言进程里哪些模块是新的、哪些是旧的（插件没有可靠办法知道，之前那句"版本分裂/新旧混合"是猜的，已删）。

- DSH 工具 `pairforge`：init / status / plan / **plan_edit** / run / check / done / reopen / rework / rollback / checkpoints / plans / audit / budget / supersede / sync / ask / directive / explain / tools；`approve/reject/accept/decide` 为用户专属。
  - `plan` 的写类工具步骤**一步只能写一个文件**（一次工具调用只落一个）；人工/AI 步骤（不带 `tool`）可以挂多个待改文件。错误文案与长描述都写明这条边界。
  - `plans <id>` / 工具 `plans(plan_id=…)` 对**活动、排队、归档**计划都返回详情（不再"列表让查、查了说找不到"）；步骤说明上限 2000 字，`plan` / `rework` / 面板编辑超限都**报错**，不再静默截断。
  - `rework` 改标题/说明/文件时**自动同步计划表该行**；新增 `plan_row` 可按 task 覆盖计划表四列（步骤/文件/改动内容/验收；对象或 `步骤 | 文件 | 改动内容 | 验收` 字符串），避免步骤描述与计划表两套口径。
  - `ask` 的 `options` 先还原 JSON 字符串数组再逐项编号；回执逐行 `A./B./C./D.`，不再印成一整条数组。
  - `graph` 新增 `explain_op: refresh-index`：只刷新文件 mtime 基线（不改功能文字/内容时间），用于执行期"只是 mtime 变了"的漂移；验收后的内容补写仍要 `graph update`。
  - 任意工具回执在"加载版本 ≠ 磁盘版本"时头部带 `⚠ 插件代码未重载`；入口用 `LOADED_VERSION` + `markLoaded()`，避免 DSH 只重载入口时 version.mjs 缓存导致重载后仍误报。
  - `directive` 支持 `directive_scope`（可选文件/动作范围）；`ask` 的 `files` 只作附注，不再生成范围决策。
- CLI `pf`：init / plan / approve / run / check / done / status / plans / audit / decide / accept / reject / supersede / sync / budget / rollback / checkpoints / ask / tools 等常用动作（调顺序、编辑计划、暂停/恢复/终止等用户界面动作以面板与工具为准，CLI 不重复实现）。
- 内置工具 24 个：读（结构/文件/diff/git 状态/日志/审计/依赖/断言）、写（写/补丁/删除，敏感需确认+检查点）、git（分支/提交/变更请求）、执行（test/build/lint/静态检查/截图/自动试玩）、数据（只读 SQL）、基础设施（只读计划）、回滚。

## 8. 存储与安全

- `.pairforge/state.json`（原子写：tmp+rename；**只持久化一份计划**，加载时按状态进度取，避免副本分叉；写前留 `state.json.bak`；所有写入先过 `state.lock`，锁内重读磁盘，同计划 done/changes/预算/已答决策变少时合并磁盘最新进度，防第二写入者旧快照覆盖）、`audit.jsonl`（append-only）、`plans/`（归档）、`checkpoints/`（备份+新建清单）。
- 系统关键路径保护（`systemRisk`）+ 账本保护；项目文件写由 DSH 沙箱兜底（0.1.5 边界功能删除后不再按计划范围拦）；危险命令（发布/远程/格式化/系统服务…）拒绝。
- 不自动发布、不远程登录、不写生产；`init` 在已有 git 仓库时自动把 `.pairforge/` 写进 `.gitignore`；`pf audit --export` 可导出过程证据。

## 9. 已知边界

- 0.1.5 起不再做计划文件范围校验（边界功能删除）；系统关键路径与账本仍由守卫保护，其余交给 DSH 沙箱。
- 一个项目同时只有一个计划在执行，其余排队；收口后自动交棒给队首（仍是待批准，需要用户批准）。
- 面板 HTTP 接口受 DSH Web 鉴权保护，进程外无法直接调用。
- 系统保护的文本层挡不住刻意混淆（编译执行/外部程序），仍需 OS 权限兜底（DSH 不要以管理员运行）。

## 10. 进度地图与回退

- **地图**：`src/pf/map.mjs` 在服务端算好节点/走线/坐标，面板只画。**只有文件节点**；连线 = 计划声明的 `relations`（琥珀色带标签）+ 同一步一起改的文件（每步固定色相）。**近正方形网格**：枚举列数，挑画布宽高比最接近 1:1 的一版（宽≥高优先）。**拐折最少**：同行/同列且中间无卡片挡 → 直线 0 折；相邻列或同排被挡 → 2 折；跨多列 → 4 折（少于 4 折必然穿卡）。**不重合/不穿卡**：每条边在它经过的每条缝里独占偏置、在卡片各面等间距取端口，缝宽按使用数动态加宽。点文件弹悬浮卡片：改哪一块 / 理由逻辑 / 相关步骤（可重开）/ 关联文件。
- **颜色**：绿=完成、灰=待办/复改中、蓝=当前、红=检查失败；文件节点的颜色由覆盖它的步骤推导；被作废的步骤不计入进度；进度线随灰/绿实时重算。
- **reopen（B+C）**：把已收口步骤标回未完成（`reopenCount/reopenReason/reopenedAt/reopenedBy`）；同文件的其他已收口步骤一起灰（`reopenCascadeFrom`）；依赖这些文件的检查结果清掉（`checkResults` + `checksPassed=null`），必须重跑；**待验收也可以拉回**（计划自动退回执行态，0.0.4），只有 `accepted` 与 `halted` 时拒绝。
- **扩范围文件（旧数据）**：0.1.5 起不再产生新的范围扩展；历史计划里批准过的 `scopeExtras` 仍会出现在地图末尾（不参与重排），只连**批准那次扩展时所在的步骤**的声明文件（`scopeGrants.atTask`），**最多 2 条**，之后步骤推进也不换目标；没有归属记录的旧数据固定连声明表第一个文件。颜色独立（紫色），与"同一步一起改"和"计划声明关联"区分。
- **rework**：改标题/描述/文件/改哪一块（`parts`）；工作区内免审并同步批准快照（`approvedSteps/hash`），工作区外必须先 `ask`+files；改到文件而该步已收口时自动按 B+C 回退；`note` 必填并进审计。
- **批准备注**：`plan.approveNote` / `plan.reapproveNote` 落盘、进审计、进计划卡，并随面板唤醒消息带给 AI。

## 11. 项目图谱（`.pairforge/graph.json`）

- **是什么**：整个项目长期演进的一张「功能 ↔ 文件」图。每条功能 = `{ id, name（用户能懂，不写代码术语）, plain（白话解释）, terms[{term,means}]（术语双栏）, files[]（归属）, group（分层/折叠） }`；另有 `log[]` 记每次验收。
- **谁能写**：AI 走工具 `explain`（`get` 读 + 本次影响，`update` 整份写回——**全量替换**，先 get 再改）；人在面板「图谱」页直接改（动作 `explainSave`）。两边的写都规范化（路径统一 `/`、去重、无 id 补稳定 id）。
- **什么时候提醒**：验收是触发点。`acceptPlan` 写一条演进记录（同计划只留最新），并把 `explainPrompt` 放进回执 `plan.explainNote`；面板验收的唤醒消息原样附上，所以"验收后补写"不靠 AI 自觉。用法提示里也有这条硬规则。
- **地图怎么联动**：影响面 = 步骤声明文件 ∪ 旧数据的扩范围批准（`scopeExtras`）∪ 实际改动（`state.changes`）；归属只支持**精确路径**与**目录前缀**（`src/pf/`、`tools/**`）两种写法，不算依赖链（用户定的口径）。`panelData` 给每个地图节点写 `caps[]` 与 `affectsPlan`，面板把被波及功能的文件描橙边 + 角标，并在地图上方给一行「本次改动影响 X、Y｜邻近没动 Z｜其余 N 项未波及」。「邻近」= 与本次改动同目录，或与受影响功能同分组；更远的不列举，只计数。
- **坏数据**：`explain.json` 解析不了时 `corrupt=true` 并在页面与工具回执里显式报错，**绝不**当成"项目没有功能"。
- **欠补写会被追问**：文件里分开记 `contentUpdatedAt`（内容真被改过）与 `updatedAt`（任何写入，含验收记账）。`explainStale` = 最近一条 log 晚于 `contentUpdatedAt`；成立时 `explain get` 加 `⚠ 上次验收（PLAN-…）之后没再更新`，面板「图谱」页出橙色横幅（`explain.due`），任何内容写入后自动消。验收写 log 时走 `saveExplain(..., {contentTouched:false})`，否则它自己会把"欠"抹掉。
- **骨架先行（init 时自动建）**：`ensureSkeleton(root)` = `skeletonFromDirectory` + `mergeSkeleton`。只有证据才生成条目——`package.json` 的 name/scripts/bin、有实际代码的顶层目录、`test/` 测试目录、根下 `index.js`/`client.js`、README 二级标题（>40 字不收）；上限 14 条；空目录零条。**白话一律留空**（`plain:''`），每条带 `evidence`（依据，面板与 `explain get` 都显示）与 `needsReview`（名字来自扫目录，未校对）。`mergeSkeleton` 只加新条、不覆盖任何已有条目（人在面板写过的措辞、AI 补过的白话都不动），所以「按目录重扫」是幂等的。
- **plan 时催**：图谱为空或有条目 `plain` 未填 → 计划回执加一行列出待补名字（`explainTodo`），指回 `explain get`/`explain update`；不硬拦，小项目不该被图谱堵住。

## 12. 自测口径（0.0.10 定）

- **能跑行为的断言才算数**：只断言"源码里含有某个字样"抓不到运行时坏掉的东西——`sharedStream` 新建没 `hold()` 让面板永远"正在读取"，而当时 F25 的源码断言全绿。现在 F29 把 `sharedStream` 从 `client.js` 抠出来，在桩 `fetch/setInterval/setTimeout` 里真跑，断言新建即起心跳、立刻探测一次、同会话只一份、没人订阅即回收，并附**反证**（去掉 hold 就不起心跳）。
- **测试目录必须自带项目标记**：根解析对显式 root 的规则是"向上找最近标记，全都没有才落在本目录"。测试目录若挂在有标记的树里（比如本仓库），计划会写进真实项目（0.0.10 踩过：真实项目多出 5 条垃圾排队计划）。`tmp()` 给每个测试目录写 `package.json` 标记；测"找不到项目标记"用 `tmpBare()`（无标记，且祖先不干净时明确 `skip` 而不是假红）。
- **项目根登记表**：`knownRoots` 是内存表，宿主重启即空 → 选择器 `"projects":[]`。每个项目的 `.pairforge/roots.json` 存全表，冷启动 `restoreRoots()` 恢复；`noteRoot()` 学到根就立刻落盘（只在表变化时写），不等面板轮询。

## 13. 项目图谱（0.1.1 定稿）

- **两个视图**：默认 **功能大纲树**（父功能一行、子功能缩进一级、缩进即层级，父级文件数为整棵子树合计），第二视图为**关系图**（径向三层，供看依赖拓扑）。两视图同一份数据，服务端一次算好、前端只画，同输入永远同一张图。
- **功能层级由 AI 判**：`graph update` 每条功能可带 `parent`（父功能 id）。自指、环、父不存在一律按顶层处理，节点绝不丢；`buildTree()` 负责嵌套与 `subtreeFiles` 合计。
- **文件属性六类**：代码/文档/配置/测试/资源/脚本。默认按路径与扩展名判（`test/`、`*.test.*`→测试；`.md/.txt/.rst`→文档；`.json/.yml/.toml/.ini`→配置；`bin/`、`.ps1/.sh/.bat`→脚本；图片音效字体→资源；其余→代码），AI 可在 `graph update` 用 `graph_file_kinds` 逐条覆写（非法值忽略），存进 `.pairforge/graph.json` 的 `fileKinds`。
- **文件说明只从代码抽**：`summaryOf()` 取文件头注释第一句；没有注释退化成「导出 a、b、c」；都没有就**留空**——不编。
- **未归属不假装有主**：没归属任何功能的文件收进「未归属文件」节点，一眼看出哪里还没登记。
- **依赖必须真实**：`parseImports()` 解析 `import`/`export … from`/`require`/动态 `import()`，`resolveSpec()` 只认项目内实际存在的文件。解析不到不画边、只计数（`stats.unresolvedImports`）；包名与 `.json/.yml` 等非代码引用直接忽略。方向 = 被依赖 → 依赖者。
- **与进度地图双向联动**：图谱里点文件 →「在进度地图中查看」（切到进度页并选中该文件）；进度地图详情里「在图谱中查看」（切回图谱并展开该文件）；本次计划会改的文件两处都是橙点，颜色语义一致。
- **三列分层图（0.1.1 定稿的第二视图）**：`columnLayout()` 输出功能列 → 文件夹列 → 文件列三列坐标（功能列按层级排、父在前子缩进），归属边只连相邻列（实线），文件之间的真实 import 依赖走虚线带箭头；点节点高亮其邻居。径向图被用户否掉（"一圈文件乱连"），不再作为视图入口。
- **数据保护**：`logAcceptance` 不再整份重写文档——直接读盘上原文、只改 `log` 再写回；`saveExplain` 在"已有 N 条功能却要写 0 条"时直接报错（清空必须显式 `allowEmpty`）。F36 用临时项目跑完整"批准→完成→验收"路径断言条数不变，并断言清零会被拒。事故背景：0.1.1 实机验收把 21 条功能写成了空数组。
- **AI 怎么用**：`graph get` 直接回**大纲树**（缩进 + 每个文件带属性标签 + 真实依赖清单），AI 拿它起步比读文字快。用法提示里是硬规则：开工前先读图谱、图谱真实性是硬要求、先确认方向、只做计划内的事。

## 15. 进度页 = 分层文件树（0.1.2 定稿，图谱并入进度）

- **只有一份视图**：进度页就是一棵**水平分层文件树**；「图谱」页签与旧的方块地图都已删除（`MapView/GraphView/ColumnView/ProjectView/TreeView` 全部移除）。
- **分层**：列 0 = 根下的文件夹与文件（混排、文件夹在前），列 N = 上一级目录的子项，末列 = 单文件，最右列 = 功能。文件→功能那条边是虚线，其余是树边。
- **连线交互**：文件↔功能归属线默认隐藏；点文件/功能节点固定显示相关线，再点同一节点隐藏；悬停只做临时预览。文件夹/功能分组仍用点击折叠，不占用固定连线动作。
- **零共线重叠（可复核）**：每条边在源节点、目标节点各占一个**错开的端口 y**（节点内按进出序号、跨列再加层级微偏移）；竖线放在"源列与目标列之间的空隙"里，每条边**独占一个 x**（步长 3px）。`layeredTree()` 自己统计任意两条线段是否共线重叠，结果放在 `overlapFree`，面板与自测都读它当判据。
- **状态色**：文件按进度着色（绿=改好、灰=未完成、蓝=进行中、红=检查失败），目录取子项汇总（有红则红、有蓝则蓝、全绿则绿）。
- **目录解释**：`dirNotes[目录]` 一句话；没写的标 `needsLabel`，面板显示「N 个目录未写解释」并催 AI 补。目录不连功能，只作树节点承载解释。
- **变更检测**：`fileIndex` 存上次扫描的 mtime，`diffFileIndex` 给出新增/删除/修改；面板提示「N 个文件有变动，需更新标注」，杜绝"代码改了标注没改"。


## 14. 联合实测记录（人与 AI 一起点、一起核）

实测口径：**人只做必须眼睛和鼠标的动作；AI 负责读状态/审计/面板接口，确认每一次点击真的落盘**。下表逐条记录，未测的写"待测"，测过的写结论。

| # | 场景 | 人的动作 | AI 的核对手段 | 结果 |
|---|---|---|---|---|
| 1 | 批准计划 + 备注 | 「计划」→「当前执行」的批准核对里写「联测-批准」并点「开始」 | 读 `state`/`audit.jsonl`/`/pairforge/panel/data` | ✅（0.1.3 前在待审卡；入口迁移后按新位置复测） |
| 2 | 执行两步 → 自动待验收 | 无需操作（AI 写文件 + `done`） | 面板状态、`plan.check` 审计、`explainNote` | 待测 |
| 3 | 验收 + 备注 | 验收卡写备注并点验收 | 审计 `plan.accept`、唤醒文本是否带「请更新项目图谱」 | 待测 |
| 4 | 进度页 ✓/✕/↺ | 点某步的 ✓、✕、↺ | 读 `state` 里该步 `done/doneBy/reopened` 与审计 | 待测 |
| 5 | 图谱页大纲树 | 折叠/展开功能、点文件 | 面板接口里 `tree.roots` 的层级与 `kindLabel` | 待测 |
| 6 | 双向跳转 | 图谱点「在进度地图中查看」、地图点「在图谱中查看」 | 页面切换 + 选中文件是否与点击一致 | 待测 |
| 7 | 计划页 ↑↓ / 激活 / 删除 | 对排队计划调序 | `state.plans` 队列顺序与审计 | 待测 |
| 8 | 约束页新增 | 加一条约束 | `state.directives` + 下一轮提示注入 | 待测 |
| 9 | 0.1.3 三按钮 | 对同一计划依次点 开始 / 暂停 / 继续 / 终止 | `state.plan.status` + `state.halted/stopped` + 审计 `plan.approve/pause/resume/stop`（`actor: human`） | 待联测 |
| 10 | 0.1.3 排队编辑 | 排队项「编辑」改目标与步骤文字并保存 | `state.plans.queued` 对应计划 + 审计 `plan.edit` | 待联测 |
| 11 | 0.1.3 改目标 | 当前执行「改目标」保存（待批准计划） | `state.plan.goal` + `needsReconfirm` + 审计 `plan.edit` | 待联测 |
| 12 | 0.1.5 准备阶段 | 待批准计划点「让 AI 核对计划」；让 AI 写 `.pairforge/graph-input.json` 补图谱 / 改工程文件 | `userActions` 有 `reviewPlan`；图谱 `drift` 清零；工程文件不拦（面板列出批准前改动）、账本仍不可写 | 待联测 |
