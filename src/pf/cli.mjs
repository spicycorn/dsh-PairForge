#!/usr/bin/env node
/* PairForge CLI。 */
import fs from 'node:fs';
import path from 'node:path';
import {
  STATE_VERSION, emptyState, formatAuditLine, formatRootContext, listAudit, loadState,
  resolveProjectRoot, saveState, statePath,
} from './state.mjs';
import {
  acceptPlan, approvePlan, checkPlan, checkTimingLine, createPlan, decide, decisionCard, markTaskDone,
  planDetailCard, plansCard, questionForState, questionLines, raiseBudget, raiseDecision, reasonLabel,
  rejectPlan, runPlan, statusCard, archivePlanById, supersedeTask, syncPlan,
} from './orchestrator.mjs';
import { checkCountLabel, formatDuration, planCard, toolHelp } from './planner.mjs';
import { execTool, toolByName } from './tools.mjs';
import { rollback, listCheckpoints } from './safety.mjs';
import { exportEvidence } from './evidence.mjs';
import { getVersionInfo } from './version.mjs';

const REPEATABLE = new Set(['check', 'check-file', 'check-text', 'check-not-text', 'stop-before', 'step', 'option']);
const argv = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--') { pos.push(...argv.slice(i + 1)); break; }
  if (arg.startsWith('--')) {
    const eq = arg.indexOf('=');
    if (eq > 0) {
      const k = arg.slice(2, eq);
      const v = arg.slice(eq + 1);
      if (REPEATABLE.has(k)) {
        if (!Array.isArray(flags[k])) flags[k] = flags[k] === undefined ? [] : [flags[k]];
        flags[k].push(v);
      } else flags[k] = v;
      continue;
    }
    const k = arg.slice(2);
    const next = argv[i + 1];
    if (REPEATABLE.has(k)) {
      if (next === undefined || next.startsWith('--')) {
        console.error(`✖ --${k} 需要一个值`);
        process.exit(1);
      }
      if (!Array.isArray(flags[k])) flags[k] = flags[k] === undefined ? [] : [flags[k]];
      flags[k].push(next);
      i++;
      continue;
    }
    if (next !== undefined && !next.startsWith('--')) { flags[k] = next; i++; }
    else flags[k] = true;
  } else pos.push(arg);
}

const fail = (m, code = 1) => { console.error(`✖ ${m}`); process.exit(code); };
const print = (x) => console.log(typeof x === 'string' ? x : (x.text || JSON.stringify(x, null, 2)));
const strFlag = (k) => (typeof flags[k] === 'string' ? flags[k] : undefined);
const numFlag = (k) => (flags[k] !== undefined && flags[k] !== true && Number.isFinite(Number(flags[k])) ? Number(flags[k]) : undefined);

const cmd = pos[0] || 'status';
const infoOnly = flags.version || flags.help || ['version', 'help', '-h', 'tools'].includes(cmd);
let rootCtx;
try {
  rootCtx = infoOnly
    ? {
      root: path.resolve(process.cwd()),
      requested: path.resolve(process.cwd()),
      source: 'cwd', marker: null, climbed: false,
    }
    : ['init', 'demo'].includes(cmd)
      ? {
        root: path.resolve(strFlag('root') || process.cwd()),
        requested: path.resolve(strFlag('root') || process.cwd()),
        source: strFlag('root') ? 'root' : 'cwd', marker: null, climbed: false,
      }
      : resolveProjectRoot({ root: strFlag('root') });
} catch (e) {
  fail(e && e.message ? e.message : e);
}
const r = rootCtx.root;
const rootLabel = () => formatRootContext(rootCtx);
function rootNotice() { if (rootCtx.climbed) console.log(`ℹ ${rootLabel()}`); }

function parseCheckArg(v) {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try { return JSON.parse(t); }
    catch { fail(`--check 的 JSON 无法解析：${t.slice(0, 100)}`); }
  }
  return v;
}

function toArray(v) {
  if (Array.isArray(v)) return v;
  return v === undefined ? [] : [v];
}

function parsePairArg(flagName, raw) {
  const text = String(raw);
  const eq = text.indexOf('=');
  if (eq <= 0) fail(`--${flagName} 用法：--${flagName} "文件路径=文本"`);
  return { file: text.slice(0, eq), text: text.slice(eq + 1) };
}

function collectChecks() {
  const out = [];
  for (const v of toArray(flags.check)) out.push(parseCheckArg(v));
  for (const p of toArray(flags['check-file'])) out.push({ file: String(p), exists: true });
  for (const p of toArray(flags['check-text'])) {
    const { file, text } = parsePairArg('check-text', p);
    out.push({ file, contains: text });
  }
  for (const p of toArray(flags['check-not-text'])) {
    const { file, text } = parsePairArg('check-not-text', p);
    out.push({ file, not_contains: text });
  }
  if (strFlag('checks')) {
    let parsed;
    try { parsed = JSON.parse(strFlag('checks')); }
    catch { fail('--checks 必须是 JSON（对象或数组）'); }
    if (Array.isArray(parsed)) out.push(...parsed);
    else out.push(parsed);
  }
  return out;
}

/** 分步拆解：--step "标题" 可多次；--steps-json 给完整规格（title / files / tool）。 */
function collectSteps() {
  const out = [];
  for (const s of toArray(flags.step)) out.push(String(s));
  if (strFlag('steps-json')) {
    let parsed;
    try { parsed = JSON.parse(strFlag('steps-json')); }
    catch { fail('--steps-json 必须是 JSON 数组，例如 [{"title":"建门禁骨架","files":["tools/gate.mjs"]}]'); }
    if (!Array.isArray(parsed)) fail('--steps-json 必须是 JSON 数组');
    out.push(...parsed);
  }
  return out;
}

/** 证据导出（pf audit --export / pf checkpoints --export 共用一份回执）。 */
function doExport() {
  const out = exportEvidence(r, { out: strFlag('export') });
  print(`✔ 证据已导出：${out.dir}/（审计 ${out.counts.audit} 条 · 检查点 ${out.counts.checkpoints} 个 · 计划 ${out.counts.plans} 个）`);
  for (const f of out.files) print(`  ${f}`);
}

function pausedOutput(out) {
  if (out.question) {
    ask(out.question);
  } else {
    const reason = out.reason ? ` · 原因：${reasonLabel(out.reason)}（${out.reason}）` : '';
    console.log(`▲ 已暂停（${out.phase}${reason}）`);
    for (const d of out.pending || out.decisions.filter((x) => !x.choice)) console.log(decisionCard(d));
  }

  if (out.preflightRan && out.preflight && out.preflight.total) {
    console.log(`预检（pre-flight，开工前读数，不作为门禁）${checkCountLabel(out.preflight.passed, out.preflight.total, out.preflight.inconclusive)}：`);
    for (const c of out.preflight.results || []) console.log(`  ${c.inconclusive ? '⚠' : c.passed ? '✔' : '✖'} ${c.id} ${c.title} — ${c.observed}`);
  }
  for (const s of out.superseded || []) {
    console.log(`⚑ 已作废、未执行：${s.id}${s.reason ? `（${s.reason}）` : ''}`);
  }
  for (const line of out.progress || []) console.log(line);
  for (const x of out.results) console.log(`  ${x.passed ? '✔' : '✖'} ${x.subtaskId} ${x.tool || ''}`);
  for (const c of out.checkResults || []) console.log(`  ${c.passed ? '✔' : '✖'} ${c.id} ${c.title} — ${c.observed}`);
  process.exit(2);
}

/** 问题块：每个选项后面直接跟自己的命令，两个选项不再共用一条「回答：」。 */
function ask(question) {
  for (const line of questionLines(question, '   ')) console.log(line);
}

function main() {
  if (flags.version || cmd === 'version') {
    const info = getVersionInfo();
    print(`PairForge v${info.version}\n加载：${info.root}（package.json ${info.mtime}）`);
    return;
  }
  if (flags.help || ['help', '-h'].includes(cmd)) {
    print(helpText());
    return;
  }

  if (cmd === 'init') {
    const stateFile = statePath(r, 'state.json');
    if (fs.existsSync(stateFile) && !flags.force) {
      fail(`已有 PairForge 状态：${stateFile}\n  为防误清空，pf init 不会覆盖；确认要重置请加 --force`);
    }
    fs.mkdirSync(statePath(r), { recursive: true });
    fs.writeFileSync(path.join(r, '.pairforge.json'), JSON.stringify({ tool: 'pairforge', version: STATE_VERSION }, null, 2));
    const fresh = emptyState();
    fresh.root = r;
    saveState(r, fresh);
    print(`✔ PairForge v${getVersionInfo().version} 已初始化：${statePath(r)}\n  项目根：${r}\n  建议把 .pairforge/ 加进 .gitignore\n  下一步：pf plan "要实现什么"`);
    return;
  }

  if (cmd === 'plan') {
    const goal = pos.slice(1).join(' ') || strFlag('goal');
    if (!goal) fail('用法：pf plan "目标" [--step "S1 …"（可多次）] [--steps-json JSON] [--file a.js --content "..."] [--check "命令"] [--check-text "文件=文本"] [--check-file 文件] [--checks JSON] [--domain web|game|general] [--mode plan|restricted|batch] [--budget-steps N] [--replace]');
    const plan = createPlan(r, goal, {
      file: strFlag('file'),
      content: strFlag('content') ?? '',
      domain: strFlag('domain'),
      mode: strFlag('mode'),
      risk: strFlag('risk'),
      steps: collectSteps(),
      budgetSteps: numFlag('budget-steps'),
      budgetWrites: numFlag('budget-writes'),
      budgetRetries: numFlag('budget-retries'),
      checks: collectChecks(),
      replace: !!flags.replace,
      discard: !!flags.discard,
    });
    rootNotice();
    print(flags.json ? plan : planCard(plan));
    return;
  }

  if (cmd === 'approve') {
    if (flags['create-branch'] && flags['no-checkout']) {
      fail('--create-branch 与 --no-checkout 互斥：前者会切 HEAD，后者明确只记录不切');
    }
    const plan = approvePlan(r, { createBranch: !!flags['create-branch'], reapprove: !!flags.reapprove });
    if (flags.reapprove) {
      print(`✔ 已重新认可当前步骤（批准快照已更新）：${plan.id}\n  下一步：pf run`);
      return;
    }
    const lines = [
      `✔ 计划已批准：${plan.id}`,
      `  项目根：${r}`,
      `  目标风险：${plan.goalRisk || 'low'}${(plan.riskAssessment || []).length ? `（命中 ${plan.riskAssessment.map((h) => h.why).join('、')}）` : ''}`,
      `  执行：pf run（步预算 ${plan.budget.steps}）`,
    ];
    if (plan.branchSummary) lines.push(`  分支：${plan.branchSummary}`);
    if (plan.risks && plan.risks.length) {
      lines.push('  需用户确认的点：');
      for (const x of plan.risks) lines.push(`    · ${x}`);
    }
    print(lines.join('\n'));
    return;
  }

  if (cmd === 'run') {
    const out = runPlan(r, {
      maxSteps: numFlag('max-steps'),
      stopBefore: toArray(flags['stop-before']),
      stopBeforeWrite: !!flags['stop-before-write'],
      preflight: !!flags.preflight,
    });
    /* --preflight：只回预检读数，不执行、不推进状态（与 run 的自动预检是两回事）。 */
    if (flags.preflight) {
      const pre = out.preflight || { total: 0, passed: 0, results: [] };
      print(`预检（pre-flight，不作为门禁）${checkCountLabel(pre.passed, pre.total, pre.inconclusive)}${pre.total ? '：' : ''}`);
      for (const c of pre.results || []) print(`  ${c.inconclusive ? '⚠' : c.passed ? '✔' : '✖'} ${c.id} ${c.title} — ${c.observed}`);
      print('只预检：未执行计划、未改计划状态；要执行用 pf run（不带 --preflight）');
      return;
    }
    if (flags.json) { print(out); process.exit(out.paused ? 2 : 0); }
    if (out.paused) pausedOutput(out);
    const checks = out.checkResults || [];
    if (out.preflightRan && out.preflight && out.preflight.total) {
      console.log(`预检（pre-flight，开工前读数，不作为门禁）${checkCountLabel(out.preflight.passed, out.preflight.total, out.preflight.inconclusive)}`);
    }
    for (const s of out.superseded || []) {
      console.log(`⚑ 已作废、未执行：${s.id}${s.reason ? `（${s.reason}）` : ''}`);
    }
    console.log(checks.length
      ? `✔ 子任务全部完成；终检 ${checkCountLabel(checks.filter((c) => c.passed).length, checks.length, checks.filter((c) => c.inconclusive).length)}`
      : (out.checksTotal > 0
        ? `终检：未运行（共 ${out.checksTotal} 条，子任务完成后才跑）`
        : '✔ 子任务全部完成；机器判据 0 条，等待用户验收（accept 仅代表人工判断）'));
    for (const line of out.progress || []) console.log(line);
    ask(out.question);
    for (const x of out.results) console.log(`  ${x.passed ? '✔' : '✖'} ${x.subtaskId} ${x.tool || ''}`);
    for (const c of checks) console.log(`  ${c.inconclusive ? '⚠' : c.passed ? '✔' : '✖'} ${c.id} ${c.title} — ${c.observed}${Number.isFinite(c.durationMs) ? `（${formatDuration(c.durationMs)}）` : ''}`);
    const timing = checkTimingLine(checks);
    if (timing) console.log(`  ${timing}`);
    return;
  }

  if (cmd === 'check') {
    const preflight = !!flags.preflight;
    const out = checkPlan(r, { preflight });
    print(`项目根：${r}`);
    if (preflight) {
      const passed = out.results.filter((c) => c.passed).length;
      const inconclusive = out.results.filter((c) => c.inconclusive).length;
      print(`预检（pre-flight，不作为门禁）${checkCountLabel(passed, out.results.length, inconclusive)}`);
      for (const c of out.results) print(`  ${c.inconclusive ? '⚠' : c.passed ? '✔' : '✖'} ${c.id} ${c.title} — ${c.observed}`);
      print('预检不改计划状态、不产生决策卡；要门禁请 pf check（不带 --preflight）');
      return;
    }
    if (!out.total) {
      print('（本计划没有验收检查：accept 只代表人工判断；重新规划时可用 --check 指定）');
      ask(out.question);
      return;
    }
    if (out.question) ask(out.question);
    for (const c of out.results) print(`  ${c.inconclusive ? '⚠' : c.passed ? '✔' : '✖'} ${c.id} ${c.title} — ${c.observed}${Number.isFinite(c.durationMs) ? `（${formatDuration(c.durationMs)}）` : ''}`);
    {
      const timing = checkTimingLine(out.results);
      if (timing) print(`  ${timing}`);
    }
    if (out.passed) {
      const inc = out.results.filter((c) => c.inconclusive).length;
      if (out.ready) print(`✔ 验收检查通过${inc ? `（${inc} 条环境受限未判定，交由 CI）` : ''}`);
      else print('✔ 验收检查通过，但子任务未全部完成或计划未批准：先 pf run');
      return;
    }
    print(`✖ 终检未通过：${checkCountLabel(out.results.filter((c) => c.passed).length, out.results.length, out.results.filter((c) => c.inconclusive).length)}；阶段 ${loadState(r).phase}，未进入验收`);
    process.exit(1);
  }

  if (cmd === 'done') {
    const taskId = pos[1];
    if (!taskId) fail('用法：pf done S3 --note "已实现并自测"（仅限人工/AI 子任务）');
    const t = markTaskDone(r, taskId, strFlag('note') || '');
    print(`✔ ${t.id} 已由用户标记完成（${t.doneNote || '无备注'}）`);
    ask(questionForState(r));
    return;
  }

  if (cmd === 'supersede') {
    const taskId = pos[1];
    if (!taskId) fail('用法：pf supersede S2 --reason "为什么作废"（作废后 run 不再执行该步；已批准的计划会升起重批决策）');
    const t = supersedeTask(r, taskId, strFlag('reason') || '', { actor: 'human' });
    print(`⚑ ${t.id} 已作废：${t.supersedeReason}`);
    print('  run 不再执行这一步；pf status 看"计划与现实"');
    ask(questionForState(r));
    return;
  }

  if (cmd === 'sync') {
    const fromGit = !!flags['from-git'];
    const out = syncPlan(r, { fromGit });
    const lines = [`✔ 已对表仓库：${out.plan.id}`];
    lines.push(out.synced.length
      ? `  由仓库证据标记完成：${out.synced.join('、')}`
      : '  没有新的仓库证据（没有"声明产物已全部在盘上"的未完成步骤）');
    if (out.candidates && out.candidates.length) {
      lines.push(`  git 候选 ${out.candidates.length} 步：${out.candidates.map((c) => `${c.taskId}←${c.files.slice(0, 2).join('、')}${c.files.length > 2 ? '…' : ''}`).join('；')}`);
      lines.push('  ↑ 只给候选，需要人确认才入账（见下方决策卡）');
    } else if (fromGit) {
      lines.push('  git 未提交变更里没有能匹配到步骤的文件：用 pf done Sx 手工收口，或给步骤写 files');
    }
    for (const dv of out.reality.divergences) lines.push(`  ✖ 分叉：${dv.note}`);
    if (out.completion && out.completion.acceptance) lines.push('  全部步骤已收口且终检通过：pf accept --note "..." 验收');
    if (out.completion && out.completion.checkFailed) lines.push('  ✖ 同步后终检未通过：pf check 看明细');
    print(lines.join('\n'));
    ask(questionForState(r));
    return;
  }

  if (cmd === 'ask') {
    const message = pos.slice(1).join(' ');
    const options = toArray(flags.option).map(String);
    const d = raiseDecision(r, { message, options });
    print(`? ${d.message}`);
    d.options.forEach((o, i) => print(`  ${String.fromCharCode(65 + i)}. ${o.label} → pf decide ${d.id} ${String.fromCharCode(65 + i)}`));
    return;
  }

  if (cmd === 'status') {
    if (flags.json) print(loadState(r));
    else {
      const card = statusCard(r);
      ask(card.question);
      print(card.text);
    }
    return;
  }

  if (cmd === 'decide') {
    const arg1 = pos[1];
    const rest = pos.slice(2).join(' ');
    let id = '';
    let choice = '';
    if (arg1 && /^D-\d+$/i.test(arg1)) {
      id = arg1.toUpperCase();
      choice = rest || strFlag('choice');
    } else {
      choice = [arg1, rest].filter(Boolean).join(' ') || strFlag('choice');
    }
    const d = decide(r, id, choice);
    print(`✔ 决策 ${d.id}：${d.choice}`);
    ask(questionForState(r));
    return;
  }

  if (cmd === 'budget') {
    const out = raiseBudget(r, {
      steps: numFlag('steps'), writes: numFlag('writes'), retries: numFlag('retries'),
    });
    print(`✔ 预算已更新：${out.plan.id} → 步 ${out.budget.steps} / 写 ${out.budget.writes} / 重试 ${out.budget.retries}`);
    print(`  已用：步 ${out.used.steps} · 写 ${out.used.writes} · 重试 ${out.used.retries}`);
    for (const line of out.progress) print(line);
    print(out.plan.status === 'awaiting-acceptance'
      ? `下一步：pf accept ${out.plan.id} --note "..." 验收（或 pf reject ${out.plan.id} 退回）`
      : '下一步：pf run 继续（其它待决问题用 pf decide 回答）');
    return;
  }

  if (cmd === 'accept') {
    const planId = pos[1] && /^PLAN-/i.test(pos[1]) ? pos[1] : '';
    const plan = acceptPlan(r, strFlag('note') || '', { force: !!flags.force, planId });
    const lines = [
      `✔ 用户已验收：${plan.id}${plan.acceptedFromArchive ? '（归档计划）' : ''}`,
      `  项目根：${r}`,
      `  验收记录：${plan.acceptNote || '（没写备注）'}`,
    ];
    if (plan.checksOverridden) lines.push(`  ▲ 已明确覆盖未通过的验收检查：${plan.checkOverrideNote || '（无备注）'}`);
    print(lines.join('\n'));
    return;
  }

  if (cmd === 'reject') {
    const planId = pos[1] && /^PLAN-/i.test(pos[1]) ? pos[1] : '';
    const plan = rejectPlan(r, strFlag('note') || '', { planId });
    print(`↩ 已退回修改：${plan.id}${plan.rejectedFromArchive ? '（归档计划）' : ''}\n  原因：${plan.rejectNote || '（没写原因）'}\n  下一步：pf plan 重新规划`);
    return;
  }

  if (cmd === 'rollback') {
    const state = loadState(r);
    const out = rollback(r, pos[1], {
      planId: state.plan ? state.plan.id : null, trigger: 'cli',
    });
    print(`✔ 已回滚 ${out.restored} 个文件、删除 ${out.removed} 个新建文件（检查点 ${out.checkpoint}）`);
    return;
  }

  if (cmd === 'checkpoints') {
    if (flags.export !== undefined) { doExport(); return; }
    const list = listCheckpoints(r);
    print(list.length ? list.join('\n') : '（没有检查点）');
    return;
  }

  if (cmd === 'plans') {
    if (flags.archive !== undefined) {
      const v = strFlag('archive');
      let target = v;
      if (v === undefined || v === 'true') {
        /* 裸 --archive / --archive true = 归档当前在办计划，不把布尔当计划 id 找。 */
        const st = loadState(r);
        if (!st.plan) fail('pf plans --archive 需要一个在办计划：当前没有计划，先 pf plan "<目标>"');
        target = st.plan.id;
      } else if (v === 'false') {
        fail('--archive 不接受 false：不想归档就不要带这个参数；用法见 pf help');
      }
      const archived = archivePlanById(r, target, strFlag('note') || '');
      print(`✔ 已归档清理 ${archived.id}（${archived.status}，来源：${archived.source}）${archived.unchanged ? '（原本已归档，无需改动）' : ''}\n  只清理计划记录，不回滚已写文件${archived.acceptStillPossible ? `\n  仍可验收：pf accept ${archived.id} --note "..."` : ''}\n  项目根：${r}`);
      return;
    }
    print(pos[1] ? planDetailCard(r, pos[1]) : plansCard(r));
    return;
  }

  if (cmd === 'audit') {
    if (flags.export !== undefined) { doExport(); return; }
    const lines = listAudit(r).slice(-30).map(formatAuditLine);
    print(`项目根：${r}\n${lines.join('\n') || '（没有审计）'}`);
    return;
  }

  if (cmd === 'tools') {
    if (pos[1]) {
      const t = toolByName(pos[1]);
      if (!t) fail(`未知工具：${pos[1]}`);
      print(JSON.stringify(t, null, 2));
    } else print(toolHelp());
    return;
  }

  if (cmd === 'tool') {
    const name = pos[1];
    if (!name) fail('用法：pf tool <name> --file a --content "..." [--dry-run] [--yes]');
    let args = {};
    if (strFlag('args')) {
      try { args = JSON.parse(strFlag('args')); } catch { fail('--args 必须是 JSON'); }
    }
    for (const k of ['file', 'content', 'old', 'new', 'command', 'contains', 'not_contains', 'name', 'message', 'query', 'checkpoint', 'timeoutMs', 'limit']) {
      if (flags[k] !== undefined && k !== 'check') args[k] = flags[k] === true ? true : flags[k];
    }
    if (flags['dry-run']) args.dry_run = true;
    if (flags.exists) args.exists = true;
    if (flags['not-exists']) args.exists = false;
    if (name === 'git.commit' && args.files === undefined && args.file !== undefined) args.files = [args.file];
    const s = loadState(r);
    const out = execTool(r, name, args, { approved: !!flags.yes, settings: s.settings || {} });
    print(out.output || '');
    process.exit(out.ok ? 0 : 1);
  }

  if (cmd === 'config') {
    const [sub, key, ...rest] = pos.slice(1);
    const s = loadState(r);
    s.settings = s.settings || {};
    if (sub === 'set') {
      const value = rest.join(' ') || strFlag('value');
      if (!key || value === undefined) fail('用法：pf config set <key> <value>');
      s.settings[key] = String(value);
      saveState(r, s);
      print(`✔ ${key} = ${s.settings[key]}`);
    } else if (sub === 'get') {
      print(key ? String(s.settings[key] ?? '') : JSON.stringify(s.settings, null, 2));
    } else if (sub === 'unset') {
      if (!key) fail('用法：pf config unset <key>');
      delete s.settings[key];
      saveState(r, s);
      print(`✔ 已移除 ${key}`);
    } else print(JSON.stringify(s.settings || {}, null, 2));
    return;
  }

  if (cmd === 'demo') {
    const dir = strFlag('dir') ? path.resolve(strFlag('dir')) : path.join(process.cwd(), 'pairforge-demo');
    fs.mkdirSync(dir, { recursive: true });
    /*
     * 清场必须只清 demo 自己的状态：--dir 指到真实项目时，绝不能把别人的
     * .pairforge（计划/检查点/审计）删掉，也不能覆盖别人的 package.json。
     * 只有 state.demo === true 的目录才允许清；检查必须发生在任何写入之前。
     */
    const demoState = path.join(dir, '.pairforge', 'state.json');
    if (fs.existsSync(demoState)) {
      let marked = false;
      try { marked = JSON.parse(fs.readFileSync(demoState, 'utf8')).demo === true; } catch { marked = false; }
      if (!marked) {
        fail(`拒绝在已有 PairForge 项目的目录里演示：${dir}\n  ${demoState} 不是 demo 生成的（demo 标记缺失），清空它会毁掉真实计划/检查点/审计。\n  想演示请换一个空目录，或显式删掉那个 .pairforge 后重试。`);
      }
      fs.rmSync(path.join(dir, '.pairforge'), { recursive: true, force: true });
    }
    const pkgFile = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgFile)) {
      fs.writeFileSync(pkgFile, JSON.stringify({ name: 'demo', private: true }, null, 2));
    }
    console.log(`演示目录：${dir}`);
    const demoFile = path.join(dir, 'hello.txt');
    // 重复演示时清掉上一轮的演示产物；只删自己写过的内容
    try {
      if (fs.existsSync(demoFile) && fs.readFileSync(demoFile, 'utf8').startsWith('hello from PairForge')) fs.unlinkSync(demoFile);
    } catch { /* 忽略 */ }
    createPlan(dir, '创建 hello.txt 并验证', {
      file: 'hello.txt', content: 'hello from PairForge\n', mode: 'plan', budgetSteps: 6,
      checks: [{ file: 'hello.txt', contains: 'hello from PairForge' }],
    });
    {
      const st = loadState(dir);
      st.demo = true;
      saveState(dir, st);
      approvePlan(dir);
    }
    console.log(planCard(loadState(dir).plan));
    const out = runPlan(dir);
    for (const x of out.results) console.log(`  ${x.passed ? '✔' : '✖'} ${x.subtaskId}`);
    for (const c of out.checkResults || []) console.log(`  ${c.passed ? '✔' : '✖'} ${c.id} ${c.title}`);
    if (out.acceptance) {
      acceptPlan(dir, '演示验收');
      console.log('✔ 演示完成：计划 → 执行 → 观察/反思 → 验收检查 → 用户验收（状态 Accepted）');
      console.log(statusCard(dir).text.split('\n').filter((l) => /用户已验收/.test(l)).join('\n'));
    } else console.log('▲ 演示暂停（见 pf status）');
    return;
  }

  fail(`未知命令：${cmd}（pf help）`);
}

function helpText() {
  return `PairForge v${getVersionInfo().version} —— 有边界的 AI 软件工程助手

  计划
    pf init [--force]                初始化状态目录（.pairforge/；已有状态不覆盖）
    pf plan "目标" [--step "S1 建门禁骨架"（可多次）] [--steps-json '[{title,files,tool}]']
                    [--file a --content "..."] [--domain web|game|general]
                    [--mode plan|restricted|batch] [--budget-steps N] [--budget-writes N]
                    [--replace --discard]（覆盖未收口计划需显式 discard；待验收计划拒绝覆盖）
                    [--check "验收命令"] [--check-file x] [--check-text "x=文本"] [--checks JSON]
                                      分步拆解优先用 --step / --steps-json（1:1 进队列）；
                                      目标文本里的 S1/S2 或 1./2. 列表也会被识别并表示"1:1 保真"；
                                      都没有才用插件模板，并在计划卡上写明"模板 N 步"
    pf approve [--create-branch] [--reapprove]
                                     用户批准计划（默认只记录分支名）；--reapprove 认可改动后的步骤
    pf run [--max-steps N] [--stop-before S3] [--stop-before-write] [--preflight]
                                     执行已批准计划（每步 Act→Observe→Reflect）
                                     开工前的验收检查是"预检"：写明预期为红、不作为门禁、不暂停；
                                     子任务之后的"终检"才是门禁
                                     --preflight：只跑预检并返回（不执行任务、不改计划状态）
    pf check [--preflight]           复跑验收检查（终检）；--preflight 只看现状、不改状态、不产生决策
    pf supersede S2 --reason "..."   作废某步（run 不再执行它；已批准计划会升起重批决策）
    pf sync [--from-git]             对表仓库：声明产物已在盘上的步骤自动认账；
                                     --from-git 从 git 未提交变更里挑候选（只给候选，人确认才入账）
    pf budget --steps 100 --writes 400 [--retries 5]
                                     一次性设定预算（预算触顶后的正常出路；不会自动执行任务）
    pf done S3 --note "已实现"        仅限人工/AI 子任务；工具任务由执行器自动收口
    pf ask "问题" --option "选项" [--option "选项"…]
                                     升起一条"待你决策"（人 pf decide 回答；状态卡置顶显示）
    pf status                        版本 / 阶段 / 待决策 / 计划与现实 / 进度 / 验收清单 / 下一步
    pf decide [D-1] A                回答决策卡（可省略决策 id）
    pf accept [PLAN-id] --note "..." [--force]
                                     用户验收（当前或归档计划；未通过的检查默认拦住）
    pf reject [PLAN-id] --note "..." 退回修改（当前或归档计划）
    pf rollback [检查点]              回滚到任务级检查点（并删除本次新建文件）
    pf checkpoints [--export [目录]]  检查点列表；--export 连同审计/计划导成仓库内证据（默认 evidence/pairforge）
    pf plans [计划id]                活动 + 归档计划列表 / 单个计划详情
    pf plans --archive [id|true]     归档清理：带 id 归档指定计划；不带参数或 true 归档当前在办计划

  工具
    pf tools                         工具协议清单
    pf tools repo.write_file         单个工具协议（含 input/output schema）
    pf tool <name> --args '{...}'    直接调用（高风险需 --yes；敏感路径也需 --yes）
    pf config set play.command "..." 领域适配器命令（web.command / pr.command / db.* 同理）
    pf audit [--export [目录]]        审计日志；--export 把过程证据落进仓库（.pairforge/ 通常被 gitignore）
    pf demo                          临时目录端到端演示

  原则：计划未批准不写；高风险与敏感路径要确认；失败有重试预算；
        预检只报现状、终检才放行；验收检查红了不进验收；所有写操作有检查点与审计；
        步骤被改/作废必须经人重批（pf supersede 会升起重批决策）；进度以仓库证据对表（pf sync）。
  计数口径：一律写"通过 X / 共 Y 条"，红绿不共用一个括号。
  项目根：显式 --root 也会按最近的项目标记（.pairforge/package.json/.git）上溯，回执会打印实际根。`;
}

try {
  main();
} catch (e) {
  console.error(`✖ ${e && e.message ? e.message : e}`);
  process.exit(1);
}
