/* 项目图谱（0.1.0 定案）：一张三层关系图，回答"这项目是什么、谁属于谁、改一处会牵动谁"。
 *
 * 用户口径：
 * - 功能（内圈）→ 文件夹（中圈）→ 文件（外圈），点节点才出细节，不摆大段文字；
 * - 文件之间的连线**必须是真实依赖**——静态解析源码的 import/require，解析不出来就不画（不许猜）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { normRel, ownsFile } from './explain.mjs';

const CODE_EXT = ['.mjs', '.js', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'vendor', '__pycache__', '.venv', 'venv', '.cache', '.pairforge', '.tmp-tests', 'coverage', 'locale']);
const MAX_FILES = 140;

/**
 * 叶子优先归属（报告 P2-6）：同一个文件被"父功能（目录前缀）"和"子功能（精确文件）"同时认领时，
 * 只把它算给最精确的子功能——否则父节点会把子节点的文件全列一遍，连线一大坨，正是用户禁止的混乱。
 * 父功能仍然保留"子树文件数"，层级信息不丢。
 */
function leafOwners(caps, fileRel) {
  const owners = caps.filter((cap) => ownsFile(cap, fileRel));
  if (owners.length <= 1) return owners;
  const byId = new Map(caps.map((cap) => [String(cap.id), cap]));
  const isAncestor = (ancestor, node) => {
    let cur = node;
    const seen = new Set();
    for (let depth = 0; cur && cur.parent && depth < 12; depth += 1) {
      if (seen.has(String(cur.id))) break;
      seen.add(String(cur.id));
      if (String(cur.parent) === String(ancestor.id)) return true;
      cur = byId.get(String(cur.parent));
    }
    return false;
  };
  return owners.filter((cap) => !owners.some((other) => other !== cap && isAncestor(cap, other)));
}

export function listCodeFiles(root, limit = MAX_FILES) {
  const found = [];
  const walk = (dir, level) => {
    if (found.length >= limit || level > 6) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (found.length >= limit) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(full, level + 1);
        continue;
      }
      if (entry.name.startsWith('.')) continue;
      if (CODE_EXT.includes(path.extname(entry.name))) found.push(normRel(path.relative(root, full)));
    }
  };
  walk(root, 0);
  return found.sort();
}

/** 解析一个文件的 import/require，返回 { spec, target }，target 为 null 表示解析不到（不画边）。 */
export function parseImports(source) {
  const specs = [];
  const patterns = [
    /(?:^|[^\w$.])(?:import|export)\s[^;'"]*?from\s*['"]([^'"]+)['"]/g,
    /(?:^|[^\w$.])import\s*['"]([^'"]+)['"]/g,
    /require\(\s*['"]([^'"]+)['"]\s*\)/g,
    /import\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const hit of String(source || '').matchAll(re)) if (hit[1]) specs.push(hit[1]);
  }
  return [...new Set(specs)];
}

const NON_CODE_EXT = new Set(['.json', '.yml', '.yaml', '.css', '.svg', '.md', '.txt', '.html', '.png', '.jpg']);

function resolveSpec(root, fromFile, spec) {
  if (!spec.startsWith('.')) return '';
  const base = path.resolve(root, path.dirname(fromFile), spec);
  const candidates = [base, ...CODE_EXT.map((ext) => `${base}${ext}`), ...CODE_EXT.map((ext) => path.join(base, `index${ext}`))];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return normRel(path.relative(root, candidate));
    } catch { /* 单个路径失败不影响整体 */ }
  }
  return '';
}

function folderOf(fileRel) {
  const parts = normRel(fileRel).split('/');
  if (parts.length === 1) return '.';
  return parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

/** 三层图：功能（内）→ 文件夹（中）→ 文件（外）+ 真实 import 边。坐标确定，前端只画不算。 */
export function buildExplainGraph(root, explain) {
  const files = listCodeFiles(root);
  const fileSet = new Set(files);
  const importEdges = [];
  const unresolved = [];
  for (const file of files) {
    let source = '';
    try { source = fs.readFileSync(path.join(root, file), 'utf8'); } catch { continue; }
    for (const spec of parseImports(source)) {
      if (NON_CODE_EXT.has(path.extname(spec))) continue; /* 引 .json/.yml 不是代码依赖，别污染计数 */
      const target = resolveSpec(root, file, spec);
      if (!target) { if (spec.startsWith('.')) unresolved.push({ file, spec }); continue; }
      if (target !== file && fileSet.has(target)) importEdges.push({ from: target, to: file });
    }
  }
  /* 两边去重（A→B 与 B→A 都保留，因为依赖方向有信息量）。 */
  const seenEdge = new Set();
  const edges = [];
  for (const edge of importEdges) {
    const key = `${edge.from}->${edge.to}`;
    if (seenEdge.has(key)) continue;
    seenEdge.add(key);
    edges.push({ from: `file:${edge.from}`, to: `file:${edge.to}`, kind: 'import' });
  }

  const caps = (explain && explain.capabilities) || [];
  const folders = [...new Set(files.map(folderOf))].sort();
  /* 环形布局：功能内圈 → 文件夹中圈 → 文件外圈，角度按名字排序，稳定可复现。 */
  const center = { x: 520, y: 470 };
  const rings = { cap: 150, dir: 285, file: 420 };
  const nodes = [];
  const at = (ring, index, total) => {
    const angle = (Math.PI * 2 * index) / Math.max(1, total) - Math.PI / 2;
    return { x: Math.round(center.x + Math.cos(angle) * ring), y: Math.round(center.y + Math.sin(angle) * ring) };
  };
  caps.forEach((cap, index) => {
    const pos = at(rings.cap, index, caps.length);
    nodes.push({ id: `cap:${cap.id}`, kind: 'cap', label: cap.name, group: cap.group, x: pos.x, y: pos.y, w: 132, h: 34, files: (cap.files || []).slice(0, 3) });
  });
  folders.forEach((folder, index) => {
    const pos = at(rings.dir, index, folders.length);
    const count = files.filter((file) => folderOf(file) === folder).length;
    nodes.push({ id: `dir:${folder}`, kind: 'dir', label: folder === '.' ? '根目录' : folder, path: folder, x: pos.x, y: pos.y, w: 112, h: 30, fileCount: count });
  });
  files.forEach((file, index) => {
    const pos = at(rings.file, index, files.length);
    nodes.push({ id: `file:${file}`, kind: 'file', label: file.split('/').pop(), path: file, x: pos.x, y: pos.y, w: 124, h: 26 });
  });

  const containsEdges = files.map((file) => ({ from: `dir:${folderOf(file)}`, to: `file:${file}`, kind: 'contains' }));
  const ownerEdges = [];
  for (const file of files) {
    for (const cap of leafOwners(caps, file)) ownerEdges.push({ from: `cap:${cap.id}`, to: `file:${file}`, kind: 'owns' });
  }

  return {
    nodes,
    edges: [...ownerEdges, ...containsEdges, ...edges],
    width: 1040,
    height: 940,
    center,
    rings,
    stats: {
      files: files.length,
      folders: folders.length,
      capabilities: caps.length,
      imports: edges.length,
      unresolvedImports: unresolved.length,
    },
  };
}

/* 面板每 2 秒轮询一次，图不能每轮重扫：按 (根, 图谱内容时间) 缓存，30 秒过期兜底。 */
const GRAPH_CACHE = new Map();
const GRAPH_TTL_MS = 30000;

export function buildExplainGraphCached(root, explain, force = false) {
  const sig = `${root}|${(explain && explain.contentUpdatedAt) || ''}|${(explain && explain.updatedAt) || ''}`;
  const hit = GRAPH_CACHE.get(root);
  if (!force && hit && hit.sig === sig && Date.now() - hit.at < GRAPH_TTL_MS) return hit.value;
  const value = buildExplainGraph(root, explain);
  value.catalog = buildCatalog(root, explain, value);
  value.tree = buildTree(root, explain, value);
  GRAPH_CACHE.set(root, { sig, at: Date.now(), value });
  return value;
}

export function invalidateGraphCache(root) {
  GRAPH_CACHE.delete(root);
}

/* ---------- 目录大纲：文件夹 → 文件，每个文件一句话作用（只从代码本身抽，抽不到就留空） ---------- */

function summaryOf(root, fileRel, fileNotes = {}) {
  /* 只有一份"文件一句话"实现（describeFileRaw，锚定文件头）：两个实现各走一套必然漂移，
   * 0.1.2 测评 P1-4 的假说明就是全文找注释惹的。AI 明确写的文件说明优先。 */
  const manual = fileNotes && (fileNotes[fileRel] || fileNotes[normRel(fileRel)]);
  return String(manual || '').trim() || describeFile(root, fileRel);
}

/** 目录大纲：按文件夹分组，每个文件带"一句话作用 + 归属功能 + 依赖/被依赖"，供面板做清晰分类。 */
/**
 * 文件树布局（用户 2026-12-11 定稿）：左列功能，右列**文件树**。
 * - 不画"根目录"这一行：工作目录就是根，画它只是噪音；
 * - 根下的目录/文件直接开头，按路径段逐级缩进，一直展开到单个文件；
 * - 边只连「文件 → 它所属的功能」，文件之间的依赖不默认画（只给数据，点选时才亮）。
 */
export function treeLayout(root, explain, graph) {
  const caps = (explain && explain.capabilities) || [];
  const catalog = graph.catalog || buildCatalog(root, explain, graph);
  const files = catalog.folders.flatMap((folder) => folder.files);

  const depthOf = (cap) => {
    let depth = 0;
    let cur = cap;
    const seen = new Set();
    while (cur && cur.parent && !seen.has(cur.id) && depth < 8) {
      seen.add(cur.id);
      const parent = caps.find((item) => item.id === cur.parent);
      if (!parent) break;
      cur = parent;
      depth += 1;
    }
    return depth;
  };
  const capList = [...caps].sort((a, b) => (depthOf(a) - depthOf(b)) || a.name.localeCompare(b.name));
  const fileList = [...files].sort((a, b) => a.path.localeCompare(b.path));

  /* 树行：目录与文件都算一行，按路径顺序、按段数缩进；不生成根节点 */
  const rows = [];
  const seenDirs = new Set();
  for (const file of fileList) {
    const parts = normRel(file.path).split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const dirPath = parts.slice(0, i).join('/');
      if (seenDirs.has(dirPath)) continue;
      seenDirs.add(dirPath);
      rows.push({ kind: 'dir', path: dirPath, label: `${parts[i - 1]}/`, depth: i - 1 });
    }
    rows.push({ kind: 'file', path: file.path, label: parts[parts.length - 1], depth: parts.length - 1, kindLabel: file.kindLabel || '', summary: file.summary || '' });
  }

  const COL = { cap: 30, tree: 400 };
  const W = { cap: 320, tree: 560 };
  const rowH = 30;
  const top = 44;
  const nodes = [
    ...capList.map((cap, index) => ({ id: `cap:${cap.id}`, kind: 'cap', label: cap.name, depth: depthOf(cap), x: COL.cap, y: top + index * rowH, w: W.cap, h: 24 })),
    ...rows.map((row, index) => ({
      id: row.kind === 'dir' ? `dir:${row.path}` : `file:${row.path}`,
      kind: row.kind,
      label: row.label,
      path: row.path,
      depth: row.depth,
      kindLabel: row.kindLabel || '',
      summary: row.summary || '',
      x: COL.tree + row.depth * 18,
      y: top + index * rowH,
      w: W.tree - row.depth * 18,
      h: 24,
    })),
  ];

  const edges = [];
  for (const file of fileList) {
    for (const cap of leafOwners(caps, file.path)) edges.push({ from: `file:${file.path}`, to: `cap:${cap.id}`, kind: 'owns' });
  }
  const deps = {};
  for (const file of fileList) {
    deps[`file:${file.path}`] = { importsOut: file.importsOut, importsIn: file.importsIn };
  }
  return {
    nodes,
    edges,
    deps,
    columns: COL,
    width: COL.tree + W.tree + 30,
    height: top + Math.max(capList.length, rows.length) * rowH + 40,
    stats: { caps: capList.length, dirs: seenDirs.size, files: fileList.length, owns: edges.length },
  };
}

/* ---------- 水平分层文件树（0.1.2 定稿）：根下一列 → 逐级拆到文件 → 最右连功能 ---------- */

/** 文件索引（路径 → mtime）：覆盖**全部文件**（含文档/配置），与文件树口径一致。 */
export function buildFileIndex(root) {
  const index = {};
  for (const entry of scanAllFiles(root)) {
    try { index[entry.path] = fs.statSync(path.join(root, entry.path)).mtimeMs; } catch { /* 读不到就不记 */ }
  }
  return index;
}

/** 与上一次索引对比，给出 新增 / 删除 / 修改。 */
export function diffFileIndex(prev, next) {
  const added = [];
  const removed = [];
  const changed = [];
  for (const [file, mtime] of Object.entries(next || {})) {
    if (!(file in (prev || {}))) added.push(file);
    else if (prev[file] !== mtime) changed.push(file);
  }
  for (const file of Object.keys(prev || {})) if (!(file in (next || {}))) removed.push(file);
  return { added, removed, changed, total: added.length + removed.length + changed.length };
}

const STATUS_COLOR = { done: 'ok', current: 'brand', pending: 'muted', fail: 'err', reopened: 'warn' };

/**
 * 分层文件树：同一列里文件夹与文件混排（文件夹在前），下一级开新列，直到单文件；最右一列是功能。
 * - 每个目录节点带解释（`explain.dirNotes[目录]`；没写就标 needsLabel，面板提示 AI 补）；
 * - 每个文件带进度状态与颜色键（绿=改好 / 灰=未完成 / 蓝=进行中 / 红=检查失败）；
 * - 正交路由：**每条边在列间占一个独立通道**，所以任意两条线段都不共线（只可能交叉，不会重叠）。
 */
export function layeredTree(root, explain, graph, plan) {
  const caps = (explain && explain.capabilities) || [];
  const catalog = graph.catalog || buildCatalog(root, explain, graph);
  const files = catalog.folders.flatMap((folder) => folder.files);
  const dirNotes = (explain && explain.dirNotes) || {};
  const tasks = (plan && plan.tasks) || [];
  const currentId = plan && plan.current;
  const statusOf = (filePath) => {
    const owners = tasks.filter((task) => (task.intendedFiles || []).some((file) => normRel(file) === filePath || filePath.startsWith(`${normRel(file).replace(/\/*$/, '')}/`)));
    if (!owners.length) return 'pending';
    if (owners.some((task) => task.id === currentId && !task.done && !task.skipped)) return 'current';
    if (owners.some((task) => task.reopened)) return 'reopened';
    if (owners.every((task) => task.done || task.skipped)) return (plan && plan.checksPassed === false ? 'fail' : 'done');
    return 'pending';
  };

  /* 建树：目录节点 + 文件节点，按路径段挂父子 */
  const nodeByPath = new Map();
  const ensureDir = (dirPath) => {
    if (!dirPath) return null;
    if (nodeByPath.has(dirPath)) return nodeByPath.get(dirPath);
    const parentPath = dirPath.includes('/') ? dirPath.slice(0, dirPath.lastIndexOf('/')) : '';
    const parent = ensureDir(parentPath);
    const node = { path: dirPath, kind: 'dir', label: `${dirPath.split('/').pop()}/`, level: parent ? parent.level + 1 : 0, children: [], summary: String(dirNotes[dirPath] || ''), needsLabel: !dirNotes[dirPath], parent: parentPath };
    if (parent) parent.children.push(node);
    nodeByPath.set(dirPath, node);
    return node;
  };
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    const parts = normRel(file.path).split('/');
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
    const parent = ensureDir(parentPath);
    const status = statusOf(normRel(file.path));
    const node = { path: file.path, kind: 'file', label: parts[parts.length - 1], level: parent ? parent.level + 1 : 0, children: [], summary: file.summary || '', kindLabel: file.kindLabel || '', status, color: STATUS_COLOR[status] || 'muted', needsLabel: false, parent: parentPath };
    if (parent) parent.children.push(node);
    nodeByPath.set(file.path, node);
  }
  const roots = [...nodeByPath.values()].filter((node) => !node.parent).sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : (a.kind === 'dir' ? -1 : 1)));
  for (const node of nodeByPath.values()) {
    node.children.sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : (a.kind === 'dir' ? -1 : 1)));
    /* 目录颜色 = 子项汇总：有红则红、有蓝则蓝、全绿则绿、否则灰 */
    if (node.kind === 'dir') {
      const colors = [];
      const walk = (item) => { for (const child of item.children) { if (child.kind === 'dir') walk(child); else colors.push(child.color); } };
      walk(node);
      node.color = colors.includes('err') ? 'err' : colors.includes('brand') ? 'brand' : (colors.length && colors.every((c) => c === 'ok') ? 'ok' : 'muted');
    }
  }

  /* 分列布局：列 x 按层级；同列节点按 y 排；列间通道宽 = 6 + 该列边数 * 5（每条边独立通道 → 不共线） */
  const COL_W = 200;
  const ROW_H = 28;
  const TOP = 44;
  const nodes = [];
  const levelRows = new Map();
  const place = (node) => {
    const rows = levelRows.get(node.level) || 0;
    levelRows.set(node.level, rows + 1);
    node.x = 30 + node.level * COL_W;
    node.y = TOP + rows * ROW_H;
    node.w = COL_W - 24;
    node.h = 22;
    nodes.push(node);
    for (const child of node.children) place(child);
  };
  for (const root of roots) place(root);

  const edges = [];
  for (const node of nodes) {
    for (const child of node.children) edges.push({ from: node.path, to: child.path, kind: 'tree' });
  }
  const capList = [...caps].sort((a, b) => a.name.localeCompare(b.name));
  const maxLevel = Math.max(0, ...[...levelRows.keys()]);
  const capX = 30 + (maxLevel + 1) * COL_W;
  const capNodes = capList.map((cap, index) => ({ path: `cap:${cap.id}`, id: `cap:${cap.id}`, kind: 'cap', label: cap.name, x: capX, y: TOP + index * ROW_H, w: COL_W - 24, h: 22, level: maxLevel + 1 }));
  for (const file of files) {
    for (const cap of leafOwners(caps, normRel(file.path))) edges.push({ from: normRel(file.path), to: `cap:${cap.id}`, kind: 'owns' });
  }

  /* 统一路由：每条边在源节点上占一个"出端口"、在目标节点上占一个"入端口"（按该节点进出数量均分高度），
   * 竖线占**全局唯一**通道 x（每条边错开 4px）。于是：竖线不共线；横线只在所属节点的端口 y 上，且同一 y 的横线
   * 分处不同列宽区间 → 任意两条线段不可能重叠（只可能交叉）。 */
  const outCount = new Map();
  const inCount = new Map();
  const outSeen = new Map();
  const inSeen = new Map();
  const edgeList = [];
  for (const node of nodes) for (const child of node.children) edgeList.push({ from: node.path, to: child.path, kind: 'tree' });
  for (const file of files) {
    for (const cap of leafOwners(caps, normRel(file.path))) {
      edgeList.push({ from: normRel(file.path), to: `cap:${cap.id}`, kind: 'owns' });
    }
  }
  for (const edge of edgeList) {
    outCount.set(edge.from, (outCount.get(edge.from) || 0) + 1);
    inCount.set(edge.to, (inCount.get(edge.to) || 0) + 1);
  }
  let channel = 0;
  const gapUsed = new Map();
  const routes = [];
  for (const edge of edgeList) {
    const fromNode = nodeByPath.get(edge.from) || capNodes.find((node) => node.id === edge.from);
    const toNode = nodeByPath.get(edge.to) || capNodes.find((node) => node.id === edge.to);
    if (!fromNode || !toNode) continue;
    const oIndex = outSeen.get(edge.from) || 0;
    outSeen.set(edge.from, oIndex + 1);
    const iIndex = inSeen.get(edge.to) || 0;
    inSeen.set(edge.to, iIndex + 1);
    /* 端口错开两层：节点内按进出序号，跨列再加"层级微偏移"——不同列同一行也不会落到同一个 y */
    const y1 = fromNode.y + fromNode.h * 0.32 + (fromNode.level || 0) * 1.4 + oIndex * 0.9;
    const y2 = toNode.y + toNode.h * 0.66 + (toNode.level || 0) * 1.4 + iIndex * 0.9;
    const x1 = fromNode.x + fromNode.w;
    const x2 = toNode.x;
    /* 通道放在"源列与目标列之间的空隙"里，每条边在空隙内独占一个 x（步长 3px，空隙宽 200 够用） */
    const gap = Math.max(0, fromNode.level || 0);
    const used = gapUsed.get(gap) || 0;
    gapUsed.set(gap, used + 1);
    channel += 1;
    const midX = 30 + gap * COL_W + COL_W - 18 - used * 3;
    routes.push({
      from: edge.from, to: edge.to, kind: edge.kind,
      color: toNode.color || (edge.kind === 'owns' ? 'brand' : 'muted'),
      points: [{ x: x1, y: y1 }, { x: midX, y: y1 }, { x: midX, y: y2 }, { x: x2, y: y2 }],
    });
  }

  /* 自校验：任意两条线段不得共线（重叠） */
  const segments = [];
  for (const route of routes) {
    for (let i = 0; i < route.points.length - 1; i += 1) {
      const a = route.points[i];
      const b = route.points[i + 1];
      segments.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    }
  }
  const overlaps = [];
  for (let i = 0; i < segments.length; i += 1) {
    for (let j = i + 1; j < segments.length; j += 1) {
      const s = segments[i];
      const t = segments[j];
      const sVert = s.x1 === s.x2;
      const tVert = t.x1 === t.x2;
      if (sVert !== tVert) continue;
      if (sVert && s.x1 === t.x1) {
        const [a1, a2] = [Math.min(s.y1, s.y2), Math.max(s.y1, s.y2)];
        const [b1, b2] = [Math.min(t.y1, t.y2), Math.max(t.y1, t.y2)];
        if (a1 < b2 && b1 < a2) overlaps.push([i, j]);
      }
      if (!sVert && s.y1 === t.y1) {
        const [a1, a2] = [Math.min(s.x1, s.x2), Math.max(s.x1, s.x2)];
        const [b1, b2] = [Math.min(t.x1, t.x2), Math.max(t.x1, t.x2)];
        if (a1 < b2 && b1 < a2) overlaps.push([i, j]);
      }
    }
  }

  const rows = Math.max(...[...levelRows.values()], capNodes.length, 1);
  return {
    nodes: [...nodes.map((node) => ({ id: node.path, kind: node.kind, label: node.label, path: node.path, level: node.level, x: node.x, y: node.y, w: node.w, h: node.h, summary: node.summary, needsLabel: node.needsLabel, kindLabel: node.kindLabel, status: node.status, color: node.color })), ...capNodes],
    routes,
    stats: { files: files.length, dirs: [...nodeByPath.values()].filter((node) => node.kind === 'dir').length, caps: caps.length, edges: routes.length, overlaps: overlaps.length, unlabeledDirs: [...nodeByPath.values()].filter((node) => node.kind === 'dir' && node.needsLabel).length },
    width: capX + COL_W + 20,
    height: TOP + rows * ROW_H + 30,
    overlapFree: overlaps.length === 0,
  };
}

/* ---------- 0.1.2 终版：扫全文件 + 逐项解释 + 避让路由 ---------- */

const SKIP_ANY = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'vendor', '__pycache__', '.venv', 'venv', '.cache', '.pairforge', '.tmp-tests', '.acl-reports', 'coverage']);
const TEXT_EXT = ['.mjs', '.js', '.cjs', '.jsx', '.ts', '.tsx', '.json', '.md', '.yml', '.yaml', '.txt', '.toml', '.ini', '.css', '.html', '.svg'];

/** 扫全所有文件（不只是代码）：文档/配置/资源都进树；跳过 node_modules 等噪音目录。
 * 不缓存：文件增删必须立刻反映（缓存 2 秒会让"删掉的文件还在树上"，用户明确要求实时）。
 * 真正贵的是逐文件读内容，那一层有 describeFile 的 mtime 缓存兜着。 */
export function scanAllFiles(root, limit = 240) {
  const found = [];
  const walk = (dir, level) => {
    if (found.length >= limit || level > 6) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (found.length >= limit) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!SKIP_ANY.has(entry.name)) walk(full, level + 1); continue; }
      let size = 0;
      let mtime = 0;
      try { const st = fs.statSync(full); size = st.size; mtime = st.mtimeMs; } catch { /* ignore */ }
      found.push({ path: normRel(path.relative(root, full)), size, mtime });
    }
  };
  walk(root, 0);
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

/** 一句话解释：代码取头注释 → 文档取首标题/首行 → 配置取前两个键 → 资源报类型与大小。 */
/** 文件说明缓存（按 mtime 失效）：面板每 2 秒刷新时不再逐个重读文件内容。 */
const DESC_CACHE = new Map();

/** 文件说明：带 mtime 缓存（面板每 2 秒刷新时不再逐个重读文件内容）。 */
/** 功能层级树：按 capability.parent 嵌套（无父或有环的落到顶层），供右侧功能树折叠渲染。 */
export function buildCapabilityTree(caps) {
  const list = Array.isArray(caps) ? caps : [];
  const byId = new Map();
  const nodes = list.map((cap) => {
    const node = {
      id: String(cap.id || cap.name || ''),
      name: cap.name || String(cap.id || ''),
      plain: cap.plain || '',
      files: Array.isArray(cap.files) ? cap.files.map(String) : [],
      parent: cap.parent ? String(cap.parent) : '',
      children: [],
    };
    byId.set(node.id, node);
    return node;
  });
  const roots = [];
  const groupNodes = new Map();
  const groupNode = (name) => {
    const key = `group:${name}`;
    if (!groupNodes.has(key)) {
      const node = { id: key, name, plain: '', files: [], parent: '', children: [], isGroup: true };
      groupNodes.set(key, node);
      roots.push(node);
    }
    return groupNodes.get(key);
  };
  for (const node of nodes) {
    const parent = node.parent ? byId.get(node.parent) : null;
    if (parent && parent !== node) { parent.children.push(node); continue; }
    /* 没有 parent 的按 group 归一层（图谱里 group 就是"面板/引擎/质量"这类分层）。 */
    const cap = list.find((c) => String(c.id || c.name || '') === node.id);
    const groupName = cap && cap.group ? String(cap.group) : '';
    if (groupName) groupNode(groupName).children.push(node);
    else roots.push(node);
  }
  /* 防环：把自身可达的父链再挂一次会死循环，这里最多走 64 层。 */
  const walk = (node, depth) => {
    if (depth > 64) return;
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  return { roots, count: nodes.length };
}

export function describeFile(root, rel) {
  let mtime = 0;
  try { mtime = fs.statSync(path.join(root, rel)).mtimeMs; } catch { mtime = 0; }
  const cacheKey = `${root}|${rel}|${mtime}`;
  const hit = DESC_CACHE.get(cacheKey);
  if (hit !== undefined) return hit;
  const text = describeFileRaw(root, rel);
  DESC_CACHE.set(cacheKey, text);
  return text;
}

/**
 * 取"文件头注释"的一句话（报告 P1-4）：只认**文件开头**的块注释或连续行注释。
 * 旧实现是全文找第一个 `/*…*\/`，于是 vite.config.ts 里 glob 的 `/*` 与 `*\/`
 * 被当成块注释，面板显示 `'] },` 这种假说明——图谱必须真实，宁可不写。
 */
function headComment(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  /* 跳过 shebang 与开头空行；注释必须紧贴文件头，中间隔着代码就不算。 */
  const head = text.replace(/^(#![^\n]*\n|\s*\n)+/, '');
  const block = head.match(/^\/\*([\s\S]*?)\*\//);
  if (block) {
    const first = block[1].split('\n').map((line) => line.replace(/^\s*\*\s?/, '').trim()).find(Boolean) || '';
    const sentence = first.split(/[。；：]/)[0].trim();
    if (sentence.length >= 2) return sentence.slice(0, 60);
  }
  /* 行注释只认文件起始连续的一段 //；遇到第一行非注释就停。 */
  const lines = [];
  for (const line of head.split('\n')) {
    /* TS 的三斜线指令（/// <reference …>）是指令不是说明，跳过但不算"文件头结束"。 */
    if (/^\s*\/\/\//.test(line)) continue;
    const hit = line.match(/^\s*\/\/(.*)$/);
    if (!hit) break;
    const content = hit[1].trim();
    if (content) lines.push(content);
  }
  const sentence = (lines[0] || '').split(/[。；：]/)[0].trim();
  return sentence.length >= 2 ? sentence.slice(0, 60) : '';
}

function describeFileRaw(root, rel) {
  const ext = path.extname(rel).toLowerCase();
  let size = 0;
  try { size = fs.statSync(path.join(root, rel)).size; } catch { size = 0; }
  const kb = Math.max(1, Math.round(size / 1024));
  let raw = '';
  if (TEXT_EXT.includes(ext)) {
    try { raw = fs.readFileSync(path.join(root, rel), 'utf8').slice(0, 4000); } catch { raw = ''; }
  }
  const comment = headComment(raw);
  if (comment) return comment;
  if (ext === '.md') {
    const heading = (raw.match(/^#{1,3}\s+(.+)$/m) || [])[1];
    if (heading) return heading.trim().slice(0, 60);
  }
  if (ext === '.json') {
    try {
      const parsed = JSON.parse(raw);
      const keys = Object.keys(parsed || {}).slice(0, 3);
      if (keys.length) return `配置项：${keys.join('、')}`.slice(0, 60);
    } catch { /* 坏 json 就不描述 */ }
  }
  if (['.yml', '.yaml', '.toml', '.ini'].includes(ext)) {
    /* 键值形式：key: ... ；列表形式：- key: ...（cordis.patch.yml 这种就是列表） */
    const key = (raw.match(/^\s*-?\s*([A-Za-z0-9_.-]+)\s*[:=]/m) || [])[1];
    if (key) return `配置项：${key}…`.slice(0, 60);
  }
  if (ext === '.svg') return `矢量图标（${kb} KB）`.slice(0, 60);
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico'].includes(ext)) return `图片资源（${kb} KB）`.slice(0, 60);
  if (['.woff', '.woff2', '.ttf', '.otf'].includes(ext)) return `字体文件（${kb} KB）`.slice(0, 60);
  const found = [...raw.matchAll(/export\s+(?:async\s+)?(?:function|const|class)\s+([A-Za-z_$][\w$]*)/g)].map((hit) => hit[1]);
  if (found.length) return `导出 ${found.slice(0, 3).join('、')}${found.length > 3 ? ' 等' : ''}`.slice(0, 60);
  if (/^(index\.js|client\.js|bin\/pf\.mjs)$/.test(normRel(rel))) return '入口文件';
  /* 实在取不到文本（二进制/未知类型）：如实报类型与大小，不再一律算"缺说明"。 */
  if (!raw) return `${ext ? ext.replace('.', '').toUpperCase() : '二进制'} 文件（${kb} KB）`.slice(0, 60);
  return '';
}

/** 目录解释：优先 dirNotes，否则用目录内容自动归纳（只陈述事实，不编功能）。 */
export function describeDir(dirPath, filesInDir, dirNotes) {
  const note = String((dirNotes || {})[dirPath] || '').trim();
  if (note) return note;
  const names = filesInDir.map((file) => file.path.split('/').pop()).slice(0, 4);
  const subdirs = new Set(filesInDir.map((file) => file.path.slice(dirPath.length + 1).split('/')[0]).filter((seg) => seg.includes('/') || seg === ''));
  return `含 ${filesInDir.length} 个文件${names.length ? `：${names.join('、')}${filesInDir.length > names.length ? '…' : ''}` : ''}${subdirs.size ? '' : ''}`;
}

/**
 * 分层文件树（终版）：列 0 = 根下条目（文件夹与文件混排），列 N = 子项，末列 = 文件，最右 = 功能。
 * 路由：源卡右边 → 本列间通道（独立 x）→ 卡片下方走廊（独立 y）→ 目标列间通道（独立 x）→ 目标卡左边。
 * 卡片是障碍物；自检：① 任意两段不共线重叠 ② 任何线段不进入任何卡片矩形。
 */
export function buildProjectTree(root, explain, plan) {
  const dirNotes = (explain && explain.dirNotes) || {};
  const caps = (explain && explain.capabilities) || [];
  const all = scanAllFiles(root);

  const tasks = (plan && plan.tasks) || [];
  const currentId = plan && plan.current;
  const statusOf = (rel) => {
    const owners = tasks.filter((task) => (task.intendedFiles || []).some((file) => {
      const target = normRel(file).replace(/\/*$/, '');
      return rel === normRel(file) || rel.startsWith(`${target}/`);
    }));
    if (!owners.length) return 'pending';
    if (owners.some((task) => task.id === currentId && !task.done && !task.skipped)) return 'current';
    if (owners.some((task) => task.reopened)) return 'reopened';
    if (owners.every((task) => task.done || task.skipped)) return (plan && plan.checksPassed === false ? 'fail' : 'done');
    return 'pending';
  };

  const nodeByPath = new Map();
  const ensureDir = (dirPath) => {
    if (!dirPath) return null;
    if (nodeByPath.has(dirPath)) return nodeByPath.get(dirPath);
    const parentPath = dirPath.includes('/') ? dirPath.slice(0, dirPath.lastIndexOf('/')) : '';
    const parent = ensureDir(parentPath);
    const node = { path: dirPath, kind: 'dir', label: `${dirPath.split('/').pop()}/`, level: parent ? parent.level + 1 : 0, children: [], parent: parentPath };
    if (parent) parent.children.push(node);
    nodeByPath.set(dirPath, node);
    return node;
  };
  for (const file of all) {
    const parts = file.path.split('/');
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
    const parent = ensureDir(parentPath);
    const status = statusOf(file.path);
    const node = {
      path: file.path, kind: 'file', label: parts[parts.length - 1],
      level: parent ? parent.level + 1 : 0, children: [], parent: parentPath,
      summary: summaryOf(root, file.path, (explain && explain.fileNotes) || {}), status, color: STATUS_COLOR[status] || 'muted',
      kindLabel: (() => { const kind = kindOf(file.path); return { code: '代码', doc: '文档', config: '配置', test: '测试', asset: '资源', script: '脚本' }[kind] || kind; })(),
      size: file.size,
    };
    if (parent) parent.children.push(node);
    nodeByPath.set(file.path, node);
  }
  /* 目录解释 + 目录颜色 */
  for (const node of [...nodeByPath.values()].filter((item) => item.kind === 'dir')) {
    const inside = all.filter((file) => file.path.startsWith(`${node.path}/`));
    node.summary = describeDir(node.path, inside, dirNotes);
    node.needsLabel = !String(dirNotes[node.path] || '').trim();
    const colors = inside.map((file) => nodeByPath.get(file.path)).filter(Boolean).map((file) => file.color);
    node.color = colors.includes('err') ? 'err' : colors.includes('brand') ? 'brand' : (colors.length && colors.every((c) => c === 'ok') ? 'ok' : 'muted');
  }
  const roots = [...nodeByPath.values()].filter((node) => !node.parent)
    .sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : (a.kind === 'dir' ? -1 : 1)));
  for (const node of nodeByPath.values()) node.children.sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : (a.kind === 'dir' ? -1 : 1)));

  /* 布局：列宽固定、列间距留通道；行高 34 */
  const COL = 260;
  const GAP = 170;
  const ROW = 34;
  const TOP = 48;
  const CARD_H = 26;
  const levelRows = new Map();
  const place = (node) => {
    const row = levelRows.get(node.level) || 0;
    levelRows.set(node.level, row + 1);
    node.x = 24 + node.level * (COL + GAP);
    node.y = TOP + row * ROW;
    node.w = COL;
    node.h = CARD_H;
    for (const child of node.children) place(child);
  };
  roots.forEach(place);
  const maxLevel = Math.max(0, ...[...levelRows.keys()]);
  const capList = [...caps].sort((a, b) => a.name.localeCompare(b.name));
  const capX = 24 + (maxLevel + 1) * (COL + GAP);
  const capNodes = capList.map((cap, index) => ({
    id: `cap:${cap.id}`, kind: 'cap', label: cap.name, level: maxLevel + 1,
    x: capX, y: TOP + index * ROW, w: COL, h: CARD_H,
  }));

  /* 边：树边 + 文件→功能 */
  const edges = [];
  for (const node of nodeByPath.values()) for (const child of node.children) edges.push({ from: node.path, to: child.path, kind: 'tree' });
  for (const file of all) {
    for (const cap of leafOwners(caps, file.path)) edges.push({ from: file.path, to: `cap:${cap.id}`, kind: 'owns' });
  }
  const byId = new Map();
  for (const node of nodeByPath.values()) byId.set(node.path, node);
  for (const node of capNodes) byId.set(node.id, node);

  const cards = [...nodeByPath.values(), ...capNodes];
  const cardRect = (node) => ({ x1: node.x, y1: node.y, x2: node.x + node.w, y2: node.y + node.h });
  const rowsUsed = Math.max(...[...levelRows.values()], capNodes.length, 1);
  const corridorBase = TOP + rowsUsed * ROW + 24;

  const portOf = (node, index, count) => node.y + (node.h * (index + 1)) / (count + 1);
  const outIdx = new Map();
  const inIdx = new Map();
  const outTot = new Map();
  const inTot = new Map();
  const laneUsedA = new Map();
  const laneUsedB = new Map();
  for (const edge of edges) {
    outTot.set(edge.from, (outTot.get(edge.from) || 0) + 1);
    inTot.set(edge.to, (inTot.get(edge.to) || 0) + 1);
  }
  const routes = [];
  edges.forEach((edge, edgeIndex) => {
    const a = byId.get(edge.from);
    const b = byId.get(edge.to);
    if (!a || !b) return;
    const oi = outIdx.get(edge.from) || 0;
    outIdx.set(edge.from, oi + 1);
    const ii = inIdx.get(edge.to) || 0;
    inIdx.set(edge.to, ii + 1);
    const y1 = portOf(a, oi, outTot.get(edge.from) || 1);
    const y2 = portOf(b, ii, inTot.get(edge.to) || 1);
    /* 通道 x 按"列间隙"独立计数：同一间隙内的每条边独占一个 x，跨间隙互不影响 */
    const laneGapA = laneUsedA.get(a.level || 0) || 0;
    laneUsedA.set(a.level || 0, laneGapA + 1);
    const laneGapB = laneUsedB.get(b.level || 0) || 0;
    laneUsedB.set(b.level || 0, laneGapB + 1);
    const laneA = a.x + a.w + 10 + laneGapA * 4;
    const laneB = b.x - 10 - laneGapB * 4;
    const corridorY = corridorBase + edgeIndex * 7;
    routes.push({
      from: edge.from, to: edge.to, kind: edge.kind,
      color: b.color || 'muted',
      points: [
        { x: a.x + a.w, y: y1 }, { x: laneA, y: y1 }, { x: laneA, y: corridorY },
        { x: laneB, y: corridorY }, { x: laneB, y: y2 }, { x: b.x, y: y2 },
      ],
    });
  });

  /* 自检：共线重叠 + 穿卡片 */
  const segs = [];
  for (const route of routes) {
    for (let i = 0; i < route.points.length - 1; i += 1) segs.push({ x1: route.points[i].x, y1: route.points[i].y, x2: route.points[i + 1].x, y2: route.points[i + 1].y });
  }
  let overlaps = 0;
  for (let i = 0; i < segs.length; i += 1) {
    for (let j = i + 1; j < segs.length; j += 1) {
      const s = segs[i]; const t = segs[j];
      const sV = s.x1 === s.x2; const tV = t.x1 === t.x2;
      if (sV !== tV) continue;
      if (sV && s.x1 === t.x1) {
        const [a1, a2] = [Math.min(s.y1, s.y2), Math.max(s.y1, s.y2)];
        const [b1, b2] = [Math.min(t.y1, t.y2), Math.max(t.y1, t.y2)];
        if (a1 < b2 && b1 < a2) overlaps += 1;
      } else if (!sV && s.y1 === t.y1) {
        const [a1, a2] = [Math.min(s.x1, s.x2), Math.max(s.x1, s.x2)];
        const [b1, b2] = [Math.min(t.x1, t.x2), Math.max(t.x1, t.x2)];
        if (a1 < b2 && b1 < a2) overlaps += 1;
      }
    }
  }
  let crossings = 0;
  const rects = cards.map(cardRect);
  for (const seg of segs) {
    const sV = seg.x1 === seg.x2;
    for (const rect of rects) {
      const inside = sV
        ? seg.x1 > rect.x1 + 1 && seg.x1 < rect.x2 - 1 && Math.max(Math.min(seg.y1, seg.y2), rect.y1) < Math.min(Math.max(seg.y1, seg.y2), rect.y2)
        : seg.y1 > rect.y1 + 1 && seg.y1 < rect.y2 - 1 && Math.max(Math.min(seg.x1, seg.x2), rect.x1) < Math.min(Math.max(seg.x1, seg.x2), rect.x2);
      if (inside) crossings += 1;
    }
  }

  const nodes = cards.map((node) => ({
    id: node.kind === 'cap' ? node.id : node.path,
    kind: node.kind, label: node.label, path: node.path || null, level: node.level || 0,
    x: node.x, y: node.y, w: node.w, h: node.h,
    summary: node.summary || '', needsLabel: node.needsLabel === true,
    kindLabel: node.kindLabel || '', status: node.status || '', color: node.color || 'muted',
  }));
  return {
    nodes, routes,
    stats: {
      files: all.length, dirs: [...nodeByPath.values()].filter((node) => node.kind === 'dir').length,
      caps: caps.length, edges: routes.length, overlaps, cardCrossings: crossings,
      unlabeledDirs: [...nodeByPath.values()].filter((node) => node.kind === 'dir' && node.needsLabel).length,
      unlabeledFiles: [...nodeByPath.values()].filter((node) => node.kind === 'file' && !node.summary).length,
    },
    width: capX + COL + 30,
    height: corridorBase + routes.length * 7 + 40,
    overlapFree: overlaps === 0,
    cardFree: crossings === 0,
  };
}

/* ---------- 思维导图（tidy 子树布局 + 水平三次贝塞尔） ---------- */

/**
 * buildMindTree：真正的思维导图布局。
 * - **tidy 子树**：每个节点占据其子树的整条垂直带（叶子按行高堆叠，父节点居中于子树带），
 *   于是兄弟永不重叠、边也不会穿过任何卡片（边只在列间空隙里走）；
 * - **水平三次贝塞尔**：`M x1,y1 C x1+dx,y1 x2-dx,y2 x2,y2`，控制点水平，形成平顺 S 形；
 * - 折叠集合（folded）里的节点不展开子节点；
 * - 每个节点带 depth / 分支色 / 属性 / 状态 / 一句话说明（说明给悬浮小窗用）。
 */
export function buildMindTree(root, explain, plan, folded = []) {
  const dirNotes = (explain && explain.dirNotes) || {};
  const caps = (explain && explain.capabilities) || [];
  const all = scanAllFiles(root);
  const foldSet = new Set(folded.map(String));
  const tasks = (plan && plan.tasks) || [];
  const currentId = plan && plan.current;
  const statusOf = (rel) => {
    const owners = tasks.filter((task) => (task.intendedFiles || []).some((file) => {
      const target = normRel(file).replace(/\/*$/, '');
      return rel === normRel(file) || rel.startsWith(`${target}/`);
    }));
    if (!owners.length) return 'pending';
    if (owners.some((task) => task.id === currentId && !task.done && !task.skipped)) return 'current';
    if (owners.every((task) => task.done || task.skipped)) return (plan && plan.checksPassed === false ? 'fail' : 'done');
    return 'pending';
  };

  const nodeMap = new Map();
  const ensureDir = (dirPath) => {
    if (!dirPath) return null;
    if (nodeMap.has(dirPath)) return nodeMap.get(dirPath);
    const parentPath = dirPath.includes('/') ? dirPath.slice(0, dirPath.lastIndexOf('/')) : '';
    const parent = ensureDir(parentPath);
    const node = { id: dirPath, path: dirPath, kind: 'dir', label: `${dirPath.split('/').pop()}/`, children: [], parentId: parent ? parent.id : '' };
    if (parent) parent.children.push(node);
    nodeMap.set(dirPath, node);
    return node;
  };
  for (const file of all) {
    const parts = file.path.split('/');
    const parent = ensureDir(parts.length > 1 ? parts.slice(0, -1).join('/') : '');
    const status = statusOf(file.path);
    const node = {
      id: file.path, path: file.path, kind: 'file', label: parts[parts.length - 1], children: [], parentId: parent ? parent.id : '',
      summary: summaryOf(root, file.path, (explain && explain.fileNotes) || {}), kindLabel: { code: '代码', doc: '文档', config: '配置', test: '测试', asset: '资源', script: '脚本' }[kindOf(file.path)] || '',
      status, color: STATUS_COLOR[status] || 'muted',
    };
    if (parent) parent.children.push(node);
    nodeMap.set(file.path, node);
  }
  for (const node of [...nodeMap.values()].filter((item) => item.kind === 'dir')) {
    const inside = all.filter((file) => file.path.startsWith(`${node.path}/`));
    node.summary = describeDir(node.path, inside, dirNotes);
    node.needsLabel = !String(dirNotes[node.path] || '').trim();
    const colors = inside.map((file) => nodeMap.get(file.path)).filter(Boolean).map((file) => file.color);
    node.color = colors.includes('err') ? 'err' : colors.includes('brand') ? 'brand' : (colors.length && colors.every((c) => c === 'ok') ? 'ok' : 'muted');
  }
  const roots = [...nodeMap.values()].filter((node) => !node.parentId)
    .sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : (a.kind === 'dir' ? -1 : 1)));
  for (const node of nodeMap.values()) node.children.sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : (a.kind === 'dir' ? -1 : 1)));

  /* tidy 布局：叶子递增 y，父节点取子节点 y 中点；深度决定 x */
  const COL = 220;
  const ROW = 30;
  const TOP = 40;
  const CARD_H = 24;
  let cursor = TOP;
  const visible = (node) => !foldSet.has(node.id);
  const walk = (node, depth) => {
    node.depth = depth;
    node.x = 24 + depth * COL;
    const kids = visible(node) ? node.children : [];
    if (!kids.length) {
      node.y = cursor;
      cursor += ROW;
    } else {
      const ys = kids.map((child) => walk(child, depth + 1));
      node.y = (ys[0] + ys[ys.length - 1]) / 2;
    }
    node.w = COL - 36;
    node.h = CARD_H;
    node.collapsed = foldSet.has(node.id) && node.children.length > 0;
    return node.y;
  };
  const rootYs = roots.map((node) => walk(node, 0));
  /* 功能节点：按 group 分层（分组 → 功能），可折叠；与文件的关系仍用 owns 连线表达。
   * 之前 21 条功能平铺成一列，等于没有结构——这里让它们跟目录一样有层级。 */
  const flat = [];
  const collect = (node) => { flat.push(node); if (visible(node)) node.children.forEach(collect); };
  roots.forEach(collect);
  const maxDepth = Math.max(0, ...flat.map((node) => node.depth));
  /* 列序（用户定的方向）：**文件树在最左 → 功能向左展开 → 分组在最右**，两边向中间靠拢。
   * 之前是"分组在中间、功能在最右"，读图要从中间往右找功能，再回头看左边文件，视线来回穿。 */
  const capColX = 24 + (maxDepth + 1) * COL;   /* 功能列 */
  const groupColX = capColX + COL;             /* 分组列（最右） */
  const capGroups = new Map();
  for (const cap of [...caps].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))) {
    const key = String(cap.group || '其他');
    if (!capGroups.has(key)) capGroups.set(key, []);
    capGroups.get(key).push(cap);
  }
  const capNodes = [];
  let capCursor = TOP;
  for (const [groupName, list] of capGroups) {
    const gid = `capgroup:${groupName}`;
    const gFolded = foldSet.has(gid);
    const groupNode = {
      id: gid, kind: 'capgroup', label: groupName, group: groupName, parentId: '', children: [],
      x: groupColX, y: capCursor, w: COL - 36, h: CARD_H, color: 'brand',
      collapsed: gFolded && list.length > 0, summary: `功能分组 · ${list.length} 条`,
    };
    capNodes.push(groupNode);
    if (gFolded) {
      /* 折叠也要把子节点挂到 children 上（只是不进 capNodes、不渲染）：
       * 否则 hasChildren 算成 false，客户端点击直接 return → 收起来就再也点不开（用户实测过的坑）。 */
      for (const cap of list) {
        groupNode.children.push({
          id: `cap:${cap.id}`, kind: 'cap', label: cap.name, group: groupName, parentId: gid, children: [],
          x: capColX, y: capCursor, w: COL - 36, h: CARD_H, color: 'brand', summary: cap.plain || '',
        });
      }
      capCursor += ROW;
      continue;
    }
    for (const cap of list) {
      const node = {
        id: `cap:${cap.id}`, kind: 'cap', label: cap.name, group: groupName, parentId: gid, children: [],
        x: capColX, y: capCursor, w: COL - 36, h: CARD_H, color: 'brand', summary: cap.plain || '',
      };
      capCursor += ROW;
      capNodes.push(node);
      groupNode.children.push(node);
    }
    const ys = groupNode.children.map((node) => node.y);
    if (ys.length) groupNode.y = (ys[0] + ys[ys.length - 1]) / 2;
  }

  const nodes = [...flat, ...capNodes];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const links = [];
  const bezier = (a, b) => {
    const x1 = a.x + a.w;
    const y1 = a.y + a.h / 2;
    const x2 = b.x;
    const y2 = b.y + b.h / 2;
    const dx = Math.max(8, (x2 - x1) / 2);
    return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  };
  /* 反向连线（分组在右、功能在左）：从分组的**左边**出发接到功能的**右边**。
   * 直接用 bezier(group, cap) 会把控制点往两侧外推，线会绕出去横穿文件树。 */
  const bezierBack = (a, b) => {
    const x1 = a.x;
    const y1 = a.y + a.h / 2;
    const x2 = b.x + b.w;
    const y2 = b.y + b.h / 2;
    const dx = Math.max(8, (x1 - x2) / 2);
    return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 - dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 + dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  };
  for (const node of flat) {
    if (!visible(node)) continue;
    for (const child of node.children) links.push({ from: node.id, to: child.id, kind: 'tree', color: child.color, d: bezier(node, child) });
  }
  /* 分组 → 功能的层级连线（方向从右往左，所以走 bezierBack） */
  for (const node of capNodes) {
    if (node.kind !== 'capgroup' || !visible(node)) continue;
    for (const child of node.children) links.push({ from: node.id, to: child.id, kind: 'tree', color: 'brand', d: bezierBack(node, child) });
  }
  for (const file of all) {
    for (const cap of leafOwners(caps, file.path)) {
      const from = byId.get(file.path);
      const to = byId.get(`cap:${cap.id}`);
      if (!from || !to) continue;
      links.push({ from: from.id, to: to.id, kind: 'owns', color: 'brand', d: bezier(from, to) });
    }
  }
  const usedRows = Math.max(1, (cursor - TOP) / ROW);
  return {
    nodes: nodes.map((node) => ({
      id: node.id, kind: node.kind, label: node.label, path: node.path || null, depth: node.depth || 0,
      parentId: node.parentId || '',
      x: node.x, y: node.y, w: node.w, h: node.h, color: node.color || 'muted', status: node.status || '',
      kindLabel: node.kindLabel || '', summary: node.summary || '', needsLabel: node.needsLabel === true,
      collapsed: node.collapsed === true, hasChildren: (node.children || []).length > 0,
    })),
    links,
    stats: {
      files: all.length, dirs: [...nodeMap.values()].filter((node) => node.kind === 'dir').length,
      caps: caps.length, links: links.length, maxDepth,
      collapsed: foldSet.size, unlabeledDirs: [...nodeMap.values()].filter((node) => node.kind === 'dir' && node.needsLabel).length,
      unlabeledFiles: [...nodeMap.values()].filter((node) => node.kind === 'file' && !node.summary).length,
    },
    width: 24 + (maxDepth + 3) * COL + 24,
    height: TOP + usedRows * ROW + 40,
  };
}

export function buildCatalog(root, explain, graph) {
  const capsByFile = new Map();
  for (const cap of (explain && explain.capabilities) || []) {
    for (const node of graph.nodes) {
      if (node.kind !== 'file' || !ownsFile(cap, node.path)) continue;
      capsByFile.set(node.path, [...(capsByFile.get(node.path) || []), cap.name]);
    }
  }
  const outByFile = new Map();
  const inByFile = new Map();
  for (const edge of graph.edges) {
    if (edge.kind !== 'import') continue;
    /* 边方向：from=被依赖者，to=依赖者。所以 to 的文件"依赖"from，from 的文件"被依赖"于 to。 */
    const dep = edge.from.replace(/^file:/, '');
    const user = edge.to.replace(/^file:/, '');
    outByFile.set(user, [...(outByFile.get(user) || []), dep]);
    inByFile.set(dep, [...(inByFile.get(dep) || []), user]);
  }
  const folders = new Map();
  for (const node of graph.nodes) {
    if (node.kind !== 'file') continue;
    const folder = folderOf(node.path);
    const bucket = folders.get(folder) || { path: folder, files: [] };
    bucket.files.push({
      path: node.path,
      name: node.path.split('/').pop(),
      summary: summaryOf(root, node.path, (explain && explain.fileNotes) || {}),
      caps: capsByFile.get(node.path) || [],
      importsOut: (outByFile.get(node.path) || []).sort(),
      importsIn: (inByFile.get(node.path) || []).sort(),
    });
    folders.set(folder, bucket);
  }
  const list = [...folders.values()]
    .map((folder) => ({ ...folder, files: folder.files.sort((a, b) => a.path.localeCompare(b.path)) }))
    .sort((a, b) => (a.path === '.' ? 1 : b.path === '.' ? -1 : a.path.localeCompare(b.path)));
  return { folders: list, stats: { folders: list.length, files: list.reduce((n, folder) => n + folder.files.length, 0) } };
}

/**
 * 卡片地图数据：项目里所有文件的扁平卡片视图（含文档、配置、资源；不只代码）。
 * 功能视图 / 目录视图 / 搜索 / 关注区都读这一份；依赖只取真实 import（来自 catalog）。
 */
export function buildCardFiles(root, explain, plan, catalog = null) {
  const all = scanAllFiles(root);
  const tasks = (plan && plan.tasks) || [];
  const currentId = plan && plan.current;
  const caps = (explain && explain.capabilities) || [];
  const fileNotes = (explain && explain.fileNotes) || {};
  const dirNotes = (explain && explain.dirNotes) || {};
  const catalogByPath = new Map();
  for (const folder of ((catalog && catalog.folders) || [])) {
    for (const file of folder.files || []) catalogByPath.set(normRel(file.path), file);
  }
  const statusOf = (rel) => {
    const owners = tasks.filter((task) => (task.intendedFiles || []).some((file) => {
      const target = normRel(file).replace(/\/*$/, '');
      return rel === normRel(file) || rel.startsWith(`${target}/`);
    }));
    if (!owners.length) return 'pending';
    if (owners.some((task) => task.id === currentId && !task.done && !task.skipped)) return 'current';
    if (owners.some((task) => task.reopened)) return 'reopened';
    if (owners.every((task) => task.done || task.skipped)) return (plan && plan.checksPassed === false ? 'fail' : 'done');
    return 'pending';
  };
  const files = all.map((entry) => {
    const rel = normRel(entry.path);
    const dirRaw = path.posix.dirname(rel);
    const dir = dirRaw === '.' ? '' : dirRaw;
    const cat = catalogByPath.get(rel) || {};
    const fileCaps = caps.filter((cap) => ownsFile(cap, rel)).map((cap) => ({ id: cap.id, name: cap.name, group: cap.group || '未分组' }));
    const kind = kindOf(rel);
    return {
      path: rel,
      name: rel.split('/').pop() || rel,
      dir,
      summary: summaryOf(root, rel, fileNotes),
      kind,
      kindLabel: FILE_KIND_LABEL[kind] || '代码',
      status: statusOf(rel),
      size: entry.size || 0,
      caps: fileCaps,
      importsOut: Array.isArray(cat.importsOut) ? cat.importsOut : [],
      importsIn: Array.isArray(cat.importsIn) ? cat.importsIn : [],
    };
  });
  const dirs = [...new Set(files.map((file) => file.dir).filter(Boolean))].sort()
    .map((dir) => ({ path: dir, name: dir.split('/').pop() || dir, summary: String(dirNotes[dir] || ''), needsLabel: !String(dirNotes[dir] || '').trim() }));
  return {
    files,
    dirs,
    stats: {
      files: files.length,
      dirs: dirs.length,
      caps: caps.length,
      unowned: files.filter((file) => !file.caps.length).length,
      unlabeled: files.filter((file) => !file.summary).length,
    },
  };
}

/* ---------- 三列分层布局：功能列 → 文件夹列 → 文件列（归属只连相邻列；真实依赖另画） ---------- */

/**
 * 用户要的"三者关联"：一屏看清「哪个功能 → 落在哪个文件夹 → 哪些文件」。
 * 功能列按层级排（父在前、子缩进），文件夹列按名字排，文件列按路径排——坐标确定，不抖。
 */
export function columnLayout(root, explain, graph) {
  const caps = (explain && explain.capabilities) || [];
  const catalog = graph.catalog || buildCatalog(root, explain, graph);
  const files = catalog.folders.flatMap((folder) => folder.files);
  const dirOf = (value) => {
    const parts = normRel(value).split('/');
    if (parts.length <= 1) return '.';
    return parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0];
  };
  const depthOf = (cap) => {
    let depth = 0;
    let cur = cap;
    const seen = new Set();
    while (cur && cur.parent && !seen.has(cur.id) && depth < 8) {
      seen.add(cur.id);
      const parent = caps.find((item) => item.id === cur.parent);
      if (!parent) break;
      cur = parent;
      depth += 1;
    }
    return depth;
  };

  const capList = [...caps].sort((a, b) => (depthOf(a) - depthOf(b)) || a.name.localeCompare(b.name));
  const dirList = [...new Set(files.map((file) => dirOf(file.path)))].sort();
  const fileList = [...files].sort((a, b) => a.path.localeCompare(b.path));

  const COL = { cap: 30, dir: 380, file: 720 };
  const W = { cap: 280, dir: 260, file: 340 };
  const rowH = 34;
  const top = 44;

  const nodes = [
    ...capList.map((cap, index) => ({ id: `cap:${cap.id}`, kind: 'cap', label: cap.name, depth: depthOf(cap), x: COL.cap, y: top + index * rowH, w: W.cap, h: 26 })),
    ...dirList.map((dir, index) => ({ id: `dir:${dir}`, kind: 'dir', label: dir === '.' ? '根目录' : `${dir}/`, x: COL.dir, y: top + index * rowH, w: W.dir, h: 26, fileCount: files.filter((file) => dirOf(file.path) === dir).length })),
    ...fileList.map((file, index) => ({ id: `file:${file.path}`, kind: 'file', label: file.name, path: file.path, kindLabel: file.kindLabel || '', x: COL.file, y: top + index * rowH, w: W.file, h: 26 })),
  ];

  const edges = [];
  for (const cap of caps) {
    for (const dir of dirList) {
      if (files.some((file) => dirOf(file.path) === dir && ownsFile(cap, file.path))) {
        edges.push({ from: `cap:${cap.id}`, to: `dir:${dir}`, kind: 'owns' });
      }
    }
  }
  for (const file of files) edges.push({ from: `dir:${dirOf(file.path)}`, to: `file:${file.path}`, kind: 'contains' });
  for (const edge of graph.edges) if (edge.kind === 'import') edges.push(edge);

  const rows = Math.max(capList.length, dirList.length, fileList.length);
  return {
    nodes,
    edges,
    columns: COL,
    width: COL.file + W.file + 30,
    height: top + rows * rowH + 40,
    stats: { caps: capList.length, dirs: dirList.length, files: fileList.length, owns: edges.filter((e) => e.kind === 'owns').length, imports: edges.filter((e) => e.kind === 'import').length },
  };
}

export const FILE_KINDS = ['code', 'doc', 'config', 'test', 'asset', 'script'];
export const FILE_KIND_LABEL = { code: '代码', doc: '文档', config: '配置', test: '测试', asset: '资源', script: '脚本' };

export function kindOf(fileRel, overrides = {}) {
  const rel = normRel(fileRel);
  const forced = overrides[rel];
  if (forced && FILE_KINDS.includes(forced)) return forced;
  const ext = path.extname(rel).toLowerCase();
  if (/(^|\/)(test|tests|__tests__)\//.test(rel) || /\.(test|spec)\.[^.]+$/.test(rel)) return 'test';
  if (['.md', '.txt', '.rst', '.adoc'].includes(ext)) return 'doc';
  if (['.json', '.yml', '.yaml', '.toml', '.ini', '.lock'].includes(ext)) return 'config';
  if (['.png', '.jpg', '.jpeg', '.svg', '.gif', '.webp', '.ico', '.wav', '.mp3', '.ogg', '.ttf', '.woff', '.woff2'].includes(ext)) return 'asset';
  if (/(^|\/)bin\//.test(rel) || ['.sh', '.ps1', '.bat', '.cmd'].includes(ext)) return 'script';
  return 'code';
}

/**
 * 大纲树：功能按 parent 嵌套（AI 在 graph update 里声明），每个功能挂自己的文件；
 * 没有归属任何功能的文件收进「未归属文件」，不假装它们有主。
 */
export function buildTree(root, explain, graph) {
  const catalog = graph.catalog || buildCatalog(root, explain, graph);
  const overrides = (explain && explain.fileKinds) || {};
  const caps = (explain && explain.capabilities) || [];
  const files = catalog.folders.flatMap((folder) => folder.files);
  const decorate = (file, caps) => ({
    path: file.path,
    name: file.name,
    kind: kindOf(file.path, overrides),
    kindLabel: FILE_KIND_LABEL[kindOf(file.path, overrides)],
    summary: file.summary,
    caps,
    importsOut: file.importsOut,
    importsIn: file.importsIn,
  });

  const nodes = new Map();
  for (const cap of caps) {
    nodes.set(cap.id, {
      id: cap.id, name: cap.name, group: cap.group || '未分组', parent: cap.parent || '',
      depth: 0, files: [], children: [],
    });
  }
  const roots = [];
  for (const node of nodes.values()) {
    const parent = node.parent && nodes.get(node.parent);
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  const unowned = [];
  for (const file of files) {
    const mine = leafOwners(caps, file.path);
    if (!mine.length) { unowned.push(decorate(file, [])); continue; }
    for (const cap of mine) {
      const node = nodes.get(cap.id);
      if (node) node.files.push(decorate(file, [cap.name]));
    }
  }
  if (unowned.length) roots.push({ id: '__unowned__', name: '未归属文件', group: '未归属', parent: '', depth: 0, files: unowned, children: [] });

  const setDepth = (node, depth) => {
    node.depth = depth;
    let total = node.files.length;
    for (const child of node.children) { setDepth(child, depth + 1); total += child.subtreeFiles; }
    node.subtreeFiles = total;
  };
  for (const node of roots) setDepth(node, 0);
  const sortNodes = (node) => {
    node.children.sort((a, b) => a.name.localeCompare(b.name));
    node.files.sort((a, b) => a.path.localeCompare(b.path));
    node.children.forEach(sortNodes);
  };
  roots.forEach(sortNodes);
  return {
    roots,
    stats: { capabilities: caps.length, topLevel: roots.filter((node) => node.id !== '__unowned__').length, files: files.length, unowned: unowned.length },
  };
}
