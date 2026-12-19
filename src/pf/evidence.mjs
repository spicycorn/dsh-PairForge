/* 证据导出：把状态目录里的过程证据落成仓库内的普通文件（`.pairforge/` 通常被 gitignore）。 */
import fs from 'node:fs';
import path from 'node:path';
import { audit, formatAuditLine, listAudit, listPlanRecords, statePath } from './state.mjs';
import { assertInside, listCheckpointRecords } from './safety.mjs';
import { getVersionInfo } from './version.mjs';

/** 默认落在仓库内的 evidence/pairforge（与门禁自己的 evidence/gates 并列，便于一起进版本库）。 */
export const DEFAULT_EVIDENCE_DIR = 'evidence/pairforge';

/**
 * 导出证据快照：审计（原始 + 可读）、检查点、计划记录，外加一份自描述的 README。
 * 只读状态目录、只写目标目录；目标必须在项目根内（assertInside），越界直接报错。
 */
export function exportEvidence(root, opts = {}) {
  const rel = String(opts.out || DEFAULT_EVIDENCE_DIR).replace(/\\/g, '/').replace(/\/+$/, '');
  const abs = assertInside(root, rel);
  fs.mkdirSync(abs, { recursive: true });

  const exportedAt = new Date().toISOString();
  const auditEntries = listAudit(root);
  const checkpoints = listCheckpointRecords(root);
  const plans = listPlanRecords(root).map((p) => ({
    id: p.id,
    status: p.status,
    mode: p.mode,
    goal: p.goal,
    createdAt: p.createdAt || null,
    source: p.source,
    archived: !!p.archived,
    tasks: (p.tasks || []).map((t) => ({
      id: t.id, title: t.title, done: !!t.done, skipped: !!t.skipped, risk: t.risk,
    })),
    checks: (p.checks || []).map((c) => ({ id: c.id, type: c.type || 'command', title: c.title })),
    checksPassed: p.checksPassed === undefined ? null : p.checksPassed,
    preflightPassed: p.preflight ? p.preflight.passed : null,
    acceptedAt: p.acceptedAt || null,
    acceptNote: p.acceptNote || null,
    rejectedAt: p.rejectedAt || null,
    rejectNote: p.rejectNote || null,
  }));

  const files = [];
  const write = (name, content) => {
    fs.writeFileSync(path.join(abs, name), content, 'utf8');
    files.push(`${rel}/${name}`);
  };

  write('audit.jsonl', auditEntries.map((e) => JSON.stringify(e)).join('\n') + (auditEntries.length ? '\n' : ''));
  write('audit.txt', auditEntries.map(formatAuditLine).join('\n') + (auditEntries.length ? '\n' : ''));
  write('checkpoints.json', `${JSON.stringify({ exportedAt, total: checkpoints.length, checkpoints }, null, 2)}\n`);
  write('plans.json', `${JSON.stringify({ exportedAt, total: plans.length, plans }, null, 2)}\n`);

  const info = getVersionInfo();
  write('README.md', [
    '# PairForge 过程证据（导出快照）',
    '',
    `- 导出时间：${exportedAt}`,
    `- PairForge 版本：${info.version}（加载目录 ${info.root}）`,
    `- 项目根：${root}`,
    `- 状态目录：${statePath(root)}（默认被 .gitignore，所以才有这份导出）`,
    '',
    '| 文件 | 内容 |',
    '|---|---|',
    `| audit.jsonl | 审计原始记录 ${auditEntries.length} 条（JSON Lines） |`,
    `| audit.txt | 同一批审计的可读行 ${auditEntries.length} 条 |`,
    `| checkpoints.json | 检查点 ${checkpoints.length} 个（含计划 / 子任务 / 本任务新建的文件） |`,
    `| plans.json | 计划记录 ${plans.length} 个（状态、子任务、验收检查与结论） |`,
    '',
    '这是一份快照：要更新就再导出一次（CLI `pf audit --export` / `pf checkpoints --export`，DSH `audit` / `checkpoints` 带 `export`）。',
    '',
  ].join('\n'));

  audit(root, {
    action: 'evidence.export', dir: rel,
    audit: auditEntries.length, checkpoints: checkpoints.length, plans: plans.length,
  });

  return {
    dir: rel,
    files,
    counts: { audit: auditEntries.length, checkpoints: checkpoints.length, plans: plans.length },
  };
}
