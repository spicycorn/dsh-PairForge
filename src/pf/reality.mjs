/*
 * 现实对表：读仓库，给每一步估"真实进度/分叉"。
 *
 * 为什么要这个模块：插件的账本（tasks[].done + state.changes）只能记"插件自己干的活"。
 * 大量真实工作发生在插件外（AI 按对话推进、人手动建文件），旧进度只会报"0/9 步、0 文件"，
 * 而仓库里明明已经建好了——账本和现实各过各的，这就是"AI 和人断了联"的代码根源。
 *
 * 原则：纯读盘、不改状态、不跑命令；只回答"声明的产物在不在盘上"，不猜测语义。
 */
import fs from 'node:fs';
import path from 'node:path';

const exists = (root, rel) => {
  try { return fs.existsSync(path.resolve(root, rel)); }
  catch { return false; }
};
const mtimeOf = (root, rel) => {
  try { return fs.statSync(path.resolve(root, rel)).mtimeMs; }
  catch { return -1; }
};

/**
 * 扫描每一步的"现实"状态：
 * - superseded：已作废，不参与进度/证据统计；
 * - done/skipped：内部已收口；声明文件全部不在盘上 → 分叉（记着完成、产物却没了）；
 * - 未完成：声明文件全部在盘上，且（传入计划时）至少一个 mtime 晚于计划批准时间
 *   → 证据达标（可能在插件外干完了，可 pf sync 对账）；
 * - 未完成但文件在计划批准前就在盘上 → historical：只是历史脏文件，不是本次完成证据，
 *   不得建议 sync；待批准计划同样按 historical 处理。
 * - 人工/无文件步骤：盘上无从对起，标 unknown——不假装知道。
 */
export function scanTaskReality(root, tasks = [], changes = [], opts = {}) {
  const plan = opts.plan && typeof opts.plan === 'object' ? opts.plan : null;
  /* 没有传计划时保留旧的纯函数口径（测试/外部调用）；生产调用都传 plan。 */
  const checkWindow = !!plan;
  const approvedAt = String(opts.approvedAt || (plan && (plan.reapprovedAt || plan.approvedAt)) || '');
  const sinceMs = approvedAt ? Date.parse(approvedAt) : 0;
  const perTask = [];
  const divergences = [];
  const evidence = [];
  const historical = [];
  let evidenceMet = 0;
  let evidenceEligible = 0;

  for (const t of tasks) {
    const files = t.intendedFiles || [];
    const superseded = !!t.superseded;
    const closed = !!(t.done || t.skipped);
    const fileStates = files.map((f) => ({ file: f, exists: exists(root, f), mtimeMs: mtimeOf(root, f) }));
    const allExist = files.length > 0 && fileStates.every((f) => f.exists);
    const noneExist = files.length > 0 && !fileStates.some((f) => f.exists);
    const afterApproval = checkWindow && sinceMs > 0 && allExist
      && fileStates.some((f) => Number(f.mtimeMs) > sinceMs);
    let state = 'unknown';
    if (superseded) state = 'superseded';
    else if (closed) state = noneExist ? 'missing' : 'done';
    else if (allExist && (!checkWindow || afterApproval)) state = 'evidence';
    else if (allExist) state = 'historical';
    else if (files.length && fileStates.some((f) => f.exists)) state = 'partial';
    perTask.push({ id: t.id, state, files: fileStates });

    if (superseded) continue;
    if (closed && noneExist) {
      divergences.push({
        taskId: t.id,
        note: `${t.id} 记着完成，但声明的文件已不在盘上（${files.join('、')}）——被外部删除/回滚？`,
      });
    }
    if (!closed && files.length) {
      if (!checkWindow || sinceMs > 0) evidenceEligible++;
      if (allExist && (!checkWindow || afterApproval)) {
        evidenceMet++;
        evidence.push({
          taskId: t.id,
          note: `${t.id} ${t.title}：声明文件已在盘上${afterApproval ? '且晚于计划批准时间' : ''}（${files.join('、')}）——可能在插件外完成，可用 pf sync 对账`,
        });
      } else if (allExist && checkWindow) {
        historical.push({
          taskId: t.id,
          note: `${t.id} ${t.title}：声明文件在计划开始前已存在（${files.join('、')}）——属历史改动，不是本次完成证据；sync 前请先确认`,
        });
      }
    }
  }

  /* 本计划改过、如今盘上没有了的文件：最典型的"旧计划地雷"（步骤引用的产物被删）。 */
  const touched = [...new Set((changes || [])
    .filter((c) => c && c.file && c.action !== 'branch')
    .map((c) => c.file))];
  for (const f of touched) {
    if (!exists(root, f)) {
      divergences.push({ taskId: '', note: `${f} 被本计划改过，但现在不在盘上了（被外部删除/清理？）` });
    }
  }

  return { perTask, divergences, evidence, historical, evidenceMet, evidenceEligible };
}

/** statusCard 的"计划与现实"段：分叉用 ✖ 点名，证据用 · 提示，历史脏文件用 ℹ，没有就直说没有。 */
export function realityLines(root, plan, state) {
  const tasks = (plan && plan.tasks) || [];
  if (!root || !tasks.length) return [];
  const scan = scanTaskReality(root, tasks, (state && state.changes) || [], { plan });
  const lines = [];
  for (const dv of scan.divergences) lines.push(`✖ 分叉：${dv.note}`);
  for (const ev of scan.evidence) lines.push(`· 证据：${ev.note}`);
  for (const old of scan.historical) lines.push(`ℹ 历史：${old.note}`);
  if (!lines.length) {
    lines.push('未发现分叉（现测）：已收口的步骤产物都在盘上，未收口步骤也没有提前出现的产物');
  }
  return lines;
}

/* ---------- 从 git 未提交变更里挑候选（只给候选，不自动入账） ---------- */

/** 标题里能跟路径对上号的词：拉丁/数字/路径片段 ≥3 字符，中文连续片段 ≥2 字符。 */
function titleTokens(title) {
  const text = String(title || '');
  const tokens = new Set();
  for (const m of text.matchAll(/[A-Za-z0-9_.\-/]{3,}/g)) tokens.add(m[0].toLowerCase());
  for (const m of text.matchAll(/[\u4e00-\u9fa5]{2,4}/g)) tokens.add(m[0]);
  return [...tokens];
}

/**
 * 从"未提交变更"里挑可能与某步相关的文件。
 * 刻意只做候选：猜错就会把没做的记成做了，所以必须由人一键确认（见 sync 的决策卡）。
 * 一个文件只归属第一个命中的步骤，避免同一文件被记到两处。
 */
export function matchGitCandidates(tasks, changed) {
  const files = (changed || []).map((c) => (typeof c === 'string' ? c : c && c.file)).filter(Boolean);
  const claimed = new Set();
  const candidates = [];
  for (const t of tasks) {
    if (t.done || t.skipped || t.superseded) continue;
    const tokens = titleTokens(t.title);
    if (!tokens.length) continue;
    const hits = files.filter((f) => {
      if (claimed.has(f)) return false;
      const lower = String(f).toLowerCase();
      return tokens.some((tok) => lower.includes(String(tok).toLowerCase()));
    });
    if (!hits.length) continue;
    for (const f of hits) claimed.add(f);
    candidates.push({ taskId: t.id, title: t.title, files: hits });
  }
  return candidates;
}
