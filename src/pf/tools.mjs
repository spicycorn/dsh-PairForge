/* 工具注册表：协议字段 / 分级 / dry-run / 敏感路径确认 / 命令拦截 / 检查点 / 审计。 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { audit, statePath } from './state.mjs';
import {
  assertInside, backupFile, checkpoint, checkRateLimit, guardCommand,
  maxRisk, rollback, sensitiveReason,
} from './safety.mjs';

const skipDirs = new Set(['node_modules', '.git', '.pairforge', '回收站', 'dist', 'build', 'coverage']);

const obj = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });
const num = (description) => ({ type: 'number', description });
const out = (description) => ({ type: 'object', properties: { text: str('用户可读结果') }, additionalProperties: true });

const fileArg = str('项目内相对路径');
const dryArg = bool('只预览，不落盘');

export const TOOLS = [
  {
    name: 'project.get_structure', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '读取项目结构（跳过 node_modules/.git/.pairforge）',
    input_schema: obj({ depth: num('目录深度，默认 2') }), output_schema: out(),
  },
  {
    name: 'repo.read_file', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '读取文件（不存在时 ok=false）',
    input_schema: obj({ file: fileArg, maxBytes: num('最多读取字节，默认 20000') }, ['file']), output_schema: out(),
  },
  {
    name: 'repo.write_file', domain: 'general', risk: 'medium', side_effect: 'write', idempotent: true,
    supports_dry_run: true, description: '写入文件（可 dry-run；敏感路径需用户确认；写前检查点）',
    input_schema: obj({ file: fileArg, content: str('文件内容'), dry_run: dryArg }, ['file']), output_schema: out(),
  },
  {
    name: 'repo.apply_patch', domain: 'general', risk: 'medium', side_effect: 'write', idempotent: false,
    supports_dry_run: true, description: '文本替换补丁（old 必须非空且必须命中；可 dry-run）',
    input_schema: obj({ file: fileArg, old: str('被替换的原文片段（非空）'), new: str('替换后的文本'), dry_run: dryArg }, ['file', 'old']), output_schema: out(),
  },
  {
    name: 'repo.delete_file', domain: 'general', risk: 'high', side_effect: 'write', idempotent: false,
    supports_dry_run: true, description: '删除文件（需用户确认 + 写前检查点 + 可回滚）',
    input_schema: obj({ file: fileArg, dry_run: dryArg }, ['file']), output_schema: out(),
  },
  {
    name: 'repo.diff_preview', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: 'git diff 预览（非 git 仓库会标记 degraded）',
    input_schema: obj({}), output_schema: out(),
  },
  {
    name: 'git.status', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: 'git 状态',
    input_schema: obj({}), output_schema: out(),
  },
  {
    name: 'git.create_branch', domain: 'general', risk: 'medium', side_effect: 'write', idempotent: false,
    supports_dry_run: true, description: '创建并切换到指定分支（会移动 HEAD；approve 默认不调用它）',
    input_schema: obj({ name: str('分支名'), dry_run: dryArg }, ['name']), output_schema: out(),
  },
  {
    name: 'git.commit', domain: 'general', risk: 'high', side_effect: 'write', idempotent: false,
    supports_dry_run: true, description: '提交指定文件（需用户确认；只提交声明路径，绝不 git add -A）',
    input_schema: obj({
      message: str('提交信息'),
      files: { type: 'array', items: str('要提交的项目内相对路径'), description: '只提交这些路径；计划内缺省用预计修改' },
      dry_run: dryArg,
    }, ['message']), output_schema: out(),
  },
  {
    name: 'git.open_change_request', domain: 'general', risk: 'high', side_effect: 'write', idempotent: false,
    supports_dry_run: true, description: '发起变更请求（需配置 pr.command，默认 gh pr create --fill）',
    input_schema: obj({ title: str('标题'), dry_run: dryArg }), output_schema: out(),
  },
  {
    name: 'test.run', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '运行测试（危险/生产命令被拒）',
    input_schema: obj({ command: str('测试命令，默认项目配置'), timeoutMs: num('超时毫秒，默认 180000') }), output_schema: out(),
  },
  {
    name: 'build.run', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '运行构建（危险/生产命令被拒）',
    input_schema: obj({ command: str('构建命令，默认项目配置'), timeoutMs: num('超时毫秒') }), output_schema: out(),
  },
  {
    name: 'lint.run', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '静态检查（lint.command，未配置时退回 npm run lint）',
    input_schema: obj({ command: str('检查命令，默认项目配置'), timeoutMs: num('超时毫秒') }), output_schema: out(),
  },
  {
    name: 'static_check.run', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '通用静态检查：对 JS/MJS 文件跑 node --check',
    input_schema: obj({ limit: num('最多检查文件数，默认 50') }), output_schema: out(),
  },
  {
    name: 'log.read_recent', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '读取最近一次命令输出',
    input_schema: obj({}), output_schema: out(),
  },
  {
    name: 'assert.condition', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '断言文件存在/不存在/包含/不包含',
    input_schema: obj({
      file: fileArg, exists: bool('存在性断言'), contains: str('必须包含的文本'),
      not_contains: str('不得包含的文本'),
    }, ['file']), output_schema: out(),
  },
  {
    name: 'dependency.analyze', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '统计 import/export/require 依赖',
    input_schema: obj({}), output_schema: out(),
  },
  {
    name: 'rollback.restore', domain: 'general', risk: 'medium', side_effect: 'write', idempotent: false,
    supports_dry_run: true, description: '回滚到检查点（恢复被改文件 + 删除本任务新建的文件）',
    input_schema: obj({ checkpoint: str('检查点名（缺省为最新）'), dry_run: dryArg }), output_schema: out(),
  },
  {
    name: 'audit.log', domain: 'general', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '读取审计日志',
    input_schema: obj({ tail: num('尾部字符数，默认 8000') }), output_schema: out(),
  },
  {
    name: 'db.read_schema', domain: 'data', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '只读数据库结构（需配置 db.schema.command）',
    input_schema: obj({}), output_schema: out(),
  },
  {
    name: 'db.read_query', domain: 'data', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '只读查询（需配置 db.query.command；只允许 SELECT/WITH/EXPLAIN）',
    input_schema: obj({ query: str('只读 SQL') }, ['query']), output_schema: out(),
  },
  {
    name: 'deploy.plan', domain: 'infra', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: true, description: '部署 dry-run（需配置 deploy.plan.command；真实发布被拒）',
    input_schema: obj({ command: str('plan 命令，默认项目配置') }), output_schema: out(),
  },
  {
    name: 'browser.screenshot', domain: 'web', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '项目命令截图（play.command / web.command）',
    input_schema: obj({ timeoutMs: num('超时毫秒') }), output_schema: out(),
  },
  {
    name: 'playtest.automated_run', domain: 'game', risk: 'low', side_effect: 'read', idempotent: true,
    supports_dry_run: false, description: '项目驱动试玩（play.command）',
    input_schema: obj({ timeoutMs: num('超时毫秒') }), output_schema: out(),
  },
];

export function toolByName(name) { return TOOLS.find((t) => t.name === name) || null; }

/* ---------- 执行基础设施 ---------- */

function summarizeArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (typeof v === 'string' && v.length > 160) out[k] = `${v.slice(0, 160)}…(${v.length} 字)`;
    else out[k] = v;
  }
  return out;
}

/** 沙箱兼容：不使用管道 stdio（宿主 sandbox 会以 EPERM 拒绝），输出走文件重定向。
 *  `opts.env` / `opts.cwd` 让检查命令声明自己需要的运行环境（vite/esbuild 等需要可写 TEMP）。
 *  默认把 TEMP/TMP/TMPDIR 指到 `.pairforge/tmp`：DSH 沙箱下系统临时目录可能不可写，
 *  这是 0.1.5 测评 N1 的根因；项目文件不受影响。 */
function runShell(root, cmd, timeoutMs = 120000, opts = {}) {
  if (!cmd) return { ok: false, code: 1, output: '没有命令' };
  const blocked = guardCommand(cmd);
  if (blocked) return { ok: false, code: 1, output: `命令被安全策略拒绝：${blocked}（涉及生产/发布/远程执行）` };
  const outFile = statePath(root, 'last-run.log');
  try { fs.mkdirSync(path.dirname(outFile), { recursive: true }); }
  catch { return { ok: false, code: 1, output: '无法创建日志目录' }; }
  const tmpDir = statePath(root, 'tmp');
  try { fs.mkdirSync(tmpDir, { recursive: true }); } catch { /* 沿用系统临时目录 */ }
  let cwd = root;
  if (opts.cwd) {
    try { cwd = assertInside(root, String(opts.cwd)); }
    catch (error) { return { ok: false, code: 1, output: String((error && error.message) || error) }; }
  }
  const env = {
    ...process.env,
    TEMP: tmpDir, TMP: tmpDir, TMPDIR: tmpDir,
    ...(opts.env && typeof opts.env === 'object' ? opts.env : {}),
  };
  const r = spawnSync(`( ${cmd} ) > "${outFile}" 2>&1`, {
    cwd, shell: true, timeout: timeoutMs, windowsHide: true, stdio: 'ignore', env,
  });
  let output = '';
  try { output = fs.readFileSync(outFile, 'utf8'); } catch { /* ignore */ }
  if (r.error) {
    const extra = r.error.code === 'ETIMEDOUT' ? `（超时 ${timeoutMs} ms）` : `（${r.error.message}）`;
    return {
      ok: false, code: 1, spawnError: r.error.code || 'SPAWN_ERROR',
      timedOut: r.error.code === 'ETIMEDOUT',
      output: `${output}\n命令执行失败${extra}`.trim(),
    };
  }
  return { ok: r.status === 0, code: r.status, output: output.slice(-20000) };
}

function guardFail(cmd) {
  const why = guardCommand(cmd);
  return why ? { ok: false, output: `命令被安全策略拒绝：${why}` } : null;
}

/** 参数数组执行（不经 shell，不需要手替引号）；输出仍走文件重定向，兼容 DSH 沙箱。 */
function runArgv(root, argv, timeoutMs = 60000) {
  if (!Array.isArray(argv) || argv.length === 0) return { ok: false, code: 1, output: '没有命令' };
  const outFile = statePath(root, 'last-run.log');
  try { fs.mkdirSync(path.dirname(outFile), { recursive: true }); }
  catch { return { ok: false, code: 1, output: '无法创建日志目录' }; }
  const fd = fs.openSync(outFile, 'w');
  let r;
  try {
    r = spawnSync(argv[0], argv.slice(1), {
      cwd: root, stdio: ['ignore', fd, fd], timeout: timeoutMs, windowsHide: true,
    });
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  let output = '';
  try { output = fs.readFileSync(outFile, 'utf8'); } catch { /* ignore */ }
  if (r.error) {
    const extra = r.error.code === 'ETIMEDOUT' ? `（超时 ${timeoutMs} ms）` : `（${r.error.message}）`;
    return { ok: false, code: 1, spawnError: r.error.code || 'SPAWN_ERROR', output: `${output}\n命令执行失败${extra}`.trim() };
  }
  return { ok: r.status === 0, code: r.status, output: output.slice(-20000) };
}

/** 当前 git 分支与脏文件数：approve 回执、status 卡用它说明“切了没有/带过去多少”。 */
export function gitBranchInfo(root) {
  const head = runShell(root, 'git rev-parse --abbrev-ref HEAD', 15000);
  if (!head.ok) return null;
  const branch = String(head.output || '').trim().split('\n').pop() || '(detached)';
  const status = runShell(root, 'git status --porcelain', 15000);
  const dirty = status.ok
    ? String(status.output || '').split('\n').map((l) => l.trim()).filter((l) => {
      if (!l) return false;
      const file = l.replace(/^..\s+/, '');
      // 插件自己的状态目录不算“用户脏文件”，避免回执吓人或误导。
      return !/^\.pairforge(\/|\.json$)/.test(file);
    })
    : [];
  return { branch, dirtyCount: dirty.length, dirtyFiles: dirty.slice(0, 20) };
}

/**
 * 未提交变更文件清单（sync --from-git 的原料）。
 * 只读 `git status --porcelain`；`.pairforge/` 仍排除。返回 [{ status, file }]。
 */
export function gitChangedFiles(root, limit = 200) {
  const status = runShell(root, 'git status --porcelain', 15000);
  if (!status.ok) return [];
  const out = [];
  for (const line of String(status.output || '').split('\n')) {
    const text = line.replace(/\s+$/, '');
    if (!text) continue;
    const code = text.slice(0, 2).trim();
    /* rename/copy 的 "old -> new" 取新路径。 */
    const raw = text.slice(2).trim();
    const file = raw.includes(' -> ') ? raw.split(' -> ').pop() : raw;
    if (!file) continue;
    if (/^\.pairforge(\/|\.json$)/.test(file)) continue;
    out.push({ status: code, file });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 执行一条验收检查。
 * - command：命令 + 期望退出码/stdout 子串；命令仍经过 guardCommand。
 * - tool：只读工具（如 assert.condition）。
 * 返回值与 Reflect 同构，便于状态卡直接展示。
 * 每条检查都记 startedAt / finishedAt / durationMs——长命令到底跑了多久必须可事后复核。
 */
const ENV_BLOCKED_RE = /(Access is denied|EPERM|EACCES|Operation not permitted|拒绝访问|权限不足)/i;
const TEMP_PATH_RE = /(AppData[\\/]Local[\\/]Temp|\bTemp\b|\bTMP\b|esbuild-|\.pairforge[\\/]tmp)/i;

/** 命令失败是否像"环境/沙箱不允许写临时目录"，而不是代码真的坏了。 */
export function looksEnvBlocked(text, code) {
  const out = String(text || '');
  return Number(code) !== 0 && ENV_BLOCKED_RE.test(out) && TEMP_PATH_RE.test(out);
}

export function evaluateCheck(root, check, ctx = {}) {
  const at = new Date().toISOString();
  if (check.kind === 'command') {
    const expected = `命令退出码 ${check.expect.exitCode}${check.expect.stdoutContains ? `，stdout 含 ${JSON.stringify(check.expect.stdoutContains)}` : ''}${check.expect.stdoutNotContains ? `，stdout 不含 ${JSON.stringify(check.expect.stdoutNotContains)}` : ''}`;
    const startedMs = Date.now();
    const r = runShell(root, check.command, check.timeoutMs || 180000, { env: check.env, cwd: check.cwd });
    const durationMs = Date.now() - startedMs;
    const startedAt = new Date(startedMs).toISOString();
    const finishedAt = new Date().toISOString();
    const text = String(r.output || '');
    const exitOk = Number(r.code) === Number(check.expect.exitCode);
    const hasOk = !check.expect.stdoutContains || text.includes(check.expect.stdoutContains);
    const notOk = !check.expect.stdoutNotContains || !text.includes(check.expect.stdoutNotContains);
    const passed = !r.spawnError && exitOk && hasOk && notOk;
    const inconclusive = !passed && !r.spawnError && looksEnvBlocked(text, r.code);
    audit(root, {
      action: 'check.command', check: check.id, command: check.command, ok: passed, inconclusive, exitCode: r.code,
      plan: ctx.planId || null, task: ctx.taskId || null,
      startedAt, finishedAt, durationMs,
    });
    return {
      id: check.id, title: check.title, kind: 'command', type: check.type || 'command', command: check.command,
      passed, inconclusive, expected, startedAt, finishedAt, durationMs,
      observed: inconclusive
        ? `本地未判定（环境受限：临时目录不可写，退出码 ${r.code ?? '(null)'}；不计入失败，交由 CI 复跑）`
        : `${r.spawnError ? `执行失败（${r.spawnError}${r.timedOut ? ' 超时' : ''}）；` : ''}退出码 ${r.code ?? '(null)'}${exitOk ? '' : '（与期望不符）'}${hasOk ? '' : '，stdout 未含期望文本'}${notOk ? '' : '，stdout 含禁止文本'}`,
      output: text.slice(-2000), at,
    };
  }
  const def = toolByName(check.tool);
  if (!def || def.side_effect !== 'read') {
    return {
      id: check.id, title: check.title, kind: 'tool', type: check.type || 'command', tool: check.tool,
      passed: false, expected: '只读工具返回成功', observed: `检查工具不可用或不是只读：${check.tool}`,
      output: '', at, startedAt: at, finishedAt: at, durationMs: 0,
    };
  }
  const startedMs = Date.now();
  const r = execTool(root, check.tool, check.args || {}, { ...ctx, taskId: `check:${check.id}` });
  const durationMs = Date.now() - startedMs;
  return {
    id: check.id, title: check.title, kind: 'tool', type: check.type || 'command', tool: check.tool,
    passed: !!r.ok,
    expected: `${check.tool} 返回成功`,
    observed: r.ok ? '成立' : '不成立',
    output: String(r.output || '').slice(-2000), at,
    startedAt: new Date(startedMs).toISOString(), finishedAt: new Date().toISOString(), durationMs,
  };
}

function ensureCheckpoint(root, ctx, label) {
  if (ctx.checkpointDir) return ctx.checkpointDir;
  const dir = checkpoint(root, label, { planId: ctx.planId, taskId: ctx.taskId });
  ctx.checkpointDir = dir;
  return dir;
}

/** 写类工具的公共门：敏感路径必须人工确认，写前建检查点并登记新建。 */
function writeGuard(root, args, ctx) {
  const reason = sensitiveReason(args.file);
  if (reason && !ctx.approved) {
    return { blocked: true, result: { ok: false, output: `敏感路径禁止自动写入：${args.file}（${reason}，需用户确认）` } };
  }
  return { blocked: false, sensitive: reason };
}

function readText(abs, maxBytes = 20000) {
  /* 只读前 maxBytes 字节：不把大文件整个读进内存再切。 */
  const limit = Math.max(1, Number(maxBytes) || 20000);
  let fd;
  try {
    fd = fs.openSync(abs, 'r');
    const buf = Buffer.alloc(limit);
    const read = fs.readSync(fd, buf, 0, limit, 0);
    return buf.subarray(0, read).toString('utf8');
  } catch { return ''; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

function walkFiles(root, extRe, limit = 5000) {
  const files = [];
  const walk = (dir) => {
    if (files.length >= limit) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skipDirs.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (!extRe || extRe.test(e.name)) files.push(p);
      if (files.length >= limit) return;
    }
  };
  walk(root);
  return files;
}

/* ---------- 各工具实现 ---------- */

const IMPL = {
  'project.get_structure': (root, args) => {
    const depth = Number(args.depth) > 0 ? Number(args.depth) : 2;
    const lines = [];
    const walk = (dir, d) => {
      if (d > depth || lines.length >= 200) return;
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (skipDirs.has(e.name)) continue;
        const rel = path.relative(root, path.join(dir, e.name)).replace(/\\/g, '/');
        lines.push(`${e.isDirectory() ? 'dir ' : 'file'} ${rel}`);
        if (e.isDirectory()) walk(path.join(dir, e.name), d + 1);
        if (lines.length >= 200) return;
      }
    };
    walk(root, 1);
    return { ok: true, output: lines.join('\n') };
  },

  'repo.read_file': (root, args) => {
    const abs = assertInside(root, args.file);
    if (!fs.existsSync(abs)) return { ok: false, missing: true, output: `文件不存在：${args.file}` };
    if (fs.statSync(abs).isDirectory()) return { ok: false, output: `是目录不是文件：${args.file}` };
    return { ok: true, output: readText(abs, Number(args.maxBytes) || 20000) };
  },

  'repo.write_file': (root, args, ctx) => {
    const abs = assertInside(root, args.file);
    const content = String(args.content ?? '');
    if (args.dry_run) {
      const existed = fs.existsSync(abs);
      return { ok: true, dryRun: true, output: `将${existed ? '覆盖' : '新建'} ${args.file}（${Buffer.byteLength(content)} 字节）`, preview: content.slice(0, 500) };
    }
    const gate = writeGuard(root, args, ctx);
    if (gate.blocked) return gate.result;
    const cp = ensureCheckpoint(root, ctx, 'write');
    const existed = fs.existsSync(abs);
    backupFile(root, cp, args.file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return {
      ok: true,
      output: `已写入 ${args.file}（${existed ? '覆盖' : '新建'}；检查点 ${path.basename(cp)}）`,
      checkpoint: path.basename(cp),
      change: { file: args.file, action: existed ? 'modify' : 'create' },
    };
  },

  'repo.apply_patch': (root, args, ctx) => {
    const abs = assertInside(root, args.file);
    if (typeof args.old !== 'string' || args.old.length === 0) {
      return { ok: false, output: 'repo.apply_patch 需要非空 old 片段（旧版缺 old 会假成功）' };
    }
    if (args.new !== undefined && typeof args.new !== 'string') return { ok: false, output: 'new 必须是字符串' };
    if (!fs.existsSync(abs)) return { ok: false, output: `文件不存在：${args.file}` };
    const before = fs.readFileSync(abs, 'utf8');
    if (!before.includes(args.old)) return { ok: false, output: '原文片段不存在，未修改' };
    const after = before.replace(args.old, args.new ?? '');
    if (after === before) return { ok: false, output: '替换后内容无变化，未修改' };
    if (args.dry_run) {
      return { ok: true, dryRun: true, output: `将替换 ${args.file} 中 ${args.old.length} 字`, preview: after.slice(0, 500) };
    }
    const gate = writeGuard(root, args, ctx);
    if (gate.blocked) return gate.result;
    const cp = ensureCheckpoint(root, ctx, 'patch');
    backupFile(root, cp, args.file);
    fs.writeFileSync(abs, after, 'utf8');
    return {
      ok: true,
      output: `已替换 ${args.file}（检查点 ${path.basename(cp)}）`,
      checkpoint: path.basename(cp),
      change: { file: args.file, action: 'modify' },
    };
  },

  'repo.delete_file': (root, args, ctx) => {
    const abs = assertInside(root, args.file);
    if (!fs.existsSync(abs)) return { ok: false, output: `文件不存在：${args.file}` };
    if (args.dry_run) return { ok: true, dryRun: true, output: `将删除 ${args.file}` };
    if (!ctx.approved) return { ok: false, output: '删除属于高风险操作：需要用户确认（pf tool ... --yes 或计划内决策）' };
    const cp = ensureCheckpoint(root, ctx, 'delete');
    backupFile(root, cp, args.file);
    fs.unlinkSync(abs);
    return {
      ok: true,
      output: `已删除 ${args.file}（检查点 ${path.basename(cp)}）`,
      checkpoint: path.basename(cp),
      change: { file: args.file, action: 'delete' },
    };
  },

  'repo.diff_preview': (root) => {
    const r = runShell(root, 'git diff --no-color --stat && git diff --no-color', 30000);
    if (!r.ok && /not a git repository|不是 git 仓库|fatal/i.test(r.output)) {
      return { ok: true, degraded: true, output: '（非 git 仓库，无 diff 可用）' };
    }
    return { ok: true, output: r.output.trim() || '（无 diff）' };
  },

  'git.status': (root) => {
    const r = runShell(root, 'git status --short', 30000);
    return { ok: r.ok || /not a git repository/i.test(r.output), output: r.output.trim() || '（干净或非 git 仓库）' };
  },

  'git.create_branch': (root, args) => {
    const name = String(args.name || '').trim();
    if (!/^[A-Za-z0-9._\/-]{1,80}$/.test(name)) return { ok: false, output: '分支名不合法' };
    if (args.dry_run) return { ok: true, dryRun: true, output: `将创建并切换到分支 ${name}` };
    const check = runShell(root, 'git rev-parse --is-inside-work-tree', 15000);
    if (!check.ok) return { ok: false, output: '不是 git 仓库，无法建分支' };
    const existing = runShell(root, `git rev-parse --verify --quiet "${name}"`, 15000);
    if (existing.ok) {
      const sw = runShell(root, `git checkout "${name}"`, 30000);
      return { ok: sw.ok, output: sw.ok ? `已切换到已有分支 ${name}` : sw.output };
    }
    const r = runShell(root, `git checkout -b "${name}"`, 30000);
    return { ok: r.ok, output: r.ok ? `已创建并切换到分支 ${name}` : r.output, change: r.ok ? { file: '.git/HEAD', action: 'branch' } : undefined };
  },

  'git.commit': (root, args, ctx) => {
    const message = String(args.message || '').trim();
    if (!message) return { ok: false, output: '提交信息不能为空' };
    let files = args.files === undefined ? (ctx.planFiles || []) : args.files;
    if (typeof files === 'string') files = [files];
    if (!Array.isArray(files)) return { ok: false, output: 'files 必须是数组或字符串' };
    files = [...new Set(files.map((f) => String(f).trim()).filter(Boolean))];
    if (!files.length) {
      return { ok: false, output: '拒绝提交：没有声明要提交的文件（不会 git add -A）；请传 files 或在计划内调用' };
    }
    try { for (const f of files) assertInside(root, f); }
    catch (e) { return { ok: false, output: e.message }; }
    if (args.dry_run) return { ok: true, dryRun: true, output: `将只提交 ${files.join('、')}：${message}` };
    if (!ctx.approved) return { ok: false, output: '提交属于高风险写操作：需要用户确认（pf tool ... --yes 或计划内决策）' };
    const check = runArgv(root, ['git', 'rev-parse', '--is-inside-work-tree'], 15000);
    if (!check.ok) return { ok: false, output: '不是 git 仓库' };
    /* 记住哪些文件在提交前就已经 staged：提交失败时只还原我们临时加的，不动用户已有暂存。 */
    const stagedBefore = new Set(
      (runArgv(root, ['git', 'diff', '--cached', '--name-only'], 15000).output || '')
        .split('\n').map((l) => l.trim()).filter(Boolean),
    );
    const add = runArgv(root, ['git', 'add', '--', ...files], 60000);
    if (!add.ok) return { ok: false, output: add.output };
    /* --only：只提交这些路径，索引里其他已 staged 文件不会被顺带提交。 */
    const r = runArgv(root, ['git', 'commit', '--only', '-m', message, '--', ...files], 60000);
    if (!r.ok) {
      const fresh = files.filter((f) => !stagedBefore.has(f));
      if (fresh.length) {
        try { runArgv(root, ['git', 'restore', '--staged', '--', ...fresh], 30000); } catch { /* ignore */ }
      }
    }
    return { ok: r.ok, output: r.output, change: r.ok ? { file: files.join('、'), action: 'commit' } : undefined };
  },

  'git.open_change_request': (root, args, ctx) => {
    const cmd = (ctx.settings && ctx.settings['pr.command']) || 'gh pr create --fill';
    if (args.dry_run) return { ok: true, dryRun: true, output: `将执行变更请求命令：${cmd}` };
    if (!ctx.approved) return { ok: false, output: '发起变更请求属于外部写操作：需要用户确认' };
    const blocked = guardFail(cmd);
    if (blocked) return blocked;
    const r = runShell(root, cmd, 180000);
    return { ok: r.ok, output: r.output, change: r.ok ? { file: '(change request)', action: 'pr' } : undefined };
  },

  'test.run': (root, args, ctx) => {
    const blocked = guardFail(args.command);
    if (blocked) return blocked;
    const r = runShell(root, args.command || (ctx.settings && ctx.settings['test.command']) || ctx.testCommand || 'npm test --silent', args.timeoutMs || 180000);
    return { ok: r.ok, output: r.output, code: r.code };
  },

  'build.run': (root, args, ctx) => {
    const blocked = guardFail(args.command);
    if (blocked) return blocked;
    const r = runShell(root, args.command || (ctx.settings && ctx.settings['build.command']) || ctx.buildCommand || 'npm run build --silent', args.timeoutMs || 180000);
    return { ok: r.ok, output: r.output, code: r.code };
  },

  'lint.run': (root, args, ctx) => {
    const blocked = guardFail(args.command);
    if (blocked) return blocked;
    const cmd = args.command || (ctx.settings && ctx.settings['lint.command']) || 'npm run lint --silent';
    const r = runShell(root, cmd, args.timeoutMs || 180000);
    return { ok: r.ok, output: r.output, code: r.code };
  },

  'static_check.run': (root, args) => {
    const limit = Number(args.limit) > 0 ? Number(args.limit) : 50;
    const files = walkFiles(root, /\.(mjs|cjs|js)$/i, limit);
    const failures = [];
    let checked = 0;
    for (const file of files) {
      const r = spawnSync(process.execPath, ['--check', file], { cwd: root, stdio: 'ignore', timeout: 20000, windowsHide: true });
      checked++;
      if (r.error || r.status !== 0) failures.push(path.relative(root, file).replace(/\\/g, '/'));
    }
    return {
      ok: failures.length === 0,
      output: failures.length
        ? `node --check ${checked} 个文件，失败 ${failures.length} 个：\n${failures.slice(0, 30).join('\n')}`
        : `node --check 通过（${checked} 个文件）`,
    };
  },

  'log.read_recent': (root) => {
    try { return { ok: true, output: fs.readFileSync(statePath(root, 'last-run.log'), 'utf8').slice(-5000) || '（日志为空）' }; }
    catch { return { ok: true, output: '（没有日志）' }; }
  },

  'assert.condition': (root, args) => {
    const abs = assertInside(root, args.file);
    const has = (k) => Object.hasOwn(args, k);
    const text = () => (fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '');
    if (has('exists')) {
      const present = fs.existsSync(abs);
      const ok = present === !!args.exists;
      return { ok, output: ok ? `断言成立：${args.file} ${present ? '存在' : '不存在'}` : `断言不成立：${args.file} ${present ? '存在' : '不存在'}` };
    }
    if (has('contains')) {
      const ok = fs.existsSync(abs) && text().includes(args.contains);
      return { ok, output: ok ? '断言成立：包含指定文本' : `断言不成立：${args.file} 不包含 ${JSON.stringify(args.contains)}` };
    }
    if (has('not_contains')) {
      const ok = fs.existsSync(abs) && !text().includes(args.not_contains);
      return { ok, output: ok ? '断言成立：不包含指定文本' : `断言不成立：${args.file} 仍包含 ${JSON.stringify(args.not_contains)}` };
    }
    return { ok: false, output: 'assert.condition 需要 exists / contains / not_contains 之一' };
  },

  'dependency.analyze': (root) => {
    const files = walkFiles(root, /\.(mjs|cjs|js|ts|tsx|jsx)$/i);
    let edges = 0;
    const perFile = [];
    for (const f of files) {
      let src = '';
      try { src = fs.readFileSync(f, 'utf8'); } catch { continue; }
      const m = src.match(/(?:^|[\s;])(?:import\s+[^;]*?from\s*['"]|import\s*\(|require\s*\()/g) || [];
      if (m.length) {
        edges += m.length;
        perFile.push(`${path.relative(root, f).replace(/\\/g, '/')}: ${m.length}`);
      }
    }
    perFile.sort();
    return {
      ok: true,
      output: `${files.length} 个源文件，${edges} 条依赖\n${perFile.slice(0, 40).join('\n')}${perFile.length > 40 ? '\n…' : ''}`,
    };
  },

  'rollback.restore': (root, args, ctx) => {
    if (args.dry_run) return { ok: true, dryRun: true, output: `将回滚到检查点 ${args.checkpoint || '(最新)'}` };
    try {
      const r = rollback(root, args.checkpoint, { planId: ctx.planId, taskId: ctx.taskId, trigger: 'tool' });
      return { ok: true, output: `已回滚 ${r.restored} 个文件、删除 ${r.removed} 个新建文件（检查点 ${r.checkpoint}）`, checkpoint: r.checkpoint };
    } catch (e) { return { ok: false, output: e.message }; }
  },

  'audit.log': (root, args) => {
    try {
      const tail = Number(args.tail) > 0 ? Number(args.tail) : 8000;
      return { ok: true, output: fs.readFileSync(statePath(root, 'audit.jsonl'), 'utf8').slice(-tail) };
    } catch { return { ok: true, output: '（没有审计）' }; }
  },

  'db.read_schema': (root, args, ctx) => {
    const cmd = (ctx.settings && ctx.settings['db.schema.command']) || args.command;
    if (!cmd) return { ok: false, output: '未配置只读结构查询：pf config set db.schema.command "..."' };
    const blocked = guardFail(cmd);
    if (blocked) return blocked;
    const r = runShell(root, cmd, 60000);
    return { ok: r.ok, output: r.output };
  },

  'db.read_query': (root, args, ctx) => {
    const cmd = (ctx.settings && ctx.settings['db.query.command']);
    if (!cmd) return { ok: false, output: '未配置只读查询命令：pf config set db.query.command "..."' };
    const q = String(args.query || '').trim();
    if (!/^(select|with|explain|show|describe|pragma)\b/i.test(q)) return { ok: false, output: '只允许只读查询（SELECT/WITH/EXPLAIN/SHOW/DESCRIBE/PRAGMA）' };
    if (/\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|merge|call)\b/i.test(q)) {
      return { ok: false, output: '查询包含写操作关键字，已拒绝' };
    }
    const full = `${cmd} ${q}`;
    const blocked = guardFail(full);
    if (blocked) return blocked;
    const r = runShell(root, full, 60000);
    return { ok: r.ok, output: r.output };
  },

  'deploy.plan': (root, args, ctx) => {
    const cmd = args.command || (ctx.settings && ctx.settings['deploy.plan.command']);
    if (!cmd) return { ok: false, output: '未配置部署 dry-run 命令：pf config set deploy.plan.command "terraform plan"' };
    const blocked = guardFail(cmd);
    if (blocked) return blocked;
    const r = runShell(root, cmd, 180000);
    return { ok: r.ok, output: r.output };
  },

  'browser.screenshot': (root, args, ctx) => {
    const cmd = (ctx.settings && ctx.settings['web.command']) || (ctx.settings && ctx.settings['play.command']);
    if (!cmd) return { ok: false, output: '未配置领域命令：pf config set web.command "..."' };
    const blocked = guardFail(cmd);
    if (blocked) return blocked;
    const r = runShell(root, cmd, args.timeoutMs || 180000);
    return { ok: r.ok, output: r.output, code: r.code };
  },

  'playtest.automated_run': (root, args, ctx) => {
    const cmd = ctx.settings && ctx.settings['play.command'];
    if (!cmd) return { ok: false, output: '未配置领域命令：pf config set play.command "..."' };
    const blocked = guardFail(cmd);
    if (blocked) return blocked;
    const r = runShell(root, cmd, args.timeoutMs || 180000);
    return { ok: r.ok, output: r.output, code: r.code };
  },
};

export function execTool(root, name, args = {}, ctx = {}) {
  const def = toolByName(name);
  if (!def) throw new Error(`未知工具：${name}（pf tools 看清单）`);
  audit(root, {
    action: 'tool.start', tool: name, risk: def.risk, side_effect: def.side_effect,
    args: summarizeArgs(args), plan: ctx.planId || null, task: ctx.taskId || null,
  });
  let result;
  try {
    checkRateLimit(root, ctx.settings && ctx.settings['limit.perMinute']);
    const impl = IMPL[name];
    result = impl ? impl(root, args, ctx) : { ok: false, output: '未实现' };
  } catch (e) {
    result = { ok: false, output: e && e.message ? e.message : String(e) };
  }
  if (!result || typeof result !== 'object') result = { ok: false, output: String(result) };
  if (result.change && Array.isArray(ctx.changes)) {
    ctx.changes.push({ ...result.change, at: new Date().toISOString(), tool: name, taskId: ctx.taskId || '' });
  }
  audit(root, {
    action: 'tool.end', tool: name, ok: !!result.ok, code: result.code ?? null,
    plan: ctx.planId || null, task: ctx.taskId || null,
  });
  return result;
}

/** 计划期的风险判定：敏感路径/覆盖已有文件一律升级为 high。 */
export function riskForWrite(root, file, baseRisk = 'medium') {
  if (sensitiveReason(file)) return 'high';
  try {
    if (fs.existsSync(path.resolve(root, file))) return 'high';
  } catch { /* 忽略 */ }
  return maxRisk(baseRisk, 'medium');
}
