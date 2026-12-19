/* PairForge 状态机与审计（状态目录在项目内；root 统一解析）。 */
import fs from 'node:fs';
import path from 'node:path';

export const STATE_VERSION = 3;

/** 已经收口、不再占用的计划状态（计划闸门与账本计数共用这一份口径）。 */
export const TERMINAL_PLAN_STATUS = ['accepted', 'rejected', 'discarded', 'abandoned'];
export function isTerminalPlanStatus(status) {
  return TERMINAL_PLAN_STATUS.includes(String(status || ''));
}

/**
 * 项目标记。
 * - 默认（无 --root）：只认 `.git` / `.pairforge` / `.pairforge.json`，避免把 DSH profile 的
 *   `package.json` 误当项目根。
 * - 显式 --root：额外接受 `package.json`，让“子目录上溯到项目根”与 plan/approve 保持一致。
 */
const DEFAULT_ROOT_MARKERS = ['.pairforge', '.pairforge.json', '.git'];
const EXPLICIT_ROOT_MARKERS = ['.pairforge', '.pairforge.json', 'package.json', '.git'];

/** DSH profile 目录：计划绝不能默认写到这里。 */
export function isDshProfilePath(dir) {
  const norm = path.resolve(dir).replace(/\\/g, '/');
  return /\/\.dsh\/profiles\/[^/]+(\/|$)/i.test(norm);
}

/**
 * 唯一的 root 解析入口（CLI 与 DSH 工具共用）。
 * - 无 --root：从当前目录向上找 `.git` / `.pairforge`；找不到或落在 DSH profile 内直接报错，
 *   不再回落到 profile 目录（否则会在项目外生成第二套计划库）。
 * - 显式 --root：按同一套规则上溯（含 package.json），保证 plan/approve/plans/status 不会各存各的根。
 */
export function resolveProjectRoot({ root, cwd = process.cwd() } = {}) {
  const requested = path.resolve(root || cwd);
  if (root && (!fs.existsSync(requested) || !fs.statSync(requested).isDirectory())) {
    throw new Error(`项目根不存在或不是目录：${requested}（--root 必须是已存在的目录）`);
  }
  const explicit = !!root;
  if (!explicit && isDshProfilePath(requested)) {
    throw new Error(
      `当前目录在 DSH profile 内：${requested}\n`
      + '  PairForge 不会把计划写到 profile（会产生项目外的孤儿计划）。\n'
      + `  我解析到的根是 ${requested}；请显式传 root：DSH 工具用 root 参数，CLI 用 --root <项目根>。`,
    );
  }
  const markers = explicit ? EXPLICIT_ROOT_MARKERS : DEFAULT_ROOT_MARKERS;
  let dir = requested;
  let marker = '';
  for (;;) {
    const hit = markers.find((m) => fs.existsSync(path.join(dir, m)));
    if (hit) { marker = hit; break; }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const resolved = marker ? dir : requested;
  if (!marker && !explicit) {
    throw new Error(
      `没有找到项目根：从 ${requested} 向上没有 .git/、.pairforge/ 或 .pairforge.json。\n`
      + `  我解析到的根是 ${requested}；请显式传 root：DSH 工具用 root 参数，CLI 用 --root <项目根>，或先在该项目执行 pf init。`,
    );
  }
  return {
    root: resolved,
    requested,
    source: explicit ? 'root' : 'cwd',
    marker: marker || null,
    climbed: resolved !== requested,
  };
}

/** 回执里统一的根说明：显式根/当前目录、是否上溯、依据哪个标记。 */
export function formatRootContext(ctx) {
  if (!ctx) return '';
  if (ctx.climbed) return `项目根：${ctx.root}（由 ${ctx.requested} 上溯，命中 ${ctx.marker}）`;
  if (ctx.source === 'root') return `项目根：${ctx.root}（--root）`;
  return `项目根：${ctx.root}（当前目录，命中 ${ctx.marker || '项目标记'}）`;
}

/** 状态目录：默认在项目根内，可用 PAIRFORGE_STATE_DIR 覆盖。 */
export function stateRoot(root) {
  if (process.env.PAIRFORGE_STATE_DIR) return path.resolve(process.env.PAIRFORGE_STATE_DIR);
  return path.join(root, '.pairforge');
}

export function statePath(root, ...parts) { return path.join(stateRoot(root), ...parts); }

export function emptyState() {
  return {
    version: STATE_VERSION,
    phase: 'Idle',
    root: '',
    goal: '',
    domain: 'general',
    mode: 'plan',
    plan: null,
    /* 多计划：active 正在执行，queued 排队可激活/删除，recent 已收口轻量记录。plan 始终是 active 的别名。 */
    plans: { active: null, queued: [], recent: [] },
    settings: {},
    decisions: [],
    directives: [],
    history: [],
    changes: [],
    reflections: [],
    budget: { steps: 5, writes: 10, retries: 2, usedSteps: 0, usedWrites: 0, usedRetries: 0 },
    halted: false,
    reason: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export function loadState(root) {
  const file = statePath(root, 'state.json');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    const empty = emptyState();
    /* 文件存在却读不出来 ≠ 没有计划：必须能区分，否则会被当成"计划丢了"。 */
    if (fs.existsSync(file)) { empty.corrupt = true; empty.corruptFile = file; empty.corruptReason = String(error && error.message ? error.message : error); }
    return empty;
  }
  const base = emptyState();
  const state = { ...base, ...raw };
  state.settings = { ...(raw.settings || {}) };
  state.budget = { ...base.budget, ...(raw.budget || {}) };
  state.decisions = Array.isArray(raw.decisions) ? raw.decisions : [];
  state.directives = Array.isArray(raw.directives) ? raw.directives : [];
  state.history = Array.isArray(raw.history) ? raw.history : [];
  state.changes = Array.isArray(raw.changes) ? raw.changes : [];
  state.reflections = Array.isArray(raw.reflections) ? raw.reflections : [];
  state.halted = raw.halted === true;
  /* 多计划兼容：旧数据只有 plan；新数据以 plans 为准，plan 始终等于 plans.active。 */
  const plans = raw.plans && typeof raw.plans === 'object' ? raw.plans : {};
  /* 旧文件里两份副本可能已经分叉：取"状态更靠后"的那份（accepted > awaiting-acceptance > approved），同级别取 plans.active。 */
  const rank = (p) => ({ 'awaiting-approval': 1, approved: 2, 'check-failed': 2, 'awaiting-acceptance': 3, accepted: 4, rejected: 4, abandoned: 4 }[p && p.status] || 0);
  const preferred = rank(raw.plan) > rank(plans.active) ? raw.plan : (plans.active || raw.plan || null);
  state.plans = {
    active: preferred,
    queued: Array.isArray(plans.queued) ? plans.queued : [],
    recent: Array.isArray(plans.recent) ? plans.recent : [],
  };
  state.plan = state.plans.active;
  /* 旧计划兼容：任务缺 id/title 时补上，避免"仓库证据（、）"这种空名。 */
  if (state.plan && Array.isArray(state.plan.tasks)) {
    state.plan.tasks.forEach((t, i) => {
      if (!t.id) t.id = `S${i + 1}`;
      if (!t.title) t.title = `${t.id}（未命名）`;
    });
  }
  return state;
}

function acquireStateLock(root) {
  fs.mkdirSync(stateRoot(root), { recursive: true });
  const lock = statePath(root, 'state.lock');
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.closeSync(fd);
      return () => { try { fs.rmSync(lock, { force: true }); } catch { /* 忽略 */ } };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      /* 崩溃留下的锁超过 5 秒视为失效；正常临界区只做一次短 JSON 写。 */
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > 5000) { fs.rmSync(lock, { force: true }); continue; }
      } catch { /* 刚好被释放，下一轮重试 */ }
      if (Date.now() - started > 2500) {
        const wrapped = new Error(`状态锁等待超时：${lock}（另一个写入者长时间不释放；确认没有卡死的插件进程后重试）`);
        wrapped.code = 'PF_STATE_LOCK_TIMEOUT';
        throw wrapped;
      }
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } catch { /* 退避失败就重试 */ }
    }
  }
}

export function saveState(root, state, opts = {}) {
  /* 所有写入者（CLI 进程 / DSH 面板 host）串行过同一把锁；锁内再读磁盘合并，
   * 从根上消除“读完旧状态、另一个进程 done 了、再写回”的竞态（N15）。 */
  const release = acquireStateLock(root);
  try {
    return writeStateLocked(root, state, opts);
  } finally {
    release();
  }
}

function writeStateLocked(root, state, opts = {}) {
  fs.mkdirSync(stateRoot(root), { recursive: true });
  state.version = STATE_VERSION;
  /* 不变量：只持久化一份计划副本（plans.active）；顶层 plan 只是内存别名，避免两副本各写各的分叉。 */
  state.plans = state.plans && typeof state.plans === 'object' ? state.plans : { active: null, queued: [], recent: [] };
  state.plans.active = state.plan || null;
  state.plans.queued = Array.isArray(state.plans.queued) ? state.plans.queued : [];
  state.plans.recent = Array.isArray(state.plans.recent) ? state.plans.recent : [];
  const file = statePath(root, 'state.json');

  /* N15：第二写入者可能拿着旧快照整份覆盖。写前比对同一计划的运行期进度，
   * 发现 done / changes / 预算用量 / 已答决策变少就把磁盘上的新进度合并进来，
   * 而不是丢弃；reopen 等合法回退显式传 allowRegression，不做合并。 */
  if (!opts.allowRegression) {
    let disk = null;
    try { disk = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 首次写 / 坏档不拦 */ }
    const diskPlan = disk && (disk.plan || (disk.plans && disk.plans.active));
    const nextId = state.plan && state.plan.id ? String(state.plan.id).toUpperCase() : '';
    const diskId = diskPlan && diskPlan.id ? String(diskPlan.id).toUpperCase() : '';
    if (disk && diskPlan && nextId && nextId === diskId) {
      const next = stateProgress(state, state.plan);
      const prev = stateProgress(disk, diskPlan);
      const regressions = [];
      if (next.done < prev.done) regressions.push(`已完成 ${prev.done}→${next.done}`);
      if (next.changes < prev.changes) regressions.push(`变更记录 ${prev.changes}→${next.changes}`);
      if (next.usedSteps < prev.usedSteps) regressions.push(`步数用量 ${prev.usedSteps}→${next.usedSteps}`);
      if (next.usedWrites < prev.usedWrites) regressions.push(`写入用量 ${prev.usedWrites}→${next.usedWrites}`);
      if (next.usedRetries < prev.usedRetries) regressions.push(`重试用量 ${prev.usedRetries}→${next.usedRetries}`);
      if (next.decisions < prev.decisions) regressions.push(`已答决策 ${prev.decisions}→${next.decisions}`);
      if (regressions.length) state = mergeProgress(disk, diskPlan, state);
    }
  }

  /* 写前留一份上一版：发生异常时至少能人工对照，而不是只剩被覆盖后的文件。 */
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  } catch { /* 备份失败不阻塞正常保存 */ }

  state.updatedAt = new Date().toISOString();
  /* 只持久化一份计划副本（plans.active）；顶层 plan 不再落盘，杜绝两副本分叉。 */
  const snapshot = { ...state, plans: { ...state.plans, active: state.plan || null } };
  delete snapshot.plan;
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(snapshot, null, 2), 'utf8');
  /* Windows 沙箱/杀软会偶发锁住目标文件，rename 直接抛 EPERM（实测把终检打成假红）。
   * 原子写保留，但加短重试：3 次、退避 15/40/80ms。 */
  let lastError = null;
  for (const wait of [0, 15, 40, 80]) {
    if (wait) {
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait); } catch { /* 退避失败就立刻重试 */ }
    }
    try { fs.renameSync(`${file}.tmp`, file); lastError = null; break; }
    catch (error) { lastError = error; if (!['EPERM', 'EACCES', 'EBUSY'].includes(error && error.code)) break; }
  }
  if (lastError) {
    /* 权限/占用失败必须带路径与建议：只抛裸 EPERM，用户不知道是哪坏了、该怎么办。 */
    const wrapped = new Error(`状态写不进去：${file}\n原因：${lastError.message}${['EPERM', 'EACCES'].includes(lastError.code) ? '（目录权限不足：请换有写权限的项目目录，或修该目录 ACL）' : ''}`);
    wrapped.code = lastError.code;
    wrapped.cause = lastError;
    throw wrapped;
  }
  return state;
}

/** saveState 的进度快照：只比这些运行期字段，避免第二写入者整份覆盖。 */
function stateProgress(state, plan) {
  const tasks = (plan && plan.tasks) || [];
  const decisions = (state && state.decisions) || [];
  const budget = (state && state.budget) || {};
  return {
    done: tasks.filter((t) => t.done || t.skipped).length,
    changes: ((state && state.changes) || []).length,
    usedSteps: Number(budget.usedSteps || 0),
    usedWrites: Number(budget.usedWrites || 0),
    usedRetries: Number(budget.usedRetries || 0),
    decisions: decisions.filter((d) => d && d.choice).length,
  };
}

const PLAN_STATUS_RANK = {
  'awaiting-approval': 1,
  approved: 2,
  'check-failed': 2,
  'awaiting-acceptance': 3,
  accepted: 4,
  rejected: 4,
  discarded: 4,
  abandoned: 4,
};

/**
 * N15：把磁盘上更新的运行期真相合并进这份旧快照。
 * 不丢旧快照自己的新内容（如面板刚加的 directive / userAction），也不让
 * done、变更记录、预算用量、已答决策和计划阶段被旧值覆盖。
 */
function mergeProgress(disk, diskPlan, incoming) {
  const next = incoming;
  if (!next.plan) next.plan = diskPlan;
  const diskTasks = new Map((diskPlan.tasks || []).map((t) => [String(t.id), t]));
  for (const task of next.plan.tasks || []) {
    const old = diskTasks.get(String(task.id));
    if (!old) continue;
    if ((old.done || old.skipped) && !(task.done || task.skipped)) {
      for (const key of ['done', 'skipped', 'doneNote', 'doneAt', 'doneBy', 'attempts', 'lastObservation']) {
        if (old[key] !== undefined) task[key] = old[key];
      }
    }
    if (old.superseded && !task.superseded) {
      for (const key of ['superseded', 'supersededReason', 'supersededAt', 'supersededBy']) {
        if (old[key] !== undefined) task[key] = old[key];
      }
    }
  }
  const seen = new Set();
  const changes = [];
  for (const change of [...((disk.changes) || []), ...((next.changes) || [])]) {
    const key = change && typeof change === 'object'
      ? [change.at, change.file, change.action, change.hash || ''].join('|')
      : String(change);
    if (seen.has(key)) continue;
    seen.add(key);
    changes.push(change);
  }
  next.changes = changes;
  next.budget = { ...(next.budget || {}) };
  for (const key of ['usedSteps', 'usedWrites', 'usedRetries']) {
    next.budget[key] = Math.max(Number(next.budget[key] || 0), Number((disk.budget && disk.budget[key]) || 0));
  }
  const decisionMap = new Map(((disk.decisions) || []).map((d) => [d && d.id, d]));
  for (const decision of next.decisions || []) {
    if (!decision || !decision.id) continue;
    const old = decisionMap.get(decision.id);
    if (!old || (decision.choice && !old.choice)) decisionMap.set(decision.id, decision);
  }
  next.decisions = [...decisionMap.values()];
  for (const key of ['approvedAt', 'reapprovedAt']) {
    if (!next.plan[key] && diskPlan[key]) next.plan[key] = diskPlan[key];
  }
  const diskRank = PLAN_STATUS_RANK[diskPlan.status] || 0;
  const nextRank = PLAN_STATUS_RANK[next.plan.status] || 0;
  if (diskRank > nextRank) next.plan.status = diskPlan.status;
  return next;
}

export function audit(root, entry) {
  try {
    fs.mkdirSync(stateRoot(root), { recursive: true });
    const rec = { at: new Date().toISOString(), ...entry };
    fs.appendFileSync(statePath(root, 'audit.jsonl'), `${JSON.stringify(rec)}\n`, 'utf8');
    return rec;
  } catch (error) {
    /* 审计写不进去不再完全静默：动作本身照常，但要在日志里说明是哪条审计丢了。 */
    if (typeof console !== 'undefined' && console.warn) console.warn(`[pairforge] 审计写入失败（动作继续）：${error && error.message}`);
    return null;
  }
}

export function listAudit(root) {
  try {
    return fs.readFileSync(statePath(root, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return { raw: l }; }
    });
  } catch { return []; }
}

/**
 * 审计行的统一显示格式（CLI 与 DSH 工具共用一份，避免两边长得不一样）。
 * 每行必须有主语：工具名 / 检查 id / 决策 id / 检查点 / 子任务 / 计划，
 * 回滚尤其要说清回到了哪个检查点、恢复与删除了多少、由谁触发。
 */
export function formatAuditLine(entry) {
  if (String(entry.action || '').startsWith('user.directive')) {
    const text = entry.text || entry.directive || '';
    return `${entry.at} ${entry.action}${text ? ` 「${text}」` : ''}`;
  }
  const subject = [entry.tool, entry.check, entry.decision, entry.checkpoint, entry.task, entry.plan]
    .find((v) => typeof v === 'string' && v) || '（无主语）';
  const bits = [];
  if (entry.plan && entry.plan !== subject) bits.push(`plan=${entry.plan}`);
  if (entry.task && entry.task !== subject) bits.push(entry.task);
  if (entry.choiceKey) bits.push(entry.choiceKey);
  if (entry.exitCode !== undefined && entry.exitCode !== null) bits.push(`exit=${entry.exitCode}`);
  if (entry.restored !== undefined || entry.removed !== undefined) {
    bits.push(`恢复 ${entry.restored ?? 0}/删除 ${entry.removed ?? 0}`);
  }
  if (entry.trigger) bits.push(`来自 ${entry.trigger}`);
  const line = [entry.at, entry.action, subject, bits.join(' ')].filter(Boolean).join(' ');
  return `${line}${entry.ok === false ? ' ✖' : ''}`;
}

/** 计划归档：替换/验收/拒绝时保留一份，别让历史静默消失。 */
export function archivePlan(root, plan) {
  if (!plan || !plan.id) return null;
  const dir = statePath(root, 'plans');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${plan.id}.json`);
  fs.writeFileSync(file, JSON.stringify(plan, null, 2), 'utf8');
  return file;
}

export function listArchivedPlans(root) {
  try {
    return fs.readdirSync(statePath(root, 'plans'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.replace(/\.json$/, ''))
      .sort();
  } catch { return []; }
}

export function readPlanFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

/**
 * 计划总览：活动计划（state.plan）+ 归档计划（.pairforge/plans/*.json）。
 * 同一 id 只出现一次，活动状态优先（验收/退回后两处都有）。
 */
export function listPlanRecords(root) {
  const records = new Map();
  const state = loadState(root);
  if (state.plan && state.plan.id) records.set(state.plan.id, { ...state.plan, source: 'active', archived: false });
  /* 排队计划也是"当前状态里的计划"：pf plans / pf plans <id> / 面板详情都必须查得到。
   * 之前漏了这一段，于是 pf plans 让你"详情：pf plans <id>"，按 id 查排队计划却报找不到
   * （rework 用同一个 id 又能命中）——0.1.4 测评第 1 条。 */
  for (const plan of (state.plans && state.plans.queued) || []) {
    if (!plan || !plan.id || records.has(plan.id)) continue;
    records.set(plan.id, { ...plan, source: 'queued', archived: false });
  }
  const archivedIds = new Set(listArchivedPlans(root));
  for (const id of archivedIds) {
    const file = statePath(root, 'plans', `${id}.json`);
    const plan = readPlanFile(file);
    if (!plan) continue;
    const key = plan.id || id;
    if (records.has(key)) {
      records.get(key).archived = true;
      continue;
    }
    records.set(key, { ...plan, id: key, source: 'archive', archived: true });
  }
  return [...records.values()].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

/** 相邻根目录里已有的计划（用于“找不到计划”时给出可执行提示，而不是让人反复试）。 */
export function nearbyPlanStates(root, levels = 3) {
  const out = [];
  let dir = path.resolve(root);
  for (let i = 0; i < levels; i++) {
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
    const state = readPlanFile(path.join(dir, '.pairforge', 'state.json'));
    const plan = state && ((state.plans && state.plans.active) || state.plan);
    if (plan && plan.id) out.push({ root: dir, plan });
  }
  return out;
}

/** 把“在哪个根找过、附近哪里有”写进错误，而不是只回一句“没有计划”。 */
export function planNotFoundMessage(root) {
  const stateFile = statePath(root, 'state.json');
  const found = readPlanFile(stateFile);
  let msg = `没有计划：我在 ${stateFile} 找过，那里${found ? '没有 plan 字段' : '没有状态文件或无法解析'}。`;
  const near = nearbyPlanStates(root);
  if (near.length) {
    msg += `\n附近有计划的根：${near.map((x) => `${x.root} → ${x.plan.id}（${x.plan.status}）`).join('；')}`;
    msg += `\n用 --root "${near[0].root}" 重试；--root 指到子目录时也会按最近的项目标记上溯。`;
  } else {
    msg += '\n先 pf plan "<目标>"；回执会打印解析出的项目根。';
    const archived = listArchivedPlans(root);
    if (archived.length) msg += `\n历史计划 ${archived.length} 个：pf plans 查看，pf plans <id> 看详情。`;
  }
  return msg;
}

/** 历史环形缓冲，避免 state.json 无限增长。 */
export function pushHistory(state, phase, note = '', keep = 300) {
  state.phase = phase;
  state.history.push({ at: new Date().toISOString(), phase, note });
  if (state.history.length > keep) state.history.splice(0, state.history.length - keep);
}
