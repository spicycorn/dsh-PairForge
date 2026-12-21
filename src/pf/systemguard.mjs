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

/* 系统文件保护只保 C:\Windows 全树；其他目录交给 DSH 沙箱与用户权限。
 * 盘根/盘根通配仍按“清盘级”拦截，避免一条命令把系统盘连根删掉。 */
const PROTECTED = ['C:\\Windows'];
/* 明确放行的系统内路径：删这里的临时物不会让系统崩溃。 */
const ALLOWED_INSIDE = ['c:\\windows\\temp'];

/* 不需要路径就能造成系统崩溃的命令：只留磁盘/引导/擦除级不可逆操作。 */
const HARD = [
  /^(?:format(?:\.com)?(?:\s|$)|diskpart\b|bcdedit(?:\.exe)?\b|bcdboot\b|bootrec\b|reagentc\b|mkfs(?:\.\w+)?\b)/i,
  /^dd\b[\s\S]*\bof=/i,
  /^vssadmin\b[\s\S]*\bdelete\b/i,
  /^wbadmin\b[\s\S]*\bdelete\b/i,
  /^cipher\b[\s\S]*\s\/w/i,
  /^fsutil\b[\s\S]*(setzerodata|deletejournal)/i,
];
/* 需要看目标路径的破坏性动作。 */
const DESTRUCTIVE = /(\b(del|erase|rd|rmdir|remove-item|rm|mv|move|move-item|copy|copy-item|xcopy|robocopy|ren|rename|set-content|out-file|tee|sp\s+copy)\b)|>{1,2}/i;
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
  out = out.replace(/^\\\\\?\\/, '').replace(/^\\\\\.\\/, '');
  while (out.length > 3 && out.endsWith('\\')) out = out.slice(0, -1);
  return out.toLowerCase();
}

/** 路径是否落在系统关键区（命中即返回该根）。 */
export function protectedRootOf(value) {
  if (!value) return '';
  let n = norm(value);
  /* 8.3 短名/别名：拿不到真实路径时按前缀粗判，宁可拦。 */
  if (/^[a-z]:\\windows(\\|$)/i.test(n)) {
    if (ALLOWED_INSIDE.some((allow) => n === allow || n.startsWith(`${allow}\\`))) return '';
    return 'c:\\windows';
  }
  /* 盘根 / 盘根通配：防止一键清盘；C:\foo.txt 这类盘根文件不再保护。 */
  if (/^[a-z]:\\?$/.test(n) || /^[a-z]:\\\*$/.test(n)) return n;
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

/** 把复合命令拆段，并剥掉常见 shell 包装后再判危险命令，避免“只读前缀 + 危险命令”绕过。 */
function commandSegments(command) {
  return expand(command).split(/[;\r\n]|&&|\|\||\|/).map((part) => part.trim()).filter(Boolean);
}

function commandHead(segment) {
  let text = String(segment || '').replace(/^[&(]+\s*/, '').replace(/^["']+/, '');
  for (let i = 0; i < 3; i++) {
    const wrapper = text.match(/^(?:cmd(?:\.exe)?\s+\/[ck]\s+|powershell(?:\.exe)?\s+(?:-command\s+)?|pwsh(?:\.exe)?\s+(?:-command\s+)?|call\s+)/i);
    if (!wrapper) break;
    text = text.slice(wrapper[0].length).replace(/^["']+/, '').trim();
  }
  return text;
}

function hardCommand(segment) {
  const head = commandHead(segment);
  return HARD.find((pattern) => pattern.test(head)) || null;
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
      if (hit) return { reason: `写入系统保护路径被拒：${file}（${hit}）。插件只保护 C:\\Windows 与盘根；请确认是不是路径写错了。`, code: 'SYSTEM_PATH' };
    }
    return null;
  }
  if (!SHELL.has(name)) return null;
  const command = String(args && (args.command || args.script) || '');
  if (!command.trim()) return null;

  /* 1) 只读命令先放行（命令里同时有删除/写重定向时不算只读）。 */
  const first = command.trim().replace(/^&\s*/, '');
  const segments = commandSegments(command);
  const hard = segments.map((segment) => hardCommand(segment)).find(Boolean) || null;
  if (READ_ONLY.test(first) && !DESTRUCTIVE.test(command) && !hard) return null;

  /* 2) 不需要路径的磁盘/引导级不可逆命令（按命令段头判断，避免文本里提到命令名就误伤）。 */
  if (hard) {
    return { reason: `系统级命令被拒绝：${hard.source.slice(0, 40)}（插件只拦截格式化/改引导/擦除等会导致系统崩溃的操作）。`, code: 'SYSTEM_COMMAND' };
  }

  /* 3) 破坏性动作 + C:\Windows 路径 → 拦；其他项目/普通目录放行。 */
  if (!hasDestructiveVerb(command)) return null;
  const targets = [...pathTokens(command), ...cdTargets(command)];
  for (const target of targets) {
    const hit = protectedRootOf(path.isAbsolute(expand(target)) ? expand(target) : path.resolve(cwd, expand(target)));
    if (hit) return { reason: `删除/改写系统保护路径被拒：${target}（${hit}）。插件只保护 C:\\Windows 与盘根；其他目录不受影响。`, code: 'SYSTEM_PATH' };
  }
  /* 先 cd 进系统目录再做相对删除：cd 目标已经算过，这里只剩"无路径删除"——cwd 是工作区，放行。 */
  return null;
}
