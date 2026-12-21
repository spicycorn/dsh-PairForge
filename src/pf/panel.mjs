/*
 * 可视化面板的数据层（宿主侧）：
 * 把 .pairforge/state.json 组装成面板需要的结构化数据，并提供"用户约束"的读写与违反提醒。
 *
 * 设计原则：
 *  - 只读 state / 文件系统，不另造一份账；
 *  - 约束是门禁：写进 state.directives，AI 每次 status 都能看到；命中约束的步骤在执行前升审批卡；
 *  - 面板动作（审批/作废/验收）由 index.js 调用已有的 orchestrator 函数，审计照旧。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  audit, formatAuditLine, listArchivedPlans, listAudit, listPlanRecords, loadState, pushHistory, saveState, statePath,
} from './state.mjs';
import { gitBranchInfo } from './tools.mjs';
import { scanTaskReality } from './reality.mjs';
import { buildMap } from './map.mjs';
import { capabilitiesForFile, explainImpact, explainStale, loadExplain, planTouchedFiles } from './explain.mjs';
import { isLegacyTruncatedDesc } from './planner.mjs';
import { buildCapabilityTree, buildCardFiles, buildExplainGraphCached, buildFileIndex, buildMindTree, buildProjectTree, diffFileIndex } from './graph.mjs';

/* ---------- 用户约束 ---------- */

/** 从约束文本里取能跟步骤标题/路径对上号的词（中文滑窗 3 字，拉丁/路径 ≥3 字符）。 */
export function directiveTokens(text) {
  const src = String(text || '');
  const tokens = new Set();
  for (const m of src.matchAll(/[A-Za-z0-9_.\-/]{3,}/g)) tokens.add(m[0].toLowerCase());
  /* 中文没有空格：按 4 字滑窗取词（3 字会把"工作区内"误当成"工作区外"，4 字能区分）。 */
  for (const m of src.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const run = m[0];
    if (run.length <= 8) tokens.add(run);
    for (let i = 0; i + 4 <= run.length; i++) tokens.add(run.slice(i, i + 4));
  }
  return [...tokens];
}

/**
 * 约束的违反提醒：还没收口的步骤，只要标题/工具/声明文件命中约束里的词，就标"可能违反"；
 * 真正执行前由 run 用 directivesForTask 升审批卡（批准这一次/跳过/停止），不再只是标黄。
 */
export function directiveStatus(state, plan, directive) {
  const tokens = directiveTokens(directive.text);
  const rawText = String(directive.text || '');
  const eff = effectiveDirective(directive);
  if (!tokens.length || !plan || eff.kind === 'normalize' || eff.kind === 'policy'
    || rawText.length > 160 || (rawText.match(/；/g) || []).length >= 2) return { status: 'ok' };
  const openTasks = (plan.tasks || []).filter((t) => !t.done && !t.skipped && !t.superseded && !t.directiveApproved);
  for (const t of openTasks) {
    const why = directiveMatch(directive, t, plan);
    if (why) {
      const short = String(directive.text || '').slice(0, 36);
      return { status: 'maybe-violated', taskId: t.id, note: `${t.id}「${t.title}」可能涉及约束「${short}${String(directive.text || '').length > 36 ? '…' : ''}」（${why}）` };
    }
  }
  return { status: 'ok' };
}

/** 约束分类：不同说法用不同语义判定（不是只靠文字对词）。 */
function classifyDirective(text) {
  const value = String(text || '');
  /* 长段落/多分句通常是"整轮工作要求"，不是单步禁令：自动命中只会一步一卡。
   * 这类按 policy 处理——每轮注入提示、计划/验收里核对，但不在 run 前逐步骤升卡。 */
  if (value.length > 160 || (value.match(/；/g) || []).length >= 2) return { kind: 'policy', subject: '' };
  const only = value.match(/(?:只|仅)(?:改|修改|在|限|允许)?\s*([A-Za-z0-9_./\\-]{2,80})/);
  if (only) return { kind: 'path-limit', subject: only[1].replace(/\\/g, '/').toLowerCase() };
  const ban = value.match(/(?:不要|禁止|别|不得)(?:再)?(?:使用|用|调用|碰|开启|安装)?\s*([A-Za-z][\w.+-]{1,40})/);
  if (ban) return { kind: 'tool-ban', subject: ban[1].toLowerCase() };
  /* “版本号固定 1.0.0 / 统一对齐口径”这类是执行要求，不是禁令：
   * 命中步骤往往正是在执行它，不能一步一卡（0.1.5 测评 N2）。命中后只标注，不升卡。 */
  if (/(固定|统一|对齐|保持一致|一律|必须)/.test(value) && /(版本|版本号|口径|文案|格式|命名|措辞)/.test(value)) {
    return { kind: 'normalize', subject: '' };
  }
  return { kind: 'keyword', subject: '' };
}

/** 旧数据兼容：按当前规则重算 kind/subject，避免历史 keyword 长文/版本要求继续逐步骤命中。 */
function effectiveDirective(directive) {
  const cls = classifyDirective(directive.text);
  if (cls.kind === 'policy' || cls.kind === 'normalize') return cls;
  if (directive.kind === 'tool-ban' || directive.kind === 'path-limit') {
    return { kind: directive.kind, subject: directive.subject || cls.subject };
  }
  return cls;
}

/** 约束是否可能作用于这一步；返回命中说明（空串=不命中）。 */
function directiveMatch(directive, task, plan) {
  const approvals = (plan && plan.directivePlanApprovals) || {};
  if (approvals[directive.id]) return '';
  const eff = effectiveDirective(directive);
  if (eff.kind === 'normalize' || eff.kind === 'policy') return '';
  /* 兼容旧数据：0.1.6 以前加的长条约束存成 keyword，不能因为 kind 是旧值就继续逐步骤命中。 */
  const rawText = String(directive.text || '');
  if (rawText.length > 160 || (rawText.match(/；/g) || []).length >= 2) return '';
  const title = String((task && task.title) || '');
  const tool = String((task && task.tool) || '');
  const files = ((task && task.intendedFiles) || []).map((f) => String(f).replace(/\\/g, '/').toLowerCase());
  const haystack = [title, tool, ...files].join(' ').toLowerCase();
  if (eff.kind === 'tool-ban') {
    const subject = String(eff.subject || '');
    return subject.length > 1 && haystack.includes(subject) ? `使用了 ${subject}` : '';
  }
  if (eff.kind === 'path-limit') {
    const prefix = String(eff.subject || '');
    const bad = files.find((f) => !(f === prefix || f.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)));
    return bad ? `超出只允许修改的 ${prefix}` : '';
  }
  const scope = Array.isArray(directive.scope) ? directive.scope.map((s) => String(s).replace(/\\/g, '/').toLowerCase()) : [];
  if (scope.length) {
    const inScope = scope.some((s) => {
      if (!s) return false;
      if (s.endsWith('/')) return files.some((f) => f.startsWith(s));
      return files.some((f) => f === s || f.startsWith(`${s}/`)) || haystack.includes(s);
    });
    if (!inScope) return '';
  }
  const tokens = directiveTokens(directive.text)
    .filter((token) => token.length >= 4 || (/[A-Za-z0-9]/.test(token) && token.length >= 3));
  const hit = tokens.find((token) => haystack.includes(token.toLowerCase()));
  return hit ? `命中「${hit}」` : '';
}

/** 某一步命中了哪些约束（run 用它在执行前升起"是否批准这一次"的审批卡）。 */
export function directivesForTask(state, task) {
  return ((state && state.directives) || []).filter((directive) => directiveMatch(directive, task, state && state.plan));
}

/** 面板/状态卡共用的约束列表（带上违反提醒）。 */
export function directiveList(state, plan = state && state.plan) {
  return ((state && state.directives) || []).map((d) => ({
    ...d, ...directiveStatus(state, plan, d),
  }));
}

export function addDirective(root, text, opts = {}) {
  const value = String(text || '').trim();
  if (!value) throw new Error('约束内容不能为空：写一句你要 AI 遵守的方向，例如"不要用 Blender"');
  const state = loadState(root);
  const cls = classifyDirective(value);
  const scope = Array.isArray(opts.scope)
    ? opts.scope.map((s) => String(s).trim().replace(/\\/g, '/').toLowerCase()).filter(Boolean).slice(0, 20)
    : [];
  const directive = {
    id: `DIR-${Date.now().toString(36)}`,
    text: value.slice(0, 500),
    kind: cls.kind,
    subject: cls.subject,
    ...(scope.length ? { scope } : {}),
    at: new Date().toISOString(),
    by: 'user',
  };
  state.directives = [...(state.directives || []), directive];
  pushHistory(state, state.phase, `用户约束：${directive.text}`);
  saveState(root, state);
  audit(root, { action: 'user.directive', directive: directive.id, text: directive.text });
  return directive;
}

export function removeDirective(root, id) {
  const state = loadState(root);
  const before = state.directives || [];
  const next = before.filter((d) => d.id !== id);
  if (next.length === before.length) throw new Error(`没有这条约束：${id}`);
  state.directives = next;
  saveState(root, state);
  audit(root, { action: 'user.directive.remove', directive: id });
  return { id };
}

/* ---------- 面板数据 ---------- */

function stepStatus(task) {
  if (task.superseded) return 'superseded';
  if (task.skipped) return 'skipped';
  if (task.done) return 'done';
  return 'pending';
}

/** 面板需要的完整快照（只读，不改 state）。 */
/* 折叠集合（任意项目通用）：存在项目内的 .pairforge/panel-ui.json，不依赖仓库内容。 */
export function readFolded(root) {
  try {
    const file = statePath(root, 'panel-ui.json');
    if (!fs.existsSync(file)) return [];
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw && raw.folded) ? raw.folded.map(String) : [];
  } catch { return []; }
}

export function setFolded(root, folded) {
  try {
    const file = statePath(root, 'panel-ui.json');
    const list = (Array.isArray(folded) ? folded : []).map(String).filter(Boolean).slice(0, 200);
    fs.writeFileSync(file, JSON.stringify({ folded: list, at: new Date().toISOString() }, null, 2));
    return list;
  } catch { return []; }
}

/**
 * 思维导图快照：布局算好后，把**服务端存的折叠集合**原样带出去。
 * 客户端点折叠时必须在这份集合上加减：如果它反过来从"看得见的 collapsed 节点"倒推，
 * 已折叠父节点下面的子孙 id 就会被丢掉，展开父节点时子孙自己又弹回来（连点两次回不到原状）。
 */
export function mindView(root, explainData, plan) {
  const folded = readFolded(root);
  return { ...buildMindTree(root, explainData, plan, folded), folded };
}

/* 面板快照：1 秒内复用上一次结果；算炸了就返回上一份，绝不让界面退回"正在读取"。 */
let PANEL_SNAP = { root: '', at: 0, data: null };

export function panelData(root) {
  const now = Date.now();
  /* 快照键带上 state.json 与 graph.json 的 mtime：任一变化立刻失效，不把旧数据当新数据。 */
  let stamp = 0;
  for (const name of ['state.json', 'graph.json', 'panel-ui.json']) {
    try { stamp += fs.statSync(statePath(root, name)).mtimeMs; } catch { /* 没有就跳过 */ }
  }
  const key = `${root}|${stamp}`;
  if (PANEL_SNAP.key === key && PANEL_SNAP.data && now - PANEL_SNAP.at < 1000) return PANEL_SNAP.data;
  try {
    const data = computePanelData(root);
    PANEL_SNAP = { key, root, at: now, data };
    return data;
  } catch (error) {
    if (PANEL_SNAP.root === root && PANEL_SNAP.data) return PANEL_SNAP.data;
    throw error;
  }
}

function computePanelData(root) {
  const state = loadState(root);
  const plan = state.plan;
  const summarizePlan = (p) => {
    const ts = (p && p.tasks) || [];
    const done = ts.filter((t) => t.done || t.skipped || t.superseded).length;
    /* 目标不截断：列表行由客户端 shorten 控制显示宽度，详情要能看到全文（用户要求"完整做过什么"）。 */
    return { id: p.id, goal: String(p.goal || ''), status: p.status, steps: ts.length, done, createdAt: p.createdAt || '' };
  };
  /* 历史：内存记录为空时回落到磁盘归档，别让"计划页一片空白"（用户踩过：三条计划全没） */
  let recentList = ((state.plans && state.plans.recent) || []).slice();
  if (!recentList.length) {
    try {
      const dir = statePath(root, 'plans');
      if (fs.existsSync(dir)) {
        recentList = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => {
          try {
            const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
            const p = rec.plan || rec;
            const tasks = p.tasks || [];
            return {
              id: p.id,
              goal: String(p.goal || ''),
              status: p.status,
              steps: tasks.length,
              done: tasks.filter((task) => task.done || task.skipped || task.superseded).length,
              at: rec.archivedAt || p.acceptedAt || p.createdAt || '',
            };
          } catch { return null; }
        }).filter(Boolean).slice(-10).reverse();
      }
    } catch { /* 归档读不出来就当没有历史 */ }
  }
  /* 历史：一次性把全部（上限 200）交给前端，前端本地翻页——不再依赖"动作返回值"这种易断的链路。 */
  const planHistAll = collectPlanHistory(root);
  const plansData = {
    active: plan ? summarizePlan(plan) : null,
    queued: ((state.plans && state.plans.queued) || []).map(summarizePlan),
    recent: planHistAll.slice(0, 200),
    recentTotal: planHistAll.length,
  };
  const tasks = (plan && plan.tasks) || [];
  const steps = tasks.map((t) => ({
    id: t.id,
    title: t.title,
    status: stepStatus(t),
    risk: t.risk || 'low',
    tool: t.tool || null,
    manual: !!t.manual,
    files: t.intendedFiles || [],
    note: t.doneNote || t.supersedeReason || '',
  }));
  const closed = steps.filter((s) => s.status !== 'pending').length;
  const current = steps.find((s) => s.status === 'pending') || null;
  /* 0.1.5：计划没开始前不再拦工程文件，于是"批准前可能已经被改过"必须在面板说清楚。
   * 只对计划声明文件做 mtime 比对（计划创建之后有修改的列出来），不扫全仓、不改状态。 */
  let preApprovalChanges = [];
  if (plan && plan.status === 'awaiting-approval') {
    const createdMs = Date.parse(plan.createdAt || '');
    if (Number.isFinite(createdMs)) {
      const declared = [...new Set(tasks.flatMap((t) => t.intendedFiles || []))];
      preApprovalChanges = declared.filter((file) => {
        try {
          const st = fs.statSync(path.join(root, file));
          /* 目录前缀（app/src/engine/）只表示范围，不当作"被改的文件"。 */
          return !st.isDirectory() && st.mtimeMs > createdMs;
        } catch { return false; }
      }).slice(0, 50);
    }
  }
  /* 当前步正在改的文件：先看该步声明文件里"最近 mtime 变化"的那个（手动编辑也算），
   * 没有再退回 state.changes 最新一条写入；都没有则空（不编造）。 */
  const currentStepFiles = (current && (plan.tasks || []).find((t) => t.id === current.id) || {}).intendedFiles || [];
  let currentFile = '';
  let bestMtime = -1;
  for (const file of currentStepFiles) {
    try {
      const mtime = fs.statSync(path.join(root, file)).mtimeMs;
      if (mtime > bestMtime) { bestMtime = mtime; currentFile = String(file); }
    } catch { /* 文件还没建就跳过 */ }
  }
  if (!currentFile) {
    const lastChange = [...(state.changes || [])].reverse().find((item) => item && item.file);
    currentFile = lastChange ? String(lastChange.file) : '';
  }
  /* 步骤 ↔ 文件：标清"这步要改哪些文件""当前正在改哪个""改完了没"。 */
  /* 步骤 ↔ 文件（自动判定，支持多步并行）：
   * 某步声明文件在"计划批准之后"被改过且该步未完成 → 进行中；改完并 done → 完成。 */
  const approvedMs = plan && plan.approvedAt ? Date.parse(plan.approvedAt) : 0;
  for (const step of steps) {
    const task = (plan && (plan.tasks || []).find((t) => t.id === step.id)) || {};
    const files = task.intendedFiles || [];
    let latest = -1;
    let latestFile = '';
    for (const file of files) {
      try {
        const mtime = fs.statSync(path.join(root, file)).mtimeMs;
        if (mtime > latest) { latest = mtime; latestFile = String(file); }
      } catch { /* 文件还没建 */ }
    }
    const active = step.status !== 'done' && latest > 0 && latest > approvedMs;
    step.fileState = step.status === 'done' ? 'done' : (active ? 'editing' : 'pending');
    step.currentFile = active ? latestFile : '';
  }
  const checkResults = (plan && plan.checkResults) || [];
  const reality = plan ? scanTaskReality(root, tasks, state.changes, { plan }) : { divergences: [], evidence: [] };
  const pending = state.decisions.filter((d) => !d.choice);
  const resolvedAll = state.decisions.filter((d) => d.choice);
  /* 已处理决策：展示最近 20 条，但把总数如实给出（不能靠截断让历史"消失"）。 */
  const recent = resolvedAll.slice(-20).reverse();
  const auditLines = listAudit(root).slice(-40).reverse();
  const git = plan && plan.branch ? gitBranchInfo(root) : null;
  const changes = (state.changes || []).slice(-30).reverse();
  const allowedFiles = [...new Set(tasks.flatMap((t) => t.intendedFiles || []))];
  const directives = directiveList(state, plan);

  /* ---------- 项目图谱 × 本次计划（影响按文件归属直接算，用户定的口径） ---------- */
  const explainData = loadExplain(root);
  const explainFiles = plan ? planTouchedFiles(plan, state) : [];
  const explainImpactData = explainImpact(explainData, explainFiles);
  const touchedCapIds = new Set(explainImpactData.touched.map((item) => item.id));
  const neighbourCapIds = new Set(explainImpactData.neighbours.map((item) => item.id));
  const capImpactOf = (id) => (touchedCapIds.has(id) ? 'touched' : neighbourCapIds.has(id) ? 'neighbour' : 'untouched');
  const mapData = plan ? buildMap(plan, state) : null;
  if (mapData) {
    /* 地图节点带上"属于哪些功能"，面板才能把计划改动映射成功能影响。 */
    for (const node of mapData.nodes) {
      const caps = capabilitiesForFile(explainData, node.file).map((cap) => cap.id);
      node.caps = caps;
      node.affectsPlan = caps.some((id) => touchedCapIds.has(id));
    }
    mapData.explain = explainImpactData;
  }
  const explainByGroup = new Map();
  for (const cap of explainData.capabilities || []) {
    const bucket = explainByGroup.get(cap.group) || [];
    bucket.push({ ...cap, impact: capImpactOf(cap.id) });
    explainByGroup.set(cap.group, bucket);
  }
  const explainGroups = [...explainByGroup.entries()]
    .map(([group, items]) => ({
      group,
      items: items.sort((a, b) => (a.impact === b.impact
        ? a.name.localeCompare(b.name)
        : (a.impact === 'touched' ? -1 : 1))),
    }))
    .sort((a, b) => (a.group === '未分组' ? 1 : b.group === '未分组' ? -1 : a.group.localeCompare(b.group)));
  const explainPayload = {
    exists: explainData.exists,
    corrupt: !!explainData.corrupt,
    corruptReason: explainData.corruptReason || '',
    updatedAt: explainData.updatedAt || '',
    groups: explainGroups,
    impact: plan ? explainImpactData : null,
    /* 思维导图（tidy 子树 + 水平三次贝塞尔）：折叠由服务端重算，客户端只渲染不重排 */
    /* 思维导图（tidy 子树 + 水平三次贝塞尔）：折叠由服务端重算，客户端只渲染不重排 */
    mind: mindView(root, explainData, plan),
    /* 功能树（按 parent 嵌套），右侧栏用它折叠渲染；与左侧文件树靠 files 归属联动。 */
    capsTree: buildCapabilityTree(explainData.capabilities || []),
    /* 文件变更检测：上次扫描后有没有新增/删除/修改，用来催 AI 更新标注 */
    drift: diffFileIndex(explainData.fileIndex, buildFileIndex(root)),
    due: explainStale(explainData),
    graph: buildExplainGraphCached(root, explainData),
    log: (explainData.log || []).slice(-8).reverse(),
  };
  explainPayload.cards = buildCardFiles(root, explainData, plan, explainPayload.graph && explainPayload.graph.catalog);

  return {
    at: new Date().toISOString(),
    version: state.version || null,
    corrupt: !!state.corrupt,
    corruptReason: state.corrupt ? (state.corruptReason || '') : '',
    root,
    phase: state.phase,
    reason: state.reason || '',
    halted: !!state.halted,
    stopped: !!state.stopped,
    haltedReason: state.haltedReason || '',
    goal: state.goal || '',
    plan: plan ? {
      id: plan.id,
      status: plan.status,
      mode: plan.mode,
      domain: plan.domain,
      risk: plan.goalRisk || plan.risk || 'low',
      goal: plan.goal,
      approvedAt: plan.approvedAt || null,
      approveNote: plan.approveNote || '',
      reapproveNote: plan.reapproveNote || '',
      /* 计划表与四项自检原样端给面板：批准的人要能在卡上看到"计划表是否齐全"，而不是只看步骤标题。 */
      detailTable: Array.isArray(plan.detailTable) ? plan.detailTable : null,
      selfCheck: plan.selfCheck && typeof plan.selfCheck === 'object' ? plan.selfCheck : null,
      branch: plan.branch || null,
      budget: plan.budget || null,
      /* 验收/批准要让人看到"验收的是什么"，而不只是计划 id。 */
      risks: plan.risks || [],
      checksOverridden: !!plan.checksOverridden,
      checksPassed: plan.checksPassed === undefined ? null : plan.checksPassed,
      acceptNote: plan.acceptNote || '',
      completedAt: plan.completedAt || null,
      /* 计划被改过（目标/步骤文字）：待批准时面板要提示"需重新确认"，不能让人以为没改过。 */
      needsReconfirm: plan.needsReconfirm === true,
      revisedAt: plan.revisedAt || null,
      revisedBy: plan.revisedBy || '',
      /* 计划创建后、批准前被改过的计划文件（0.1.5：待批准不再拦工程文件，用这个提示人看 diff）。 */
      preApprovalChanges,
      changesPreview: plan.changesPreview || [],
    } : null,
    steps,
    current,
    /* 进度页只保留地图：节点/边/坐标都在服务端算好，面板只渲染。 */
    map: mapData,
    explain: explainPayload,
    progress: {
      done: closed,
      total: steps.length,
      percent: steps.length ? Math.round((closed / steps.length) * 100) : 0,
      evidenceMet: reality.evidenceMet,
      evidenceEligible: reality.evidenceEligible,
      filesChanged: allowedFiles.length,
    },
    decisions: {
      pending: pending.map((d) => ({
        id: d.id, kind: d.kind, message: d.message, at: d.at,
        refreshed: d.refreshCount || 0,
        progress: d.progress || [],
        /* 必须处理才能继续的卡 vs 可以先继续的卡（scope 只拦相关文件）。 */
        blocking: d.kind !== 'scope',
        options: (d.options || []).map((o, i) => ({
          key: o.key, label: o.label, letter: String.fromCharCode(65 + i),
        })),
      })),
      /* 已处理历史：与计划历史同口径，全部交给前端本地翻页。 */
      recent: collectDecisionHistory(root).slice(0, 200),
      recentTotal: collectDecisionHistory(root).length,
    },
    checks: {
      total: (plan && plan.checks || []).length,
      passed: checkResults.filter((r) => r.passed).length,
      results: checkResults.map((r) => ({
        id: r.id, title: r.title, passed: !!r.passed, observed: r.observed,
        durationMs: r.durationMs, dependsOn: (plan.checks || []).find((c) => c.id === r.id)?.dependsOn || null,
      })),
    },
    reality: {
      divergences: reality.divergences.map((d) => ({ taskId: d.taskId || '', note: d.note })),
      evidence: (reality.evidence || []).map((e) => ({ taskId: e.taskId || '', note: e.note })),
      historical: (reality.historical || []).map((e) => ({ taskId: e.taskId || '', note: e.note })),
    },
    boundaries: {
      /* 边界硬门已删除（0.1.5）；这里只留计划信息供批准卡显示"预计改哪些文件/验收判据"。 */
      allowedFiles,
      promises: (plan && plan.checks || []).map((c) => ({ id: c.id, title: c.title })),
    },
    changes: changes.map((c) => ({ file: c.file, action: c.action, taskId: c.taskId || '', at: c.at || '' })),
    directives,
    plans: plansData,
    activity: auditLines.map((e) => ({ at: e.at, line: formatAuditLine(e) })),
    git: git ? { branch: git.branch, dirtyCount: git.dirtyCount } : null,
    statePath: statePath(root, 'state.json'),
  };
}

/** 最近被工具用过的根（面板默认显示它，支持多项目切换）。 */
export function rememberRoot(registry, root) {
  if (!root) return registry;
  const next = registry.filter((r) => r.root !== root);
  next.unshift({ root, at: new Date().toISOString() });
  return next.slice(0, 12);
}

/** 面板启动时确认根里确实有 PairForge 状态；没有就返回 null（不猜）。 */
export function hasState(root) {
  try { return fs.existsSync(statePath(root, 'state.json')); } catch { return false; }
}

/* ---------- 历史分页与详情（计划 / 决策同口径）：存储不截断，展示逐页取 ---------- */

const leanPlan = (p) => ({ id: p.id, goal: p.goal, status: p.status, steps: p.steps, done: p.done, at: p.at || '', note: p.note || p.doneNote || '' });

const byAtDesc = (a, b) => String(b.at || '').localeCompare(String(a.at || '')) || String(b.id || '').localeCompare(String(a.id || ''));

/* 历史权威源 = 归档目录（.pairforge/plans/*.json）+ 状态里的 recent，按 id 去重。
 * 只读 state.recent 会漏掉"归档过但状态被重建"的历史（实测 25 条归档 vs 0 条 state）。 */
function collectPlanHistory(root) {
  const state = loadState(root);
  /* 正在执行/排队的计划不算"历史"：历史只放已结束的。 */
  const live = new Set([state.plan, ...((state.plans || {}).queued || [])].filter(Boolean).map((p) => String(p.id)));
  const merged = new Map();
  /* listPlanRecords 给的是 {plan,status,source,archivedAt}；归档计划详情在这里。 */
  let records = [];
  try { records = listPlanRecords(root) || []; } catch { records = []; }
  for (const raw of records) {
    /* listPlanRecords 返回的就是扁平计划对象（id/goal/tasks/status…），个别来源才包一层 plan。 */
    const plan = raw && raw.plan ? raw.plan : raw;
    if (!plan || !plan.id) continue;
    if (live.has(String(plan.id))) continue;
    const tasks = plan.tasks || [];
    merged.set(String(plan.id), {
      id: plan.id, goal: plan.goal || '', status: plan.status || (raw && raw.status) || '',
      steps: tasks.length,
      done: tasks.filter((t) => t.done || t.skipped || t.superseded).length,
      at: plan.acceptedAt || plan.rejectedAt || plan.approvedAt || plan.createdAt || (raw && raw.archivedAt) || '',
    });
  }
  for (const plan of (state.plans && state.plans.recent) || []) {
    if (!plan || !plan.id || merged.has(String(plan.id)) || live.has(String(plan.id))) continue;
    merged.set(String(plan.id), leanPlan(plan));
  }
  return [...merged.values()].sort(byAtDesc);
}

/* 决策历史 = state.decisions 中已处理的 + audit.jsonl 里的 decision 记录（审计 append-only，最可靠）。 */
function collectDecisionHistory(root) {
  const state = loadState(root);
  const merged = new Map();
  /* 计划目标：决策条目本身只记 kind/choiceKey，补上"是哪个计划、为什么"才看得懂。 */
  const planGoals = new Map();
  try {
    for (const rec of collectPlanHistory(root)) planGoals.set(String(rec.id), String(rec.goal || ''));
  } catch { /* 计划历史读不出来就只用 id */ }
  const KIND_LABEL = { scope: '范围决策', plan: '计划决策', check: '检查决策', budget: '预算决策', failure: '失败决策', ask: '提问', question: '提问' };
  const CHOICE_LABEL = { 'approve-once': '只批这一次', 'approve-plan': '批准整条计划', 'reject': '退回', 'skip': '跳过' };
  const cleanNote = (value) => {
    const text = String(value || '');
    /* 旧记录里混着 GBK 乱码：宁可留空，也不把乱码摆给用户看。 */
    return /[\uFFFD]/.test(text) ? '' : text;
  };
  const put = (key, item) => { if (!merged.has(key)) merged.set(key, item); };
  /* state 里的已答决策先收着：审计才是带「计划 + 时间」的权威源，稍后按 id 去重合并。 */
  const stateAnswered = (state.decisions || []).filter((d) => d.choice);
  try {
    /* 人工动作也要算「已处理」：批准/验收/退回/完成步骤这些是用户真做的事，
     * 只统计决策卡会让"已处理"永远停在 1（用户实测报过）。 */
    const ACTION_TEXT = {
      'plan.approve': '批准计划', 'plan.accept': '验收计划', 'plan.reject': '退回计划',
      'plan.reopen': '标回未完成', 'plan.rework': '改步骤内容', 'task.rework': '改步骤内容',
      'task.reopen': '标回未完成', 'task.done': '完成步骤', 'task.supersede': '作废步骤',
      'plan.activate': '激活排队计划', 'plan.archive': '归档计划',
      'plan.create': '新建计划', 'plan.complete': '完成计划', 'plan.scope.extend': '批准范围扩展',
    };
    for (const entry of listAudit(root)) {
      const act = String(entry.action || '');
      /* 兜底：任何 plan./task. 开头的审计动作都进历史（没写人话就显示原动作名）。
       * 白名单式的名单一定会漏（task.rework / plan.scope.extend 就是这么漏掉的），机制上兜住才可靠。 */
      const humanText = ACTION_TEXT[act] || (/^(plan|task)\./.test(act) ? act : '');
      if (act !== 'decision' && !humanText) continue;
      if (humanText) {
        const planId = String(entry.plan || '');
        const taskId = String(entry.task || '');
        put(`h:${act}:${planId}:${taskId}:${entry.at || ''}`, {
          id: planId || taskId || act, kind: 'action', plan: planId,
          message: `${humanText}${planId ? ` · ${planId}` : ''}${taskId ? ` · ${taskId}` : ''}`,
          choice: '', note: cleanNote(entry.note || entry.reason || ''), at: entry.at || '',
        });
        continue;
      }
      const id = String(entry.decision || entry.id || '');
      if (!id) continue;
      /* 去重键必须带「计划 + 时间」：同一张卡（D-1）会在不同计划里重复出现，
       * 只按 id 去重会把后面的历史全部当成重复丢掉——真机「已处理」只剩 3 项就是这么来的。 */
      const planId = String(entry.plan || '');
      const goal = planGoals.get(planId) || '';
      const kindLabel = KIND_LABEL[entry.kind] || entry.kind || '决策';
      const choiceRaw = String(entry.choice || entry.choiceKey || '');
      put(`a:${id}:${planId}:${entry.at || ''}`, {
        id, kind: entry.kind || '', plan: planId,
        message: `${kindLabel}${planId ? ` · ${planId}` : ''}${goal ? `（${goal.slice(0, 40)}）` : ''}`,
        choice: CHOICE_LABEL[choiceRaw] || choiceRaw,
        note: cleanNote(entry.note), at: entry.at || '',
      });
    }
  } catch { /* 审计读不出来就只用状态里的 */ }
  /* 审计里没有的（例如还在内存里、尚未落审计的回答）才用 state 补：
   * 同一条决策在两处各有一份时只留一条，但**同号卡出现在不同计划里要各自保留**。 */
  for (const item of stateAnswered) {
    const id = String(item.id || '');
    const plan = String(item.plan || '');
    const dup = [...merged.values()].some((v) => String(v.id) === id && (!plan || !v.plan || v.plan === plan));
    if (dup) continue;
    put(`s:${id}:${plan}:${item.decidedAt || item.at || ''}`, {
      id, kind: item.kind, plan, message: String(item.message || '').slice(0, 160),
      choice: item.choice, note: cleanNote(item.note), at: item.decidedAt || item.at || '',
    });
  }
  return [...merged.values()].sort(byAtDesc);
}

export function planHistory(root, offset = 0, limit = 10) {
  const list = collectPlanHistory(root);
  const total = list.length;
  const start = Math.max(0, offset);
  return { kind: 'plans', total, offset, limit, hasMore: start + limit < total, items: list.slice(start, start + limit) };
}

export function decisionHistory(root, offset = 0, limit = 10) {
  const list = collectDecisionHistory(root);
  const total = list.length;
  const start = Math.max(0, offset);
  return { kind: 'decisions', total, offset, limit, hasMore: start + limit < total, items: list.slice(start, start + limit) };
}

export function planDetailById(root, planId) {
  const state = loadState(root);
  const id = String(planId || '').toUpperCase();
  const same = (p) => p && String(p.id).toUpperCase() === id;
  const plan = [state.plan, ...(((state.plans || {}).queued) || []), ...(((state.plans || {}).recent) || [])].find(same) || null;
  if (!plan) {
    /* 归档计划不在 state 里：历史行点开也要能给出「完整做过什么」，所以回落到 .pairforge/plans/*.json。 */
    try {
      const dir = statePath(root, 'plans');
      if (fs.existsSync(dir)) {
        for (const name of fs.readdirSync(dir).filter((item) => item.endsWith('.json'))) {
          try {
            const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
            const p = rec.plan || rec;
            if (!same(p)) continue;
            const tasks = p.tasks || [];
            return {
              id: p.id, goal: String(p.goal || ''), status: p.status || (rec.plan && rec.plan.status) || '',
              steps: tasks.map((t) => ({ id: t.id, title: t.title, desc: t.desc || '', descTruncated: isLegacyTruncatedDesc(t.desc), done: !!(t.done || t.skipped || t.superseded), note: t.doneNote || '' })),
              files: [...new Set(tasks.flatMap((t) => t.intendedFiles || []))],
              createdAt: p.createdAt || '', approvedAt: p.approvedAt || '', note: rec.reason || p.note || '',
            };
          } catch { /* 坏档跳过 */ }
        }
      }
    } catch { /* 归档读不出来就当没有 */ }
    return null;
  }
  return {
    id: plan.id, goal: plan.goal || '', status: plan.status || '',
    steps: (plan.tasks || []).map((t) => ({ id: t.id, title: t.title, desc: t.desc || '', descTruncated: isLegacyTruncatedDesc(t.desc), done: !!t.done, note: t.doneNote || '' })),
    files: [...new Set((plan.tasks || []).flatMap((t) => t.intendedFiles || []))],
    createdAt: plan.createdAt || '', approvedAt: plan.approvedAt || '', note: plan.note || '',
  };
}
