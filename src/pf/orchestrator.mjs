/* 编排器：Plan–Act–Observe–Reflect + 持久预算 + 决策驱动 + 用户验收闸门。 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  archivePlan, audit, emptyState, isTerminalPlanStatus, listArchivedPlans, listPlanRecords, loadState,
  planNotFoundMessage, pushHistory, readPlanFile, saveState, statePath, STATE_VERSION,
} from './state.mjs';
import { checkpoint, inside, maxRisk, rollback } from './safety.mjs';
import { evaluateCheck, execTool, gitBranchInfo, gitChangedFiles, toolByName } from './tools.mjs';
import {
  checkCountLabel, checkSummary, checkTypeLabel, checkTypeNote, commandRunnerNote, commandsFrom, formatDuration,
  isLegacyTruncatedDesc, makePlan, MODE_LABEL, planCard, planSensitiveNotes, STEP_DESC_LIMIT,
} from './planner.mjs';
import { getVersionInfo, versionLines } from './version.mjs';
import { matchGitCandidates, realityLines, scanTaskReality } from './reality.mjs';
import { directiveList, directivesForTask } from './panel.mjs';
import { explainPrompt, explainStale, loadExplain, logAcceptance } from './explain.mjs';
import { buildFileIndex, diffFileIndex } from './graph.mjs';

const DECISION_OPTIONS = {
  'high-risk': [
    { key: 'approve', label: '批准本次高风险操作' },
    { key: 'skip', label: '跳过这个子任务' },
    { key: 'stop', label: '停止计划' },
  ],
  budget: [
    { key: 'raise', label: '步数预算翻倍并继续' },
    { key: 'raise-min', label: '只加 5 步并继续' },
    { key: 'stop', label: '停止计划' },
  ],
  'budget-writes': [
    { key: 'raise-writes', label: '写入预算翻倍并继续' },
    { key: 'raise-writes-min', label: '只加 5 次写入并继续' },
    { key: 'stop', label: '停止计划' },
  ],
  manual: [
    { key: 'manual-done', label: '我已实现（随后 pf done Sx）' },
    { key: 'stop', label: '停止计划' },
  ],
  failure: [
    { key: 'retry', label: '修正后重试' },
    { key: 'rollback', label: '回滚本任务' },
    { key: 'accept-as-is', label: '接受现状' },
    { key: 'stop', label: '停止计划' },
  ],
  checks: [
    { key: 'retry', label: '修好后重跑检查' },
    { key: 'accept-as-is', label: '接受现状（覆盖失败的检查）' },
    { key: 'stop', label: '停止计划' },
  ],
  gate: [
    { key: 'continue', label: '继续执行这个子任务' },
    { key: 'skip', label: '跳过这个子任务' },
    { key: 'stop', label: '停止计划' },
  ],
  /* 分叉即重批：已批准的计划被改/被作废时升起，人不点头不继续跑。 */
  reapprove: [
    { key: 'confirm', label: '确认当前步骤，更新批准快照' },
    { key: 'restore', label: '恢复批准时的版本（撤销改动）' },
    { key: 'stop', label: '停止计划' },
  ],
  /* sync --from-git 的候选必须由人确认才入账（猜错就是把没做的记成做了）。 */
  sync: [
    { key: 'confirm', label: '确认这些文件属于对应步骤，入账' },
    { key: 'cancel', label: '不入账（只保留报告）' },
  ],
  /* 用户约束门：这一步可能超出用户定的方向，必须人批准这一次。 */
  directive: [
    { key: 'approve-once', label: '批准这一次（仅这一步）' },
    { key: 'approve-plan', label: '本计划内同类命中都放行' },
    { key: 'skip', label: '跳过着一步' },
    { key: 'stop', label: '停止计划' },
  ],
};

function letter(i) { return String.fromCharCode(65 + i); }

/** 当前时钟（HH:MM:SS），给"现测"读数盖时间戳。 */
function clockNow() {
  return new Date().toTimeString().slice(0, 8);
}

function normalizeStopBefore(value) {
  const set = new Set();
  const list = Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value]);
  for (const item of list) {
    for (const part of String(item).split(/[,\s]+/)) {
      const id = part.trim().toUpperCase();
      if (id) set.add(id);
    }
  }
  return set;
}

const REASON_LABELS = {
  budget: '步数预算用完',
  'budget-writes': '写入预算用完',
  'high-risk': '高风险操作待确认',
  'manual-work': '人工步骤待完成（做完后由 AI 调 done 或用户明确确认；不按文件存在自动收口）',
  manual: '人工/AI 子任务待完成',
  failure: '子任务失败',
  checks: '验收检查未通过',
  'check-failed': '验收检查未通过',
  gate: '按 --stop-before 停在子任务前',
  reapprove: '计划步骤被改动，等人重批',
  ask: '有人（AI/人）提出了待决问题',
  halted: '计划已停止',
};

export function reasonLabel(reason) {
  return REASON_LABELS[reason] || reason || '';
}

/** 所有用户审核点统一变成“直接问题 + 可选项”，CLI 与宿主都照这个问，不写报告等人读。 */
export function questionFor(state, plan = state && state.plan) {
  const pending = ((state && state.decisions) || []).find((d) => !d.choice);
  if (pending) {
    return {
      kind: 'decision',
      id: pending.id,
      decisionId: pending.id,
      question: pending.message,
      options: (pending.options || []).map((o, i) => ({
        key: o.key, label: o.label, letter: letter(i), command: `DSH 提问卡选择（CLI 备选：pf decide ${pending.id} ${letter(i)}）`,
      })),
    };
  }
  if (plan && plan.status === 'awaiting-approval') {
    const goal = String(plan.goal || '').slice(0, 60);
    const files = (plan.changesPreview || []).slice(0, 3).join('、');
    const steps = (plan.tasks || []).length;
    return {
      kind: 'approval',
      planId: plan.id,
      question: `是否批准计划 ${plan.id}「${goal}」并开始执行？（${steps} 步${files ? `；预计改 ${files}${(plan.changesPreview || []).length > 3 ? ' 等' : ''}` : ''}）`,
      options: [
        { key: 'approve', label: '批准并开始执行', command: 'DSH 审批卡批准（CLI 备选：pf approve）' },
        { key: 'reject', label: '退回修改', command: 'DSH 审批卡退回（CLI 备选：pf reject --note "..."）' },
      ],
    };
  }
  if (plan && plan.status === 'awaiting-acceptance') {
    const goal = String(plan.goal || '').slice(0, 60);
    const total = (plan.tasks || []).length;
    const done = (plan.tasks || []).filter((t) => t.done || t.skipped || t.superseded).length;
    const changed = [...new Set(((state && state.changes) || []).map((c) => c.file).filter(Boolean))];
    const checks = plan.checks || [];
    const passed = (plan.checkResults || []).filter((r) => r.passed).length;
    const machine = checks.length
      ? `机器判据 ${passed}/${checks.length} 条通过`
      : '机器判据 0 条';
    const changedText = changed.length
      ? `改动 ${changed.length} 个文件（${changed.slice(0, 3).join('、')}${changed.length > 3 ? ' 等' : ''}）`
      : '没有自动写入记录';
    return {
      kind: 'acceptance',
      planId: plan.id,
      question: `是否验收计划 ${plan.id}「${goal}」？（${done}/${total} 步完成；${changedText}；${machine}；accept 仅代表人工判断）`,
      options: [
        { key: 'accept', label: '验收通过', command: 'DSH 审批卡验收（CLI 备选：pf accept --note "..."）' },
        { key: 'reject', label: '退回修改', command: 'DSH 审批卡退回（CLI 备选：pf reject --note "..."）' },
      ],
    };
  }
  return null;
}

export function questionForState(root) {
  return questionFor(loadState(root));
}

/**
 * 问题块的统一文本（CLI 与宿主共用一份）：每个选项后面挂自己的可执行命令，
 * 不再让两个选项共用一条「回答：」让人猜 A 对应哪句。
 */
export function questionLines(question, indent = '') {
  if (!question || !question.question) return [];
  const lines = [`? ${question.question}`];
  (question.options || []).forEach((o, i) => {
    lines.push(`${indent}${letter(i)}. ${o.label}${o.command ? ` → ${o.command}` : ''}`);
  });
  return lines;
}

/** 本次 run 是否真的跑了预检（只影响回执展示，不改变预检"不作为门禁"的口径）。 */
let currentRunPreflightRan = false;

function paused(root, state, results, checkResults = []) {
  saveState(root, state);
  return {
    ok: false,
    paused: true,
    phase: state.phase,
    reason: state.reason || '',
    question: questionFor(state),
    decisions: state.decisions,
    pending: state.decisions.filter((d) => !d.choice),
    results,
    checkResults,
    preflight: (state.plan && state.plan.preflight) || null,
    preflightRan: currentRunPreflightRan,
    progress: progressLines(state, state.plan),
    checksTotal: ((state.plan && state.plan.checks) || []).length,
    superseded: supersededList(state.plan),
  };
}

/** 已作废步骤的回执素材：run 跳过它们时要在回执里点名。 */
function supersededList(plan) {
  return ((plan && plan.tasks) || []).filter((t) => t.superseded)
    .map((t) => ({ id: t.id, reason: t.supersedeReason || '' }));
}

function pendingFor(state, kind, taskId = '') {
  return state.decisions.find((d) => !d.choice && d.kind === kind && (d.taskId || '') === (taskId || ''));
}

/** 所有入口共用：找不到计划时给出“在哪个根找过 / 附近哪里有”。 */
function requirePlan(root, state) {
  if (!state.plan) throw new Error(planNotFoundMessage(root));
  return state.plan;
}

/**
 * 解析"这次动作落在哪个计划上"。
 * - 不传 planId：老口径，只作用于当前活动计划（没计划就报错）；
 * - 传了 planId：必须命中**当前活动计划或排队计划**之一，绝不静默落到活动计划上。
 *   （0.1.2 测评 P0：rework 的 plan_id 被忽略，传 B 计划却改了 A，且无任何提示。）
 */
function resolvePlanTarget(root, state, planId) {
  const want = String(planId || '').trim();
  if (!want) return { plan: requirePlan(root, state), queued: false, id: '' };
  const same = (p) => p && String(p.id || '').toLowerCase() === want.toLowerCase();
  if (same(state.plan)) return { plan: state.plan, queued: false, id: state.plan.id };
  const queuedPlan = (((state.plans || {}).queued) || []).find(same);
  if (queuedPlan) return { plan: queuedPlan, queued: true, id: queuedPlan.id };
  throw new Error(
    `planId 不匹配：当前执行的是 ${state.plan ? state.plan.id : '（无计划）'}，`
    + `排队里也没有 ${want}。面板可能刚切换了计划；刷新后重试（pf plans 看清单）。`,
  );
}

/** 检查补齐通过后，把之前“检查未通过”的待决卡收口，避免状态卡上留一张过期的决策卡。 */
function closeCheckDecisions(state, note) {
  for (const d of state.decisions) {
    if (!d.choice && d.kind === 'checks') {
      d.choice = note || '（验收检查已通过）';
      d.choiceKey = 'auto';
      d.decidedAt = new Date().toISOString();
    }
  }
}

/**
 * 预算/失败类回执必须有进度：哪些步已完成、哪些文件已落盘、还剩几步、预算用量。
 * 只读状态，不改任何东西（暂停回执与状态卡共用）。
 *
 * 证据式进度：内部记账与"仓库证据"两栏并列、不互相掩盖——
 * 插件外干完的活，这里会显示"仓库证据 X/Y 步"，而不是 stubborn 的 0/N。
 */
export function progressLines(state, plan = state && state.plan, opts = {}) {
  const tasks = (plan && plan.tasks) || [];
  const isClosed = (t) => !!(t.done || t.skipped || t.superseded);
  const done = tasks.filter(isClosed);
  const left = tasks.filter((t) => !isClosed(t));
  const files = [...new Set(((state && state.changes) || []).map((c) => c.file).filter(Boolean))];
  const ids = (list, n = 8) => `${list.slice(0, n).map((t) => t.id).join('、')}${list.length > n ? '…' : ''}`;
  const supersededCount = tasks.filter((t) => t.superseded).length;
  const lines = [`进度：已完成 ${done.length}/${tasks.length} 步${done.length ? `（${ids(done)}）` : ''}${supersededCount ? `，其中已作废 ${supersededCount} 步` : ''}`];
  if (left.length) lines.push(`剩余 ${left.length} 步（${ids(left)}）`);
  lines.push(`已落盘文件 ${files.length} 个${files.length ? `：${files.slice(0, 6).join('、')}${files.length > 6 ? '…' : ''}` : ''}`);
  const root = (state && state.root) || (plan && plan.root) || '';
  if (root && opts.reality !== false) {
    const scan = scanTaskReality(root, tasks, (state && state.changes) || [], { plan });
    if (scan.evidenceEligible) {
      const evidenceIds = scan.perTask.filter((x) => x.state === 'evidence').map((x) => x.id);
      lines.push(`仓库证据 ${scan.evidenceMet}/${scan.evidenceEligible} 步${evidenceIds.length ? `（${evidenceIds.join('、')}）` : ''}`);
    }
  }
  if (opts.budget !== false && plan && plan.budget) {
    lines.push(`预算用量：步 ${state.budget.usedSteps || 0}/${plan.budget.steps} · 写 ${state.budget.usedWrites || 0}/${plan.budget.writes} · 重试 ${state.budget.usedRetries || 0}/${plan.budget.retries}`);
  }
  return lines;
}

function makeDecision(state, kind, message, taskId = '', extra = {}) {
  const existing = pendingFor(state, kind, taskId);
  /* 累计规则：**提问类（ask）**不同问题一律新建，绝不互相顶掉（用户实测三条只剩一条）；
   * 状态类（检查失败/预算/范围）保留"用本轮数据刷新同一张卡"的原行为，避免旧读数挂着。 */
  const mayReuse = existing && (kind === 'ask' ? existing.message === message : true);
  if (mayReuse) {
    /*
     * 同一类决策又触发了：用本轮数据刷新，绝不沿用上一轮的说法。
     * （复用旧 decision 会让决策块里的失败清单停留在上一轮读数，
     *   与同一条回执里的逐项结果互相矛盾。）
     */
    const nextProgress = extra.progress || null;
    if (existing.message !== message || JSON.stringify(existing.progress || null) !== JSON.stringify(nextProgress)) {
      existing.previousMessage = existing.message;
      existing.message = message;
      existing.progress = nextProgress;
      existing.refreshedAt = new Date().toISOString();
      existing.refreshCount = (existing.refreshCount || 0) + 1;
      pushHistory(state, 'AwaitHumanDecision', `${existing.id} 已用本轮数据刷新`);
    }
    /* 候选数据也随卡刷新（再跑一次 sync 时用新候选，不沿用旧文件列表）。 */
    if (extra.data !== undefined) existing.data = extra.data;
    return existing;
  }
  const d = {
    id: `D-${state.decisions.length + 1}`,
    kind,
    message,
    taskId,
    /* ask 类决策带调用方自定义的选项；其余用 DECISION_OPTIONS 的固定选项。 */
    options: extra.options || DECISION_OPTIONS[kind] || [],
    at: new Date().toISOString(),
    choice: null,
    progress: extra.progress || null,
    data: extra.data === undefined ? null : extra.data,
  };
  state.decisions.push(d);
  state.reason = kind;
  pushHistory(state, 'AwaitHumanDecision', message);
  return d;
}

function halt(state, reason) {
  state.halted = true;
  state.haltedReason = reason;
  state.reason = 'halted';
  if (state.plan) state.plan.status = 'paused';
  pushHistory(state, 'AwaitHumanDecision', reason);
}

/* ---------- 步骤保真：批准时存快照，run 前比对 ---------- */

/** 一步"是什么"的身份字段：id/标题/工具/产物文件/风险。执行状态（done 等）不算身份。 */
function stepIdentities(tasks = []) {
  return tasks.map((t) => ({
    id: t.id, title: t.title, tool: t.tool || null,
    files: t.intendedFiles || [], risk: t.risk || '',
  }));
}

function hashIdentities(identities) {
  return crypto.createHash('sha256').update(JSON.stringify(identities)).digest('hex').slice(0, 16);
}

/** 计划当前步骤的指纹：批准快照与 run 前比对都用它，口径必须一致。 */
function planStepHash(tasks) {
  return hashIdentities(stepIdentities(tasks));
}

/** 当前步骤与批准快照的差异描述；一致返回 null。 */
function findStepDrift(plan) {
  if (!plan || !plan.approvedStepsHash || !Array.isArray(plan.approvedSteps)) return null;
  const current = stepIdentities(plan.tasks);
  if (hashIdentities(current) === plan.approvedStepsHash) return null;
  const before = new Map(plan.approvedSteps.map((s) => [s.id, s]));
  const now = new Map(current.map((s) => [s.id, s]));
  const changed = [];
  for (const [id, s] of now) {
    const old = before.get(id);
    if (!old) { changed.push(`${id} 是批准后新增的步骤`); continue; }
    const bits = [];
    if (old.title !== s.title) bits.push('标题变了');
    if ((old.tool || '') !== (s.tool || '')) bits.push('工具变了');
    if ((old.files || []).join(',') !== (s.files || []).join(',')) bits.push('产物文件变了');
    if ((old.risk || '') !== (s.risk || '')) bits.push('风险变了');
    if (bits.length) changed.push(`${id} ${bits.join('、')}`);
  }
  for (const id of before.keys()) if (!now.has(id)) changed.push(`${id} 被删掉了`);
  return changed.length ? changed.join('；') : '步骤顺序/内容有变化';
}

/** 恢复批准版本：按快照把身份字段还原（完成/跳过标记保留）。 */
function restoreApprovedSteps(plan) {
  const snapshot = plan.approvedSteps || [];
  const snapIds = new Set(snapshot.map((s) => s.id));
  const kept = [];
  for (const t of plan.tasks) {
    if (snapIds.has(t.id)) {
      const s = snapshot.find((x) => x.id === t.id);
      t.title = s.title;
      t.tool = s.tool;
      t.intendedFiles = s.files || [];
      t.risk = s.risk;
      delete t.superseded;
      delete t.supersedeReason;
      delete t.supersededAt;
      delete t.supersededBy;
      kept.push(t);
    } else if (t.done || t.skipped) {
      t.extraAfterApproval = true; /* 已收口的批准外步骤：保留记录，但标明是批准外产物 */
      kept.push(t);
    }
    /* 批准外且未收口的步骤：随恢复移除 */
  }
  for (const s of snapshot) {
    if (!kept.some((t) => t.id === s.id)) {
      kept.push({
        id: s.id, title: s.title, tool: s.tool, manual: !s.tool,
        risk: s.risk || 'medium', args: {}, verify: null, intendedFiles: s.files || [],
      });
    }
  }
  plan.tasks = kept;
  plan.approvedStepsHash = hashIdentities(stepIdentities(kept));
}

export function createPlan(root, goal, opts = {}) {
  const prev = loadState(root);
  const active = prev.plan && !isTerminalPlanStatus(prev.plan.status);
  /* 图谱过期/漂移只在"没有在办计划、要开新计划"（或 --replace 顶掉当前计划）时硬拦。
   * 执行中新建计划只会排队，不应该因为执行期的文件变动被卡住——提示即可（N8）。 */
  if (!active || opts.replace) {
    try {
      const stale = explainStale(loadExplain(root));
      if (process.env.PF_DEBUG_STALE) console.error('[stale-gate] root=', root, 'stale=', JSON.stringify(stale));
      if (stale && !opts.ignoreStaleGraph) {
        throw new Error(`项目图谱过期：上次验收 ${stale.plan} 之后没有更新。先 pairforge(graph) 用 update 补写（先 graph get 看现状；长清单写成 .pairforge/ 下的输入文件再用 graph_file 传入，待批期间也允许写），再新建计划`);
      }
      /* 文件变了但标注没更新，同样不许开新计划（任意项目通用：靠 fileIndex 的 mtime 比对）。
       * 没有基线（老图谱没存过索引）时先放行，等下一次 graph update 建基线。 */
      const doc = loadExplain(root);
      const baseline = Object.keys(doc.fileIndex || {}).length;
      const drift = baseline ? diffFileIndex(doc.fileIndex, buildFileIndex(root)) : { total: 0, added: [], changed: [], removed: [] };
      if (drift.total > 0 && !opts.ignoreStaleGraph) {
        throw new Error(`有 ${drift.total} 个文件有变动（新增 ${drift.added.length} / 修改 ${drift.changed.length} / 删除 ${drift.removed.length}），标注已过期：先 pairforge(graph) 补写说明再新建计划（长清单写成 .pairforge/ 下的输入文件再用 graph_file 传入，待批期间也允许写）`);
      }
    } catch (error) {
      const msg = String((error && error.message) || '');
      if (process.env.PF_DEBUG_STALE) console.error('[gate-catch]', msg);
      /* 只吞"读图谱失败"这类非门禁错误；两条硬门自己的报错必须原样抛出。 */
      if (/图谱过期|标注已过期|个文件有变动/.test(msg)) throw error;
    }
  }
  if (!goal) throw new Error('plan 需要目标：pf plan "<要实现什么>"（DSH 用 goal 参数）');
  if (opts.file && !inside(root, opts.file)) throw new Error(`路径越界：${opts.file}（只允许项目根内；--file 用相对项目根的路径）`);

  if (active && !opts.replace) {
    /* 多计划（A）：已有活动计划时，新计划进排队，而不是报错或替换。 */
    const queuedPlan = makePlan(root, goal, { ...opts, settings: prev.settings || {} });
    queuedPlan.status = 'queued';
    queuedPlan.queuedAt = new Date().toISOString();
    prev.plans = prev.plans || { active: null, queued: [], recent: [] };
    prev.plans.queued = [...(prev.plans.queued || []), queuedPlan];
    saveState(root, prev);
    audit(root, { action: 'plan.queue', plan: queuedPlan.id, after: prev.plan.id, steps: (queuedPlan.tasks || []).length });
    return queuedPlan;
  }
  if (active && opts.replace) {
    const status = prev.plan.status;
    /* 实机事故：AI 用 --replace --discard 把用户刚批准的在办计划顶掉，"上一个计划被顶没了"。
     * 在办（approved）计划一律不许覆盖；想加活就排队（不带 replace），做完自动交棒。 */
    if (status === 'approved') {
      throw new Error(`上一份计划 ${prev.plan.id} 已批准、正在执行：不能覆盖（--replace 被拒绝）。要追加工作请直接 plan（不带 replace），它会排队并在当前计划收口后自动交棒`);
    }
    if (status === 'awaiting-acceptance') {
      throw new Error(`上一份计划 ${prev.plan.id} 正在等待用户验收：先 pf accept ${prev.plan.id} 或 pf reject ${prev.plan.id}；为避免丢失验收，--replace 不会归档它`);
    }
    if (!opts.discard) {
      throw new Error(`上一份计划 ${prev.plan.id}（${status}）尚未收口：先 pf reject ${prev.plan.id}，或显式 --replace --discard 丢弃并归档`);
    }
    prev.plan.status = 'discarded';
    prev.plan.discardedAt = new Date().toISOString();
    prev.plan.discardNote = opts.discardNote || '用户 --replace --discard';
    archivePlan(root, prev.plan);
    audit(root, { action: 'plan.discard', plan: prev.plan.id, status, note: prev.plan.discardNote });
  }

  const state = emptyState();
  state.root = root;
  state.settings = { ...(prev.settings || {}) };
  /* 用户约束是跨计划的（用户定的方向，不随计划重建而丢）。 */
  state.directives = Array.isArray(prev.directives) ? prev.directives : [];
  const plan = makePlan(root, goal, { ...opts, settings: state.settings });

  state.goal = goal;
  state.domain = plan.domain;
  state.mode = plan.mode;
  state.plan = plan;
  state.budget = {
    steps: plan.budget.steps,
    writes: plan.budget.writes,
    retries: plan.budget.retries,
    usedSteps: 0,
    usedWrites: 0,
    usedRetries: 0,
  };
  pushHistory(state, 'Intake', goal);
  pushHistory(state, 'Plan', plan.goal);
  state.phase = 'AwaitPlanApproval';
  state.reason = '';
  saveState(root, state);
  audit(root, { action: 'plan.create', plan: plan.id, goal, mode: plan.mode });
  return plan;
}

export function approvePlan(root, opts = {}) {
  /* 直接调用 = 人（CLI/面板）：只有显式传 agent/ai 才记成 AI。 */
  const actor = (opts.actor === 'agent' || opts.actor === 'ai') ? 'agent' : 'human';
  const state = loadState(root);
  const plan = requirePlan(root, state);
  if (plan.status !== 'awaiting-approval') {
    /* 步骤被改过之后，人确认接受新步骤 → pf approve --reapprove 只更新快照。 */
    if (!(opts.reapprove && ['approved', 'check-failed'].includes(plan.status))) {
      throw new Error(`计划 ${plan.id} 当前状态是 ${plan.status}，不能再次批准；步骤改动后要重新认可，用 pf approve --reapprove`);
    }
    plan.approvedSteps = stepIdentities(plan.tasks);
    plan.approvedStepsHash = planStepHash(plan.tasks);
    plan.reapprovedAt = new Date().toISOString();
    delete plan.needsReconfirm;
    if (opts.note !== undefined && opts.note !== null && String(opts.note).trim()) {
      plan.reapproveNote = String(opts.note).trim().slice(0, 2000);
    }
    state.reason = '';
    for (const d of state.decisions) {
      if (!d.choice && d.kind === 'reapprove') {
        d.choice = '（用户 pf approve --reapprove 认可了当前步骤）';
        d.choiceKey = 'reapprove';
        d.decidedAt = new Date().toISOString();
      }
    }
    saveState(root, state);
    audit(root, { action: 'plan.approve.reapprove', plan: plan.id, note: plan.reapproveNote || null });
    return plan;
  }
  plan.status = 'approved';
  plan.approvedAt = new Date().toISOString();
  /*
   * 批准备注是用户拍板时说的话：必须留下（面板曾经只把它传进 approvePlan 就丢了，
   * AI 看不到、status 也看不到）。留档 + 进审计 + 进计划卡。
   */
  if (opts.note !== undefined && opts.note !== null && String(opts.note).trim()) {
    plan.approveNote = String(opts.note).trim().slice(0, 2000);
  }
  plan.approvedBy = actor;
  /* 人点过「开始」= 对当前这份内容负责：清掉"改过待确认"标记，面板不再提示。 */
  delete plan.needsReconfirm;
  /* 批准时的产物基线：供“计划与现实”判断哪些产物是本轮新建的；不再据此自动收口任务。 */
  plan.baseline = {};
  for (const t of plan.tasks || []) {
    for (const f of t.intendedFiles || []) {
      try { plan.baseline[f] = { exists: true, mtime: fs.statSync(path.resolve(root, f)).mtimeMs }; }
      catch { plan.baseline[f] = { exists: false }; }
    }
  }
  /* 批准 = 对这份步骤清单负责：存身份快照，run 前比对，防"批准的和跑的不是同一回事"。 */
  plan.approvedSteps = stepIdentities(plan.tasks);
  plan.approvedStepsHash = planStepHash(plan.tasks);

  /* 默认只记录分支名，不碰 HEAD。只有显式 createBranch 才创建/切换，并在回执里说清带过去多少脏文件。 */
  if (plan.branch) {
    const before = gitBranchInfo(root);
    plan.branchBefore = before ? before.branch : null;
    plan.dirtyBefore = before ? before.dirtyCount : null;
    plan.branchCreated = false;
    if (!before) {
      plan.branchSummary = `计划记录了工作分支 ${plan.branch}，但当前目录不是 git 仓库：未创建/未切换`;
    } else if (opts.createBranch) {
      const r = execTool(root, 'git.create_branch', { name: plan.branch }, { settings: state.settings, approved: true });
      plan.branchCreated = !!r.ok;
      plan.branchNote = String(r.output || '').slice(0, 300);
      const after = gitBranchInfo(root);
      plan.branchAfter = after ? after.branch : null;
      plan.branchSummary = r.ok
        ? (after && after.branch === before.branch
          ? `已在工作分支 ${before.branch}（无需切换；工作树 ${before.dirtyCount} 个脏文件）`
          : `已把 HEAD 从 ${before.branch} 切到 ${after ? after.branch : plan.branch}（工作树 ${before.dirtyCount} 个脏文件已一并带过去）`)
        : `未切换分支：${plan.branchNote}（HEAD 仍在 ${before.branch}）`;
    } else {
      plan.branchSummary = `工作分支 ${plan.branch} 仅记录，未创建/未切换（当前 HEAD：${before.branch}，工作树 ${before.dirtyCount} 个脏文件）`;
    }
  }
  pushHistory(state, 'Act', `计划已批准${plan.branchSummary ? `；${plan.branchSummary}` : ''}${plan.approveNote ? `；批准备注：${plan.approveNote}` : ''}`);
  state.reason = '';
  saveState(root, state);
  audit(root, {
    action: 'plan.approve', plan: plan.id, branch: plan.branch || null, actor,
    note: plan.approveNote || null,
    branchCreated: plan.branchCreated ?? null, createBranch: !!opts.createBranch,
    branchSummary: plan.branchSummary || null, dirtyBefore: plan.dirtyBefore ?? null,
  });
  return plan;
}

function buildReflection(task, res, verify) {
  const expected = task.verify
    ? `${task.verify.tool} 成立（${JSON.stringify(task.verify.args || {})}）`
    : `${task.tool || '人工任务'} 返回成功`;
  const observed = verify
    ? `${verify.tool} → ${verify.ok ? '成立' : '不成立'}`
    : `${task.tool || '人工任务'} → ${res.ok ? '成功' : '失败'}`;
  const passed = !!res.ok && (!task.verify || !!(verify && verify.ok));
  return {
    subtaskId: task.id,
    tool: task.tool,
    expected,
    observed,
    passed,
    nextAction: passed ? 'continue' : 'ask-human',
    notes: passed
      ? (res.degraded ? '工具降级运行（非 git 仓库等），结论可信度降低' : '')
      : String((verify && verify.output) || res.output || '').slice(0, 300),
    at: new Date().toISOString(),
  };
}

/** 把当前执行上下文塞进计划（切换时原样带回，避免"换计划但进度/待审/预算还是旧的"）。 */
function stashRuntime(state) {
  const plan = state.plan;
  if (!plan) return;
  plan.runtime = {
    /* haltedReason / stopped 必须一起存：只存 halted 会让暂停计划在交棒后显示
     * "已停止：（无原因）"，用户以为自己误点了停止（0.0.6 实弹复测抓到）。 */
    phase: state.phase, reason: state.reason, halted: state.halted,
    haltedReason: state.haltedReason || '', stopped: state.stopped === true,
    budget: { ...state.budget }, decisions: state.decisions,
    changes: state.changes, history: state.history,
  };
}

function restoreRuntime(state, plan) {
  const rt = plan.runtime || {};
  state.phase = rt.phase || (plan.status === 'approved' ? 'Act' : 'Plan');
  state.reason = rt.reason || '';
  state.halted = rt.halted === true;
  state.haltedReason = rt.halted === true ? (rt.haltedReason || '（暂停原因未记录）') : '';
  state.stopped = rt.stopped === true;
  state.budget = rt.budget ? { ...rt.budget } : { steps: 5, writes: 10, retries: 2, usedSteps: 0, usedWrites: 0, usedRetries: 0 };
  state.decisions = Array.isArray(rt.decisions) ? rt.decisions : [];
  state.changes = Array.isArray(rt.changes) ? rt.changes : [];
  state.history = Array.isArray(rt.history) ? rt.history : [];
}

/** 多计划：激活一个排队计划（当前未收口的计划回排队，不丢进度）。 */
export function activatePlan(root, planId) {
  const state = loadState(root);
  const id = String(planId || '').toUpperCase();
  const plans = state.plans || { active: state.plan, queued: [], recent: [] };
  const target = (plans.queued || []).find((p) => String(p.id).toUpperCase() === id);
  if (!target) {
    if (state.plan && String(state.plan.id).toUpperCase() === id) return state.plan;
    throw new Error(`没有排队中的计划 ${planId}：pf plans 看清单`);
  }
  stashRuntime(state);
  state.plans.queued = (plans.queued || []).filter((p) => p !== target);
  const current = state.plan;
  if (current && !isTerminalPlanStatus(current.status)) {
    state.plans.queued = [current, ...state.plans.queued];
  }
  state.plan = target;
  state.plans.active = target;
  /* 激活后：标题/领域/模式跟着换（否则会出现"换了计划但标题还是旧的"），排队计划转为待批准。 */
  if (target.status === 'queued') target.status = 'awaiting-approval';
  state.goal = target.goal || '';
  state.domain = target.domain || state.domain;
  state.mode = target.mode || state.mode;
  state.halted = false;
  state.haltedReason = '';
  restoreRuntime(state, target);
  pushHistory(state, state.phase, `切换到计划 ${target.id}`);
  saveState(root, state);
  audit(root, { action: 'plan.activate', plan: target.id, previous: current ? current.id : null });
  return target;
}

/**
 * 自动交棒：当前计划已收口（验收/退回/归档）且队列非空时，把队首排队计划提升为待批准。
 * 排队不能只是"存着"——没有交棒钩子，排队计划就是永久搁置的死计划。
 * 复用 activatePlan（它会换标题/领域/模式并 restoreRuntime），这里只负责判定时机与记账。
 */
function promoteNextQueued(root) {
  const state = loadState(root);
  if (state.plan && !isTerminalPlanStatus(state.plan.status)) return null;
  const queued = ((state.plans && state.plans.queued) || []).filter((p) => p && !isTerminalPlanStatus(p.status));
  if (!queued.length) return null;
  const next = queued[0];
  const target = activatePlan(root, next.id);
  audit(root, { action: 'plan.queue.promote', plan: target.id, queued_left: queued.length - 1 });
  return target;
}

/** 多计划：删除排队中的计划（记入 recent，不可恢复）。 */
export function deletePlan(root, planId) {
  const state = loadState(root);
  const id = String(planId || '').toUpperCase();
  const plans = state.plans || { active: state.plan, queued: [], recent: [] };
  if (state.plan && String(state.plan.id).toUpperCase() === id) {
    throw new Error(`不能直接删除正在执行的计划 ${state.plan.id}：先 reject/归档，或用 plans --archive`);
  }
  const target = (plans.queued || []).find((p) => String(p.id).toUpperCase() === id);
  if (!target) throw new Error(`没有排队中的计划 ${planId}：pf plans 看清单`);
  state.plans.queued = plans.queued.filter((p) => p !== target);
  state.plans.recent = [...(plans.recent || []), {
    id: target.id, goal: target.goal, status: 'deleted', at: new Date().toISOString(), steps: (target.tasks || []).length,
  }];
  saveState(root, state);
  audit(root, { action: 'plan.delete', plan: target.id });
  return { id: target.id };
}

/** 多计划：调整排队顺序（顺序即优先级）。 */
export function reorderQueued(root, order = []) {
  const state = loadState(root);
  const queued = (state.plans && state.plans.queued) || [];
  const ids = (Array.isArray(order) ? order : []).map(String);
  const current = queued.map((p) => String(p.id));
  if (ids.length !== current.length || new Set(ids).size !== ids.length || ids.some((id) => !current.includes(id))) {
    throw new Error(`顺序必须是现有排队计划 id 的一个排列（收到 ${JSON.stringify(ids)}）`);
  }
  const map = new Map(queued.map((p) => [String(p.id), p]));
  state.plans.queued = ids.map((id) => map.get(id));
  saveState(root, state);
  audit(root, { action: 'plan.queue.reorder', order: ids });
  return state.plans.queued;
}

export function runPlan(root, opts = {}) {
  const state = loadState(root);
  currentRunPreflightRan = false;
  const plan = requirePlan(root, state);
  if (state.halted) throw new Error(state.stopped
    ? `计划已终止：${state.haltedReason || '（终止原因未记录）'}；要重新开工用 pf plan "<新目标>"（旧计划 pf plans --archive <id> 归档）`
    : `计划已暂停：${state.haltedReason || '（暂停原因未记录）'}；请在面板点「恢复」（或 pf resume）后继续 run，不要重新 plan`);
  if (plan.status === 'awaiting-acceptance') throw new Error(`计划已完成，等待用户验收：pf accept ${plan.id} --note "..." 或 pf reject ${plan.id} --note "..."`);
  if (plan.status === 'accepted') throw new Error(`计划已被用户验收，无需再执行；看详情 pf plans ${plan.id}`);
  if (plan.status === 'rejected') throw new Error(`计划已被退回，请重新规划：pf plan "<新目标>"（旧计划 pf plans --archive ${plan.id} 清理）`);
  if (!['approved', 'check-failed'].includes(plan.status)) throw new Error('计划未批准：先 pf approve（不允许未批准执行写操作）');
  if (plan.mode === 'ask') throw new Error('询问模式不执行计划；要执行用 pf plan "<目标>" --mode plan 重新规划');

  /* 步骤被改/作废后升起的重批卡没被回答之前，不许继续跑（分叉即重批）。 */
  const reapprovePending = state.decisions.find((d) => !d.choice && d.kind === 'reapprove');
  if (reapprovePending) {
    state.reason = 'reapprove';
    return paused(root, state, []);
  }
  /* 步骤与批准时不一致 → 拒绝执行，并给出两条出路（认可新步骤 / 看差异）。 */
  const drift = findStepDrift(plan);
  if (drift) {
    throw new Error(`步骤与批准时不一致，拒绝执行：${drift}。认可新步骤：pf approve --reapprove；看完整差异：pf plans ${plan.id}`);
  }

  const cmds = commandsFrom(root, state.settings || {});
  const ctx = {
    approved: false,
    settings: state.settings || {},
    planId: plan.id,
    taskId: '',
    changes: [],
    planFiles: [...new Set((plan.tasks || []).flatMap((t) => t.intendedFiles || []))],
    testCommand: cmds.test || (plan.commands && plan.commands.test) || '',
    buildCommand: cmds.build || (plan.commands && plan.commands.build) || '',
  };
  const perRunCap = Number(opts.maxSteps) > 0 ? Number(opts.maxSteps) : Infinity;
  const stopBefore = normalizeStopBefore(opts.stopBefore);
  const stopBeforeWrite = !!opts.stopBeforeWrite;
  let stepsThisRun = 0;
  const results = [];

  const doubled = (limit, used) => Math.max(Math.ceil(limit * 2), (used || 0) + 10);
  const budgetStepMsg = () => `步数预算已用完（${state.budget.usedSteps || 0}/${plan.budget.steps}）。要一次性把步数预算翻倍到 ${doubled(plan.budget.steps, state.budget.usedSteps)} 并继续吗？`;
  const budgetWriteMsg = () => `写入预算已用完（${state.budget.usedWrites || 0}/${plan.budget.writes}）。要一次性把写入预算翻倍到 ${doubled(plan.budget.writes, state.budget.usedWrites)} 并继续吗？`;
  const budgetPause = (kind, message) => {
    makeDecision(state, kind, message, '', { progress: progressLines(state, plan) });
    return paused(root, state, results);
  };

  /*
   * 预检（pre-flight）：开工前先跑一遍验收检查，只为让人看到"现在的尺子量出来是哪几条红"。
   * 它不作为门禁：不改 plan.status、不设 check-failed、不为它暂停（旧行为会在这里停人等决定，
   * 等于拿"交付完成后的尺子"量"开工之前"）。
   *
   * 只由显式 preflight: true（pf run --preflight / DSH run preflight）触发：
   * 只预检并立即返回，不执行任务、不推进阶段、不产生决策。普通 run 不再自动跑预检——
   * 验收判据可能包含整套构建/测试，用户批准后若先同步跑一轮预检，会把回复后的等待
   * 拖到几十秒甚至几分钟，看起来像 run 卡死。需要开工前读数时显式调用 check/run --preflight。
   */
  const wantsPreflightOnly = opts.preflight === true;
  const planChecks = plan.checks || [];
  const preflightDue = planChecks.length > 0 && wantsPreflightOnly;
  if (preflightDue) {
    const preResults = planChecks.map((c) => evaluateCheck(root, c, ctx));
    const passedCount = preResults.filter((r) => r.passed).length;
    const inconclusiveCount = preResults.filter((r) => r.inconclusive).length;
    plan.preflight = {
      at: new Date().toISOString(), total: preResults.length, passed: passedCount, inconclusive: inconclusiveCount, results: preResults,
    };
    if (wantsPreflightOnly) {
      currentRunPreflightRan = true;
      pushHistory(state, 'Observe', `预检（pre-flight）${checkCountLabel(passedCount, preResults.length, inconclusiveCount)}；不作为门禁`);
      audit(root, {
        action: 'plan.preflight', plan: plan.id, total: preResults.length, passed: passedCount,
        failed: preResults.filter((r) => !r.passed && !r.inconclusive).map((r) => r.id), inconclusive: inconclusiveCount, stage: 'requested',
      });
      saveState(root, state);
      return {
        ok: true, preflightOnly: true, phase: state.phase, reason: '',
        question: null, decisions: state.decisions, pending: [],
        results: [], checkResults: [],
        preflight: plan.preflight,
        preflightRan: true,
        progress: progressLines(state, plan, { budget: false }),
        checksTotal: planChecks.length,
        superseded: supersededList(plan),
      };
    }
    pushHistory(state, 'Observe', `预检（pre-flight）${checkCountLabel(passedCount, preResults.length, inconclusiveCount)}；不作为门禁`);
    currentRunPreflightRan = true;
    audit(root, {
      action: 'plan.preflight', plan: plan.id, total: preResults.length, passed: passedCount,
      failed: preResults.filter((r) => !r.passed && !r.inconclusive).map((r) => r.id), inconclusive: inconclusiveCount,
    });
    saveState(root, state);
  }

  for (const task of plan.tasks) {
    /* 已作废的步骤不执行、不耗预算，回执与状态卡都会点名它和作废原因。 */
    if (task.done || task.skipped || task.superseded) continue;

    if ((state.budget.usedSteps || 0) >= plan.budget.steps || stepsThisRun >= perRunCap) {
      if (stepsThisRun >= perRunCap && (state.budget.usedSteps || 0) < plan.budget.steps) {
        makeDecision(state, 'budget', `本次已达到 --max-steps ${perRunCap}（累计步数 ${state.budget.usedSteps}/${plan.budget.steps}）。要一次性把步数预算翻倍到 ${doubled(plan.budget.steps, state.budget.usedSteps)} 并再跑一段吗？`, '', { progress: progressLines(state, plan) });
        return paused(root, state, results);
      }
      return budgetPause('budget', budgetStepMsg());
    }

    const def = task.tool ? toolByName(task.tool) : null;
    const risk = maxRisk(task.risk, def && def.risk);
    const isWrite = !!(def && def.side_effect === 'write');
    const writesNow = isWrite && !(task.args && task.args.dry_run);

    if (risk === 'high' && !task.approved) {
      makeDecision(state, 'high-risk', `是否批准执行高风险操作 ${task.id}：${task.title}？`, task.id);
      return paused(root, state, results);
    }
    if (task.manual) {
      /*
       * 人工步骤不是"审批"，只是状态：还没做完就不往下走。
       * 做完后由 AI 的 done（或用户明确确认）标记，再 run 继续——
       * 不要把"你完成了吗"做成一张要用户点的审批卡（那会在人还没动手时就替人撒谎）。
       */
      state.reason = 'manual-work';
      pushHistory(state, 'AwaitManualWork', `${task.id} 人工步骤待完成（做完由 AI done ${task.id} 或用户确认；不按文件存在自动收口）`);
      return paused(root, state, results);
    }
    if (writesNow && (state.budget.usedWrites || 0) >= plan.budget.writes) {
      return budgetPause('budget-writes', budgetWriteMsg());
    }
    /* --stop-before / --stop-before-write 在动手前停；high-risk 已有自己的确认闸门，不重复停。 */
    const explicitStop = stopBefore.has(task.id.toUpperCase());
    const writeStop = stopBeforeWrite && writesNow;
    if ((explicitStop || writeStop) && !task.stopApproved && risk !== 'high') {
      const why = explicitStop
        ? `--stop-before 停在 ${task.id} 之前`
        : '--stop-before-write 停在写入前';
      makeDecision(state, 'gate', `是否继续执行 ${task.id}：${task.title}（${task.risk}${writesNow ? '，写操作' : ''}；${why}）？`, task.id);
      return paused(root, state, results);
    }

    /*
     * 用户约束门：这一步命中用户约束时，不静默执行，也不只标黄——升起审批卡，
     * 等人回答"批准这一次/跳过/停止"。未回答前 run 被 index.js 的等待与工具守卫挡住。
     */
    const directiveHits = directivesForTask(state, task);
    if (directiveHits.length && !task.directiveApproved) {
      makeDecision(
        state,
        'directive',
        `任务 ${task.id}「${task.title}」超出你定的约束：${directiveHits.map((d) => `「${d.text}」`).join('、')}。是否批准这一次？`,
        task.id,
        { data: { directives: directiveHits.map((d) => ({ id: d.id, text: d.text })) } },
      );
      return paused(root, state, results);
    }

    pushHistory(state, 'Act', `${task.id} ${task.title}`);
    saveState(root, state);
    ctx.taskId = task.id;
    ctx.approved = !!task.approved;
    if (writesNow && !ctx.checkpointDir) {
      ctx.checkpointDir = checkpoint(root, 'task', { planId: plan.id, taskId: task.id });
      task.checkpoint = path.basename(ctx.checkpointDir);
    }

    let reflect = null;
    for (;;) {
      if ((state.budget.usedSteps || 0) >= plan.budget.steps) {
        return budgetPause('budget', budgetStepMsg());
      }
      stepsThisRun++;
      state.budget.usedSteps = (state.budget.usedSteps || 0) + 1;

      const res = execTool(root, task.tool, task.args || {}, ctx);
      pushHistory(state, 'Observe', `${task.id} ${res.ok ? 'OK' : 'FAIL'}`);
      let verify = null;
      if (res.ok && task.verify) verify = execTool(root, task.verify.tool, task.verify.args || {}, ctx);
      reflect = buildReflection(task, res, verify);
      pushHistory(state, 'Reflect', `${task.id} ${reflect.passed ? '通过' : '失败'}${reflect.notes ? `：${reflect.notes}` : ''}`);
      state.reflections.push(reflect);
      if (state.reflections.length > 300) state.reflections.splice(0, state.reflections.length - 300);
      results.push({ ...reflect, output: String((verify && verify.output) || res.output || '').slice(0, 2000) });

      if (reflect.passed) break;

      if (plan.mode === 'restricted') {
        const remaining = plan.budget.retries - (state.budget.usedRetries || 0);
        if (remaining > 0) {
          state.budget.usedRetries = (state.budget.usedRetries || 0) + 1;
          pushHistory(state, 'Reflect', `${task.id} 失败，受限代理模式自动重试（剩余 ${remaining - 1} 次）`);
          continue;
        }
      }
      makeDecision(state, 'failure', `子任务 ${task.id} 失败：${String(reflect.notes || '').slice(0, 200)}。是否修正后重试？`, task.id);
      return paused(root, state, results);
    }

    task.done = true;
    task.doneAt = new Date().toISOString();
    task.doneBy = 'executor';
    if (task.risk === 'high') task.approved = false;
    if (writesNow) state.budget.usedWrites = (state.budget.usedWrites || 0) + 1;
    if (ctx.changes.length) {
      state.changes.push(...ctx.changes);
      ctx.changes = [];
    }
    for (const d of state.decisions) {
      if (!d.choice && d.taskId === task.id) {
        d.choice = '（任务已由执行器完成）';
        d.choiceKey = 'auto';
        d.decidedAt = new Date().toISOString();
      }
    }
    ctx.checkpointDir = null;
    saveState(root, state);
  }

  /* 全部子任务完成（含作废）→ 终检闸门；与 pf sync 共用 completePlan，口径一致。 */
  const done = completePlan(root, state, plan);
  if (done.incomplete) throw new Error('内部错误：仍有未完成子任务，拒绝进入验收');
  if (done.checkFailed) return paused(root, state, results, done.checkResults);
  saveState(root, state);
  return {
    ok: true, acceptance: true, phase: state.phase, reason: state.reason || '',
    question: questionFor(state), results, checkResults: done.checkResults,
    decisions: state.decisions, pending: [],
    preflight: plan.preflight || null,
    preflightRan: currentRunPreflightRan,
    progress: progressLines(state, plan),
    checksTotal: (plan.checks || []).length,
    superseded: supersededList(plan),
  };
}

/**
 * 终检闸门（run 与 sync 共用）：所有步骤收口后跑验收检查；
 * 全绿 → awaiting-acceptance；有红 → check-failed + 决策卡。调用方负责 saveState。
 */
function completePlan(root, state, plan) {
  if (!plan.tasks.every((t) => t.done || t.skipped || t.superseded)) {
    return { ok: false, incomplete: true, checkResults: [] };
  }
  const checks = plan.checks || [];
  let checkResults = [];
  if (checks.length) {
    const ctx = { approved: false, settings: state.settings || {}, planId: plan.id, taskId: '', changes: [] };
    checkResults = checks.map((c) => evaluateCheck(root, c, ctx));
    plan.checkResults = checkResults;
    const hardFailed = checkResults.filter((r) => !r.passed && !r.inconclusive);
    const inconclusiveCount = checkResults.filter((r) => r.inconclusive).length;
    plan.checksPassed = hardFailed.length === 0;
    plan.checksInconclusive = inconclusiveCount;
    plan.lastCheckedAt = new Date().toISOString();
    const passedCount = checkResults.filter((r) => r.passed).length;
    plan.checkStage = 'final';
    pushHistory(state, 'Observe', `终检 ${checkCountLabel(passedCount, checkResults.length, inconclusiveCount)}`);
    audit(root, {
      action: 'plan.check', plan: plan.id, passed: plan.checksPassed, stage: 'final',
      total: checkResults.length, failed: hardFailed.map((r) => r.id), inconclusive: inconclusiveCount,
    });
    if (!plan.checksPassed) {
      plan.status = 'check-failed';
      const msg = `终检未通过：${checkCountLabel(passedCount, checkResults.length, inconclusiveCount)}。${hardFailed.map((r) => `${r.id} ${r.title} → ${r.observed}`).join('；')}。是否修好后重跑（pf check）、接受现状或停止？`;
      makeDecision(state, 'checks', msg);
      state.reason = 'check-failed';
      return { ok: false, checkFailed: true, checkResults };
    }
    closeCheckDecisions(state, '（验收检查已通过）');
  }
  plan.status = 'awaiting-acceptance';
  plan.checksPassed = checks.length ? true : null;
  delete plan.needsCheckRetry;
  plan.completedAt = plan.completedAt || new Date().toISOString();
  state.reason = '';
  pushHistory(state, 'AwaitAcceptance', checks.length
    ? `所有子任务完成、验收检查通过${plan.checksInconclusive ? `（${plan.checksInconclusive} 条环境受限未判定，交由 CI）` : ''}，等待用户验收`
    : '所有子任务完成，等待用户验收（未提供机器检查）');
  audit(root, {
    action: 'plan.complete', plan: plan.id, steps: state.budget.usedSteps,
    writes: state.budget.usedWrites, checks: checks.length, checksPassed: plan.checksPassed,
  });
  return { ok: true, acceptance: true, checkResults };
}

/** 主线程约束预检：命中约束且未批准的步骤 → 升约束卡并返回（run 不派发 worker）。 */
/** 约束卡的人话：先写"这一步要做什么"，再写命中的约束短句；不贴几百字原文。 */
function taskActionText(task) {
  const files = (task && task.intendedFiles) || [];
  if (files.length) return `修改 ${files.slice(0, 3).join('、')}${files.length > 3 ? ` 等 ${files.length} 个文件` : ''}`;
  if (task && task.tool) return `使用 ${task.tool}`;
  return '执行这一步';
}

function shortConstraint(text, max = 42) {
  const value = String(text || '').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function directiveGate(root) {
  const state = loadState(root);
  const plan = state.plan;
  if (!plan || !['approved', 'check-failed', 'awaiting-acceptance'].includes(plan.status)) return null;
  const task = (plan.tasks || []).find((t) => !t.done && !t.skipped && !t.superseded && !t.directiveApproved
    && directivesForTask(state, t).length > 0);
  if (!task) return null;
  const hits = directivesForTask(state, task);
  const d = makeDecision(
    state,
    'directive',
    `任务 ${task.id}「${task.title}」将${taskActionText(task)}；与约束「${hits.map((x) => shortConstraint(x.text)).join('、')}」相关。是否批准？`,
    task.id,
    { data: { directives: hits.map((x) => ({ id: x.id, text: x.text })) } },
  );
  saveState(root, state);
  return d;
}

/**
 * 不按“产物文件已新建”自动收口人工步骤。
 * 文件存在只代表有人在盘上建了文件，不代表这一步做的内容/验证已完成：
 * 同一步草稿文件、前面步骤留下的空骨架、共享产物都会把它误判成完成。
 * 进度必须由 AI 的 done 或用户操作明确落账；本函数保留为对账入口，恒返回空。
 */
export function reconcileEvidence() {
  return [];
}

/** 手动/自动复跑验收检查；通过则放行到待验收，失败则退回 Act。传 preflight 时只预检、不改状态。 */
export function checkPlan(root, opts = {}) {
  reconcileEvidence(root);
  const state = loadState(root);
  const plan = requirePlan(root, state);
  if (plan.status === 'accepted') {
    throw new Error(`计划已被用户验收，无需再跑检查；看详情 pf plans ${plan.id}，开新计划 pf plan "<目标>"`);
  }
  const checks = plan.checks || [];
  const ctx = { approved: false, settings: state.settings || {}, planId: plan.id, taskId: '', changes: [] };
  const results = checks.map((c) => evaluateCheck(root, c, ctx));

  /* 预检：只回答"现在的检查是哪几条红"，不碰 plan.status / checksPassed，也不产生决策卡。 */
  if (opts.preflight) {
    const passedCount = results.filter((r) => r.passed).length;
    const inconclusiveCount = results.filter((r) => r.inconclusive).length;
    plan.preflight = { at: new Date().toISOString(), total: results.length, passed: passedCount, inconclusive: inconclusiveCount, results };
    pushHistory(state, 'Observe', `预检（pre-flight）${checkCountLabel(passedCount, results.length, inconclusiveCount)}；不作为门禁`);
    audit(root, {
      action: 'plan.preflight', plan: plan.id, total: results.length, passed: passedCount,
      failed: results.filter((r) => !r.passed && !r.inconclusive).map((r) => r.id),
      inconclusive: inconclusiveCount,
    });
    saveState(root, state);
    return {
      plan, total: results.length, results, passed: results.every((r) => r.passed || r.inconclusive),
      allDone: plan.tasks.every((t) => t.done || t.skipped), ready: false,
      preflight: true, reason: '', question: null,
    };
  }

  plan.checkResults = results;
  const hardFailed = results.filter((r) => !r.passed && !r.inconclusive);
  const inconclusiveCount = results.filter((r) => r.inconclusive).length;
  plan.checksPassed = checks.length ? hardFailed.length === 0 : null;
  if (plan.checksPassed) delete plan.needsCheckRetry;
  plan.checksInconclusive = inconclusiveCount;
  plan.lastCheckedAt = new Date().toISOString();
  plan.checkStage = 'final';
  const passedCount = results.filter((r) => r.passed).length;
  const allDone = plan.tasks.every((t) => t.done || t.skipped || t.superseded);
  if (checks.length && plan.checksPassed && allDone) {
    if (['approved', 'check-failed'].includes(plan.status)) {
      plan.status = 'awaiting-acceptance';
      plan.completedAt = plan.completedAt || new Date().toISOString();
      state.reason = '';
      pushHistory(state, 'AwaitAcceptance', `验收检查通过${inconclusiveCount ? `（${inconclusiveCount} 条环境受限未判定，交由 CI）` : ''}，等待用户验收`);
    }
    closeCheckDecisions(state, '（验收检查已通过）');
  } else if (checks.length && !plan.checksPassed) {
    plan.checksOverridden = false;
    plan.checkOverrideNote = '';
    state.reason = 'check-failed';
    if (plan.status === 'awaiting-acceptance') {
      plan.status = 'check-failed';
      pushHistory(state, 'Act', '复跑验收检查未通过，退回 Act（不进入验收）');
    }
    const msg = `终检未通过：${checkCountLabel(passedCount, results.length, inconclusiveCount)}。${hardFailed.map((r) => `${r.id} ${r.title} → ${r.observed}`).join('；')}。是否修好后重跑（pf check）、接受现状或停止？`;
    makeDecision(state, 'checks', msg);
    state.reason = 'check-failed';
  }
  saveState(root, state);
  audit(root, {
    action: 'plan.check', plan: plan.id, passed: plan.checksPassed, stage: 'final',
    total: results.length, passedCount, failed: hardFailed.map((r) => r.id), inconclusive: inconclusiveCount,
  });
  return {
    plan, total: checks.length, results, passed: plan.checksPassed, passedCount, inconclusiveCount,
    allDone, ready: plan.status === 'awaiting-acceptance', reason: state.reason || '',
    question: questionFor(state, plan),
  };
}

function findArchivedPlan(root, id) {
  const target = String(id || '').trim().toLowerCase();
  if (!target) return null;
  const hit = listArchivedPlans(root).find((x) => x.toLowerCase() === target);
  if (!hit) return null;
  const plan = readPlanFile(statePath(root, 'plans', `${hit}.json`));
  return plan ? { hit, plan } : null;
}

/** 归档计划仍保留验收通道：接受/退回归档记录，不要求它是当前活动计划。 */
function acceptArchivedPlan(root, id, note = '') {
  const found = findArchivedPlan(root, id);
  if (!found) throw new Error(`找不到计划 ${id}（pf plans 看列表）`);
  const { plan } = found;
  if (plan.status !== 'awaiting-acceptance') {
    throw new Error(`归档计划 ${plan.id} 状态是 ${plan.status}，只有 awaiting-acceptance 可验收`);
  }
  plan.status = 'accepted';
  plan.acceptedAt = new Date().toISOString();
  plan.acceptNote = note;
  plan.acceptedFromArchive = true;
  archivePlan(root, plan);
  audit(root, { action: 'plan.accept.archived', plan: plan.id, note });
  return plan;
}

function rejectArchivedPlan(root, id, note = '') {
  const found = findArchivedPlan(root, id);
  if (!found) throw new Error(`找不到计划 ${id}（pf plans 看列表）`);
  const { plan } = found;
  if (isTerminalPlanStatus(plan.status)) {
    throw new Error(`归档计划 ${plan.id} 状态是 ${plan.status}，不能再次退回`);
  }
  plan.status = 'rejected';
  plan.rejectNote = note;
  plan.rejectedFromArchive = true;
  archivePlan(root, plan);
  audit(root, { action: 'plan.reject.archived', plan: plan.id, note });
  return plan;
}

export function acceptPlan(root, note = '', opts = {}) {
  /* 直接调用 = 人（CLI/面板）：只有显式传 agent/ai 才记成 AI。 */
  const actor = (opts.actor === 'agent' || opts.actor === 'ai') ? 'agent' : 'human';
  const state = loadState(root);
  const targetId = opts.planId ? String(opts.planId) : '';
  if (targetId && (!state.plan || String(state.plan.id || '').toLowerCase() !== targetId.toLowerCase())) {
    return acceptArchivedPlan(root, targetId, note);
  }
  const plan = requirePlan(root, state);
  const force = !!opts.force;
  if (isTerminalPlanStatus(plan.status)) {
    throw new Error(`计划 ${plan.id} 当前状态是 ${plan.status}，不能验收；pf plans 看列表，pf plan "<新目标>" 开新计划`);
  }
  const allDone = plan.tasks.every((t) => t.done || t.skipped || t.superseded);
  if (!allDone) {
    const left = plan.tasks.filter((t) => !t.done && !t.skipped && !t.superseded).map((t) => t.id).join('、');
    throw new Error(`子任务尚未全部完成（${left}）：先 pf run 执行，人工步骤用 pf done ${left.split('、')[0]} --note "..."`);
  }
  const hasChecks = Array.isArray(plan.checks) && plan.checks.length > 0;
  const checksFailed = hasChecks && plan.checksPassed !== true && !plan.checksOverridden;
  if (checksFailed && !force) {
    const failed = (plan.checkResults || []).filter((r) => !r.passed);
    const detail = failed.length
      ? failed.map((r) => `${r.id} ${r.title} → ${r.observed}`).join('；')
      : '验收检查尚未运行';
    throw new Error(`验收检查未通过：${detail}；修好后 pf check，或 pf accept --force 明确覆盖（会记录在案）`);
  }
  if (checksFailed && force) {
    plan.checksOverridden = true;
    plan.checkOverrideNote = note || '用户强制覆盖未通过的验收检查';
    plan.status = 'awaiting-acceptance';
    audit(root, {
      action: 'plan.accept.override-checks', plan: plan.id,
      failed: (plan.checkResults || []).filter((r) => !r.passed).map((r) => r.id), note,
    });
  } else if (plan.status !== 'awaiting-acceptance') {
    throw new Error(`当前没有待验收的计划（阶段 ${state.phase}，计划 ${plan.status}）：先 pf run 完成全部子任务`);
  }
  plan.status = 'accepted';
  plan.acceptedAt = new Date().toISOString();
  plan.acceptNote = note;
  plan.acceptedBy = actor;
  state.reason = '';
  pushHistory(state, 'Accepted', note || `${actor === 'human' ? '用户' : 'AI'}验收通过`);
  saveState(root, state);
  archivePlan(root, state.plan);
  audit(root, {
    action: 'plan.accept', plan: state.plan.id, note, actor,
    checksPassed: state.plan.checksPassed ?? null, overridden: !!state.plan.checksOverridden,
  });
  /* 收口即交棒：排队计划自动提升为待批准（红点会亮，AI 与用户都会看到）。 */
  promoteNextQueued(root);
  /* 项目图谱：验收后必须提醒 AI 补写（定案 2A/5）；记不上也不该阻断验收。 */
  try {
    logAcceptance(root, state.plan, note);
    state.plan.explainNote = explainPrompt(root);
  } catch { /* 图谱读写失败不阻断验收 */ }
  return state.plan;
}

export function rejectPlan(root, note = '', opts = {}) {
  /* 直接调用 = 人（CLI/面板）：只有显式传 agent/ai 才记成 AI。 */
  const actor = (opts.actor === 'agent' || opts.actor === 'ai') ? 'agent' : 'human';
  const state = loadState(root);
  const targetId = opts.planId ? String(opts.planId) : '';
  if (targetId && (!state.plan || String(state.plan.id || '').toLowerCase() !== targetId.toLowerCase())) {
    return rejectArchivedPlan(root, targetId, note);
  }
  const plan = requirePlan(root, state);
  state.plan.status = 'rejected';
  state.plan.rejectNote = note;
  state.plan.rejectedBy = actor;
  state.halted = false;
  state.reason = '';
  pushHistory(state, 'Plan', `${actor === 'human' ? '用户' : 'AI'}要求修改：${note || '（未写原因）'}`);
  saveState(root, state);
  archivePlan(root, state.plan);
  audit(root, { action: 'plan.reject', plan: state.plan.id, note, actor });
  promoteNextQueued(root);
  return state.plan;
}

/** 清理出口：把活动/旧孤儿计划归档为 abandoned 并清空当前活动状态（不回滚已写文件）。 */
export function archivePlanById(root, id, note = '') {
  const target = String(id || '').trim().toLowerCase();
  if (!target) throw new Error('需要计划 id：pf plans --archive <id>');
  const state = loadState(root);
  if (state.plan && String(state.plan.id || '').toLowerCase() === target) {
    const plan = state.plan;
    if (isTerminalPlanStatus(plan.status)) {
      throw new Error(`计划 ${plan.id} 当前状态是 ${plan.status}，无需归档清理；pf plans 看列表`);
    }
    if (plan.status === 'awaiting-acceptance') {
      /* 归档不改变 awaiting-acceptance，保证之后仍可 pf accept <id>。 */
      plan.archivedAt = new Date().toISOString();
      plan.archivedBy = 'archive-plan';
      archivePlan(root, plan);
      const fresh = emptyState();
      fresh.root = root;
      fresh.settings = { ...(state.settings || {}) };
      fresh.directives = [...(state.directives || [])];
      fresh.plans = { active: null, queued: [...((state.plans && state.plans.queued) || [])], recent: [...((state.plans && state.plans.recent) || [])] };
      pushHistory(fresh, 'Idle', `计划 ${plan.id} 已归档；仍可 pf accept ${plan.id} 验收`);
      saveState(root, fresh);
      audit(root, { action: 'plan.archive', plan: plan.id, note, source: 'active', keptAcceptance: true });
      return { id: plan.id, status: plan.status, source: 'active', acceptStillPossible: true };
    }
    plan.status = 'abandoned';
    plan.abandonedAt = new Date().toISOString();
    plan.abandonNote = note || '用户归档清理';
    archivePlan(root, plan);
    const fresh = emptyState();
    fresh.root = root;
    fresh.settings = { ...(state.settings || {}) };
    fresh.directives = [...(state.directives || [])];
    /* 排队计划与归档历史必须跨归档保留，否则归档一个计划就把队列清空（排队白排）。 */
    fresh.plans = {
      active: null,
      queued: [...((state.plans && state.plans.queued) || [])],
      recent: [...((state.plans && state.plans.recent) || [])],
    };
    pushHistory(fresh, 'Idle', `计划 ${plan.id} 已归档清理${note ? `：${note}` : ''}`);
    saveState(root, fresh);
    audit(root, { action: 'plan.archive', plan: plan.id, note, source: 'active' });
    promoteNextQueued(root);
    return { id: plan.id, status: 'abandoned', source: 'active' };
  }
  const hit = listArchivedPlans(root).find((x) => x.toLowerCase() === target);
  if (!hit) throw new Error(`找不到计划 ${id}（pf plans 看列表）`);
  const plan = readPlanFile(statePath(root, 'plans', `${hit}.json`));
  if (!plan) throw new Error(`归档计划文件无法读取：${hit}`);
  if (plan.status === 'awaiting-acceptance') {
    return { id: plan.id || hit, status: plan.status, source: 'archive', unchanged: true, acceptStillPossible: true };
  }
  if (isTerminalPlanStatus(plan.status)) {
    return { id: plan.id || hit, status: plan.status, source: 'archive', unchanged: true };
  }
  plan.status = 'abandoned';
  plan.abandonedAt = new Date().toISOString();
  plan.abandonNote = note || '用户归档清理';
  archivePlan(root, plan);
  audit(root, { action: 'plan.archive', plan: plan.id || hit, note, source: 'archive' });
  return { id: plan.id || hit, status: 'abandoned', source: 'archive' };
}

/** 人工完成只对 manual 任务开放；工具任务必须由执行器成功收口。 */
/** 用户对当前计划的三个直接操作：暂停 / 继续 / 终止（面板按钮，不需要 AI 参与）。 */
export function pausePlan(root, note = '') {
  const state = loadState(root);
  const plan = requirePlan(root, state);
  if (state.halted) throw new Error(`计划已暂停或已终止：${state.haltedReason || ''}`);
  if (!['approved', 'check-failed', 'awaiting-acceptance'].includes(plan.status)) throw new Error(`计划当前状态 ${plan.status}，不需要暂停`);
  plan.pausedFrom = plan.status;
  plan.status = 'paused';
  state.halted = true;
  state.haltedReason = note || '用户暂停';
  state.reason = 'paused';
  pushHistory(state, 'Paused', state.haltedReason);
  saveState(root, state);
  audit(root, { action: 'plan.pause', plan: plan.id, actor: 'human' });
  return plan;
}

export function resumePlan(root) {
  const state = loadState(root);
  const plan = requirePlan(root, state);
  if (state.stopped) throw new Error('计划已终止，不能继续；要重新开工请重新 plan');
  if (!state.halted) throw new Error('计划当前没有暂停');
  plan.status = plan.pausedFrom || 'approved';
  delete plan.pausedFrom;
  state.halted = false;
  state.haltedReason = '';
  state.reason = '';
  pushHistory(state, 'Act', '用户恢复计划');
  /*
   * 暂停期间发生的收口不能丢：done 在 halted 状态下故意不推终检闸门，
   * 所以恢复这一刻必须补跑一次，否则计划永远停在"全绿但未验收"（0.0.4 实弹复测抓到）。
   */
  if (!state.stopped && plan.tasks.length && plan.tasks.every((t) => t.done || t.skipped || t.superseded)) {
    completePlan(root, state, plan);
  }
  saveState(root, state);
  audit(root, { action: 'plan.resume', plan: plan.id, actor: 'human' });
  return plan;
}

export function stopPlan(root, note = '') {
  const state = loadState(root);
  const plan = requirePlan(root, state);
  plan.pausedFrom = plan.status;
  plan.status = 'paused';
  state.halted = true;
  state.stopped = true;
  state.haltedReason = note || '用户终止计划';
  state.reason = 'stopped';
  pushHistory(state, 'Paused', state.haltedReason);
  saveState(root, state);
  audit(root, { action: 'plan.stop', plan: plan.id, actor: 'human' });
  return plan;
}

/** 用户直接操作：跳过某一步 / 调整步骤顺序（面板按钮，不需要 AI 参与）。 */
export function skipTask(root, taskId, note = '', opts = {}) {
  const state = loadState(root);
  const plan = requirePlan(root, state);
  const task = plan.tasks.find((t) => t.id === String(taskId || '').toUpperCase());
  if (!task) throw new Error(`没有子任务 ${taskId}：pf status 看清单`);
  if (task.done || task.skipped || task.superseded) throw new Error(`${task.id} 已收口，不能跳过`);
  task.skipped = true;
  task.done = true;
  task.doneAt = new Date().toISOString();
  task.doneBy = 'human';
  task.doneNote = note || '用户跳过';
  for (const d of state.decisions) {
    if (!d.choice && d.taskId === task.id) { d.choice = '（用户跳过该步）'; d.choiceKey = 'human-skip'; d.decidedAt = new Date().toISOString(); }
  }
  if (!state.halted && ['approved', 'check-failed'].includes(plan.status)) { state.phase = 'Act'; state.reason = ''; }
  pushHistory(state, 'Plan', `${task.id} 被用户跳过${note ? `：${note}` : ''}`);
  saveState(root, state);
  audit(root, { action: 'task.skip', task: task.id, plan: plan.id, actor: 'human' });
  return task;
}

export function reorderTasks(root, order = [], opts = {}) {
  const state = loadState(root);
  const plan = requirePlan(root, state);
  if (!['approved', 'check-failed', 'awaiting-acceptance'].includes(plan.status)) {
    throw new Error(`计划当前状态 ${plan.status}：只有已批准/待验收的计划能调整顺序`);
  }
  const ids = (Array.isArray(order) ? order : []).map(String);
  const current = plan.tasks.map((t) => t.id);
  if (ids.length !== current.length || new Set(ids).size !== ids.length || ids.some((id) => !current.includes(id))) {
    throw new Error(`顺序必须是现有步骤 id 的一个排列（收到 ${JSON.stringify(ids)}）`);
  }
  const map = new Map(plan.tasks.map((t) => [t.id, t]));
  plan.tasks = ids.map((id) => map.get(id));
  /* 用户亲自调的顺序 = 新的批准版本：更新快照，run 不会因"步骤顺序变了"拒绝执行。 */
  plan.approvedSteps = stepIdentities(plan.tasks);
  plan.approvedStepsHash = planStepHash(plan.tasks);
  plan.reorderedAt = new Date().toISOString();
  pushHistory(state, 'Plan', `用户调整步骤顺序：${ids.join(' → ')}`);
  saveState(root, state);
  audit(root, { action: 'plan.reorder', plan: plan.id, order: ids, actor: 'human' });
  return plan;
}

/** 统一"变回未完成"：清完成/跳过标记，记重开次数与原因（连带复改会标 cascadeFrom）。 */
function markReopened(task, { reason, actor, now, cascadeFrom }) {
  task.done = false;
  task.skipped = false;
  task.doneBy = '';
  task.doneNote = '';
  task.doneAt = '';
  task.directiveApproved = false;
  task.reopenCount = (task.reopenCount || 0) + 1;
  task.reopenReason = String(reason || '').slice(0, 300);
  task.reopenedAt = now;
  task.reopenedBy = actor;
  if (cascadeFrom) task.reopenCascadeFrom = cascadeFrom;
  else delete task.reopenCascadeFrom;
}

const normFile = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');

/** 两步是否动到同一批文件（B 级联的判据）。 */
function sharesFiles(a, b) {
  const left = new Set((a || []).map(normFile));
  return (b || []).some((p) => left.has(normFile(p)));
}

/** 用户动作备注的统一展示：没有就明写“无备注”（调用处再包括号），超长截断并标明，绝不让 AI 猜。 */
export function userNoteText(note, max = 200) {
  const text = String(note ?? '').trim();
  if (!text) return '无备注';
  return text.length > max ? `${text.slice(0, max)}…（已截断）` : text;
}

/**
 * 把一步变灰并做级联（B+C）：
 *  - B：同文件的其他已收口步骤一起灰（它们依赖同一处改动）；
 *  - C：依赖这些文件的检查结果清掉，必须重跑。
 * 调用方负责 saveState/审计（reopen 与 rework 共用，避免两次读写打架）。
 */
function applyReopen(state, plan, task, { reason, actor, cascade = true, cascadeSteps = null }) {
  const now = new Date().toISOString();
  markReopened(task, { reason, actor, now });
  const affectedFiles = [...new Set((task.intendedFiles || []).map(normFile))];
  const cascaded = [];
  const explicit = Array.isArray(cascadeSteps) && cascadeSteps.length
    ? new Set(cascadeSteps.map((id) => String(id || '').trim().toUpperCase()).filter(Boolean))
    : null;
  if (explicit) {
    /* 显式指定要一起退回的步骤：不再按文件自动扩散，AI 说退哪几步就退哪几步。 */
    explicit.delete(task.id);
    for (const other of plan.tasks || []) {
      if (other.superseded || !explicit.has(other.id)) continue;
      if (!other.done && !other.skipped) continue;
      markReopened(other, { reason: `指定退回（${task.id} 重开）`, actor, now, cascadeFrom: task.id });
      cascaded.push(other.id);
    }
  } else if (cascade) {
    /*
     * 默认连带只退灰排在被重开步骤之后的同文件步骤：排在前面的 A1 早就按当时文件做完，
     * 重开后面的 A2 不该把 A1 反向拖灰（PF-11）。需要连带前面的步骤时用 cascadeSteps 显式指定。
     */
    const order = plan.tasks || [];
    const at = order.indexOf(task);
    const candidates = at >= 0 ? order.slice(at + 1) : order;
    for (const other of candidates) {
      if (other.id === task.id || other.superseded) continue;
      if (!other.done && !other.skipped) continue;
      if (!sharesFiles(affectedFiles, other.intendedFiles)) continue;
      markReopened(other, { reason: `连带复改（${task.id} 重开）`, actor, now, cascadeFrom: task.id });
      cascaded.push(other.id);
    }
  }
  const affected = new Set(affectedFiles);
  const staleChecks = [];
  for (const check of plan.checks || []) {
    const dep = normFile(check.dependsOn || '');
    if (dep && affected.has(dep)) staleChecks.push(check.id);
  }
  if (staleChecks.length) {
    const drop = new Set(staleChecks);
    plan.checkResults = (plan.checkResults || []).filter((r) => !drop.has(r.id));
    plan.checksPassed = null;
  }
  if (plan.status === 'check-failed') plan.status = 'approved';
  task.lastReopen = { at: now, by: actor, reason: String(reason || '').slice(0, 300), cascaded, checks: staleChecks };
  state.phase = 'Act';
  state.reason = '';
  return { cascaded, checks: staleChecks };
}

/**
 * 重开一步（人用面板/CLI，AI 用 reopen 动作）：用户点验收之后不允许回退；待验收状态可以拉回。
 * 级联规则见 applyReopen（B：同文件步骤；C：相关检查）。
 */
export function reopenTask(root, taskId, note = '', opts = {}) {
  const actor = (opts.actor === 'agent' || opts.actor === 'ai') ? 'agent' : 'human';
  const state = loadState(root);
  const target = resolvePlanTarget(root, state, opts.planId);
  const plan = target.plan;
  const queued = target.queued;
  if (plan.status === 'accepted') {
    throw new Error(`计划 ${plan.id} 已验收：不能再重开步骤；要改请让用户退回或新建计划`);
  }
  if (!queued && plan.status === 'awaiting-acceptance') {
    /* 自动进入待验收 ≠ 已验收：用户点验收之前，这一步仍可被拉回复改（reopen 的本职）。
     * 0.0.4 起终检会自动把计划推到待验收，若这里不放行，自动推进反而封死了复改窗口。 */
    plan.status = 'approved';
    delete plan.completedAt;
    state.reason = '';
    state.phase = 'Act';
    audit(root, { action: 'plan.uncomplete', plan: plan.id, reason: 'reopen 拉回待验收之前的完成态' });
  }
  if (!queued && state.halted) throw new Error('计划已被停止：先让用户恢复（面板「恢复」）再重开步骤');
  const task = plan.tasks.find((t) => t.id === String(taskId || '').toUpperCase());
  if (!task) throw new Error(`没有子任务 ${taskId}：pf status 看清单`);
  if (!task.done && !task.skipped) throw new Error(`${task.id} 还没有收口，不需要重开`);
  const cascadeSteps = Array.isArray(opts.cascadeSteps) ? opts.cascadeSteps : null;
  if (cascadeSteps && cascadeSteps.length) {
    const problems = [];
    for (const rawId of cascadeSteps) {
      const id = String(rawId || '').trim().toUpperCase();
      if (!id || id === task.id) continue;
      const other = (plan.tasks || []).find((t) => t.id === id);
      if (!other) { problems.push(`不存在 ${id}`); continue; }
      if (other.superseded) { problems.push(`${id} 已作废`); continue; }
      if (!other.done && !other.skipped) { problems.push(`${id} 还没有收口`); continue; }
    }
    if (problems.length) {
      throw new Error(`cascade_steps 不合格：${problems.join('；')}（只能显式指定存在、未作废且已收口的步骤；可用 ${plan.tasks.map((t) => t.id).join('、')}）`);
    }
  }
  const phaseBefore = state.phase;
  const reasonBefore = state.reason;
  const result = applyReopen(state, plan, task, {
    reason: String(note || ''), actor, cascade: opts.cascade !== false, cascadeSteps,
  });
  /* 排队计划的重开只改计划自身，不能把当前活动计划的阶段/原因推走。 */
  if (queued) { state.phase = phaseBefore; state.reason = reasonBefore; }
  pushHistory(state, 'Plan', `${queued ? `排队计划 ${plan.id} · ` : ''}${task.id} 被${actor === 'human' ? '用户' : 'AI'}重开${note ? `：${note}` : ''}`
    + `${result.cascaded.length ? `；连带复改：${result.cascaded.join('、')}` : ''}`
    + `${result.checks.length ? `；重跑检查：${result.checks.join('、')}` : ''}`);
  saveState(root, state, { allowRegression: true });
  audit(root, {
    action: 'task.reopen', task: task.id, plan: plan.id, actor, note: String(note || ''),
    cascaded: result.cascaded, checks: result.checks,
  });
  return task;
}

/**
 * N11：计划表一行与步骤同源。rework 改标题/描述/文件时必须同步 detailTable，
 * 否则详情卡会同时展示两套口径。plan_row 可显式覆盖四列（字符串也认）。
 */
function normalizePlanRow(value) {
  if (value === undefined || value === null) return null;
  let spec = value;
  if (typeof spec === 'string') {
    const cells = spec.split('|').map((s) => s.trim());
    if (cells.length !== 4 || cells.some((c) => !c)) {
      throw new Error('plan_row 字符串必须是四列：步骤 | 文件 | 改动内容 | 验收（每列都不能空）');
    }
    spec = { step: cells[0], files: cells[1].split(/[、,，]/), change: cells[2], accept: cells[3] };
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('plan_row 必须是对象或四列字符串');
  const out = {};
  for (const key of ['step', 'files', 'change', 'accept']) {
    if (spec[key] !== undefined) out[key] = spec[key];
  }
  if (out.files !== undefined) {
    out.files = (Array.isArray(out.files) ? out.files : String(out.files).split(/[、,，]/))
      .map((f) => String(f || '').trim()).filter(Boolean);
  }
  return Object.keys(out).length ? out : null;
}

function syncPlanRow(plan, task, rowPatch) {
  if (!Array.isArray(plan.detailTable) || plan.detailTable.length !== plan.tasks.length) return false;
  const index = plan.tasks.indexOf(task);
  if (index < 0) return false;
  const row = { ...(plan.detailTable[index] || {}) };
  row.step = task.title;
  row.files = [...(task.intendedFiles || [])];
  row.change = task.desc || row.change || '';
  if (rowPatch) {
    if (rowPatch.step !== undefined) row.step = String(rowPatch.step).trim();
    if (rowPatch.files !== undefined) row.files = rowPatch.files;
    if (rowPatch.change !== undefined) row.change = String(rowPatch.change).trim();
    if (rowPatch.accept !== undefined) row.accept = String(rowPatch.accept).trim();
  }
  for (const key of ['step', 'change', 'accept']) {
    if (!String(row[key] || '').trim()) {
      const label = key === 'step' ? '步骤' : key === 'change' ? '改动内容' : '验收';
      throw new Error(`计划 table 的「${label}」不能为空（计划表四列必填）`);
    }
  }
  if (!Array.isArray(row.files) || !row.files.length) throw new Error('计划 table 的「文件」不能为空（计划表四列必填）');
  if (JSON.stringify(row) === JSON.stringify(plan.detailTable[index])) return false;
  plan.detailTable[index] = row;
  return true;
}

/**
 * 改进度内容（rework）：标题/描述直接生效（记审计）；文件只允许工作区内，
 * 工作区外必须先 ask 审批。改到文件时，已收口的那步自动按 B+C 变灰（改完必须重做）。
 */
export function reworkTask(root, taskId, patch = {}, opts = {}) {
  const actor = (opts.actor === 'agent' || opts.actor === 'ai') ? 'agent' : 'human';
  const state = loadState(root);
  /* 0.1.2 测评 P0：传了 planId 就必须命中该计划（活动或排队），不许落到别的计划上。 */
  const target = resolvePlanTarget(root, state, opts.planId);
  const plan = target.plan;
  const queued = target.queued;
  if (['awaiting-acceptance', 'accepted'].includes(plan.status)) {
    throw new Error(`计划 ${plan.id} 已进入验收/已验收：不能再改进度内容；要改请让用户退回或新建计划`);
  }
  /* 暂停/终止是活动计划的状态；改排队计划不该被它挡住。 */
  if (!queued && state.halted) throw new Error('计划已被停止：先让用户恢复再改');
  const task = plan.tasks.find((t) => t.id === String(taskId || '').toUpperCase());
  if (!task) throw new Error(`没有子任务 ${taskId}：pf status 看清单`);
  if (task.superseded) throw new Error(`${task.id} 已作废：先让用户重批恢复（approve --reapprove）再改`);
  const reason = String(patch.note || '').trim();
  if (!reason) throw new Error('rework 必须写 note：改了什么、为什么改（面板与审计都要看到）');
  const rowPatch = normalizePlanRow(patch.plan_row !== undefined ? patch.plan_row : patch.planRow);
  /* 计划表四列与步骤同源：plan_row 的 step/files/change 先并入本轮改动。 */
  if (rowPatch) {
    if (rowPatch.step !== undefined && patch.title === undefined) patch.title = rowPatch.step;
    if (rowPatch.change !== undefined && patch.desc === undefined) patch.desc = rowPatch.change;
    if (rowPatch.files !== undefined && patch.files === undefined) patch.files = rowPatch.files;
  }
  const before = { title: task.title, desc: task.desc || '', files: [...(task.intendedFiles || [])] };
  const changed = [];
  if (patch.title !== undefined) {
    const title = String(patch.title).trim();
    if (!title) throw new Error('rework 的 title 不能为空');
    if (title !== task.title) { task.title = title.slice(0, 120); changed.push('标题'); }
  }
  if (patch.desc !== undefined) {
    const desc = String(patch.desc);
    /* 0.1.4 测评第 2 条：不再静默截断；超限直接报错，调用方要么拆短要么显式删减。 */
    if (desc.length > STEP_DESC_LIMIT) {
      throw new Error(`${task.id} 的说明太长（${desc.length} 字 > ${STEP_DESC_LIMIT}）：拆成更短的说明，或把细节放进计划表的「改动内容」列；不接受静默截断`);
    }
    if (desc !== (task.desc || '')) { task.desc = desc; changed.push('描述'); }
  }
  let filesTouched = false;
  if (patch.files !== undefined || patch.addFiles !== undefined) {
    const raw = patch.files !== undefined
      ? [].concat(patch.files)
      : [...(task.intendedFiles || []), ...[].concat(patch.addFiles)];
    const files = [];
    for (const f of raw) {
      const rel = String(f || '').trim();
      if (!rel) continue;
      if (!inside(root, rel)) {
        throw new Error(`工作区外文件不能直接挂进步骤：${rel}。先用 ask 带 files 申请审批（人在面板批准后再 rework）`);
      }
      files.push(normFile(rel));
    }
    const next = [...new Set(files)];
    const prev = [...new Set((task.intendedFiles || []).map(normFile))];
    if (next.join('|') !== prev.join('|')) { task.intendedFiles = next; filesTouched = true; changed.push('文件'); }
  }
  const rowChanged = syncPlanRow(plan, task, rowPatch);
  if (rowChanged) changed.push('计划表');
  if (!changed.length) throw new Error(`rework 没有实际变化（${task.id}）：标题/描述/文件/计划表都没变`);
  task.reviseCount = (task.reviseCount || 0) + 1;
  task.reviseReason = reason.slice(0, 300);
  task.revisedAt = new Date().toISOString();
  task.revisedBy = actor;
  const declared = (plan.steps || []).find((s) => s.id === task.id);
  if (declared) { declared.title = task.title; declared.files = [...(task.intendedFiles || [])]; }
  /* 新文件进架构图（有 parts 就带上"改哪一块"）。 */
  if (filesTouched) {
    plan.arch = plan.arch || { files: [], relations: [] };
    const parts = patch.parts && typeof patch.parts === 'object' ? patch.parts : {};
    const known = new Map((plan.arch.files || []).map((f) => [normFile(f.path), f]));
    for (const f of task.intendedFiles || []) {
      const key = normFile(f);
      if (known.has(key)) continue;
      known.set(key, { path: key, part: String(parts[key] || parts[f] || '').slice(0, 120), desc: '', rank: 2, group: '' });
    }
    plan.arch.files = [...known.values()];
  }
  /* 改到文件/工具/风险：已收口的那步必须重做（B+C 连带）。排队计划没有"在跑"的收口步，不碰活动阶段。 */
  let reopen = null;
  if (!queued && (filesTouched || patch.tool !== undefined || patch.risk !== undefined) && (task.done || task.skipped)) {
    reopen = applyReopen(state, plan, task, { reason: `设计调整：${reason}`, actor, cascade: true });
  }
  /* 工作区内免审：内容微调不逼用户重批，同步批准快照（run 不会因 drift 拒绝）。
   * 排队计划还没批准，没有快照可同步。 */
  if (!queued && ['approved', 'check-failed'].includes(plan.status)) {
    plan.approvedSteps = stepIdentities(plan.tasks);
    plan.approvedStepsHash = planStepHash(plan.tasks);
  }
  plan.revisedAt = new Date().toISOString();
  plan.revisedBy = actor;
  /* 待批准时改过内容：保留待批准，但让面板提示"需重新确认"（不能借改动免批）。 */
  if (plan.status === 'awaiting-approval') plan.needsReconfirm = true;
  pushHistory(state, 'Plan', `${queued ? `排队计划 ${plan.id} · ` : ''}${task.id} 改进度内容（${changed.join('、')}）由${actor === 'human' ? '用户' : 'AI'}：${reason}`
    + `${reopen && reopen.cascaded.length ? `；连带复改：${reopen.cascaded.join('、')}` : ''}`);
  saveState(root, state, { allowRegression: !!reopen });
  audit(root, {
    action: 'task.rework', task: task.id, plan: plan.id, actor, changed,
    before, after: { title: task.title, desc: task.desc || '', files: [...(task.intendedFiles || [])] },
    note: reason, cascaded: reopen ? reopen.cascaded : [], checks: reopen ? reopen.checks : [],
  });
  return task;
}

export function markTaskDone(root, taskId, note = '', opts = {}) {
  /* 直接调用 = 人（CLI/面板）：只有显式传 agent/ai 才记成 AI。 */
  const actor = (opts.actor === 'agent' || opts.actor === 'ai') ? 'agent' : 'human';
  const state = loadState(root);
  const plan = requirePlan(root, state);
  const task = plan.tasks.find((t) => t.id === String(taskId || '').toUpperCase());
  if (!task) throw new Error(`没有子任务 ${taskId}：pf status 看子任务清单，或 pf plans ${plan.id} 看计划详情`);
  if (task.superseded) {
    throw new Error(`${task.id} 已被作废（${task.supersedeReason || '无原因'}）：要恢复请回答重批决策（pf status 看）或 pf approve --reapprove`);
  }
  if (!task.manual) throw new Error(`${taskId} 是工具任务：成功由执行器自动收口，不能用 done 跳过；失败了用 pf run 重试或 pf reject ${plan.id} 退回`);
  if (task.done) throw new Error(`${task.id} 已经是完成状态：pf status 看清单`);
  task.done = true;
  task.doneAt = new Date().toISOString();
  task.doneBy = actor;
  task.doneNote = note;
  for (const d of state.decisions) {
    if (!d.choice && d.taskId === taskId) {
      d.choice = '（已由 pf done 处理）';
      d.choiceKey = 'human-done';
      d.decidedAt = new Date().toISOString();
    }
  }
  /* 暂停态下不能把阶段推成 Reflect：那会盖掉 'Paused'，交棒回来显示成"在跑但其实停了"。 */
  pushHistory(state, state.halted ? (state.phase || 'Paused') : 'Reflect', `${taskId} 由${actor === 'human' ? '用户' : 'AI'}标记完成${note ? `：${note}` : ''}`);
  /* 人工任务收口后回到 Act，避免状态卡继续显示“等待用户决策（manual）”。 */
  if (!state.halted && ['approved', 'check-failed'].includes(plan.status)) {
    state.phase = 'Act';
    state.reason = '';
  }
  /* 终局自动推进：done 是全计划的最后一步时，必须自己踩终检闸门——
   * 否则状态停在 approved，AI 只在聊天里汇报"做完了"，验收环节永远不在插件里发生。
   * deferChecks：面板路径用它把终检交给 worker 线程跑，避免 25 秒检查把主线程占满（面板卡"正在读取"）。 */
  if (!state.halted) {
    /* 只有"真要跑检查"的才延后：零判据的计划没有可延后的活，直接收口进待验收。
     * （实机 bug：零判据 + deferChecks 会让计划永远停在 Act，看不到验收卡。） */
    if (opts.deferChecks && (plan.checks || []).length) state.autoCheckPending = true;
    else completePlan(root, state, plan);
  }
  saveState(root, state);
  audit(root, { action: 'task.done', task: taskId, note, actor });
  return task;
}

/**
 * 步骤作废：人或 AI 明确否掉某步（"不用 Blender"）→ 标 superseded + 原因。
 * 之后 run 不再执行它（不再是可执行的暗雷），状态卡标红写明原因，全程进审计。
 * 计划已批准时，改动作本身就是要被重批的分叉 → 同时升起 reapprove 决策卡。
 */
export function supersedeTask(root, taskId, reason, opts = {}) {
  const state = loadState(root);
  const target = resolvePlanTarget(root, state, opts.planId);
  const plan = target.plan;
  const queued = target.queued;
  const task = plan.tasks.find((t) => t.id === String(taskId || '').toUpperCase());
  if (!task) throw new Error(`没有子任务 ${taskId}：pf status 看子任务清单`);
  if (task.superseded) {
    throw new Error(`${task.id} 已经作废（${task.supersedeReason || '无原因'}）；要恢复请回答重批决策或 pf approve --reapprove`);
  }
  if (task.done || task.skipped) {
    throw new Error(`${task.id} 已收口（${task.doneNote || '完成'}），不能再作废；要撤销结果用 pf rollback 或 pf reject ${plan.id}`);
  }
  const why = String(reason || '').trim();
  if (!why) throw new Error('作废必须写原因：pf supersede S2 --reason "为什么作废"（DSH 用 note 参数）');
  task.superseded = true;
  task.supersedeReason = why;
  task.supersededAt = new Date().toISOString();
  task.supersededBy = opts.actor === 'human' ? 'human' : 'ai';
  audit(root, { action: 'task.supersede', task: task.id, plan: plan.id, reason: why, actor: task.supersededBy });
  pushHistory(state, 'Plan', `${queued ? `排队计划 ${plan.id} · ` : ''}${task.id} 作废：${why}`);
  if (!queued && ['approved', 'check-failed'].includes(plan.status) && !state.halted) {
    /*
     * 同一计划的多次作废只升一张重批卡：多张同义卡会让 run 回答一张又弹一张，
     * 看起来像“用户回复后卡住/备注收不到”。消息里列出全部已作废步骤，确认一次即可。
     */
    const supersededList = plan.tasks.filter((item) => item.superseded)
      .map((item) => `${item.id}「${item.title}」（${item.supersedeReason || '原因未记录'}）`).join('、');
    const message = `计划中 ${supersededList} 已被作废，计划与批准时的版本不再一致——确认按新步骤继续，还是恢复批准版本？`;
    const existing = state.decisions.find((d) => d && !d.choice && d.kind === 'reapprove');
    if (existing) {
      if (existing.message !== message) existing.previousMessage = existing.message;
      existing.taskId = '';
      existing.message = message;
      existing.refreshedAt = new Date().toISOString();
      existing.refreshCount = (existing.refreshCount || 0) + 1;
      pushHistory(state, 'AwaitHumanDecision', `${existing.id} 已合并新的作废步骤`);
    } else {
      makeDecision(state, 'reapprove', message, '');
    }
  }
  saveState(root, state);
  return task;
}

/**
 * 改计划本身（目标 / 步骤文字）：面板「改目标」「编辑排队计划」、CLI 与 AI 共用。
 *
 * 口径：
 * - 只改目标与步骤的标题/说明；文件范围不从这里改（范围仍走 rework / ask，避免绕过守卫）。
 * - 传 planId 可改排队计划（报告 P1-5：排队计划一个字都改不了）。
 * - 待批准时保留待批准态，只标记 needsReconfirm——人必须重新点「开始」，不能借"改目标"免批。
 * - 已批准计划的标题/说明同步批准快照（与 rework 同口径，run 不会误报漂移）。
 */
export function editPlan(root, planId, patch = {}, opts = {}) {
  const actor = (opts.actor === 'agent' || opts.actor === 'ai') ? 'agent' : 'human';
  const state = loadState(root);
  const target = resolvePlanTarget(root, state, planId);
  const plan = target.plan;
  const queued = target.queued;
  if (isTerminalPlanStatus(plan.status)) {
    throw new Error(`计划 ${plan.id} 已收口（${plan.status}）：不能再改；要改请新建计划（pf plan）`);
  }
  const reason = String(opts.note || patch.note || '').trim();
  const changed = [];
  const before = { goal: plan.goal || '' };
  if (patch.goal !== undefined) {
    const goal = String(patch.goal || '').trim();
    if (!goal) throw new Error('计划目标不能为空：goal 要写清这一轮到底要达成什么');
    if (goal.length > 1200) throw new Error(`计划目标太长（${goal.length} 字）：一句话说清，细节放步骤里`);
    if (goal !== (plan.goal || '')) {
      plan.goal = goal;
      if (!queued) state.goal = goal;
      changed.push('目标');
    }
  }
  const stepEdits = Array.isArray(patch.steps) ? patch.steps : [];
  for (const edit of stepEdits) {
    const spec = edit && typeof edit === 'object' ? edit : {};
    const id = String(spec.id || spec.taskId || '').trim().toUpperCase();
    const task = plan.tasks.find((t) => t.id === id);
    if (!task) throw new Error(`没有子任务 ${id || '（空）'}：pf status 看清单`);
    if (task.superseded) throw new Error(`${task.id} 已作废：先让用户重批恢复（approve --reapprove）再改`);
    if (spec.title !== undefined) {
      const title = String(spec.title || '').trim();
      if (!title) throw new Error(`${task.id} 的标题不能为空`);
      if (title !== task.title) {
        task.title = title.slice(0, 120);
        changed.push(`${task.id} 标题`);
      }
    }
    if (spec.desc !== undefined) {
      const desc = String(spec.desc || '');
      if (desc.length > STEP_DESC_LIMIT) throw new Error(`${task.id} 的说明太长（${desc.length} 字，上限 ${STEP_DESC_LIMIT}）：拆短或显式删减，不接受静默截断`);
      if (desc !== (task.desc || '')) {
        task.desc = desc;
        changed.push(`${task.id} 说明`);
      }
    }
  }
  if (!changed.length) throw new Error(`没有实际变化（${plan.id}）：目标 / 步骤文字都和原来一样`);
  /* 声明用的 plan.steps 与计划表同步：面板/CLI 看到的必须是同一份话。 */
  for (const step of plan.steps || []) {
    const task = plan.tasks.find((t) => t.id === step.id);
    if (task) step.title = task.title;
  }
  if (Array.isArray(plan.detailTable) && plan.detailTable.length === plan.tasks.length) {
    plan.detailTable = plan.detailTable.map((row, index) => {
      const task = plan.tasks[index];
      return { ...row, step: task.title, change: task.desc || row.change || '' };
    });
  }
  plan.revisedAt = new Date().toISOString();
  plan.revisedBy = actor;
  /* 待批准时只留"需重新确认"标记：计划仍在等人点「开始」，不产生免批路径。 */
  if (plan.status === 'awaiting-approval') plan.needsReconfirm = true;
  /* 已批准计划的标题/说明同步批准快照（与 rework 同口径）。 */
  if (!queued && ['approved', 'check-failed'].includes(plan.status)) {
    plan.approvedSteps = stepIdentities(plan.tasks);
    plan.approvedStepsHash = planStepHash(plan.tasks);
  }
  pushHistory(state, 'Plan', `${queued ? `排队计划 ${plan.id} · ` : ''}计划已修改（${changed.join('、')}）由${actor === 'human' ? '用户' : 'AI'}${reason ? `：${reason}` : ''}`);
  saveState(root, state);
  audit(root, {
    action: 'plan.edit', plan: plan.id, queued, actor, changed,
    before, after: { goal: plan.goal || '' },
    steps: stepEdits.map((edit) => ({ id: String(edit.id || edit.taskId || '').toUpperCase(), title: edit.title, desc: edit.desc })),
    note: reason,
  });
  return { plan, changed, queued };
}

/**
 * 一键同步：AI 在插件外干了活 → 读仓库把真实进度写回计划。
 * 只认"步骤声明的产物文件都在盘上"这一种证据；人工步骤（无产物声明）不假装知道。
 * 全部收口后走与 run 相同的终检闸门（completePlan）。
 */
export function syncPlan(root, opts = {}) {
  const state = loadState(root);
  const plan = requirePlan(root, state);
  if (isTerminalPlanStatus(plan.status)) {
    throw new Error(`计划 ${plan.id} 已收口（${plan.status}），无需同步；看历史 pf plans ${plan.id}`);
  }
  const reality = scanTaskReality(root, plan.tasks, state.changes, { plan });
  const evidenceIds = new Set(reality.perTask.filter((x) => x.state === 'evidence').map((x) => x.id));
  const synced = [];
  for (const t of plan.tasks) {
    if (t.done || t.skipped || t.superseded) continue;
    /* 只认 scanTaskReality 的"声明产物都在盘上"证据；人工步骤（无产物声明）不假装知道。 */
    if (!evidenceIds.has(t.id)) continue;
    const files = t.intendedFiles || [];
    t.done = true;
    t.doneAt = new Date().toISOString();
    t.doneBy = 'sync';
    t.doneNote = '仓库证据同步';
    t.evidence = { at: t.doneAt, files };
    synced.push(t.id);
    for (const d of state.decisions) {
      if (!d.choice && d.taskId === t.id) {
        d.choice = '（sync：产物已在盘上）';
        d.choiceKey = 'sync';
        d.decidedAt = new Date().toISOString();
      }
    }
  }

  /*
   * F2 第二口径：步骤没声明 files 时，证据口径永远空转。
   * 这里从 git 未提交变更里挑"可能相关"的候选——但**只给候选，不自动入账**：
   * 猜错就是把没做的记成做了，所以必须由人一键确认（决策卡 sync:confirm）。
   */
  let candidates = [];
  let pendingSync = null;
  if (opts.fromGit) {
    const changed = gitChangedFiles(root);
    const open = plan.tasks.filter((t) => !t.done && !t.skipped && !t.superseded);
    candidates = matchGitCandidates(open, changed);
    const matched = candidates.reduce((n, c) => n + c.files.length, 0);
    const unmatched = Math.max(0, changed.length - matched);
    if (candidates.length) {
      const detail = candidates
        .map((c) => `${c.taskId}←${c.files.slice(0, 3).join('、')}${c.files.length > 3 ? `…（共 ${c.files.length}）` : ''}`)
        .join('；');
      pendingSync = makeDecision(state, 'sync',
        `git 未提交变更里有 ${matched} 个文件可能与未完成步骤相关：${detail}。确认这些文件属于对应步骤并列账吗？（不自动入账：猜错会把没做的记成做了）`,
        '', { data: { candidates, changedCount: changed.length, unmatched }, progress: progressLines(state, plan) });
    } else {
      pushHistory(state, 'Act',
        `sync --from-git：${changed.length} 个未提交变更，但没有能匹配到步骤的文件——用 pf done Sx 手工收口，或给步骤写 files`);
    }
  }

  audit(root, {
    action: 'plan.sync', plan: plan.id, synced,
    divergences: reality.divergences.map((dv) => dv.note),
    fromGit: !!opts.fromGit, candidates: candidates.length,
  });
  pushHistory(state, 'Act', synced.length ? `sync 对账：${synced.join('、')} 由仓库证据标记完成` : 'sync 对账：没有新的仓库证据');
  let completion = null;
  if (plan.tasks.every((t) => t.done || t.skipped || t.superseded)) {
    completion = completePlan(root, state, plan);
    if (completion.checkFailed) state.reason = 'check-failed';
  }
  saveState(root, state);
  return {
    plan, synced, reality, completion, candidates,
    pendingSync: pendingSync ? { id: pendingSync.id, message: pendingSync.message } : null,
  };
}

/**
 * 决策点进插件：需要人拍板的事（素材方向、计划被否后怎么走……）
 * 作为"待你决策"的一等公民条目升起；人 pf decide / DSH decide 回答后状态更新。
 */
export function raiseDecision(root, opts = {}) {
  const message = String(opts.message || '').trim();
  if (!message) throw new Error('ask 需要问题正文：pf ask "问题" --option "选项一" --option "选项二"（DSH 用 message + options 参数）');
  const state = loadState(root);
  requirePlan(root, state);
  /* 0.1.5 用户定稿：边界功能删除。`files` 不再生成"范围扩展"决策，也不再拦范围；
   * 仍保留参数兼容，但只作为问题附注（由调用方写进 message）。 */
  const options = normalizeRaiseOptions(opts.options);
  const d = makeDecision(state, 'ask', message, opts.taskId ? String(opts.taskId) : '', { options });
  if (opts.multiSelect === true) d.multiSelect = true;
  saveState(root, state);
  audit(root, { action: 'decision.raise', decision: d.id, plan: state.plan ? state.plan.id : null, options: options.length });
  return d;
}

function normalizeRaiseOptions(options) {
  let source = options;
  /* N12：调用方偶尔把 options 作为 JSON 字符串传进来；直接 String() 会把四个选项
   * 印成一整条 ["A...","B..."]。先还原数组，再逐项编号。 */
  if (typeof source === 'string') {
    const text = source.trim();
    if (text.startsWith('[')) {
      try { source = JSON.parse(text); }
      catch { throw new Error('ask 的 options 看起来是 JSON 数组但解析失败：请传字符串数组，或修正 JSON'); }
    }
  }
  let raw = [].concat(source === undefined || source === null ? [] : source);
  if (raw.length === 1 && typeof raw[0] === 'string' && raw[0].trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw[0]);
      if (Array.isArray(parsed)) raw = parsed;
    } catch { /* 保留原字符串，让下面的错误说清 */ }
  }
  const out = [];
  raw.forEach((o, i) => {
    if (typeof o === 'string') {
      if (o.trim()) out.push({ key: `opt${i + 1}`, label: o.trim() });
      return;
    }
    if (o && typeof o === 'object' && o.label) {
      out.push({ key: String(o.key || `opt${i + 1}`), label: String(o.label) });
      return;
    }
    throw new Error('ask 的 options 只能是字符串或 {key,label} 对象');
  });
  if (!out.length) throw new Error('ask 至少需要一个选项：pf ask "问题" --option "选项一"');
  return out;
}

function resolveChoice(choice, options) {
  /* 空 choice 不再默认选 A：少打一个参数就"批准高风险操作"太危险。 */
  if (choice === undefined || choice === null || String(choice).trim() === '') return -1;
  const raw = String(choice).trim();
  if (/^[A-Za-z]$/.test(raw)) {
    const idx = raw.toUpperCase().charCodeAt(0) - 65;
    return idx >= 0 && idx < options.length ? idx : -1;
  }
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw) - 1;
    return idx >= 0 && idx < options.length ? idx : -1;
  }
  const lower = raw.toLowerCase();
  const byKey = options.findIndex((o) => String(o.key).toLowerCase() === lower);
  if (byKey >= 0) return byKey;
  /* 只认标签全等，不做 contains 模糊匹配（会把"接受现状"匹配到"不接受"）。 */
  return options.findIndex((o) => String(o.label) === raw);
}

function applyEffect(root, state, target, key, actor = 'human') {
  const task = target.taskId && state.plan
    ? state.plan.tasks.find((t) => t.id === target.taskId)
    : null;
  /* 谁做的就记谁：AI 的跳过/入账不能写成"human"。 */
  const by = actor === 'agent' || actor === 'ai' ? 'agent' : 'human';
  /* 这次副作用是否可能让计划"全部收口"——是的话在末尾顺手过终检闸门。 */
  let mayComplete = false;
  switch (`${target.kind}:${key}`) {
    case 'high-risk:approve':
      if (task) task.approved = true;
      break;
    case 'high-risk:skip':
      if (task) { task.skipped = true; task.done = true; task.doneAt = new Date().toISOString(); task.doneBy = by; task.doneNote = `${by === 'human' ? '用户' : 'AI'}跳过`; mayComplete = true; }
      break;
    case 'high-risk:stop':
    case 'budget:stop':
    case 'budget-writes:stop':
    case 'manual:stop':
    case 'failure:stop':
    case 'checks:stop':
    case 'gate:stop':
    case 'reapprove:stop':
      halt(state, '用户选择停止计划');
      break;
    /* 重批：确认 = 认可当前步骤并更新批准快照；恢复 = 按批准时的版本还原。 */
    case 'reapprove:confirm':
      if (state.plan) {
        state.plan.approvedSteps = stepIdentities(state.plan.tasks);
        state.plan.approvedStepsHash = planStepHash(state.plan.tasks);
        state.plan.reapprovedAt = new Date().toISOString();
        /* 旧状态里可能已有多张同义重批卡；一次确认要把它们一起收口，避免 run 再被同一件事卡住。 */
        for (const d of state.decisions || []) {
          if (d && d.id !== target.id && !d.choice && d.kind === 'reapprove') {
            d.choice = '（随同重批确认关闭）';
            d.choiceKey = 'confirm';
            d.decidedAt = new Date().toISOString();
          }
        }
        mayComplete = true;
        audit(root, { action: 'plan.steps.reapprove', plan: state.plan.id, how: 'confirm' });
      }
      break;
    case 'reapprove:restore':
      if (state.plan) {
        restoreApprovedSteps(state.plan);
        for (const d of state.decisions || []) {
          if (d && d.id !== target.id && !d.choice && d.kind === 'reapprove') {
            d.choice = '（随同重批恢复关闭）';
            d.choiceKey = 'restore';
            d.decidedAt = new Date().toISOString();
          }
        }
        audit(root, { action: 'plan.steps.reapprove', plan: state.plan.id, how: 'restore' });
      }
      break;
    /*
     * 人确认了 sync 候选 → 入账（记 changes、把对应步骤标完成，doneBy=human）。
     * 只有人点过这一步才会记账——插件自己绝不从 git 变更里自动认账。
     */
    case 'sync:confirm': {
      const data = target.data || {};
      const candidates = Array.isArray(data.candidates) ? data.candidates : [];
      const applied = [];
      for (const c of candidates) {
        const t = state.plan && state.plan.tasks.find((x) => x.id === c.taskId);
        if (!t) continue;
        if (!t.done) {
          t.done = true;
          t.doneAt = new Date().toISOString();
          t.doneBy = by;
          t.doneNote = `${by === 'human' ? 'git 变更确认入账' : 'AI 确认的 git 变更入账'}`;
          t.evidence = { at: t.doneAt, files: c.files };
        }
        for (const f of c.files) {
          state.changes.push({ file: f, action: 'sync', taskId: c.taskId, at: new Date().toISOString() });
        }
        applied.push(c.taskId);
      }
      audit(root, { action: 'plan.sync.git', plan: state.plan ? state.plan.id : null, tasks: applied });
      pushHistory(state, 'Act', `sync 确认入账：${applied.join('、') || '（无匹配步骤）'}`);
      /* 全部收口了就顺手过终检闸门（统一在 applyEffect 末尾），别让人为了"再跑一次"多一轮往返。 */
      mayComplete = true;
      break;
    }
    case 'sync:cancel':
      audit(root, { action: 'plan.sync.git', plan: state.plan ? state.plan.id : null, cancelled: true });
      break;
    /* 约束审批：一次性 / 本计划同类放行 / 跳过 / 停止。 */
    case 'directive:approve-once':
      if (task) task.directiveApproved = true;
      break;
    case 'directive:approve-plan': {
      const ids = ((target.data && target.data.directives) || []).map((x) => String(x.id || '')).filter(Boolean);
      if (state.plan && ids.length) {
        state.plan.directivePlanApprovals = { ...(state.plan.directivePlanApprovals || {}) };
        for (const id of ids) state.plan.directivePlanApprovals[id] = true;
        audit(root, { action: 'plan.directive.allowPlan', plan: state.plan.id, directives: ids, actor: by });
        pushHistory(state, 'Act', `${by === 'human' ? '用户' : 'AI'}放行本计划内约束：${ids.join('、')}`);
      }
      break;
    }
    case 'directive:skip':
      if (task) {
        task.skipped = true;
        task.done = true;
        task.doneAt = new Date().toISOString();
        task.doneBy = by;
        task.doneNote = `${by === 'human' ? '用户' : 'AI'}在约束审批处跳过`;
        mayComplete = true;
      }
      break;
    case 'directive:stop':
      halt(state, '用户在约束审批处停止计划');
      break;
    case 'gate:continue':
      if (task) task.stopApproved = true;
      break;
    case 'gate:skip':
      if (task) {
        task.skipped = true;
        task.done = true;
        task.doneAt = new Date().toISOString();
        task.doneBy = by;
        task.doneNote = `${by === 'human' ? '用户' : 'AI'}在 --stop-before 闸门跳过`;
        mayComplete = true;
      }
      break;
    case 'checks:retry':
      if (state.plan) {
        state.plan.status = 'approved';
        state.plan.needsCheckRetry = true;
        state.reason = '';
      }
      break;
    case 'checks:accept-as-is':
      if (state.plan) {
        state.plan.checksOverridden = true;
        delete state.plan.needsCheckRetry;
        state.plan.checkOverrideNote = `${by === 'human' ? '用户' : 'AI'}选择接受未通过的验收检查`;
        state.plan.status = 'awaiting-acceptance';
        state.plan.completedAt = state.plan.completedAt || new Date().toISOString();
        pushHistory(state, 'AwaitAcceptance', `${by === 'human' ? '用户' : 'AI'}接受未通过的验收检查，等待验收`);
        audit(root, { action: 'plan.checks.override', plan: state.plan.id, actor: by, failed: (state.plan.checkResults || []).filter((r) => !r.passed).map((r) => r.id) });
      }
      break;
    case 'budget:raise':
    case 'budget:raise-min': {
      const used = state.budget.usedSteps || 0;
      const next = key === 'raise'
        ? Math.max(Math.ceil(state.plan.budget.steps * 2), used + 10)
        : state.plan.budget.steps + 5;
      state.plan.budget.steps = next;
      state.budget.steps = next;
      audit(root, { action: 'plan.budget', plan: state.plan.id, steps: next, used, how: key });
      break;
    }
    case 'budget-writes:raise-writes':
    case 'budget-writes:raise-writes-min': {
      const used = state.budget.usedWrites || 0;
      const next = key === 'raise-writes'
        ? Math.max(Math.ceil(state.plan.budget.writes * 2), used + 10)
        : state.plan.budget.writes + 5;
      state.plan.budget.writes = next;
      state.budget.writes = next;
      audit(root, { action: 'plan.budget', plan: state.plan.id, writes: next, used, how: key });
      break;
    }
    case 'failure:retry':
      if (task) task.retryRequested = (task.retryRequested || 0) + 1;
      break;
    case 'failure:rollback': {
      const cp = task && task.checkpoint;
      const r = cp
        ? rollback(root, cp, { planId: state.plan ? state.plan.id : null, taskId: target.taskId, trigger: 'decision' })
        : { restored: 0, removed: 0, checkpoint: '(无检查点)' };
      state.lastRollback = { ...r, at: new Date().toISOString(), taskId: target.taskId };
      if (task) task.rolledBack = true;
      halt(state, `已回滚 ${target.taskId || '本任务'}（恢复 ${r.restored}，删除新建 ${r.removed}）`);
      break;
    }
    case 'failure:accept-as-is':
      if (task) { task.done = true; task.acceptedAsIs = true; task.doneAt = new Date().toISOString(); task.doneBy = by; task.doneNote = `${by === 'human' ? '用户' : 'AI'}接受现状`; mayComplete = true; }
      break;
    case 'manual:manual-done':
      /* 用户点"我已实现"就是人工确认这一步收口；否则 run 会一直等人、无法继续。 */
      if (task && !task.done) {
        task.done = true;
        task.doneAt = new Date().toISOString();
        task.doneBy = by;
        task.doneNote = `${by === 'human' ? '用户' : 'AI'}确认已实现`;
        mayComplete = true;
      }
      break;
  }
  /*
   * 终局自动推进：任何让计划"全部收口"的副作用（跳过/接受现状/人工确认/重批确认/sync 入账）
   * 之后都顺手过终检闸门。验收必须在插件里发生，而不是等 AI 想起来调 check。
   * 已在 awaiting-acceptance 的不重复跑（避免重复审计）；halted 的不动。
   */
  if (mayComplete && !state.halted && state.plan
    && !isTerminalPlanStatus(state.plan.status) && state.plan.status !== 'awaiting-acceptance'
    && state.plan.tasks.every((x) => x.done || x.skipped || x.superseded)) {
    completePlan(root, state, state.plan);
  }
}

export function decide(root, id, choice, opts = {}) {
  /* 直接调用 = 人（CLI/面板）：只有显式传 agent/ai 才记成 AI。 */
  const actor = (opts.actor === 'agent' || opts.actor === 'ai') ? 'agent' : 'human';
  const state = loadState(root);
  const target = id
    ? state.decisions.find((d) => d.id === id)
    : [...state.decisions].reverse().find((d) => !d.choice);
  if (!target) {
    throw new Error(`没有待处理决策 ${id || '(最新)'}（项目根 ${root}）：pf status 看"待用户决策"段，pf audit 看决策历史`);
  }
  if (target.choice) throw new Error(`决策 ${target.id} 已处理：${target.choice}；pf status 看当前待决问题`);
  const options = target.options || [];
  const note = String(opts.note || '').slice(0, 2000);
  const rawChoices = Array.isArray(choice) ? choice : [choice];
  const validChoices = rawChoices.filter((item) => item !== null && item !== undefined && item !== '');
  const emptyChoice = validChoices.length === 0;
  /* ask 的卡片允许只填文字不点选项：记成自定义回答，不能吞掉用户的原话。 */
  if (emptyChoice) {
    if (target.kind !== 'ask' || !note.trim()) {
      throw new Error('决策必须明确给一个选项；只有 ask 类决策允许只填自定义回答');
    }
    target.choice = '（自定义回答）';
    target.choiceKey = 'custom';
    target.choiceKeys = [];
    target.note = note.trim();
    target.decidedAt = new Date().toISOString();
    if (!state.halted && state.phase !== 'AwaitAcceptance') pushHistory(state, 'Act', `决策 ${target.id} → 自定义回答（备注：${target.note}）`);
    if (!state.halted) state.reason = '';
    saveState(root, state);
    audit(root, {
      action: 'decision', decision: target.id, kind: target.kind, choiceKey: target.choiceKey,
      task: target.taskId || null, plan: state.plan ? state.plan.id : null, actor, note: target.note || null,
    });
    return target;
  }
  const idxs = validChoices.map((item) => resolveChoice(item, options));
  const bad = idxs.findIndex((idx) => idx < 0);
  if (bad >= 0) {
    const list = options.map((o, i) => `${letter(i)}. ${o.label}`).join(' / ');
    throw new Error(`无法识别选项 ${JSON.stringify(validChoices[bad])}：必须明确给一个（${list}）；用字母、序号、选项 key 或完整标签`);
  }
  if (idxs.length > 1 && target.kind !== 'ask') throw new Error('这个决策只能选一个选项');
  const picked = idxs.map((idx) => options[idx]);
  const opt = picked[0];
  applyEffect(root, state, target, opt.key, actor);
  target.choice = picked.map((item, n) => `${letter(idxs[n])}. ${item.label}`).join('；');
  target.choiceKey = picked.map((item) => item.key).join(',');
  target.choiceKeys = picked.map((item) => item.key);
  target.note = note;
  target.decidedAt = new Date().toISOString();
  // “接受未通过的检查”会把阶段推到 AwaitAcceptance，不要再被 Act 覆盖。
  if (!state.halted && state.phase !== 'AwaitAcceptance') pushHistory(state, 'Act', `决策 ${target.id} → ${picked.map((item) => item.label).join('、')}${target.note ? `（备注：${target.note}）` : ''}`);
  if (!state.halted) state.reason = '';
  saveState(root, state);
  audit(root, {
    action: 'decision', decision: target.id, kind: target.kind, choiceKey: target.choiceKey,
    task: target.taskId || null, plan: state.plan ? state.plan.id : null, actor,
    note: target.note || null,
  });
  return target;
}

/**
 * 一次性设定预算（CLI `pf budget` / DSH `budget`）：只调数字并收口"要预算"的卡，不执行任务。
 * 预算触顶后的正常出路是这里给一个够用的数，而不是反复点 +5。
 */
export function raiseBudget(root, opts = {}) {
  const state = loadState(root);
  const plan = requirePlan(root, state);
  if (isTerminalPlanStatus(plan.status)) {
    throw new Error(`计划 ${plan.id} 已收口（${plan.status}），不能再调预算；pf plan "<新目标>" 开新计划`);
  }
  const next = { ...plan.budget };
  let changed = 0;
  for (const k of ['steps', 'writes', 'retries']) {
    const raw = opts[k];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`budget 的 ${k} 必须是非负数（收到 ${JSON.stringify(raw)}）`);
    const usedKey = `used${k[0].toUpperCase()}${k.slice(1)}`;
    const used = state.budget[usedKey] || 0;
    if (Math.floor(n) < used) {
      throw new Error(`新预算 ${k}=${Math.floor(n)} 小于已用量 ${used}：等于立刻再触顶，请给更大的数`);
    }
    next[k] = Math.floor(n);
    changed++;
  }
  if (!changed) throw new Error('budget 需要 steps / writes / retries 至少一项');
  plan.budget = next;
  state.budget.steps = next.steps;
  state.budget.writes = next.writes;
  state.budget.retries = next.retries;
  for (const d of state.decisions) {
    if (!d.choice && ['budget', 'budget-writes'].includes(d.kind)) {
      d.choice = `（用户直接设定预算：步 ${next.steps} / 写 ${next.writes} / 重试 ${next.retries}）`;
      d.choiceKey = 'set';
      d.decidedAt = new Date().toISOString();
    }
  }
  if (state.reason === 'budget' || state.reason === 'budget-writes') state.reason = '';
  saveState(root, state);
  audit(root, {
    action: 'plan.budget', plan: plan.id, steps: next.steps, writes: next.writes, retries: next.retries, how: 'set',
  });
  return {
    plan, budget: next,
    used: {
      steps: state.budget.usedSteps || 0, writes: state.budget.usedWrites || 0, retries: state.budget.usedRetries || 0,
    },
    progress: progressLines(state, plan),
  };
}

/** 决策卡（状态卡与 CLI 暂停输出共用）：每个选项后面直接跟它自己的回答命令。 */
export function decisionCard(d) {
  const lines = [`${d.id} ${d.message}`];
  for (const line of d.progress || []) lines.push(`  ${line}`);
  d.options.forEach((o, i) => lines.push(`  ${letter(i)}. ${o.label} → pf decide ${d.id} ${letter(i)}`));
  return lines.join('\n');
}

function changeLines(state, limit = 10) {
  const list = (state.changes || []).slice(-limit);
  if (!list.length) return ['（没有自动写入记录；人工任务未产生文件变更记录）'];
  const action = { create: '新建', modify: '修改', delete: '删除', branch: '分支', pr: '变更请求', commit: '提交', sync: '同步入账' };
  return list.map((c) => `  ${action[c.action] || c.action} ${c.file}（${c.taskId || c.tool || ''}）`);
}

function checkStatusLine(plan) {
  if (!plan) return '';
  if (!Array.isArray(plan.checks) || !plan.checks.length) {
    return '验收检查：机器判据 0 条（accept 仅代表人工判断）';
  }
  const total = plan.checks.length;
  const passedCount = (plan.checkResults || []).filter((r) => r.passed).length;
  const inconclusive = (plan.checkResults || []).filter((r) => r.inconclusive).length;
  if (plan.checksPassed === true) return `验收检查：通过 ${passedCount} / 共 ${total} 条${inconclusive ? `（${inconclusive} 条环境受限未判定，交由 CI）` : ''}`;
  if (plan.checksPassed === false) return `验收检查：未通过，${checkCountLabel(passedCount, total, inconclusive)}`;
  const pre = plan.preflight ? `；预检 ${checkCountLabel(plan.preflight.passed, plan.preflight.total, plan.preflight.inconclusive)}（不作为门禁）` : '';
  return `验收检查：未运行（共 ${total} 条${pre}）`;
}

function checkLines(plan) {
  const lines = [];
  if (plan.checkResults && plan.checkResults.length) {
    for (const r of plan.checkResults) {
      const dur = Number.isFinite(r.durationMs) ? `（${formatDuration(r.durationMs)}）` : '';
      const mark = r.inconclusive ? '⚠' : r.passed ? '✔' : '✖';
      lines.push(`  ${mark} ${r.id} [${checkTypeLabel(r)}] ${r.title} —— ${r.observed}${dur}`);
    }
  } else if (plan.checks && plan.checks.length) {
    for (const c of plan.checks) {
      lines.push(`  · ${c.id} ${checkSummary(c)} —— ${checkTypeNote(c)}`);
    }
  }
  if (plan.checksOverridden) lines.push(`  ▲ 已由用户明确覆盖未通过的检查：${plan.checkOverrideNote || '（无备注）'}`);
  return lines;
}

/**
 * 检查耗时一句话——每条命令都记了 startedAt/finishedAt/durationMs，
 * 卡片上点名最慢那条，让"最长的判据"事后可复核（而不是只能看到一串挤在一起的时间戳）。
 */
export function checkTimingLine(results = []) {
  const list = (results || []).filter((r) => Number.isFinite(r.durationMs));
  if (!list.length) return '';
  const total = list.reduce((n, r) => n + r.durationMs, 0);
  const slow = list.reduce((a, b) => (b.durationMs > a.durationMs ? b : a));
  return `耗时：最慢 ${slow.id} ${formatDuration(slow.durationMs)}（${list.length} 条合计 ${formatDuration(total)}）`;
}

/**
 * 双向可见：一页看懂"AI 在干嘛 / 卡在哪 / 要我干嘛 / 计划与现实差在哪 / 下一步"。
 * 人不读聊天记录、AI 不翻历史，只看这张卡就能对上线两头。
 */
function loadLine(info) {
  return `加载：${info.root}（package.json ${info.mtime}${info.sourceMtime ? `；源码最新 ${info.sourceMtime} ${info.sourceFile}` : ''}）`;
}

export function statusCard(root) {
  const state = loadState(root);
  const plan = state.plan;
  const info = getVersionInfo();
  const lines = [];

  /* ① 版本与根（权威版本；分裂时标红并给重载出口） */
  lines.push(...versionLines(info));
  lines.push(`项目根：${root}`);
  lines.push(loadLine(info));
  if (state.version && state.version !== STATE_VERSION) {
    lines.push(`⚠ state.json 版本 ${state.version} ≠ 当前 ${STATE_VERSION}：建议重新 init 或归档旧计划`);
  }
  if (state.corrupt) {
    lines.push(`⚠ state.json 读不出来：${state.corruptFile}（${state.corruptReason}）——不要当成"没有计划"，先修它或换一份`);
  }

  const pending = state.decisions.filter((d) => !d.choice);
  const reason = state.reason
    || (plan && plan.status === 'check-failed' ? 'check-failed' : (pending.length ? pending[0].kind : ''));

  /* ② 在干嘛 / 卡在哪 */
  lines.push(`阶段：${state.phase}${plan ? ` · 计划 ${plan.id}` : ''}`);
  if (reason) lines.push(`原因：${reasonLabel(reason)}（${reason}）`);
  if (plan && plan.status === 'check-failed') lines.push('验收闸门：未放行（验收检查未通过，accept 会被拒绝）');
  /* 暂停与终止必须分开说：把"暂停"写成"已停止：（无原因）"会让人以为自己误点了停止（0.0.6 实弹复测抓到）。 */
  if (state.stopped) lines.push(`已终止：${state.haltedReason || '（终止原因未记录）'}`);
  else if (state.halted) lines.push(`已暂停：${state.haltedReason || '（暂停原因未记录）'}`);
  if (state.goal) lines.push(`目标：${state.goal}`);

  /* ③ 待用户决策（一等公民，置顶；没有就直说没有） */
  if (pending.length) {
    lines.push('待用户决策：');
    for (const d of pending) lines.push(decisionCard(d));
  } else {
    lines.push('待用户决策：无');
  }
  /* 待批准 = 准备阶段，不是执行。必须明确写出来，否则 AI 会以为"被锁死"而停手（0.1.3 实机）。
   * 这一段也告诉 AI 现在能做什么：读代码、补图谱（.pairforge/ 输入）、改计划；工程文件等开始。 */
  if (plan && plan.status === 'awaiting-approval') {
    lines.push('待批准（准备阶段）：还没开始执行。可以继续读代码/图谱核对计划、补写项目图谱（长清单写成 .pairforge/ 下的输入文件再用 graph_file 传入）、用 rework/plan_edit 改目标与步骤；**工程文件在开始前也不限制**（计划没开始时插件不锁权限），但应先完善计划；如果为验证计划改了工程文件，要在对话里说明改了哪些，并让用户批准前看 diff。');
    lines.push('批准前核对改动：`git status --short` / `git diff`（待批准期间工程文件未受限，插件不替人看 diff）。');
    if (plan.needsReconfirm) lines.push('⚠ 这份计划在待批准期间被修改过：下一步立即 run 发起 DSH 原生审批卡，不要停在聊天里等开始。');
  }

  /* 用户约束（面板/命令行加的方向）：AI 每次 status 都必须看到；可能违反时点名。 */
  const directives = directiveList(state, plan);
  if (directives.length) {
    lines.push('用户约束（必须遵守）：');
    for (const d of directives) {
      lines.push(`  · ${d.text}${d.status === 'maybe-violated' ? `（⚠ ${d.note}）` : ''}`);
    }
    /* 诊断：run 会为空这些步骤升约束卡；状态卡里先点名，避免"约束写了但没人知道命中没有"。 */
    const hits = (plan && plan.tasks || [])
      .filter((t) => !t.done && !t.skipped && !t.superseded && !t.directiveApproved)
      .map((t) => ({ id: t.id, ds: directivesForTask(state, t) }))
      .filter((x) => x.ds.length);
    if (hits.length) lines.push(`约束命中（run 会先升审批卡）：${hits.map((x) => `${x.id}「${x.ds.map((d) => shortConstraint(d.text)).join('、')}」`).join('；')}`);
  }

  /* ④ 计划与现实（进度两栏 + 对表 + 子任务清单） */
  const userActions = (state.userActions || []).slice(-3);
  if (userActions.length) {
    lines.push(`用户动作（最近）：${userActions.map((a) => `${a.action}${a.id ? ` ${a.id}` : ''}（${userNoteText(a.note)}） @${String(a.at || '').slice(11, 16)}`).join('；')}`);
  }
  if (plan) {
    lines.push(`领域 ${plan.domain} · ${MODE_LABEL[plan.mode] || plan.mode}`);
    const hitText = (plan.riskAssessment || []).map((h) => h.why).join('、');
    const risk = plan.goalRisk || plan.risk;
    lines.push(risk
      ? `目标风险：${risk}${hitText ? `（命中 ${hitText}）` : ''}`
      : '目标风险：未评估');
    lines.push(`预算：步 ${state.budget.usedSteps || 0}/${plan.budget.steps} · 写 ${state.budget.usedWrites || 0}/${plan.budget.writes} · 重试 ${state.budget.usedRetries || 0}/${plan.budget.retries}`);
    if (plan.approveNote) lines.push(`批准备注：${plan.approveNote}`);
    if (plan.acceptNote) lines.push(`验收备注：${plan.acceptNote}`);
    if (plan.rejectNote) lines.push(`退回意见：${plan.rejectNote}`);
    lines.push(...progressLines(state, plan, { budget: false }));
    /* 脏文件数每次现测（不读批准时快照，避免报 0 而实际一堆脏）。 */
    const freshGit = plan.branch ? gitBranchInfo(root) : null;
    if (plan.branch) {
      if (freshGit) {
        const snap = plan.dirtyBefore !== undefined && plan.dirtyBefore !== null ? `；批准时快照 ${plan.dirtyBefore} 个` : '';
        const where = plan.branchCreated === true ? '已切到该分支' : '仅记录未切换';
        lines.push(`工作分支：${plan.branch}（${where}；实测 HEAD ${freshGit.branch}，工作树 ${freshGit.dirtyCount} 个脏文件，${clockNow()} 现测${snap}）`);
      } else if (plan.branchCreated) {
        lines.push(`工作分支：${plan.branch}（已创建并切换；HEAD ${plan.branchAfter || '未知'}，带入 ${plan.dirtyBefore ?? '未知'} 个脏文件）`);
      } else if (plan.branchSummary) {
        lines.push(`分支：${plan.branchSummary}`);
      } else {
        lines.push(`工作分支：${plan.branch}（仅记录，尚未批准/未切换）`);
      }
    }
    lines.push('计划与现实：');
    for (const line of realityLines(root, plan, state)) lines.push(`  ${line}`);
    lines.push('子任务：');
    for (const t of plan.tasks) {
      const mark = t.superseded ? '⚑' : t.skipped ? '⤼' : t.done ? '✔' : '·';
      lines.push(`  ${mark} ${t.id} [${t.risk}] ${t.title}${t.superseded ? `（已作废：${t.supersedeReason || '无原因'}）` : ''}${t.doneNote ? `（${t.doneNote}）` : ''}`);
    }
    const legacyDesc = plan.tasks.filter((t) => isLegacyTruncatedDesc(t.desc));
    if (legacyDesc.length) {
      lines.push(`⚠ 步骤说明可能是旧版本在 300 字处截断的（不会自愈）：${legacyDesc.map((t) => t.id).join('、')}——用 rework(task=Sx, desc=完整说明) 补全。`);
    }
  } else {
    lines.push(`预算：步 ${state.budget.usedSteps || 0}/${state.budget.steps} · 写 ${state.budget.usedWrites || 0}/${state.budget.writes}`);
  }

  /* ⑤ 验收检查 */
  if (plan) {
    lines.push(checkStatusLine(plan));
    lines.push(...checkLines(plan));
    const timing = checkTimingLine(plan.checkResults);
    if (timing) lines.push(`  ${timing}`);
    if ((plan.checks || []).length) lines.push(`  ${commandRunnerNote()}`);
  }

  /* ⑥ 本次改了什么 */
  if (state.changes && state.changes.length) {
    lines.push('本次改了什么：');
    lines.push(...changeLines(state));
  }

  /* ⑦ 验收清单（待验收时） */
  if (plan && state.phase === 'AwaitAcceptance') {
    lines.push('');
    lines.push(`验收清单（${plan.id}）：`);
    lines.push('  1) 本次改了什么：');
    lines.push(...changeLines(state, 20));
    lines.push('  2) 建议重点测试/审查：');
    const cmds = plan.commands || {};
    const changed = (state.changes || []).slice(-20);
    if (changed.length) {
      lines.push('     · 改动文件（逐条核对 diff）：');
      for (const c of changed) {
        const cmd = c.action === 'commit' ? 'git show --stat HEAD' : `git diff -- ${c.file}`;
        lines.push(`       - ${c.file}（${c.taskId || c.tool || ''}）：${cmd}`);
      }
    } else {
      lines.push('     · 本次没有自动写入记录：重点核对人工/AI 子任务的结果');
    }
    if (cmds.test) lines.push(`     · 运行测试：${cmds.test}`);
    if (cmds.lint) lines.push(`     · 运行静态检查：${cmds.lint}`);
    const settings = state.settings || {};
    if (plan.domain === 'web') {
      lines.push(settings['web.command']
        ? `     · 跑 Web 截图/交互：${settings['web.command']}`
        : '     · 打开页面，手动走关键交互并留截图/日志');
    } else if (plan.domain === 'game') {
      lines.push(settings['play.command']
        ? `     · 跑试玩驱动：${settings['play.command']}`
        : '     · 启动游戏，按试玩清单走核心循环并留日志');
    }
    lines.push('  3) 已知风险：');
    const risks = [...(plan.risks || [])];
    for (const s of planSensitiveNotes(plan)) risks.push(`敏感路径 ${s}`);
    if (state.budget.usedRetries > 0) risks.push(`执行期自动重试 ${state.budget.usedRetries} 次`);
    if (plan.branch && plan.branchCreated) risks.push(`改动在工作分支 ${plan.branch}，未推送远端`);
    if (plan.checksOverridden) risks.push(`用户明确覆盖了未通过的验收检查（${plan.checkOverrideNote || '无备注'}）`);
    if (!risks.length) risks.push('（无已知风险；仍建议按上面两节自查）');
    for (const r of risks) lines.push(`     · ${r}`);
    lines.push('  4) 验收操作：AI 立即调 accept 发起 DSH 原生验收审批卡，由用户在卡上点「验收通过」或「退回修改」（CLI 备选 pf accept / pf reject / pf rollback）');
    lines.push('  未执行 accept 之前，本计划不会被标记为完成。');
  }

  if (state.phase === 'Accepted' && plan) {
    lines.push('');
    lines.push(`✔ 用户已验收 ${plan.id}${plan.acceptNote ? `：${plan.acceptNote}` : ''}`);
    if (plan.checksOverridden) lines.push(`▲ 验收时明确覆盖了未通过的检查：${plan.checkOverrideNote || '（无备注）'}`);
  }

  /* ⑧ 下一步（每条都是可复制的命令） */
  lines.push(...nextStepLines(state, plan, pending));

  /* ⑨ 最近已决（AI 侧能看到"人已经决了什么"） */
  const decided = state.decisions.filter((d) => d.choice).slice(-3);
  if (decided.length) {
    lines.push('最近已决：');
    for (const d of decided) lines.push(`  ${d.id} ${d.kind} → ${d.choice}`);
  }

  return { state, text: lines.join('\n'), question: questionFor(state, plan) };
}

/** 状态卡"下一步"段：按当前状态给出确切命令，不写"请自行判断"。 */
function nextStepLines(state, plan, pending) {
  const lines = ['下一步：'];
  if (pending.length) {
    for (const d of pending.slice(0, 3)) {
      lines.push(`  · 回答决策 ${d.id}：在 DSH 原生提问卡选择（CLI 备选：pf decide ${d.id} A；选项见"待用户决策"段）`);
    }
    return lines;
  }
  if (state.stopped) {
    lines.push(`  · 计划已终止：pf plan "<新目标>" 重新开工${plan ? `（旧计划 pf plans --archive ${plan.id} 归档）` : ''}`);
    return lines;
  }
  if (state.halted) {
    const allDone = !!(plan && (plan.tasks || []).length && plan.tasks.every((t) => t.done || t.skipped || t.superseded));
    lines.push(allDone
      ? '  · 计划已暂停，但步骤已全部收口：在面板点「恢复」，插件会自动跑终检并进入待验收（不会白等）'
      : '  · 计划已暂停：在面板点「恢复」继续（要放弃就终止后重新 plan）');
    return lines;
  }
  if (!plan) {
    lines.push('  · pf plan "<目标>" 开始新计划');
    return lines;
  }
  if (plan.status === 'awaiting-approval') {
    lines.push('  · 立即 run 发起 DSH 原生审批卡，不要停在聊天里等用户再发“开始”（CLI 备选：pf approve / pf reject）');
    return lines;
  }
  if (['approved', 'check-failed', 'paused'].includes(plan.status)) {
    lines.push('  · pf run 继续执行（复跑终检 pf check；作废某步 pf supersede <Sx> --reason "..."；插件外干完的活 pf sync 对账）');
    return lines;
  }
  if (plan.status === 'awaiting-acceptance') {
    lines.push('  · 立即调 accept 发起 DSH 原生验收审批卡，由用户验收/退回（CLI 备选：pf accept / pf reject）');
    return lines;
  }
  lines.push(`  · 计划已收口（${plan.status}）：pf plans 看历史，pf plan "<新目标>" 开新计划`);
  return lines;
}

/** 一个状态一个词：账本类界面不许出现「活动+已归档」这种自相矛盾的标签。 */
const PLAN_STATUS_LABEL = {
  'awaiting-approval': '待批准',
  approved: '在办',
  'check-failed': '检查未过',
  paused: '已暂停',
  'awaiting-acceptance': '待验收',
  queued: '排队',
  accepted: '已验收',
  rejected: '已退回',
  discarded: '已丢弃',
  abandoned: '已归档',
};

export function planStatusLabel(plan) {
  const status = String(plan && plan.status ? plan.status : 'unknown');
  return PLAN_STATUS_LABEL[status] || status;
}

/** 记录存在哪里（与状态是两件事，分两列写，不再混成一个标签）。 */
function planPlace(record) {
  if (record.source === 'active') return record.archived ? '状态文件+归档' : '状态文件';
  if (record.source === 'queued') return '状态文件（排队）';
  return '归档';
}

/**
 * 模块缓存与 package.json 不一致时的告警已并入 version.mjs 的 versionLines()：
 * 那里同时给出"权威版本"与重载出口，status/plans/详情卡共用一份，不再各写一遍。
 */

/** 活动计划 + 归档计划都在这里。 */
export function plansCard(root) {
  const records = listPlanRecords(root);
  const info = getVersionInfo();
  const lines = [...versionLines(info), `项目根：${root}`, loadLine(info)];
  /* 多计划：先给"当前执行 / 排队 / 最近记录"三段，再给完整清单。 */
  const state = loadState(root);
  const queued = (state.plans && state.plans.queued) || [];
  const recent = (state.plans && state.plans.recent) || [];
  if (state.plan && !records.some((r) => r.id === state.plan.id)) lines.push(`当前执行：${state.plan.id} [${planStatusLabel(state.plan)}] ${state.plan.goal || ''}`);
  if (queued.length) {
    lines.push(`排队中（${queued.length} 个，可激活/删除/编辑/调序）：`);
    for (const p of queued) lines.push(`  ${p.id}  [排队]  ${p.goal || ''}`);
  }
  if (recent.length) {
    /* 只截"显示"，不截"存储"：条数如实报，并提示还有多少没列出来。 */
    const shown = recent.slice(-10);
    lines.push(`最近记录（${recent.length} 条，含已删除；下面列最近 ${shown.length} 条）：`);
    for (const p of shown) lines.push(`  ${p.id}  [${p.status || 'deleted'}]  ${p.goal || ''}`);
    if (recent.length > shown.length) lines.push(`  …还有 ${recent.length - shown.length} 条更早的记录（面板「计划」页可加载查看）`);
  }
  if (!records.length) {
    lines.push('（没有计划：当前状态与 .pairforge/plans/ 都为空）');
    return lines.join('\n');
  }
  lines.push('计划列表（状态 ｜ 记录位置）：');
  for (const p of records) {
    const at = String(p.createdAt || '').replace('T', ' ').slice(0, 16);
    const marks = [planPlace(p)];
    lines.push(`  ${p.id}  [${planStatusLabel(p)}]  ${at}  ${marks.join('+')}  ${p.goal || ''}`);
  }
  const active = records.filter((p) => !isTerminalPlanStatus(p.status)).length;
  const archived = records.filter((p) => p.archived).length;
  lines.push(`共 ${records.length} 个（在办 ${active} 个，已收口 ${records.length - active} 个；归档目录 ${archived} 份）；详情：pf plans <id>`);
  const acceptable = records.filter((p) => p.status === 'awaiting-acceptance');
  if (acceptable.length) {
    lines.push(`等用户验收：${acceptable.map((p) => `pf accept ${p.id} --note "…"`).join(' / ')}`);
  }
  return lines.join('\n');
}

/** 单个计划的详情（活动或归档），给 audit / 跨会话排查当索引用。 */
export function planDetailCard(root, id) {
  const target = String(id || '').toLowerCase();
  const plan = listPlanRecords(root).find((p) => String(p.id || '').toLowerCase() === target);
  if (!plan) throw new Error(`找不到计划 ${id}（pf plans 看列表）`);
  const info = getVersionInfo();
  const lines = [...versionLines(info), loadLine(info), planCard(plan, { approvalHint: false })];
  const legacyDesc = (plan.tasks || []).filter((t) => isLegacyTruncatedDesc(t.desc));
  if (legacyDesc.length) lines.push(`⚠ 步骤说明可能是旧版本在 300 字处截断的：${legacyDesc.map((t) => t.id).join('、')}（用 rework 补全）`);
  lines.push(`状态：${planStatusLabel(plan)}（${plan.status}）${plan.approvedAt ? ` · 批准于 ${plan.approvedAt}` : ''}${plan.acceptedAt ? ` · 验收于 ${plan.acceptedAt}` : ''}`);
  if (plan.acceptNote) lines.push(`验收备注：${plan.acceptNote}`);
  if (plan.rejectNote) lines.push(`退回原因：${plan.rejectNote}`);
  if (plan.checkResults && plan.checkResults.length) {
    lines.push('验收检查结果：');
    lines.push(...checkLines(plan));
  }
  lines.push(`来源：${plan.source === 'active' ? '当前状态（state.json）' : plan.source === 'queued' ? '当前状态（排队，等当前计划收口后自动交棒）' : '归档（.pairforge/plans/）'}`);
  return lines.join('\n');
}
