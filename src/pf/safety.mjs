/* 安全：路径白名单、敏感路径/命令分级、任务级检查点与回滚、调用限流。 */
import fs from 'node:fs';
import path from 'node:path';
import { statePath, audit } from './state.mjs';

const RISK_ORDER = { low: 0, medium: 1, high: 2 };
export function maxRisk(...risks) {
  return risks.filter(Boolean).reduce((a, b) => (RISK_ORDER[b] > RISK_ORDER[a] ? b : a), 'low');
}

export function inside(root, rel) {
  const base = path.resolve(root);
  const abs = path.resolve(base, rel);
  if (!(abs === base || abs.startsWith(base + path.sep))) return false;
  /* 字符串层面之外再按真实路径比一次：项目内的 junction/symlink 不能把写/删带到外面。 */
  const realBase = realPathish(base);
  const realAbs = realPathish(abs);
  if (!(realAbs === realBase || realAbs.startsWith(realBase + path.sep))) return false;
  return true;
}

/** 真实路径；目标还不存在时取"最近一个存在的祖先"的真实路径（新建文件也能过链接检查）。 */
function realPathish(target) {
  let dir = target;
  for (;;) {
    try { return fs.realpathSync.native(dir); } catch {
      const up = path.dirname(dir);
      if (up === dir) return dir;
      dir = up;
    }
  }
}

export function assertInside(root, rel) {
  if (typeof rel !== 'string' || rel.length === 0) throw new Error('需要 file 参数（如 --file src/a.js；DSH 工具用 file 参数）');
  if (!inside(root, rel)) throw new Error(`路径越界：${rel}（只允许项目根内；请用相对项目根的路径）`);
  return path.resolve(root, rel);
}

/* ---------- 敏感路径：只表达“需要用户确认”，不用来拒绝正常文档 ---------- */

const SENSITIVE_FILES = [
  [/^\.env(\..+)?$/i, '环境变量/密钥文件'],
  [/^\.npmrc$/i, '包管理器凭据'],
  [/^\.git-credentials$/i, 'Git 凭据'],
  [/^\.netrc$/i, '网络凭据'],
  [/^id_(rsa|dsa|ecdsa|ed25519)$/i, '私钥'],
  [/^secrets?\.(json|ya?ml|toml|ini)$/i, '密钥清单'],
  [/\.(pem|key|p12|pfx|jks)$/i, '证书/私钥'],
];

const SENSITIVE_DIR_SEGMENTS = new Set([
  'deploy', 'deployment', 'deployments', 'helm', 'k8s', 'kubernetes',
  'infra', 'infrastructure', 'migrations', 'migration', 'secrets',
]);

const SENSITIVE_DIR_PATTERNS = [
  [/(^|\/)auth\//i, '鉴权目录'],
  [/(^|\/)payments?\//i, '支付目录'],
  [/(^|\/)billing\//i, '计费目录'],
  [/(^|\/)security\//i, '安全目录'],
  [/(^|\/)\.github\/workflows\//i, 'CI/CD 工作流'],
];

/** 返回敏感原因，或 null。只看路径结构，不做全文子串匹配（避免误伤 docs/production.md）。 */
export function sensitiveReason(rel) {
  const posix = String(rel || '').replace(/\\/g, '/');
  const parts = posix.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  const file = parts[parts.length - 1];
  for (const [re, why] of SENSITIVE_FILES) if (re.test(file)) return why;
  for (const seg of parts.slice(0, -1)) if (SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase())) return `${seg}/ 目录`;
  for (const [re, why] of SENSITIVE_DIR_PATTERNS) if (re.test(posix)) return why;
  return null;
}

/* ---------- 危险命令：默认禁止自动执行（设计 §11 禁止自动发布/远程写） ---------- */

const DANGEROUS_COMMANDS = [
  [/\bkubectl\s+["']?(apply|delete|replace|rollout|scale|patch|edit)\b/i, 'kubectl 写操作'],
  [/\bterraform\s+(apply|destroy|import|state\s+rm)\b/i, 'terraform 写操作'],
  [/\bhelm\s+(install|upgrade|uninstall|rollback)\b/i, 'helm 发布'],
  [/\baws\s+\S+\s+(rm|cp|mv|sync|put-object|delete-\S+)\b/i, 'aws 远端写入'],
  [/\b(gcloud|az)\s+\S+\s+(deploy|delete|create|update|apply)\b/i, '云端写操作'],
  /* 只认"把 deploy 当命令"的写法：不再误伤 npm run deploy-docs / "test deploy thing"。 */
  [/(?:^|[\s;&|()])deploy(?:ment)?(?=\s|$)/i, '部署命令'],
  [/\bnpm\s+publish\b/i, 'npm 发布'],
  [/\bdocker\s+(push|login)\b/i, '镜像发布'],
  [/\bgit\s+push\b/i, '远端推送'],
  [/\bssh\b/i, '远程登录'],
  [/\bscp\b/i, '远程复制'],
  [/\brsync\b/i, '远程同步'],
  [/\bsystemctl\s+(start|stop|restart|enable|disable)\b/i, '系统服务'],
  [/\bmkfs(\.\w+)?\b/i, '格式化'],
  [/\bdd\s+if=/i, '裸设备写入'],
  [/\bformat\s+[a-z]:/i, '磁盘格式化'],
  [/\bshutdown\b/i, '关机'],
];

/** 命中则返回原因；命令类工具统一用它拦截。 */
export function guardCommand(cmd) {
  const text = String(cmd || '');
  for (const [re, why] of DANGEROUS_COMMANDS) if (re.test(text)) return why;
  return null;
}

/** 便宜且不 spawn 的 git 仓库判断（向上最多 6 层）。 */
export function isGitRepo(root) {
  let dir = path.resolve(root);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return false;
}

/* ---------- 检查点：毫秒 + 自增序号，同毫秒不会合并 ---------- */

export function checkpoint(root, label = 'task', meta = {}) {
  const base = statePath(root, 'checkpoints');
  fs.mkdirSync(base, { recursive: true });
  const stamp = String(Date.now()).padStart(14, '0');
  const safeLabel = String(label).replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 24) || 'task';
  let n = 0;
  let dir;
  for (;;) {
    const name = `${stamp}-${String(n).padStart(3, '0')}-${safeLabel}`;
    dir = path.join(base, name);
    if (!fs.existsSync(dir)) break;
    n++;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    label, at: new Date().toISOString(), ...meta, created: [],
  }, null, 2), 'utf8');
  return dir;
}

function readMeta(cpDir) {
  try { return JSON.parse(fs.readFileSync(path.join(cpDir, 'meta.json'), 'utf8')); }
  catch { return { created: [] }; }
}

function writeMeta(cpDir, meta) {
  try { fs.writeFileSync(path.join(cpDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8'); }
  catch { /* meta 丢失不影响文件回滚 */ }
}

/** 记录“本检查点期间新建的文件”，回滚时要删掉它们。 */
export function recordCreated(cpDir, rel) {
  if (!cpDir) return;
  const meta = readMeta(cpDir);
  const list = Array.isArray(meta.created) ? meta.created : [];
  if (!list.includes(rel)) list.push(rel);
  writeMeta(cpDir, { ...meta, created: list });
}

/** 写前备份；文件不存在时只登记为“新建”。 */
export function backupFile(root, cpDir, rel) {
  const abs = assertInside(root, rel);
  if (!fs.existsSync(abs)) {
    recordCreated(cpDir, rel);
    return null;
  }
  const dest = path.join(cpDir, 'files', rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(abs, dest);
  return dest;
}

/**
 * 检查点记录（名字 + meta.json 里的计划/子任务/新建文件）。
 * `pf checkpoints`、证据导出、状态卡共用这一份，避免各自去读 meta.json 各写一遍。
 */
export function listCheckpointRecords(root) {
  let names = [];
  try { names = fs.readdirSync(statePath(root, 'checkpoints')).sort().reverse(); }
  catch { return []; }
  return names.map((name) => {
    const dir = statePath(root, 'checkpoints', name);
    const meta = readMeta(dir);
    return {
      name,
      label: meta.label || '',
      at: meta.at || '',
      planId: meta.planId || null,
      taskId: meta.taskId || null,
      created: Array.isArray(meta.created) ? meta.created : [],
      files: countFiles(path.join(dir, 'files')),
    };
  });
}

/** 备份目录里有几个文件（只数文件，不把子目录也算进去）。 */
function countFiles(dir) {
  try {
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile()).length;
  } catch { return 0; }
}

export function listCheckpoints(root) {
  return listCheckpointRecords(root).map((r) => r.name);
}

/**
 * 恢复被改文件 + 删除本检查点期间新建的文件。
 * meta 只用于审计（planId/taskId/trigger）：回滚恰恰是最需要事后说清「回到哪里、谁动的」的操作。
 */
export function rollback(root, id, meta = {}) {
  const dirs = listCheckpoints(root);
  const target = id || dirs[0];
  if (!target || !dirs.includes(target)) {
    throw new Error(`没有检查点 ${id || '(最新)'}：pf checkpoints 看有哪些检查点`);
  }
  const cpDir = statePath(root, 'checkpoints', target);
  let restored = 0;
  let removed = 0;
  const src = path.join(cpDir, 'files');
  if (fs.existsSync(src)) {
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else {
          const rel = path.relative(src, p);
          const dest = assertInside(root, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(p, dest);
          restored++;
        }
      }
    };
    walk(src);
  }
  const cpMeta = readMeta(cpDir);
  for (const rel of cpMeta.created || []) {
    try {
      const abs = assertInside(root, rel);
      if (fs.existsSync(abs)) { fs.unlinkSync(abs); removed++; }
    } catch { /* 越界记录跳过 */ }
  }
  audit(root, {
    action: 'rollback', checkpoint: target, restored, removed,
    plan: meta.planId || null, task: meta.taskId || null, trigger: meta.trigger || null,
  });
  return { restored, removed, checkpoint: target };
}

/* ---------- 限流：每分钟最多 N 次工具调用 ---------- */

export function checkRateLimit(root, limitPerMinute) {
  const limit = Number(limitPerMinute);
  if (!Number.isFinite(limit) || limit <= 0) return;
  const file = statePath(root, 'rate.json');
  const now = Date.now();
  let stamps = [];
  try { stamps = JSON.parse(fs.readFileSync(file, 'utf8')).stamps || []; } catch { /* 首次 */ }
  stamps = stamps.filter((t) => Number.isFinite(t) && now - t < 60000);
  if (stamps.length >= limit) {
    throw new Error(`工具调用限流：每分钟最多 ${limit} 次（pf config set limit.perMinute 可调）`);
  }
  stamps.push(now);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ stamps }), 'utf8');
  } catch { /* 限流记账失败不阻塞工具 */ }
}
