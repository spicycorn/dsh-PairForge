/*
 * 进度地图（文件关系图）：只有文件节点和文件之间的关联。
 *
 * 通用规则：
 *  - 画布尽量接近正方形；不行时保证宽 ≥ 高；行数按文件数算；
 *  - 线绝不重合（交叉允许）、绝不穿过卡片；
 *  - 每条线取"拐折次数最少"的合法走法：直线 0 折 > L/Z 2 折 > 绕行 4 折；
 *  - 卡片任一面都可连线；同一面多条线等间距；
 *  - 每个步骤一个固定色相，声明关联琥珀色。
 */

import path from 'node:path';

export function normPath(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function baseName(p) {
  const norm = normPath(p);
  return norm.split('/').filter(Boolean).pop() || norm;
}

function shorten(text, max) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function stepState(task, currentId) {
  if (!task) return 'pending';
  if (task.superseded) return 'superseded';
  if (task.done) return 'done';
  if (task.skipped) return 'skipped';
  if (task.id === currentId) return 'current';
  if ((task.reopenCount || 0) > 0) return 'reopened';
  return 'pending';
}

const CELL_W = 216;
const CELL_H = 54;
const BASE_GAP_X = 92;
const BASE_GAP_Y = 78;
const PAD = 30;
const TOP = 26;
const SLOT = 10;

function improveOrder(ordered, edges, cols) {
  const list = [...ordered];
  if (list.length < 3 || !edges.length) return list;
  const idx = new Map(list.map((node, i) => [node.id, i]));
  const pos = (id) => {
    const i = idx.get(id);
    if (i === undefined) return { x: 0, y: 0 };
    return { x: (i % cols) * (CELL_W + BASE_GAP_X), y: Math.floor(i / cols) * (CELL_H + BASE_GAP_Y) };
  };
  const total = () => edges.reduce((sum, edge) => {
    const a = pos(edge.from);
    const b = pos(edge.to);
    const sameRow = Math.abs(a.y - b.y) < 0.01;
    const sameCol = Math.abs(a.x - b.x) < 0.01;
    const colGap = Math.abs((a.x - b.x) / (CELL_W + BASE_GAP_X));
    /* 折数权重 > 长度：先把线放近、放同排/同列，再谈总长（总长可以让步）。 */
    const bends = sameRow || sameCol ? 2 : (colGap < 1.5 ? 2 : 4);
    return sum + Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + 220 * bends;
  }, 0);
  let current = total();
  for (let attempt = 0; attempt < 60; attempt++) {
    let improved = false;
    for (let i = 0; i < list.length - 1; i++) {
      for (let j = i + 1; j < list.length; j++) {
        [list[i], list[j]] = [list[j], list[i]];
        const next = total();
        if (next < current - 0.001) { current = next; improved = true; } else { [list[i], list[j]] = [list[j], list[i]]; }
      }
    }
    if (!improved) break;
  }
  return list;
}

function chooseShape(total) {
  let best = null;
  for (let cols = 1; cols <= Math.max(1, Math.min(8, total)); cols++) {
    const rows = Math.max(1, Math.ceil(total / cols));
    const width = PAD * 2 + cols * CELL_W + (cols - 1) * (BASE_GAP_X + 20);
    const height = TOP * 2 + rows * CELL_H + (rows - 1) * (BASE_GAP_Y + 20);
    const aspect = width / height;
    const score = Math.abs(Math.log(aspect)) + (width < height ? 2 : 0);
    if (!best || score < best.score) best = { cols, rows, width, height, score };
  }
  return best || { cols: 1, rows: total };
}

function placeGrid(ordered, cols, gapX, gapY) {
  const rows = Math.max(1, Math.ceil(ordered.length / cols));
  const colX = [];
  const rowY = [];
  let x = PAD;
  for (let c = 0; c < cols; c++) { colX.push(x); x += CELL_W + (gapX[c] || BASE_GAP_X); }
  let y = TOP;
  for (let r = 0; r < rows; r++) { rowY.push(y); y += CELL_H + (gapY[r] || BASE_GAP_Y); }
  ordered.forEach((node, index) => {
    node.col = index % cols;
    node.row = Math.floor(index / cols);
    node.x = colX[node.col];
    node.y = rowY[node.row];
    node.w = CELL_W;
    node.h = CELL_H;
  });
  return { rows, colX, rowY, width: colX[cols - 1] + CELL_W + PAD, height: rowY[rows - 1] + CELL_H + PAD };
}

export function buildMap(plan, state = {}) {
  if (!plan) return { nodes: [], edges: [], grid: null, width: 0, height: 0 };
  const tasks = plan.tasks || [];
  const arch = plan.arch || { files: [], relations: [] };
  const checks = plan.checks || [];
  const results = plan.checkResults || [];
  const changed = new Set((state.changes || []).map((c) => normPath(c && c.file)));
  const currentTask = tasks.find((t) => !t.done && !t.skipped && !t.superseded) || null;

  const files = new Map();
  const addFile = (rawPath, declared = {}) => {
    const p = normPath(rawPath);
    if (!p) return;
    if (!files.has(p)) files.set(p, { path: p, part: '', desc: '', group: '' });
    const entry = files.get(p);
    if (declared.part) entry.part = String(declared.part).slice(0, 120);
    if (declared.desc) entry.desc = shorten(declared.desc, 300);
    if (declared.group) entry.group = String(declared.group).slice(0, 60);
  };
  for (const task of tasks) for (const file of task.intendedFiles || []) addFile(file);
  for (const file of arch.files || []) addFile(file.path, file);
  for (const file of plan.scopeExtras || []) addFile(file);

  const nodes = [];
  for (const entry of files.values()) {
    const owners = tasks.filter((task) => (task.intendedFiles || []).map(normPath).includes(entry.path));
    const failedCheck = checks.find((check) => normPath(check.dependsOn || '') === entry.path
      && results.some((result) => result.id === check.id && !result.passed));
    const closed = owners.length > 0 && owners.every((task) => task.done || task.skipped || task.superseded);
    const reopened = owners.some((task) => !task.done && !task.skipped && (task.reopenCount || 0) > 0);
    const current = owners.some((task) => currentTask && task.id === currentTask.id);
    const status = failedCheck ? 'fail'
      : closed ? 'done'
        : reopened ? 'reopened'
          : current ? 'current'
            : owners.length === 0 && changed.has(entry.path) ? 'done' : 'pending';
    nodes.push({
      id: `file:${entry.path}`,
      kind: 'file',
      label: shorten(baseName(entry.path), 30),
      sub: shorten(entry.part || entry.desc || (owners.length ? owners.map((task) => task.id).join('、') : '扩范围'), 26),
      status,
      file: entry.path,
      part: entry.part,
      desc: entry.desc,
      group: entry.group || path.posix.dirname(entry.path),
      changed: changed.has(entry.path),
      steps: owners.map((task) => ({
        id: task.id,
        title: String(task.title || '').slice(0, 120),
        desc: shorten(task.desc, 300),
        status: stepState(task, currentTask && currentTask.id),
      })),
      w: CELL_W,
      h: CELL_H,
    });
  }

  const edges = [];
  const seen = new Set();
  const addEdge = (from, to, kind, label = '', step = '') => {
    if (!from || !to || from === to) return;
    const key = [from, to].sort().join('|') + '|' + kind;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, kind, label, step });
  };
  const nodeId = (p) => `file:${normPath(p)}`;
  for (const relation of arch.relations || []) {
    if (!files.has(normPath(relation.from)) || !files.has(normPath(relation.to))) continue;
    addEdge(nodeId(relation.from), nodeId(relation.to), 'relate', String(relation.label || '').slice(0, 40));
  }
  for (const task of tasks) {
    const list = [...new Set((task.intendedFiles || []).map(normPath))];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) addEdge(nodeId(list[i]), nodeId(list[j]), 'cochange', '', task.id);
    }
  }

  /* 扩范围文件只连"申请这次扩展时所在的步骤"的声明文件，最多 2 条，且之后不再随步骤跳线。
   * 旧数据（没有 scopeGrants）退到声明表第一个文件——稳定，不再 fan 出一把线。 */
  const grants = new Map((plan.scopeGrants || []).map((g) => [normPath(g.file), g]));
  const declaredAll = [...new Set(tasks.flatMap((task) => (task.intendedFiles || []).map(normPath)))];
  for (const extra of plan.scopeExtras || []) {
    const from = nodeId(extra);
    const grant = grants.get(normPath(extra));
    const owner = grant && grant.atTask ? tasks.find((task) => task.id === grant.atTask) : null;
    const targets = owner && (owner.intendedFiles || []).length
      ? (owner.intendedFiles || []).map(normPath).slice(0, 2)
      : declaredAll.slice(0, 1);
    for (const file of targets) addEdge(from, nodeId(file), 'scope', '扩范围');
  }

  const degree = new Map();
  for (const edge of edges) {
    degree.set(edge.from, (degree.get(edge.from) || 0) + 1);
    degree.set(edge.to, (degree.get(edge.to) || 0) + 1);
  }
  const ordered = nodes.slice().sort((a, b) => ((degree.get(b.id) || 0) - (degree.get(a.id) || 0)) || a.file.localeCompare(b.file));
  const shape = chooseShape(nodes.length);
  const cols = shape.cols;
  const rows = shape.rows;
  const finalOrder = (() => {
    /* 扩范围文件不参与重排：一律追加到末尾，已有文件的相对位置不变（布局不重排）。 */
    const extraIds = new Set((plan.scopeExtras || []).map((file) => `file:${normPath(file)}`));
    const core = ordered.filter((node) => !extraIds.has(node.id));
    const extras = ordered.filter((node) => extraIds.has(node.id));
    return [...improveOrder(core, edges, cols), ...extras];
  })();
  const byId = new Map(finalOrder.map((node) => [node.id, node]));
  placeGrid(finalOrder, cols, [], []);

  /* ---------- 第一遍：只决定每条线怎么走（尽量少折） ---------- */
  const plans = [];
  const portUse = new Map();
  const trackUse = new Map();
  const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
  const betweenRow = (a, b) => finalOrder.some((n) => n !== a && n !== b && n.row === a.row
    && n.col > Math.min(a.col, b.col) && n.col < Math.max(a.col, b.col));
  const betweenCol = (a, b) => finalOrder.some((n) => n !== a && n !== b && n.col === a.col
    && n.row > Math.min(a.row, b.row) && n.row < Math.max(a.row, b.row));

  for (const edge of edges) {
    const a = byId.get(edge.from);
    const b = byId.get(edge.to);
    if (!a || !b || (a.col === b.col && a.row === b.row)) continue;
    if (a.row === b.row && !betweenRow(a, b)) {
      const dirRight = b.col > a.col;
      const sideA = dirRight ? 'right' : 'left';
      const sideB = dirRight ? 'left' : 'right';
      bump(portUse, `${a.id}:${sideA}`);
      bump(portUse, `${b.id}:${sideB}`);
      plans.push({ edge, type: 'straightRow', a, b, sideA, sideB });
      continue;
    }
    if (a.col === b.col && !betweenCol(a, b)) {
      const down = b.row > a.row;
      const sideA = down ? 'bottom' : 'top';
      const sideB = down ? 'top' : 'bottom';
      bump(portUse, `${a.id}:${sideA}`);
      bump(portUse, `${b.id}:${sideB}`);
      plans.push({ edge, type: 'straightCol', a, b, sideA, sideB });
      continue;
    }
    if (a.row === b.row) {
      const side = rows === 1 || a.row < rows - 1 ? 'bottom' : 'top';
      bump(portUse, `${a.id}:${side}`);
      bump(portUse, `${b.id}:${side}`);
      const gap = a.row < rows - 1 ? a.row : Math.max(0, rows - 2);
      const key = `G${gap}`;
      bump(trackUse, key);
      plans.push({ edge, type: 'row', a, b, side, track: key, keyA: `${a.id}:${side}`, keyB: `${b.id}:${side}` });
      continue;
    }
    if (a.col === b.col) {
      const side = a.col >= cols - 1 ? 'left' : 'right';
      bump(portUse, `${a.id}:${side}`);
      bump(portUse, `${b.id}:${side}`);
      const key = `V${a.col >= cols - 1 ? a.col - 1 : a.col}`;
      bump(trackUse, key);
      plans.push({ edge, type: 'col', a, b, side, track: key, keyA: `${a.id}:${side}`, keyB: `${b.id}:${side}` });
      continue;
    }
    const dirRight = b.col > a.col;
    const sideA = dirRight ? 'right' : 'left';
    const sideB = dirRight ? 'left' : 'right';
    bump(portUse, `${a.id}:${sideA}`);
    bump(portUse, `${b.id}:${sideB}`);
    if (Math.abs(b.col - a.col) === 1) {
      const key = `V${dirRight ? a.col : a.col - 1}`;
      bump(trackUse, key);
      plans.push({ edge, type: 'adj', a, b, sideA, sideB, track: key, keyA: `${a.id}:${sideA}`, keyB: `${b.id}:${sideB}` });
      continue;
    }
    const keyV1 = `V${dirRight ? a.col : a.col - 1}`;
    const keyV2 = `V${dirRight ? b.col - 1 : b.col}`;
    const keyH = `G${Math.min(a.row, b.row)}`;
    bump(trackUse, keyV1);
    bump(trackUse, keyV2);
    bump(trackUse, keyH);
    plans.push({ edge, type: 'cross', a, b, sideA, sideB, v1: keyV1, v2: keyV2, h: keyH, keyA: `${a.id}:${sideA}`, keyB: `${b.id}:${sideB}` });
  }
  plans.forEach((plan, i) => { plan.ord = i; });

  const gapX = [];
  for (let c = 0; c < cols; c++) gapX.push(Math.max(BASE_GAP_X, (trackUse.get(`V${c}`) || 0) * SLOT + 26));
  const gapY = [];
  for (let r = 0; r < rows; r++) gapY.push(Math.max(BASE_GAP_Y, (trackUse.get(`G${r}`) || 0) * SLOT + 34));
  const geometry = placeGrid(finalOrder, cols, gapX, gapY);

  /* ---------- 第二遍：端口等间距、通道内独占偏置 ---------- */
  const portIndex = new Map();
  const trackIndex = new Map();
  const nextPort = (key, ord) => {
    const i = portIndex.get(key) || 0;
    portIndex.set(key, i + 1);
    const n = Math.max(1, portUse.get(key) || 1);
    if (n === 1) return 0.5 + ((ord % 5) - 2) * 0.1;
    return (i + 0.5) / n;
  };
  const nextTrack = (key) => {
    const i = trackIndex.get(key) || 0;
    trackIndex.set(key, i + 1);
    const n = Math.max(1, trackUse.get(key) || 1);
    return (i - (n - 1) / 2) * SLOT;
  };
  const gutterX = (key) => {
    const col = Number(String(key).replace(/^V/, ''));
    if (col < 0) return PAD / 2;
    if (col >= cols - 1) return geometry.colX[cols - 1] + CELL_W + gapX[cols - 1] / 2;
    return geometry.colX[col] + CELL_W + gapX[col] / 2;
  };
  const gutterY = (key) => {
    const gap = Number(String(key).replace(/^G/, ''));
    if (gap < 0) return TOP / 2;
    const row = Math.min(gap, rows - 1);
    return geometry.rowY[row] + CELL_H + gapY[row] / 2;
  };

  const routed = [];
  for (const plan of plans) {
    const a = plan.a;
    const b = plan.b;
    if (plan.type === 'straightRow') {
      const f = nextPort(plan.keyA, plan.ord);
      nextPort(plan.keyB, plan.ord + 2);
      const y = a.y + a.h * f;
      const xa = plan.sideA === 'right' ? a.x + a.w : a.x;
      const xb = plan.sideB === 'right' ? b.x + b.w : b.x;
      routed.push({ edge: plan.edge, points: [{ x: xa, y }, { x: xb, y }] });
      continue;
    }
    if (plan.type === 'straightCol') {
      const f = nextPort(plan.keyA, plan.ord);
      nextPort(plan.keyB, plan.ord + 2);
      const x = a.x + a.w * f;
      const ya = plan.sideA === 'bottom' ? a.y + a.h : a.y;
      const yb = plan.sideB === 'bottom' ? b.y + b.h : b.y;
      routed.push({ edge: plan.edge, points: [{ x, y: ya }, { x, y: yb }] });
      continue;
    }
    if (plan.type === 'row') {
      const f = nextPort(plan.keyA, plan.ord);
      const g = nextPort(plan.keyB, plan.ord + 2);
      const xa = a.x + a.w * f;
      const xb = b.x + b.w * g;
      const lane = gutterY(plan.track) + nextTrack(plan.track);
      const down = plan.side === 'bottom';
      const ya = down ? a.y + a.h : a.y;
      const yb = down ? b.y + b.h : b.y;
      routed.push({ edge: plan.edge, points: [{ x: xa, y: ya }, { x: xa, y: lane }, { x: xb, y: lane }, { x: xb, y: yb }] });
      continue;
    }
    if (plan.type === 'col') {
      const f = nextPort(plan.keyA, plan.ord);
      const g = nextPort(plan.keyB, plan.ord + 2);
      const ya = a.y + a.h * f;
      const yb = b.y + b.h * g;
      const gx = gutterX(plan.track) + nextTrack(plan.track);
      const xa = plan.side === 'right' ? a.x + a.w : a.x;
      const xb = plan.side === 'right' ? b.x + b.w : b.x;
      routed.push({ edge: plan.edge, points: [{ x: xa, y: ya }, { x: gx, y: ya }, { x: gx, y: yb }, { x: xb, y: yb }] });
      continue;
    }
    if (plan.type === 'adj') {
      const f = nextPort(plan.keyA, plan.ord);
      const g = nextPort(plan.keyB, plan.ord + 2);
      const ya = a.y + a.h * f;
      const yb = b.y + b.h * g;
      const gx = gutterX(plan.track) + nextTrack(plan.track);
      const xa = plan.sideA === 'right' ? a.x + a.w : a.x;
      const xb = plan.sideB === 'right' ? b.x + b.w : b.x;
      routed.push({ edge: plan.edge, points: [{ x: xa, y: ya }, { x: gx, y: ya }, { x: gx, y: yb }, { x: xb, y: yb }] });
      continue;
    }
    const f = nextPort(plan.keyA, plan.ord);
    const g = nextPort(plan.keyB, plan.ord + 2);
    const ya = a.y + a.h * f;
    const yb = b.y + b.h * g;
    const gx1 = gutterX(plan.v1) + nextTrack(plan.v1);
    const gx2 = gutterX(plan.v2) + nextTrack(plan.v2);
    const gy = gutterY(plan.h) + nextTrack(plan.h);
    const rightward = b.x > a.x;
    const xa = rightward ? a.x + a.w : a.x;
    const xb = rightward ? b.x : b.x + b.w;
    routed.push({ edge: plan.edge, points: [{ x: xa, y: ya }, { x: gx1, y: ya }, { x: gx1, y: gy }, { x: gx2, y: gy }, { x: gx2, y: yb }, { x: xb, y: yb }] });
  }
  /* 去重叠：同向共线且区间重叠的两段，微调后一段（同面端口等间距的约束下仍保持正交）。 */
  for (let pass = 0; pass < 16; pass++) {
    const segs = [];
    routed.forEach((item, ei) => {
      const pts = item.points;
      for (let i = 0; i < pts.length - 1; i++) {
        const p = pts[i];
        const q = pts[i + 1];
        if (Math.abs(p.y - q.y) < 0.01) segs.push({ ei, i, horiz: true, y: p.y, x1: Math.min(p.x, q.x), x2: Math.max(p.x, q.x) });
        else if (Math.abs(p.x - q.x) < 0.01) segs.push({ ei, i, horiz: false, x: p.x, y1: Math.min(p.y, q.y), y2: Math.max(p.y, q.y) });
      }
    });
    let fixed = false;
    for (let a = 0; a < segs.length && !fixed; a++) {
      for (let b = a + 1; b < segs.length && !fixed; b++) {
        const s = segs[a];
        const t = segs[b];
        if (s.ei === t.ei || s.horiz !== t.horiz) continue;
        const clash = s.horiz
          ? Math.abs(s.y - t.y) < 0.01 && Math.min(s.x2, t.x2) - Math.max(s.x1, t.x1) > 0.5
          : Math.abs(s.x - t.x) < 0.01 && Math.min(s.y2, t.y2) - Math.max(s.y1, t.y1) > 0.5;
        if (!clash) continue;
        const pts = routed[t.ei].points;
        const p = pts[t.i];
        const q = pts[t.i + 1];
        const endNode = t.i === 0 ? byId.get(routed[t.ei].edge.from) : (t.i === pts.length - 2 ? byId.get(routed[t.ei].edge.to) : null);
        if (t.horiz) {
          const limit = endNode ? endNode.y + endNode.h - 6 : Infinity;
          const floor = endNode ? endNode.y + 6 : -Infinity;
          const delta = Math.min(p.y, q.y) + 7 > limit ? -7 : 7;
          const ny = Math.max(floor, Math.min(limit, p.y + delta));
          const shift = ny - p.y;
          p.y += shift;
          q.y += shift;
        } else {
          const limit = endNode ? endNode.x + endNode.w - 6 : Infinity;
          const floor = endNode ? endNode.x + 6 : -Infinity;
          const delta = Math.min(p.x, q.x) + 7 > limit ? -7 : 7;
          const nx = Math.max(floor, Math.min(limit, p.x + delta));
          const shift = nx - p.x;
          p.x += shift;
          q.x += shift;
        }
        fixed = true;
      }
    }
    if (!fixed) break;
  }

  const routeMap = new Map(routed.map((item) => [item.edge, item.points]));

  return {
    nodes: finalOrder.map((node) => ({
      id: node.id, kind: node.kind, label: node.label, sub: node.sub, status: node.status,
      x: node.x, y: node.y, w: node.w, h: node.h,
      file: node.file, part: node.part, desc: node.desc, group: node.group,
      changed: node.changed, steps: node.steps,
    })),
    edges: edges.map((edge) => ({ ...edge, points: routeMap.get(edge) || null })),
    grid: { cols, rows, w: CELL_W, h: CELL_H, pad: PAD, top: TOP, gapX, gapY },
    width: geometry.width,
    height: geometry.height,
  };
}
