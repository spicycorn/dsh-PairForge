/* 项目图谱（用户 2026-12-10 定案）：整个项目长期一张「功能 ↔ 文件」的图，
 * 存在 `.pairforge/graph.json`。
 *
 * 口径（都来自用户拍板，别改）：
 * - 内容：白话 + 术语双栏（3B）；
 * - 范围：整个项目长期演进一张图，支持折叠/分层（4）；
 * - 谁写：AI 在每次验收后被提示补写，面板上人可以直接改（B 方案 + 5 更新权）；
 * - 影响判定：按文件归属**直接算**，不做依赖链传播（用户明确选的口径）；
 * - 「不影响哪些」只列邻近的（同目录或同分组），其余折叠成计数。
 */
import fs from 'node:fs';
import path from 'node:path';
import { statePath } from './state.mjs';

export const EXPLAIN_VERSION = 1;

function explainFile(root) { return statePath(root, 'graph.json'); }

/** 旧名 explain.json → 现在的 graph.json：读的时候顺手迁移一次，老项目不用手工改。 */
function migrateLegacy(root) {
  const next = explainFile(root);
  const legacy = statePath(root, 'explain.json');
  try {
    if (fs.existsSync(next) || !fs.existsSync(legacy)) return;
    fs.renameSync(legacy, next);
  } catch {
    try { fs.copyFileSync(legacy, next); } catch { /* 迁移失败就当没有：不影响读旧文件 */ }
  }
}

export function normRel(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

export function emptyExplain() {
  return { version: EXPLAIN_VERSION, updatedAt: '', capabilities: [], fileKinds: {}, fileNotes: {}, dirNotes: {}, log: [] };
}

function normalizeCapability(cap, index) {
  if (!cap || typeof cap !== 'object') return null;
  const name = String(cap.name || '').trim();
  if (!name) return null;
  const id = String(cap.id || `cap-${index + 1}`).trim() || `cap-${index + 1}`;
  const rawTerms = Array.isArray(cap.terms) ? cap.terms : [];
  const terms = rawTerms.map((term) => {
    if (typeof term === 'string') return { term: term.trim(), means: '' };
    return {
      term: String((term && term.term) || '').trim(),
      means: String((term && term.means) || '').trim(),
    };
  }).filter((term) => term.term || term.means);
  return {
    id,
    name,
    plain: String(cap.plain || '').trim(),
    terms,
    files: [...new Set((Array.isArray(cap.files) ? cap.files : []).map(normRel).filter(Boolean))],
    group: String(cap.group || '').trim() || '未分组',
    /* 层级：父功能 id（AI 在 graph update 里声明）。空 = 顶层功能。 */
    parent: String(cap.parent || '').trim(),
    /* 骨架带来的两个字段必须留住：evidence 是"凭什么说有这条功能"，
     * needsReview 表示名字是扫目录来的、还没人校过——AI 拿它当参考时得看得见。 */
    evidence: (Array.isArray(cap.evidence) ? cap.evidence : []).map((line) => String(line).slice(0, 220)).filter(Boolean).slice(0, 3),
    needsReview: cap.needsReview === true,
    updatedAt: String(cap.updatedAt || ''),
  };
}

/** 读图谱；文件不存在/坏了都返回可用结构（坏的明确标出来，绝不当成"没有功能"）。 */
export function loadExplain(root) {
  migrateLegacy(root);
  const file = explainFile(root);
  if (!fs.existsSync(file)) return { ...emptyExplain(), exists: false, corrupt: false };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      version: Number(raw.version) || EXPLAIN_VERSION,
      updatedAt: String(raw.updatedAt || ''),
      contentUpdatedAt: String(raw.contentUpdatedAt || raw.updatedAt || ''),
      capabilities: (Array.isArray(raw.capabilities) ? raw.capabilities : []).map(normalizeCapability).filter(Boolean),
      log: Array.isArray(raw.log) ? raw.log.slice(-40) : [],
      /* 文件属性覆写：AI/人可把某个文件标成 代码/文档/配置/测试/资源/脚本。 */
      fileKinds: (raw.fileKinds && typeof raw.fileKinds === 'object') ? raw.fileKinds : {},
      /* 文件一句话覆写：自动 describeFile 抽不到文件头注释时，AI 可以在这里补一句。 */
      fileNotes: (raw.fileNotes && typeof raw.fileNotes === 'object') ? raw.fileNotes : {},
      /* 目录解释：每个文件夹一句话；没写的面板会标"未标注"并催 AI 补 */
      dirNotes: (raw.dirNotes && typeof raw.dirNotes === 'object') ? raw.dirNotes : {},
      /* 上次扫描的文件索引（路径→mtime）：发现"文件变了但标注没更新" */
      fileIndex: (raw.fileIndex && typeof raw.fileIndex === 'object') ? raw.fileIndex : {},
      exists: true,
      corrupt: false,
    };
  } catch (error) {
    return {
      ...emptyExplain(),
      exists: true,
      corrupt: true,
      corruptReason: String((error && error.message) || error),
    };
  }
}

/** 整份写回（面板编辑与 AI 补写走同一个口）：原子替换，字段先规范化。
 * contentTouched=false 用于"只是记账、没改内容"（验收写演进记录），不能把内容时间也推新，
 * 否则"欠一次补写"永远判不出来。 */
export function saveExplain(root, data = {}, opts = {}) {
  const file = explainFile(root);
  const nextCaps = (Array.isArray(data.capabilities) ? data.capabilities : []).map(normalizeCapability).filter(Boolean);
  /* 防数据丢失：已有 N 条功能时，任何写操作都不许把它悄悄清零（0.1.1 出过这事）。
   * 确实要清空必须显式传 allowEmpty。 */
  if (!nextCaps.length && !opts.allowEmpty) {
    let previous = null;
    try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { previous = null; }
    if (previous && Array.isArray(previous.capabilities) && previous.capabilities.length) {
      throw new Error(`拒绝把项目图谱从 ${previous.capabilities.length} 条功能清空（数据保护）；如确实要清空请显式 allowEmpty`);
    }
  }
  const now = new Date().toISOString();
  const next = {
    version: EXPLAIN_VERSION,
    updatedAt: now,
    contentUpdatedAt: opts.contentTouched === false
      ? (data.contentUpdatedAt || data.updatedAt || now)
      : now,
    capabilities: nextCaps,
    fileKinds: (data.fileKinds && typeof data.fileKinds === 'object') ? data.fileKinds : {},
    fileNotes: (data.fileNotes && typeof data.fileNotes === 'object') ? data.fileNotes : {},
    dirNotes: (data.dirNotes && typeof data.dirNotes === 'object') ? data.dirNotes : {},
    fileIndex: (data.fileIndex && typeof data.fileIndex === 'object') ? data.fileIndex : {},
    log: Array.isArray(data.log) ? data.log.slice(-40) : [],
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(`${file}.tmp`, file);
  return next;
}

/**
 * 文件归属判定：精确路径，或前缀（`src/pf/`、`src/pf/**`、`src/pf/*` 都算目录级归属）。
 * 只有这两种写法——不做 glob 引擎，规则要能一眼看懂。
 */
export function ownsFile(cap, fileRel) {
  const target = normRel(fileRel);
  if (!target) return false;
  return (cap.files || []).some((raw) => {
    const pattern = normRel(raw);
    if (!pattern) return false;
    if (pattern === target) return true;
    if (!/[*]/.test(pattern) && !pattern.endsWith('/')) return false;
    const prefix = pattern.replace(/\*\*$/, '').replace(/\*$/, '');
    if (!prefix) return false;
    return target.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
  });
}

/** 一个文件可能同时属于多条功能。 */
export function capabilitiesForFile(explain, fileRel) {
  return (explain.capabilities || []).filter((cap) => ownsFile(cap, fileRel));
}

/** 一次改动涉及的全部文件（步骤声明 ∪ 扩范围批准 ∪ 实际改动记录）。 */
export function planTouchedFiles(plan, state) {
  const files = new Set();
  for (const task of ((plan && plan.tasks) || [])) {
    for (const f of task.intendedFiles || []) files.add(normRel(f));
  }
  for (const extra of (plan && plan.scopeExtras) || []) files.add(normRel(typeof extra === 'string' ? extra : extra.file));
  for (const change of (state && state.changes) || []) {
    if (change && change.file) files.add(normRel(change.file));
  }
  return [...files].filter(Boolean);
}

/**
 * 图谱 × 计划：哪些功能被改到、哪些邻近没动、其余多少项没波及。
 * 邻近 = 有文件与本次改动同目录，或与被改功能同分组（用户选的"只列邻近的"）。
 */
export function explainImpact(explain, files) {
  const changed = [...new Set((files || []).map(normRel).filter(Boolean))];
  const caps = explain.capabilities || [];
  const touched = caps.filter((cap) => changed.some((file) => ownsFile(cap, file)));
  const touchedIds = new Set(touched.map((cap) => cap.id));
  const changedDirs = new Set(changed.map((file) => path.posix.dirname(file)));
  const touchedGroups = new Set(touched.map((cap) => cap.group));
  const neighbours = caps.filter((cap) => {
    if (touchedIds.has(cap.id)) return false;
    if (touchedGroups.has(cap.group)) return true;
    return (cap.files || []).some((file) => changedDirs.has(path.posix.dirname(normRel(file))));
  });
  const neighbourIds = new Set(neighbours.map((cap) => cap.id));
  const unrelated = caps.filter((cap) => !touchedIds.has(cap.id) && !neighbourIds.has(cap.id));
  return {
    changedFiles: changed,
    touched: touched.map((cap) => ({ id: cap.id, name: cap.name, group: cap.group, files: (cap.files || []).filter((file) => changed.some((f) => ownsFile(cap, f))) })),
    neighbours: neighbours.map((cap) => ({ id: cap.id, name: cap.name, group: cap.group })),
    unrelatedCount: unrelated.length,
    total: caps.length,
  };
}

/** 验收后追加一条演进记录（同一计划只留最新一条）。
 * **绝不能碰功能清单**：直接读盘上的原文、只改 log 再写回。
 * 0.1.1 实机事故：走 loadExplain 兜底时读到空文档，把 21 条功能写成了空数组。 */
export function logAcceptance(root, plan, note) {
  const file = explainFile(root);
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { raw = null; }
  const data = raw
    ? { ...raw, log: Array.isArray(raw.log) ? raw.log : [] }
    : { ...emptyExplain(), ...loadExplain(root) };
  const entry = {
    at: new Date().toISOString(),
    plan: String((plan && plan.id) || ''),
    goal: String((plan && plan.goal) || '').slice(0, 120),
    note: String(note || '').slice(0, 300),
  };
  const log = (data.log || []).filter((item) => item.plan !== entry.plan);
  log.push(entry);
  data.log = log.slice(-40);
  return saveExplain(root, data, { contentTouched: false });
}

/**
 * 欠不欠一次补写：最近一次验收晚于图谱最后一次写入，就是欠着。
 * 0.0.9 实弹抓到的缺口——验收唤醒带过提示，但 AI 没接着做就没人追问了。
 */
export function explainStale(explain) {
  if (!explain || explain.corrupt) return null;
  const log = explain.log || [];
  if (!log.length) return null;
  const last = log[log.length - 1];
  const lastAt = Date.parse(last.at || '');
  const writtenAt = Date.parse(explain.contentUpdatedAt || explain.updatedAt || '');
  if (!Number.isFinite(lastAt)) return null;
  /* 相等也算"欠"：验收与内容写入撞在同一毫秒时（实机见过），不能让提示被抹平。 */
  if (Number.isFinite(writtenAt) && writtenAt > lastAt) return null;
  return last;
}

/** 该不该提醒 AI 补写：图谱是长期资产，没有活动计划或没有改动就不提醒。 */
export function explainPrompt(root) {
  const data = loadExplain(root);
  if (data.corrupt) {
    return `项目图谱读不出来（${data.corruptReason}）：先修好 .pairforge/graph.json 再继续，不要当成"没有功能"。`;
  }
  const count = (data.capabilities || []).length;
  return count
    ? `请更新项目图谱（.pairforge/graph.json，现有 ${count} 条功能）：本次改动涉及的功能，白话与术语都要改到说得通；面板上人可以直接改，别覆盖掉他改过的措辞。`
    : '请为本项目建立项目图谱（.pairforge/graph.json）：按用户能懂的功能拆分条目，每条写「白话解释 + 术语解释 + 涉及文件」，面板上会渲染成分组折叠的地图。';
}

/* ---------- 目录骨架（用户 0.0.10 要求：AI 会反复拿图谱当参考，宁可少而准） ---------- */

const CODE_EXT = ['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'vendor', '__pycache__', '.venv', 'venv', '.cache', '.tmp-tests', '.pairforge']);
const SKELETON_CAPS = 14;

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory() }));
  } catch { return []; }
}

function codeFiles(dir, depth = 2) {
  const found = [];
  const walk = (d, level) => {
    if (level > depth || found.length > 40) return;
    for (const entry of listDir(d)) {
      if (entry.dir) { if (!SKIP_DIRS.has(entry.name)) walk(path.join(d, entry.name), level + 1); continue; }
      if (CODE_EXT.includes(path.extname(entry.name))) found.push(normRel(path.relative(dir, path.join(d, entry.name))));
    }
  };
  walk(dir, 1);
  return found;
}

function evidenceLine(what, sample) {
  return sample ? `${what}（例：${sample.slice(0, 3).join('、')}${sample.length > 3 ? ` 等 ${sample.length} 个` : ''}）` : what;
}

/**
 * 扫目录生成图谱骨架。**只有证据才生成条目**：
 * package.json 的 name/bin/main/scripts、有实际代码的顶层目录、测试目录、README 的二级标题、
 * 界面入口（client.js / index.js）。白话一律留空——那必须读完代码才写得出来。
 * 每条带 evidence（凭什么说有这条功能），面板与 graph get 都会显示，方便人一眼看出瞎不瞎。
 */
export function skeletonFromDirectory(root) {
  const caps = [];
  const seen = new Set();
  const push = (name, files, group, evidence) => {
    const key = `${name}|${files.join(',')}`;
    if (seen.has(key) || caps.length >= SKELETON_CAPS || !files.length || !evidence.length) return;
    seen.add(key);
    caps.push({
      id: `cap-${normRel(files[0]).replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`,
      name,
      plain: '',
      terms: [],
      files: files.slice(0, 3),
      group,
      evidence: evidence.slice(0, 3),
      needsReview: true,
    });
  };

  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { /* 没有 package.json 也照样扫目录 */ }
  if (pkg) {
    if (pkg.name) push(`项目 ${pkg.name}`, ['package.json'], '项目', [evidenceLine('package.json 声明 name', [])]);
    for (const [script, command] of Object.entries(pkg.scripts || {})) {
      const target = String(command).split(/\s+/).slice(-1)[0];
      /* 脚本指到的文件不存在就别登记（否则重扫会造出「脚本 test」这种空分类） */
      if (!target || /^-/.test(target)) continue;
      try { if (!fs.existsSync(path.join(root, target))) continue; } catch { continue; }
      push(`脚本 ${script}`, [target], '项目', [`package.json 的 scripts.${script}：${String(command).slice(0, 90)}`]);
    }
    if (pkg.bin && typeof pkg.bin === 'object') {
      for (const [cmd, target] of Object.entries(pkg.bin)) push(`命令 ${cmd}`, [String(target)], '命令行', [evidenceLine('package.json 的 bin 注册了命令', [`${cmd} → ${target}`])]);
    }
  }
  const top = listDir(root);
  for (const entry of top) {
    if (!entry.dir || SKIP_DIRS.has(entry.name)) continue;
    const files = codeFiles(path.join(root, entry.name));
    if (!files.length) continue;
    const prefix = `${entry.name}/`;
    if (/^(test|tests|__tests?)$/i.test(entry.name)) {
      push('测试与自测', [prefix], '质量', [evidenceLine(`${prefix} 里有测试文件`, files)]);
    } else {
      push(`目录 ${entry.name}`, [prefix], '代码目录', [evidenceLine(`${prefix} 下有实际代码文件`, files)]);
    }
  }
  for (const entryName of ['index.js', 'client.js']) {
    if (fs.existsSync(path.join(root, entryName))) {
      push(entryName === 'index.js' ? '宿主侧入口' : '界面侧入口', [entryName], '入口', [`根下有 ${entryName}（DSH 插件按约定分成宿主半区与界面半区）`]);
    }
  }
  try {
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    for (const heading of readme.match(/^##\s+(.+)$/gm) || []) {
      const title = heading.replace(/^##\s+/, '').trim();
      if (!title || title.length > 40) continue;
      push(title, ['README.md'], '文档', [`README.md 的章节「${title}」`]);
      if (caps.length >= SKELETON_CAPS) break;
    }
  } catch { /* 没 README 就不生成文档类条目 */ }
  return caps;
}

/** 骨架并入现有图谱：已有的条目一条都不动（人在面板改过的措辞、AI 写好的白话都不覆盖）。 */
export function mergeSkeleton(existing, generated) {
  const caps = Array.isArray(existing) ? existing.map((cap) => ({ ...cap })) : [];
  const owned = caps.flatMap((cap) => (cap.files || []).map(normRel));
  /* 覆盖判定要认目录包含：功能登记了 `src/pf/x.mjs`，骨架生成 `src/` 就不算"没覆盖"。
   * 否则每点一次重扫就多出「目录 src」「目录 bin」，越扫越乱（实机踩过：21 条变 33 条）。 */
  const covered = (file) => {
    const target = normRel(file).replace(/\*+$/, '');
    if (!target) return true;
    return owned.some((own) => {
      if (own === target) return true;
      if (target.endsWith('/')) return own.startsWith(target);
      if (own.endsWith('/')) return target.startsWith(own);
      return own.startsWith(`${target}/`);
    });
  };
  const added = [];
  const META = new Set(['package.json', 'readme.md', '.pairforge.json']);
  for (const cap of generated) {
    if (cap.files.some(covered)) continue;
    /* 项目名/README 这种元信息条目：一旦已有真功能，就别再塞进来充数 */
    if (caps.length && cap.files.every((file) => META.has(normRel(file).toLowerCase()))) continue;
    caps.push(cap);
    added.push(cap.name);
  }
  return { capabilities: caps, added };
}

/** 建/补骨架并落盘。返回 added（新增的功能名）与还没写白话的条数。 */
export function ensureSkeleton(root) {
  const data = loadExplain(root);
  if (data.corrupt) return { corrupt: true, added: [], missingPlain: 0, total: 0 };
  const { capabilities, added } = mergeSkeleton(data.capabilities, skeletonFromDirectory(root));
  if (added.length) saveExplain(root, { capabilities, fileKinds: data.fileKinds, log: data.log });
  const refreshed = loadExplain(root);
  return {
    corrupt: false,
    added,
    total: refreshed.capabilities.length,
    missingPlain: refreshed.capabilities.filter((cap) => !cap.plain).length,
  };
}

/** 给 AI/面板看的"欠账"摘要：还没写白话的功能名（最多 n 条）。 */
export function explainTodo(explain, n = 6) {
  return (explain.capabilities || []).filter((cap) => !cap.plain).slice(0, n).map((cap) => cap.name);
}
