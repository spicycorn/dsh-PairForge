/* 规划器：目标 → 子任务、领域识别、风险分级、验收检查、计划卡。 */
import fs from 'node:fs';
import path from 'node:path';
import { TOOLS, riskForWrite, toolByName } from './tools.mjs';
import { inside, isGitRepo, maxRisk, sensitiveReason } from './safety.mjs';

export function detectDomain(root) {
  const has = (f) => fs.existsSync(path.join(root, f));
  if (has('index.html') || has('vite.config.js') || has('vite.config.ts') || has('src/App.jsx') || has('next.config.js')) return 'web';
  if (has('project.godot') || has('Assets') || has('game.js') || has('project.godot.import')) return 'game';
  return 'general';
}

export function commandsFrom(root, settings = {}) {
  const configured = {
    test: settings['test.command'] || '',
    build: settings['build.command'] || '',
    lint: settings['lint.command'] || '',
  };
  if (configured.test || configured.build || configured.lint) return configured;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const scripts = pkg.scripts || {};
    return {
      test: scripts.test ? 'npm test --silent' : '',
      build: scripts.build ? 'npm run build --silent' : '',
      lint: scripts.lint ? 'npm run lint --silent' : '',
    };
  } catch { return { test: '', build: '', lint: '' }; }
}

/**
 * 判据命令实际由插件用系统 shell（Node spawnSync shell:true）执行，而不是按调用它的
 * pwsh/cmd 语法再套一层。自测带引号的判据必须走 pairforge check --preflight，否则
 * 手工复刻的 shell 引号会先炸，造成“判据写坏了”的假象（PF-12）。
 */
export function commandRunnerNote() {
  const shell = process.platform === 'win32'
    ? (process.env.ComSpec || 'cmd.exe')
    : '/bin/sh';
  return `判据命令由插件以系统 shell 执行（${shell}，shell:true；输出重定向到 .pairforge/last-run.log）；自测请用 pairforge check --preflight，不要用 pwsh/cmd 手工复刻引号。`;
}

/**
 * 各模式的默认预算。
 * 门禁类项目"骨架 + N 道门禁 + 应用本体"动辄上百次写入，
 * 默认预算必须够一次完整的门禁型任务，否则第一个子任务内就触顶。
 * 触顶不再只是"要预算"：回执会带上进度（见 orchestrator.progressLines）。
 */
export const MODE_BUDGET = {
  ask: { steps: 0, writes: 0, retries: 0 },
  plan: { steps: 20, writes: 60, retries: 3 },
  restricted: { steps: 40, writes: 150, retries: 5 },
  batch: { steps: 10, writes: 20, retries: 1 },
};

export const MODE_LABEL = {
  ask: '询问（只分析不执行）',
  plan: '计划（批准后逐步执行）',
  restricted: '受限代理（预算内自动重试）',
  batch: '批处理（只允许低风险任务）',
};

/* ---------- 目标内容风险分级 ---------- */

const GOAL_RULES = [
  {
    id: 'ui', risk: 'medium',
    re: /(HUD|UI|界面|布局|像素|渲染|绘制|动画|特效|美术|镜头|样式|主题|字体|贴图|素材)/i,
    why: '涉及界面/画面表现',
    decision: '视觉口径要人拍板：截图/像素门与绘制代码同批改、同批验，不能只看工具返回成功',
  },
  {
    id: 'behavior', risk: 'medium',
    re: /(行为|物理|数值|掉落|寿命|回弹|弹跳|跳跃|速度|伤害|经济|平衡|概率|冷却|刷怪)/i,
    why: '涉及行为/数值变化',
    decision: '需要可观测读数（试玩日志/断言）作为验收判据，不能只凭“看起来好了”',
  },
  {
    id: 'gate', risk: 'medium',
    re: /(像素门|验收|门禁|基线|截图对比|回归对比)/i,
    why: '目标本身要求验收/门禁',
    decision: '验收命令与期望结果需人指定；插件会把它当放行条件，红了不进入验收',
  },
  {
    id: 'judgment', risk: 'medium',
    re: /(严重度|优先级|排序|取舍|权衡|修法建议|建议|方案|选型|设计决策|拍板|评审|评估|判断|结论|对比)/i,
    why: '目标要求做判断/排序/取舍',
    decision: '结论、严重度排序与取舍由人拍板；计划只提供证据与候选，不替人做价值判断',
  },
  {
    id: 'security', risk: 'high',
    re: /(权限|鉴权|认证|登录|支付|计费|退款|密钥|令牌|密码|加密|证书|风控)/i,
    why: '涉及鉴权/支付/密钥',
    decision: '改动边界与回滚方案必须由人确认',
  },
  {
    id: 'data', risk: 'high',
    re: /(迁移|删库|清空|删除数据|存档|回档|数据修复|批量删除|重置数据)/i,
    why: '涉及数据变更',
    decision: '数据变更的范围、备份与回滚办法必须由人确认',
  },
  {
    id: 'deploy', risk: 'high',
    re: /(部署|上线|发布|生产环境|\bprod\b|扩容|回滚部署)/i,
    why: '涉及部署/生产',
    decision: '发布动作不在插件权限内，只能由人执行',
  },
  {
    id: 'network', risk: 'medium',
    /* 只留真网络信号词。原来的「协议/同步/匹配」太宽：连"描述某个误报"的目标都会自己咬自己
     * （0.0.6 实弹复测：一个纯改文案的本地计划被判成"涉及网络/联机协议"）。 */
    re: /(联机|断线|延迟|服务端|客户端|房间|端口|网络|\bsocket\b|websocket|https?:\/\/|\brpc\b)/i,
    why: '涉及网络/联机协议',
    decision: '联机行为需要双端/多人读数验证，单端工具成功不足以放行',
  },
  {
    id: 'deps', risk: 'medium',
    re: /(依赖|升级|版本|重构|重写|架构|替换)/i,
    why: '涉及依赖/结构重构',
    decision: '影响面较大，改动范围需要人确认',
  },
];

/** 目标级风险：命中哪条规则、为什么、要人确认什么。 */
export function assessGoal(goal) {
  const text = String(goal || '');
  const hits = [];
  for (const rule of GOAL_RULES) {
    if (!rule.re.test(text)) continue;
    hits.push({ id: rule.id, risk: rule.risk, why: rule.why, decision: rule.decision });
  }
  let risk = 'low';
  for (const h of hits) risk = maxRisk(risk, h.risk);
  return { risk, hits };
}

/* ---------- 调用方传入的验收检查 ---------- */

/**
 * 检查规格（都允许 title 覆盖展示名）：
 *   "node tools/gate.mjs"                          → 命令，默认期望退出码 0
 *   { command, expectExitCode, stdoutContains, stdoutNotContains, timeoutMs }
 *   { tool, args }                                 → 只读工具（如 assert.condition）
 *   { file, contains | not_contains | exists }     → assert.condition 的简写
 */
export function normalizeChecks(input, root) {
  if (input === undefined || input === null || input === '') return [];
  const raw = Array.isArray(input) ? input : [input];
  const checks = [];
  raw.forEach((entry, i) => {
    let spec = entry;
    if (typeof spec === 'string') spec = { command: spec };
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error(`checks[${i}] 必须是字符串或对象（command / tool / file）`);
    }
    const id = `C${i + 1}`;
    const title = String(spec.title || spec.name || '').trim();
    const declaredType = spec.type === undefined ? null : String(spec.type);
    if (declaredType !== null && !['artifact', 'state', 'command'].includes(declaredType)) {
      throw new Error(`checks[${i}].type 只能是 artifact / state / command`);
    }
    if (spec.command !== undefined) {
      const command = String(spec.command).trim();
      if (!command) throw new Error(`checks[${i}].command 不能为空`);
      const expect = spec.expect && typeof spec.expect === 'object' ? spec.expect : {};
      const exitCode = spec.expectExitCode ?? expect.exitCode ?? 0;
      const cwd = spec.cwd === undefined ? '' : String(spec.cwd).trim();
      if (cwd && !inside(root, cwd)) throw new Error(`checks[${i}].cwd 越界：${cwd}（只允许项目根内）`);
      const env = {};
      if (spec.env !== undefined) {
        if (!spec.env || typeof spec.env !== 'object' || Array.isArray(spec.env)) {
          throw new Error(`checks[${i}].env 必须是对象（如 {"CI":"1"}）`);
        }
        for (const [k, v] of Object.entries(spec.env)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`checks[${i}].env 变量名不合法：${k}`);
          env[k] = String(v);
        }
      }
      checks.push({
        id, title: title || `命令：${command}`, kind: 'command', type: declaredType || 'command',
        command,
        cwd: cwd || undefined,
        env: Object.keys(env).length ? env : undefined,
        timeoutMs: Number(spec.timeoutMs) > 0 ? Number(spec.timeoutMs) : 180000,
        expect: {
          exitCode: Number.isFinite(Number(exitCode)) ? Number(exitCode) : 0,
          stdoutContains: String(spec.stdoutContains ?? expect.stdoutContains ?? ''),
          stdoutNotContains: String(spec.stdoutNotContains ?? expect.stdoutNotContains ?? ''),
        },
      });
      return;
    }
    if (spec.tool !== undefined) {
      const tool = String(spec.tool);
      const def = toolByName(tool);
      if (!def) throw new Error(`checks[${i}] 未知工具：${tool}（pf tools 看可用工具清单）`);
      if (def.side_effect !== 'read') {
        throw new Error(`checks[${i}] 只能用只读工具做验收检查（${tool} 是 ${def.side_effect}）`);
      }
      const args = spec.args && typeof spec.args === 'object' ? spec.args : {};
      if (args.file !== undefined && !inside(root, args.file)) {
        throw new Error(`checks[${i}] 路径越界：${args.file}（只允许项目根内）`);
      }
      const targetFile = args.file === undefined ? null : String(args.file);
      const existed = targetFile ? fs.existsSync(path.resolve(root, targetFile)) : false;
      checks.push({
        id, title: title || `${tool} 成立`, kind: 'tool',
        type: declaredType || (targetFile ? (existed ? 'state' : 'artifact') : 'command'),
        tool, args, targetFile,
      });
      return;
    }
    if (spec.file !== undefined) {
      if (!inside(root, spec.file)) throw new Error(`checks[${i}] 路径越界：${spec.file}（只允许项目根内）`);
      const targetFile = String(spec.file);
      const args = { file: targetFile };
      if (Object.hasOwn(spec, 'contains')) args.contains = String(spec.contains);
      else if (Object.hasOwn(spec, 'not_contains')) args.not_contains = String(spec.not_contains);
      else args.exists = spec.exists !== false;
      checks.push({
        id, title: title || `文件 ${spec.file} 符合断言`, kind: 'tool',
        type: declaredType || (fs.existsSync(path.resolve(root, targetFile)) ? 'state' : 'artifact'),
        tool: 'assert.condition', args, targetFile,
      });
      return;
    }
    throw new Error(`checks[${i}] 需要 command / tool / file 之一`);
  });
  return checks;
}

/**
 * 分步拆解：调用方声明（steps）优先，其次从目标文本里识别，最后才用插件模板。
 * 三种来源都**不静默改写**：进队列的步数与声明不一致时，plan.stepMapping 会写清
 * 「声明 N 步 → 队列 M 步」以及每一步从哪来（见 planCard）。
 */
export function normalizeSteps(input, root) {
  if (input === undefined || input === null || input === '') return [];
  const raw = Array.isArray(input) ? input : [input];
  const steps = [];
  raw.forEach((entry, i) => {
    const spec = typeof entry === 'string' ? { title: entry } : entry;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error(`steps[${i}] 必须是标题字符串或对象（title / files / tool）`);
    }
    const rawTitle = String(spec.title || spec.name || '').trim();
    if (!rawTitle) throw new Error(`steps[${i}].title 不能为空`);
    /* 调用方把整个数组当字符串传进来时，标题会成了一坨 JSON——那不是标题，
     * 静默收下只会产出一张没人看得懂的卡（0.0.6 实弹复测抓到）。 */
    if (rawTitle.length > 120 || /[{}]/.test(rawTitle) || /"(files|desc|title)"\s*:/.test(rawTitle)) {
      throw new Error(`steps[${i}].title 不像标题（${rawTitle.length} 字${/[{}]/.test(rawTitle) ? '，且含 JSON 结构' : ''}）：steps 要传对象数组 [{title, files, desc}]，不要传字符串化的数组`);
    }
    /* "S3 建门禁骨架" 这种写法：把 S<n> 当 id、其余当标题，避免卡上出现 "S3 S3 建门禁骨架"。 */
    let stepId = spec.id ? String(spec.id).trim().toUpperCase() : '';
    let title = rawTitle;
    if (!stepId) {
      const m = rawTitle.match(/^S(\d{1,2})\s*[.、:：)）]?\s+(.+)$/i);
      if (m) { stepId = `S${m[1]}`; title = m[2].trim(); }
    }
    const files = [];
    for (const f of [].concat(spec.files ?? spec.file ?? [])) {
      const rel = String(f || '').trim();
      if (!rel) continue;
      if (!inside(root, rel)) throw new Error(`steps[${i}] 路径越界：${rel}（只允许项目根内）`);
      files.push(rel);
    }
    const tool = spec.tool ? String(spec.tool) : null;
    if (tool && !toolByName(tool)) throw new Error(`steps[${i}] 未知工具：${tool}（pf tools 看可用工具清单）`);
    const declaredRisk = spec.risk ? String(spec.risk).toLowerCase() : '';
    if (declaredRisk && !['low', 'medium', 'high'].includes(declaredRisk)) {
      throw new Error(`steps[${i}].risk 只能是 low / medium / high（收到 ${JSON.stringify(spec.risk)}）`);
    }
    if (tool && toolByName(tool).side_effect === 'write' && !files.length && !(spec.args && spec.args.file)) {
      throw new Error(`steps[${i}] 写类工具需要 files 或 args.file，否则不知道要写哪里`);
    }
    if (tool && toolByName(tool).side_effect === 'write' && files.length > 1) {
      throw new Error(`steps[${i}] 写类工具一步只能写一个文件（${files.join('、')}）：工具步骤每次只落一个文件，多文件请拆成多步；`
        + '人工/AI 步骤（不带 tool）可以挂多个待改文件，由人/AI 逐步改。');
    }
    const rawDesc = String(spec.desc || '');
    if (rawDesc.length > STEP_DESC_LIMIT) {
      throw new Error(`steps[${i}].desc 太长（${rawDesc.length} 字 > ${STEP_DESC_LIMIT}）：拆成更短的说明，或把细节放进计划表的「改动内容」列；不接受静默截断`);
    }
    steps.push({
      id: stepId,
      title,
      desc: rawDesc,
      files,
      tool,
      args: spec.args && typeof spec.args === 'object' ? spec.args : {},
      risk: declaredRisk,
    });
  });
  return steps;
}

/** 步骤说明上限（0.1.5 起 300 → 2000）：超限**报错**，不再静默截断。
 *  0.1.4 测评第 2 条：rework 的 desc 在 300 字处断掉且无提示，调用方以为写全了。 */
export const STEP_DESC_LIMIT = 2000;

/**
 * 0.1.2 旧版本在 300 字处静默截断，历史脏数据不会自愈（0.1.5 测评 N4）。
 * 只做"疑似"提示：恰好 300 字且结尾不是标点，提醒用 rework 补全，不自动改用户数据。
 */
export function isLegacyTruncatedDesc(desc) {
  const text = String(desc || '').trim();
  return text.length === 300 && !/[。；;.!?！？…）)\]】"']$/.test(text);
}

/**
 * 从目标文本里识别分步拆解：行首 `S1 …` / `1. …` / `1) …` / `- …`。
 * 至少 2 条才认（一句话里带个 "1." 不算拆解）；识别到就按原样 1:1 进队列。
 */
export function parseGoalSteps(goal) {
  const reS = /^\s*(?:[-*]\s*)?\**S(\d{1,2})\**\s*[.、:：)）]?\s*(.+)$/i;
  const reN = /^\s*(?:[-*]\s*)?\**(\d{1,2})\**\s*[.、:：)）]\s*(.+)$/;
  const reB = /^\s*[-*]\s+(.+)$/;
  const title = (s) => String(s).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const steps = [];
  for (const line of String(goal || '').split(/\r?\n/)) {
    if (steps.length >= 50) break;
    const s = line.match(reS);
    if (s && title(s[2])) { steps.push({ id: `S${s[1]}`, title: title(s[2]) }); continue; }
    const n = line.match(reN);
    if (n && title(n[2])) { steps.push({ id: `S${n[1]}`, title: title(n[2]) }); continue; }
    const b = line.match(reB);
    if (b && title(b[1])) steps.push({ id: '', title: title(b[1]) });
  }
  return steps.length >= 2 ? steps : [];
}

/** 一个状态一个计数口径：红绿不共用一个括号（"通过 7 / 共 8 条"）。 */
export function checkCountLabel(passed, total, inconclusive = 0) {
  const base = `通过 ${Number(passed) || 0} / 共 ${Number(total) || 0} 条`;
  return inconclusive > 0 ? `${base}（${inconclusive} 条环境受限未判定）` : base;
}

/** 耗时展示：<1 s 用毫秒，否则一位小数秒（检查耗时、最慢判据共用）。 */
export function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(1)} s`;
}

/** 计划卡/状态卡共用的检查描述。 */
export function checkLabel(check) {
  if (!check) return '';
  if (check.kind === 'command') {
    const parts = [`退出码 ${check.expect.exitCode}`];
    if (check.expect.stdoutContains) parts.push(`stdout 含 ${JSON.stringify(check.expect.stdoutContains)}`);
    if (check.expect.stdoutNotContains) parts.push(`stdout 不含 ${JSON.stringify(check.expect.stdoutNotContains)}`);
    return `[命令] ${check.command} → ${parts.join('，')}`;
  }
  return `[工具] ${check.tool} ${JSON.stringify(check.args || {})}`;
}

const CHECK_TYPE_LABEL = { artifact: '产物型', state: '现状型', command: '命令型' };

export function checkTypeLabel(check) {
  return CHECK_TYPE_LABEL[check && check.type] || '命令型';
}

/** 产物型/现状型/命令型的执行时机说明。 */
export function checkTypeNote(check) {
  if (check && check.type === 'artifact') {
    return check.dependsOn
      ? `执行后检查（依赖本次执行的 ${check.dependsOn}）`
      : '执行后检查（依赖本次执行生成的产物）';
  }
  if (check && check.type === 'state') return '现状已存在，执行后复验';
  return '执行后检查（是否依赖本次产物无法预判）';
}

/** 计划卡/状态卡/详情共用的单行检查描述（含类型）。 */
export function checkSummary(check) {
  const detail = checkLabel(check);
  const body = check.kind === 'tool' ? `${check.title} — ${detail}` : detail;
  return `[${checkTypeLabel(check)}] ${body}`;
}

/**
 * 计划的风险/决策说明：目标命中项 + 高风险任务 + 人工任务 + 无检查。
 * 计划卡与验收清单复用同一份，避免两处说法不一致。
 */
function riskNotes(tasks, goalAssess = { hits: [] }, checks = []) {
  const notes = [];
  for (const h of goalAssess.hits || []) {
    notes.push(`目标命中「${h.why}」：${h.decision}`);
  }
  for (const t of tasks) {
    if (t.manual) {
      notes.push(`${t.id} ${t.title}：需要人工/AI 实现并由人标记完成（pf done）`);
      continue;
    }
    const def = t.tool ? toolByName(t.tool) : null;
    if (t.risk === 'high') {
      if (t.args && t.args.file) notes.push(`${t.id} ${t.title}：${t.args.file}（覆盖已有文件或敏感路径，需用户确认）`);
      else notes.push(`${t.id} ${t.title}（高风险，需用户确认）`);
    } else if (t.risk === 'medium' && def && def.side_effect === 'write') {
      notes.push(`${t.id} ${t.title}（medium 写操作）：执行前可用 --stop-before ${t.id} / --stop-before-write 先问人`);
    }
  }
  if (!checks.length) {
    notes.push('未提供机器验收检查：accept 只能代表人工判断，插件不会把“工具成功”当成判据（可用 --check / checks 指定）');
  }
  return notes;
}

/**
 * 架构声明（计划时由 AI 想清楚）：改哪些文件、每个文件改哪一块、彼此什么关系。
 * 有它，进度地图就能按真实结构长；没有就从步骤/文件自动推导（关系留空）。
 */
export function normalizeArch(input, root, tasks = []) {
  if (input === undefined || input === null || input === '') return null;
  let raw = input;
  if (typeof input === 'string') {
    /* 坏 JSON 要给"人话 + 出口"，不能甩一个 SyntaxError 让人猜是哪个参数。 */
    try { raw = JSON.parse(input); }
    catch (error) {
      throw new Error(`arch 不是合法 JSON：${String((error && error.message) || error)}（也可以直接传对象：{ files, relations }）`);
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('arch 必须是对象：{ files: [{ path, part, desc, rank, group }], relations: [{ from, to, label }] }');
  }
  const files = [];
  const seen = new Set();
  const pushFile = (path, spec = {}) => {
    const p = String(path || '').trim();
    if (!p || seen.has(p)) return;
    if (!inside(root, p)) throw new Error(`arch 文件越界：${p}（只允许项目根内；工作区外请先 ask 审批）`);
    seen.add(p);
    const part = String(spec.part || '');
    const desc = String(spec.desc || '');
    const group = String(spec.group || '');
    if (part.length > 120) throw new Error(`arch 文件 ${p} 的 part 太长（${part.length} 字 > 120）：写清楚"改哪一块"即可，不接受静默截断`);
    if (desc.length > 300) throw new Error(`arch 文件 ${p} 的 desc 太长（${desc.length} 字 > 300）：细节放进计划表的「改动内容」列，不接受静默截断`);
    if (group.length > 60) throw new Error(`arch 文件 ${p} 的 group 太长（${group.length} 字 > 60）：分组名保持短标签，不接受静默截断`);
    files.push({
      path: p,
      part,
      desc,
      rank: Number(spec.rank) === 3 ? 3 : 2,
      group,
    });
  };
  for (const entry of [].concat(raw.files || [])) pushFile(typeof entry === 'string' ? entry : (entry && (entry.path || entry.file)), typeof entry === 'object' ? entry : {});
  for (const t of tasks) for (const f of t.intendedFiles || []) pushFile(f);
  const known = new Set(files.map((f) => f.path));
  const relations = [];
  for (const rel of [].concat(raw.relations || [])) {
    if (!rel || typeof rel !== 'object') continue;
    const from = String(rel.from || '').trim();
    const to = String(rel.to || '').trim();
    if (!from || !to || from === to) continue;
    if (!known.has(from) || !known.has(to)) throw new Error(`arch.relations 引用了未声明的文件：${from} → ${to}（先在 arch.files 或步骤 files 里声明）`);
    relations.push({ from, to, label: String(rel.label || '').slice(0, 40), kind: String(rel.kind || 'relate') });
  }
  return { files, relations, declaredAt: new Date().toISOString() };
}

export function makePlan(root, goal, opts = {}) {
  const domain = opts.domain || detectDomain(root);
  const mode = opts.mode || 'plan';
  if (!MODE_LABEL[mode]) throw new Error(`未知模式：${mode}（ask/plan/restricted/batch）`);
  const cmds = commandsFrom(root, opts.settings || {});
  const goalAssess = assessGoal(goal);
  const checks = normalizeChecks(opts.checks, root);
  const id = `PLAN-${Date.now().toString(36)}`;
  /* 显式传 0 是"只许读、不许写"的正当表达，不能被当成假值吞掉（undefined 才用默认）。 */
  const override = (v) => v !== undefined && v !== null && String(v).trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0;
  const budget = {
    ...MODE_BUDGET[mode],
    ...(override(opts.budgetSteps) ? { steps: Math.floor(Number(opts.budgetSteps)) } : {}),
    ...(override(opts.budgetWrites) ? { writes: Math.floor(Number(opts.budgetWrites)) } : {}),
    ...(override(opts.budgetRetries) ? { retries: Math.floor(Number(opts.budgetRetries)) } : {}),
  };

  /* ---------- 分步拆解：调用方声明 > 目标文本 > 插件模板；三种来源都不静默改写 ---------- */
  const declared = normalizeSteps(opts.steps, root);
  const fromGoal = declared.length ? [] : parseGoalSteps(goal);
  const stepList = declared.length ? declared : fromGoal;
  const stepSource = declared.length ? 'declared' : (fromGoal.length ? 'goal' : 'template');
  const mapping = { source: stepSource, declared: stepList.length, queued: 0, added: [] };

  const tasks = [];
  const usedIds = new Set();
  const nextStepId = () => {
    let i = 1;
    while (usedIds.has(`S${i}`)) i++;
    usedIds.add(`S${i}`);
    return `S${i}`;
  };
  const takeStepId = (want) => {
    if (want && !usedIds.has(want)) { usedIds.add(want); return want; }
    return nextStepId();
  };

  const buildWriteTask = () => {
    /* 覆盖已有文件/敏感路径一律升 high：opts.risk 只能往上抬，不能往下压。 */
    const forced = riskForWrite(root, opts.file, 'medium');
    const risk = opts.risk ? maxRisk(opts.risk, forced) : forced;
    const content = opts.content ?? '';
    const verify = content
      ? { tool: 'assert.condition', args: { file: opts.file, contains: String(content).slice(0, 120) } }
      : { tool: 'assert.condition', args: { file: opts.file, exists: true } };
    return {
      id: '', title: `写入 ${opts.file}`, tool: 'repo.write_file', risk,
      args: { file: opts.file, content }, verify, intendedFiles: [opts.file],
    };
  };

  if (stepList.length) {
    for (const st of stepList) {
      const def = st.tool ? toolByName(st.tool) : null;
      const files = st.files || [];
      /* 工具自身风险 + 敏感/覆盖已有文件的风险是底线；调用方写的 risk 只能往上抬。 */
      const base = def ? maxRisk(def.risk, ...files.map((f) => riskForWrite(root, f, 'medium'))) : 'medium';
      const risk = st.risk ? maxRisk(st.risk, base) : base;
      tasks.push({
        id: takeStepId(st.id),
        title: st.title,
        desc: st.desc || '',
        tool: def ? st.tool : null,
        manual: !def,
        risk,
        args: def ? { ...st.args, ...(files.length && st.args.file === undefined ? { file: files[0] } : {}) } : {},
        verify: null,
        intendedFiles: files,
        fromStep: stepSource,
      });
    }
    /* 声明之外的额外写入必须显式告知（plan.stepMapping.added），不许静默加步。 */
    if (opts.file) {
      const extra = { ...buildWriteTask(), id: nextStepId(), addedFor: '--file' };
      tasks.push(extra);
      mapping.added.push({ id: extra.id, why: '--file 指定的写入' });
    }
  } else {
    let n = 1;
    tasks.push({ id: `S${n++}`, title: '读取项目结构与上下文', tool: 'project.get_structure', risk: 'low', args: { depth: 2 }, verify: null });
    tasks.push({ id: `S${n++}`, title: '确认当前变更边界（diff/状态）', tool: 'repo.diff_preview', risk: 'low', args: {}, verify: null });
    if (opts.file) {
      tasks.push({ ...buildWriteTask(), id: `S${n++}` });
    } else {
      tasks.push({
        id: `S${n++}`, title: '实现目标（需要 AI 修改代码/资产）', tool: null, manual: true,
        risk: 'medium', args: {}, verify: null,
      });
    }
    if (cmds.test) tasks.push({ id: `S${n++}`, title: '运行测试', tool: 'test.run', risk: 'low', args: { command: cmds.test }, verify: null });
    if (cmds.lint) tasks.push({ id: `S${n++}`, title: '运行静态检查', tool: 'lint.run', risk: 'low', args: { command: cmds.lint }, verify: null });
    tasks.push({ id: `S${n++}`, title: '检查最终差异', tool: 'repo.diff_preview', risk: 'low', args: {}, verify: null });
  }
  mapping.queued = tasks.length;

  if (mode === 'batch' && tasks.some((t) => t.risk !== 'low')) {
    throw new Error('批处理模式只允许低风险任务；该目标含写入/人工任务，请用 plan 或 restricted 模式');
  }
  if (mode === 'ask' && opts.file) {
    throw new Error('询问模式不产生写任务；去掉 --file，或改用 plan 模式');
  }

  /* 被本计划写入/改写的文件，其检查算“产物型”；命令文本出现计划路径也判产物型。 */
  const writtenFiles = new Set(tasks.flatMap((t) => t.intendedFiles || []));
  for (const c of checks) {
    if (c.targetFile && writtenFiles.has(c.targetFile)) {
      c.type = 'artifact';
      c.dependsOn = c.targetFile;
      continue;
    }
    if (c.kind === 'command' && c.type === 'command') {
      const hit = [...writtenFiles].find((f) => {
        const norm = String(f).replace(/\\/g, '/');
        const base = path.basename(norm);
        return c.command.includes(norm) || c.command.includes(f) || (base.length > 3 && c.command.includes(base));
      });
      if (hit) {
        c.type = 'artifact';
        c.dependsOn = hit;
      }
    }
  }

  const branch = isGitRepo(root) && (opts.settings && opts.settings['git.branch']) !== 'off'
    ? `pairforge/${id.toLowerCase()}`
    : null;
  const risks = riskNotes(tasks, goalAssess, checks);
  const risk = maxRisk(goalAssess.risk, ...tasks.map((t) => t.risk));

  return {
    id, goal, root, domain, mode,
    createdAt: new Date().toISOString(),
    status: 'awaiting-approval',
    budget,
    branch,
    branchPolicy: branch ? 'record-only' : null,
    commands: cmds,
    risk,
    goalRisk: goalAssess.risk,
    riskAssessment: goalAssess.hits,
    risks,
    checks,
    steps: stepList.map((s) => ({ id: s.id, title: s.title, files: s.files || [] })),
    arch: normalizeArch(opts.arch, root, tasks),
    stepSource,
    stepMapping: mapping,
    changesPreview: tasks.flatMap((t) => t.intendedFiles || []),
    /* 计划表与四项自检（0.1.2 计划层硬要求）：原样存进计划，计划卡与面板照此渲染，验收时逐行对照。 */
    detailTable: Array.isArray(opts.detailTable) ? opts.detailTable : null,
    selfCheck: opts.selfCheck && typeof opts.selfCheck === 'object' ? opts.selfCheck : null,
    tasks,
  };
}

/* ---------- 计划表 / 四项自检：可审、可执行的硬门槛 ---------- */

/**
 * 解析计划表。每行 `步骤 | 文件 | 改动内容 | 验收`，`#` 开头与空行忽略，表头行自动跳过。
 * 接受换行分隔的文本（plan_table 内联、plan_md 的 TABLE: 行、或项目内文件）。
 */
export function parsePlanTable(input) {
  const raw = Array.isArray(input) ? input : String(input || '');
  const rows = [];
  const lines = Array.isArray(raw) ? raw.map((x) => String(x)) : raw.split(/\r?\n/);
  lines.forEach((line, index) => {
    let text = String(line || '').trim();
    if (!text || text.startsWith('#')) return;
    /* 用户/AI 常按 Markdown 表格写：去掉首尾竖线，跳过表头与 |---| 分隔线。
     * 不把“格式习惯”当缺列错误——四列内容才是硬要求。 */
    if (text.startsWith('|')) text = text.slice(1);
    if (text.endsWith('|')) text = text.slice(0, -1);
    text = text.trim();
    if (/^:?-{2,}:?(\s*\|\s*:?-{2,}:?)*$/.test(text)) return;
    const cells = text.split('|').map((cell) => cell.trim());
    /* 表头（"步骤|文件|改动|验收"这种）不算数据行 */
    if (/^(步骤|step)$/i.test(cells[0]) && /文件|file/i.test(cells[1] || '')) return;
    rows.push({
      line: index + 1,
      step: cells[0] || '',
      filesRaw: cells[1] || '',
      change: cells[2] || '',
      accept: cells[3] || '',
    });
  });
  return rows;
}

/**
 * 校验计划表并归一化。**缺一不许提交**：步骤/文件/改动内容/验收任一为空就报错并指出行号。
 * declaredSteps 传入"显式声明的步骤数"时，行数必须一致（否则人和 AI 看的不是同一份计划）。
 */
export function validatePlanTable(input, declaredSteps = null) {
  const rows = parsePlanTable(input);
  if (!rows.length) {
    throw new Error('缺少计划表：plan 必须带 plan_table（每行「步骤 | 文件 | 改动内容 | 验收」，或 plan_md 里写成 TABLE: 行）。没有这张表计划不可审——用户看不到你到底要改哪个文件的哪一块、怎么算做完。');
  }
  const LABELS = { step: '步骤', files: '文件', change: '改动内容', accept: '验收' };
  const missing = [];
  const table = rows.map((row) => {
    const empty = [];
    if (!row.step) empty.push(LABELS.step);
    if (!row.filesRaw) empty.push(LABELS.files);
    if (!row.change) empty.push(LABELS.change);
    if (!row.accept) empty.push(LABELS.accept);
    if (empty.length) missing.push(`第 ${row.line} 行缺「${empty.join('、')}」`);
    return {
      step: row.step,
      files: row.filesRaw.split(/[,，、;；\s]+/).map((f) => f.trim()).filter(Boolean),
      change: row.change,
      accept: row.accept,
    };
  });
  if (missing.length) {
    throw new Error(`计划表不合格（${missing.length} 处）：${missing.join('；')}。\n正确格式：每行「步骤 | 文件 | 改动内容 | 验收」，四列都不许空；Markdown 表格可以带表头、分隔线和首尾竖线，插件会自动跳过它们。`);
  }
  if (Number.isFinite(declaredSteps) && declaredSteps > 0 && table.length !== declaredSteps) {
    throw new Error(`计划表行数与步骤数不一致：steps 有 ${declaredSteps} 步，plan_table 只有 ${table.length} 行。一行步骤对一行验收，缺一不许提交。`);
  }
  return table;
}

/** 敷衍话术：这些"看起来填了"的写法一律不算数。 */
const SELF_CHECK_FILLER = /^(已自检|自检通过|无|没有|暂无|略|同上|正常|没问题|ok|okay|n\/?a|todo|待定|不知道)$/i;

/**
 * 四项自检：边界 / 失败模式 / 反例 / 验收方式。**内容不能敷衍**——
 * 每项至少 8 个字、不能是"已自检"这类空话，缺项或太短逐一报错（让人一眼看出缺哪一项）。
 */
export function validateSelfCheck(input) {
  const spec = [
    ['boundary', '边界（改哪些文件、哪些绝不动）'],
    ['failure', '失败模式（最可能怎么坏）'],
    ['counter', '反例（怎么证明判据能变红）'],
    ['acceptance', '验收方式（人怎么一眼判断对错）'],
  ];
  /*
   * 字符串入参曾经被当成“四项全缺”，把“JSON 被内嵌 ASCII 双引号截断”误报成
   * “参数没传”，让 AI 往错误方向排查（PF-10）。合法 JSON 字符串照常接受；
   * 解析失败必须明确说不是合法 JSON，与缺项分开。
   */
  let source = input;
  if (typeof input === 'string') {
    const text = input.trim();
    if (!text) {
      throw new Error('self_check 是空字符串：需要四项对象 { boundary, failure, counter, acceptance }。');
    }
    try {
      source = JSON.parse(text);
    } catch (error) {
      throw new Error(`self_check 不是合法 JSON：${String((error && error.message) || error)}。\n`
        + '如果正文里含 ASCII 双引号（"），请先在 JSON 里转义成 \\"，或改用「」等全角引号；'
        + '也可以直接传对象 { boundary, failure, counter, acceptance }。');
    }
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      throw new Error('self_check 字符串解析后不是对象：需要 { boundary, failure, counter, acceptance } 四项。');
    }
  } else if (input === undefined || input === null) {
    source = {};
  } else if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`self_check 必须是对象（收到 ${Array.isArray(input) ? '数组' : typeof input}）：需要 boundary / failure / counter / acceptance 四项。`);
  }
  const problems = [];
  const out = {};
  for (const [key, label] of spec) {
    const value = String(source[key] ?? source[key === 'counter' ? 'counter_example' : key] ?? '').trim();
    if (!value) { problems.push(`缺「${label}」`); continue; }
    if (SELF_CHECK_FILLER.test(value)) { problems.push(`「${label}」写的是空话（"${value}"）`); continue; }
    /* 中文按字计，8 字是"能看懂在说什么"的下限；短成这样基本等于没想。 */
    if (value.replace(/\s/g, '').length < 8) problems.push(`「${label}」只有 ${value.replace(/\s/g, '').length} 字（至少 8 字，且要写清具体对象）`);
    out[key] = value;
  }
  if (problems.length) {
    throw new Error(`计划自检未通过（${problems.length} 项）：${problems.join('；')}。\n`
      + 'self_check 需要四项：boundary（边界）/ failure（失败模式）/ counter（反例）/ acceptance（验收方式）。'
      + '没想清楚就先别交审——同一问题反复返工比多问一轮贵得多。');
  }
  return out;
}

/** 任务“验证”列的诚实说法：没有判据就写没有判据，不拿“工具返回成功”冒充验收。 */
function verifyLabel(task) {
  if (task.verify) return `验证 ${task.verify.tool}`;
  if (task.manual) return '验证 人工标记（pf done）+ 验收检查';
  if (!task.tool) return '验证 无';
  const def = toolByName(task.tool);
  if (def && def.side_effect === 'read') return '验证 工具返回成功（只读）';
  return '验证 无自动判据（靠验收检查）';
}

/**
 * 子任务来源必须写在计划卡上：调用方声明的步骤 1:1 进队列；
 * 用插件模板时必须说清"没识别到分步拆解"，不能让人以为自己的拆解被采纳了。
 */
export function stepSourceLabel(plan) {
  const n = (plan.tasks || []).length;
  const declared = (plan.stepMapping && plan.stepMapping.declared) || n;
  if (plan.stepSource === 'declared') {
    return `调用方声明的 ${declared} 步（1:1 保真；每步 pf done Sx 收口）`;
  }
  if (plan.stepSource === 'goal') {
    return `目标文本里识别到的 ${declared} 步（1:1 保真；每步 pf done Sx 收口）`;
  }
  if (plan.stepSource === 'template') {
    return `插件模板 ${n} 步（目标里没识别到分步拆解；要保真请用 --step "标题" 或 DSH steps）`;
  }
  return `未记录（旧计划没有 steps 字段；建议 pf plans --archive 后重新 pf plan）`;
}

export function planCard(plan, opts = {}) {
  const lines = [];
  lines.push(`计划 ${plan.id} · ${plan.goal}`);
  if (plan.status === 'queued') {
    lines.push('⏳ 已排队：当前计划收口（验收/退回/归档）后自动进入待批准；CLI 也可用 pf plans --activate 手动激活。');
    lines.push('注意：现在不要 pf approve —— approve 只作用于当前活动计划；等自动交棒，或用户用 CLI 激活。');
  } else if (opts.approvalHint !== false) {
    lines.push('? 计划待批准：下一步立即 run 发起 DSH 原生审批卡，不要停在聊天里等用户再发“开始”（CLI 备选：pf approve / pf reject 后重新 plan）。');
  }
  if (plan.root) lines.push(`项目根：${plan.root}`);
  lines.push(`领域 ${plan.domain} · ${MODE_LABEL[plan.mode] || plan.mode} · 预算 步${plan.budget.steps}/写${plan.budget.writes}/重试${plan.budget.retries}`);
  const hitText = (plan.riskAssessment || []).map((h) => h.why).join('、');
  lines.push(`目标风险：${plan.goalRisk || 'low'}${hitText ? `（命中 ${hitText}）` : '（未命中自动风险模式）'}`);
  /* 用户批准计划时写的备注：必须在状态卡/计划卡上看得见，AI 与人都能看到。 */
  if (plan.approveNote) lines.push(`批准备注：${plan.approveNote}`);
  if (plan.reapproveNote) lines.push(`重批备注：${plan.reapproveNote}`);
  if (plan.branch) {
    lines.push(`工作分支：${plan.branch}（默认只记录，不创建/不切换；pf approve --create-branch 才切换）`);
  }
  const files = plan.changesPreview && plan.changesPreview.length
    ? plan.changesPreview.join('、')
    : '（由执行阶段决定，人工任务无自动写入）';
  lines.push(`预计修改：${files}`);
  if (plan.arch && plan.arch.files.length) {
    const rel = plan.arch.relations.length ? `，${plan.arch.relations.length} 条关联` : '';
    lines.push(`架构声明：${plan.arch.files.length} 个文件${rel}（进度地图按它长）`);
  } else {
    lines.push('架构声明：未声明（建议 plan 时用 arch 写清每个文件改哪块、彼此什么关系；地图会按步骤/文件自动推导）');
  }
  lines.push(`子任务来源：${stepSourceLabel(plan)}`);
  if (plan.stepMapping && plan.stepMapping.added.length) {
    const added = plan.stepMapping.added.map((a) => `${a.id} ${a.why}`).join('、');
    lines.push(`映射：声明 ${plan.stepMapping.declared} 步 → 队列 ${plan.stepMapping.queued} 步（新增 ${added}）`);
  }
  lines.push('子任务：');
  for (const t of plan.tasks) {
    const tool = t.tool ? `工具 ${t.tool}` : '工具 人工/AI 执行';
    lines.push(`  ${t.id} [${t.risk}] ${t.title} — ${tool} · ${verifyLabel(t)}`);
  }
  /* 计划表（0.1.2 计划层硬要求）：每步改哪个文件的哪一块、怎么算做完——验收时逐行对照。 */
  if (plan.detailTable && plan.detailTable.length) {
    lines.push('计划表（步骤 | 文件 | 改动内容 | 验收）：');
    for (const row of plan.detailTable) lines.push(`  ${row.step} | ${(row.files || []).join('、') || '—'} | ${row.change} | ${row.accept}`);
  } else {
    lines.push('计划表：未提交（这是旧计划；0.1.2 起 plan 必须带 plan_table，四列缺一不许提交）');
  }
  /* 四项自检原文上卡：用户批准时能看到你到底想过没有，而不是看到一句"已自检"。 */
  if (plan.selfCheck) {
    lines.push('提交前自检（四项，缺一不许交审）：');
    lines.push(`  ① 边界：${plan.selfCheck.boundary}`);
    lines.push(`  ② 失败模式：${plan.selfCheck.failure}`);
    lines.push(`  ③ 反例（怎么让判据变红）：${plan.selfCheck.counter}`);
    lines.push(`  ④ 验收方式（人怎么一眼判断）：${plan.selfCheck.acceptance}`);
  } else {
    lines.push('提交前自检：未提交（旧计划；0.1.2 起 plan 必须带 self_check 四项）');
  }
  /* 没有声明产物 files 的步骤无法自动对账——必须提前说清，别等人干完才发现 sync 空转。 */
  {
    const open = plan.tasks.filter((t) => !t.done && !t.skipped && !t.superseded);
    const withFiles = open.filter((t) => (t.intendedFiles || []).length);
    const noFiles = open.filter((t) => !(t.intendedFiles || []).length);
    const bits = [];
    if (withFiles.length) bits.push(`${withFiles.length} 步声明了产物 files（pf sync 可自动认账）`);
    if (noFiles.length) {
      const sample = noFiles.slice(0, 3).map((t) => `pf done ${t.id}`).join(' / ');
      bits.push(`${noFiles.length} 步没有（完成后需 ${sample}${noFiles.length > 3 ? ' …' : ''} 手工收口；或 pf sync --from-git 挑候选后人工确认）`);
    }
    if (bits.length) lines.push(`自动对账：${bits.join('；')}`);
  }
  lines.push('验收检查（全绿才进入验收；产物型在执行后检查）：');
  if (plan.checks && plan.checks.length) {
    for (const c of plan.checks) {
      lines.push(`  ${c.id} ${checkSummary(c)} —— ${checkTypeNote(c)}`);
    }
  } else {
    lines.push('  （未提供：accept 只能代表人工判断，插件不会冒充判据）');
  }
  if (plan.risks && plan.risks.length) {
    lines.push('需要用户决策的点：');
    for (const r of plan.risks) lines.push(`  · ${r}`);
  } else {
    lines.push('需要用户决策的点：无（未命中自动风险模式；批准本身仍是人的决定）');
  }
  return lines.join('\n');
}

export function toolHelp() {
  const head = 'name'.padEnd(26) + 'risk'.padEnd(7) + 'side_effect'.padEnd(12) + 'dry'.padEnd(5) + 'domain';
  const rows = TOOLS.map((t) => [
    t.name.padEnd(26),
    t.risk.padEnd(7),
    t.side_effect.padEnd(12),
    (t.supports_dry_run ? 'yes' : '-').padEnd(5),
    t.domain,
  ].join(''));
  return [head, ...rows].join('\n');
}

/** 计划里出现的敏感原因（给状态卡用）。 */
export function planSensitiveNotes(plan) {
  const notes = [];
  for (const t of plan.tasks || []) {
    if (!t.intendedFiles) continue;
    for (const f of t.intendedFiles) {
      const why = sensitiveReason(f);
      if (why) notes.push(`${f}：${why}`);
    }
  }
  return notes;
}
