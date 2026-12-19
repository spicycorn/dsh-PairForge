/* 系统保护层：只拦"破坏性动作 × 系统关键路径"，普通项目/临时目录的删改一律放行。
 * 与"项目范围守卫"独立：这一层不依赖会话/计划，任何 DSH 工具调用都过。
 */
import fs from 'node:fs';
import path from 'node:path';

const SHELL = new Set(['pwsh', 'powershell', 'bash', 'sh', 'shell', 'cmd', 'cmd.exe']);
const WRITE_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'multi_edit', 'delete', 'move', 'move_file', 'rename',
  'repo.write_file', 'repo.apply_patch', 'repo.delete_file',
]);

/* 系统关键路径：命中才可能拦。 */
const PROTECTED = [
  'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData',
  'C:\\System Volume Information', 'C:\\Recovery', 'C:\\$WinREAgent',
];
/* 明确放行的系统内路径：删这里的临时物不会让系统崩溃。 */
const ALLOWED_INSIDE = ['c:\\windows\\temp'];

/* 不需要路径就能造成系统破坏的命令。 */
const HARD = [
  /^\s*format(\.com)?\b/i, /\bdiskpart\b/i, /\bbcdedit(\.exe)?\b/i, /\bbcdboot\b/i,
  /\bbootrec\b/i, /\breagentc\b/i, /\bvssadmin\b[\s\S]*\bdelete\b/i, /\bwbadmin\b[\s\S]*\bdelete\b/i,
  /\bmkfs(\.\w+)?\b/i, /^\s*dd\b[\s\S]*\bof=/i, /\btakeown\b/i, /\bicacls\b/i, /\bcacls\b/i,
  /\breg(\.exe)?\s+delete\b/i, /\bregini\b/i,
  /\bnetsh\b[\s\S]*\badvfirewall\b[\s\S]*\b(state|reset)\b/i,
  /\bSet-MpPreference\b/i, /\bAdd-MpPreference\b[\s\S]*\bExclusion/i,
  /\bsc(\.exe)?\s+(delete|stop|config)\b/i, /\bnet\s+stop\b/i,
  /\bcipher\b[\s\S]*\s\/w/i, /\bfsutil\b[\s\S]*(setzerodata|deletejournal)/i,
  /\bschtasks\b[\s\S]*\/(delete|change)\b/i, /\battrib\b[\s\S]*\s\/s/i,
  /\bmklink\b/i, /\bshutdown\b/i, /\bRestart-Computer\b/i, /\bStop-Computer\b/i,
];
/* 需要看目标路径的破坏性动作。 */
const DESTRUCTIVE = /(\b(del|erase|rd|rmdir|remove-item|rm|mv|move|move-item|copy|copy-item|xcopy|robocopy|ren|rename|set-content|out-file|tee|sp\s+copy)\b)|>{1,2}/i;
/* 无法解析目标的动态执行：从保守。 */
const DYNAMIC = /-encodedcommand|-enc\b|\biex\b|\bInvoke-Expression\b|\bmshta\b|\brundll32\b|\bAdd-Type\b|\bInvoke-WmiMethod\b|\bwmic\b|\bStart-Process\b|\bNew-Object\s+System\.IO/i;
/* 读命令：永不拦（即使命令里提到系统路径）。 */
const READ_ONLY = /^(get-content|gc|cat|type|dir|ls|findstr|select-string|where\.exe|where|test-path|resolve-path|pushd|popd|cd|chdir|set-location|pwd|echo|write-output|write-host|git\s+(status|diff|log|show|branch|rev-parse|remote|rev-list)|rg|grep|find|tree|attrib\s+[^/]*$)/i;

function expand(value) {
  return String(value || '')
    .replace(/%([A-Za-z0-9_.()]+)%/g, (m, key) => (process.env[key] !== undefined ? process.env[key] : m))
    .replace(/\$env:([A-Za-z0-9_]+)/gi, (m, key) => (process.env[key] !== undefined ? process.env[key] : m));
}

function realish(p) {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

function norm(p) {
  let out = realish(expand(p)).replace(/\//g, '\\');
  while (out.length > 3 && out.endsWith('\\')) out = out.slice(0, -1);
  return out.toLowerCase();
}

/** 路径是否落在系统关键区（命中即返回该根）。 */
export function protectedRootOf(value) {
  if (!value) return '';
  let n = norm(value);
  /* 8.3 短名/别名：拿不到真实路径时按前缀粗判，宁可拦。 */
  if (/^[a-z]:\\(windows|progra~[0-9]?|program files|programdata|system volume information|recovery|\$winreagent)(\\|$)/i.test(n)) {
    if (ALLOWED_INSIDE.some((allow) => n === allow || n.startsWith(`${allow}\\`))) return '';
    return n.split('\\').slice(0, 2).join('\\');
  }
  if (/^[a-z]:\\[^\\]*$/.test(n)) return n; /* 盘根/盘根通配/盘根文件（C:\、C:\*、bootmgr） */
  for (const root of PROTECTED) {
    const r = root.toLowerCase();
    if (n === r) return r;
    if (n.startsWith(`${r}\\`)) {
      if (ALLOWED_INSIDE.some((allow) => n === allow || n.startsWith(`${allow}\\`))) return '';
      return r;
    }
  }
  return '';
}

/** 从命令文本里收集"看起来是路径"的片段。 */
function pathTokens(command) {
  const text = expand(command);
  const out = [];
  for (const m of text.matchAll(/(?:[A-Za-z]:[\\/]|%[A-Za-z0-9_.()]+%[\\/]|\$env:[A-Za-z0-9_]+[\\/]|\\\\[?.]\\|\.{1,2}[\\/])[^\s"';|&<>)]*/g)) out.push(m[0]);
  for (const m of text.matchAll(/"([^"]+)"/g)) if (/^[A-Za-z]:[\\/]/.test(m[1])) out.push(m[1]);
  return out;
}

function cdTargets(command) {
  const out = [];
  for (const m of command.matchAll(/\b(?:cd|chdir|set-location|sl|pushd)\s+(?:-path\s+)?"?([^"'\s;|&]+)/gi)) out.push(m[1]);
  return out;
}

/**
 * 判定一次工具调用是否有系统破坏风险。返回 null = 放行；返回 {reason} = 拦。
 * root: 当前项目根（同级目录的工作区视为"允许区"，不做额外限制）
 */
export function hasDestructiveVerb(command) {
  /* `=>`（JS 箭头函数）不是重定向：先抹掉，避免把 node -e 的只读脚本误判成写。 */
  return DESTRUCTIVE.test(String(command || '').replace(/=>/g, ' '));
}

export function systemRisk(tool, args, opts = {}) {
  const name = String(tool || '');
  const cwd = opts.cwd || process.cwd();
  if (WRITE_TOOLS.has(name)) {
    const files = opts.files || [];
    for (const file of files) {
      const hit = protectedRootOf(path.resolve(cwd, String(file)));
      if (hit) return { reason: `写入系统关键路径被拒：${file}（${hit}）。AI 不得修改系统文件；请确认是不是路径写错了。`, code: 'SYSTEM_PATH' };
    }
    return null;
  }
  if (!SHELL.has(name)) return null;
  const command = String(args && (args.command || args.script) || '');
  if (!command.trim()) return null;

  /* 1) 不需要路径的系统破坏命令（先判，避免被"cd/只读"前缀放过）。 */
  for (const pattern of HARD) {
    if (pattern.test(command)) {
      return { reason: `系统级命令被拒绝：${pattern.source.slice(0, 40)}（AI 不得格式化/改引导/改权限/删服务/关防护）。`, code: 'SYSTEM_COMMAND' };
    }
  }

  /* 2) 只读命令放行（命令里同时有删除/写重定向时不算只读）。 */
  const first = command.trim().replace(/^&\s*/, '');
  if (READ_ONLY.test(first) && !DESTRUCTIVE.test(command) && !DYNAMIC.test(command)) return null;

  /* 3) 动态执行拿不到目标：从保守，拦下让人处理。 */
  if (DYNAMIC.test(command)) {
    return { reason: '命令使用动态/编码执行，无法确认目标路径；系统保护层拒绝执行。请改用显式路径或内置文件工具。', code: 'SYSTEM_DYNAMIC' };
  }

  /* 4) 破坏性动作 + 系统路径 → 拦；工作区/临时目录放行。 */
  if (!hasDestructiveVerb(command)) return null;
  const targets = [...pathTokens(command), ...cdTargets(command)];
  for (const target of targets) {
    const hit = protectedRootOf(path.isAbsolute(expand(target)) ? expand(target) : path.resolve(cwd, expand(target)));
    if (hit) return { reason: `删除/改写系统关键路径被拒：${target}（${hit}）。项目与临时目录不受影响。`, code: 'SYSTEM_PATH' };
  }
  /* 先 cd 进系统目录再做相对删除：cd 目标已经算过，这里只剩"无路径删除"——cwd 是工作区，放行。 */
  return null;
}
