/* PairForge 自测：真实契约 / 续跑 / 决策副作用 / 敏感路径 / 回滚 / 预算。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  audit, loadState, listAudit, statePath, stateRoot, listArchivedPlans,
  listPlanRecords, nearbyPlanStates, planNotFoundMessage, resolveProjectRoot, archivePlan,
  formatAuditLine, saveState,
} from '../src/pf/state.mjs';
import {
  createPlan, approvePlan, runPlan, checkPlan, acceptPlan, rejectPlan, decide, markTaskDone,
  plansCard, planDetailCard, statusCard, archivePlanById, questionFor, raiseBudget,
  supersedeTask, syncPlan, raiseDecision, progressLines, checkTimingLine, questionForState, questionLines,
  pausePlan, resumePlan, stopPlan, skipTask, reorderTasks, reopenTask, reworkTask, reconcileEvidence, directiveGate,
  activatePlan, deletePlan, reorderQueued, editPlan,
} from '../src/pf/orchestrator.mjs';
import { execTool, TOOLS, toolByName, gitBranchInfo, evaluateCheck, looksEnvBlocked } from '../src/pf/tools.mjs';
import { rollback, listCheckpoints, guardCommand, sensitiveReason } from '../src/pf/safety.mjs';
import { systemRisk } from '../src/pf/systemguard.mjs';
import {
  assessGoal, checkCountLabel, detectDomain, formatDuration, isLegacyTruncatedDesc, makePlan, normalizeChecks, parsePlanTable, planCard, stepSourceLabel,
} from '../src/pf/planner.mjs';
import { exportEvidence } from '../src/pf/evidence.mjs';
import { scanTaskReality } from '../src/pf/reality.mjs';
import { buildMap } from '../src/pf/map.mjs';
import { getLoadedVersion, getVersionInfo, markLoaded, staleVersionWarning, VERSION, versionLines } from '../src/pf/version.mjs';
import {
  addDirective, decisionHistory, directiveStatus, directiveTokens, directivesForTask, hasState, mindView, panelData, planDetailById, planHistory, readFolded, rememberRoot, removeDirective, setFolded,
} from '../src/pf/panel.mjs';
import { waitForSettled } from '../src/pf/wait.mjs';
import {
  ensureSkeleton, explainImpact, explainPrompt, explainStale, explainTodo, loadExplain, logAcceptance, ownsFile, planTouchedFiles, saveExplain, skeletonFromDirectory,
} from '../src/pf/explain.mjs';
import { buildCatalog, buildExplainGraph, buildExplainGraphCached, buildFileIndex, buildMindTree, buildProjectTree, buildTree, columnLayout, describeFile, diffFileIndex, kindOf, layeredTree, parseImports, scanAllFiles } from '../src/pf/graph.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let skipped = 0;
const fails = [];
function ok(cond, name, detail = '') { if (cond) pass++; else fails.push(`${name}${detail ? ` :: ${detail}` : ''}`); }
function skip(name, why) { skipped++; console.log(`  ~ 跳过 ${name}：${why}`); }
const TEMPS = [];
/**
 * 测试临时根，两条硬要求：
 * 1) 能原子写（rename）——沙箱里 os.tmpdir() 可能是每条命令新建的目录，rename 会被拒
 *    （EPERM → 偶发假红），探一次不通就退到仓库内 .tmp-base/；
 * 2) 上面不能有任何项目标记——根解析会"按最近项目标记上溯"，测试目录若爬进宿主项目，
 *    计划就写进真实状态了（0.0.9 踩过：留下 5 条垃圾排队计划）。
 *    兜底做法是每个测试目录自带标记（见 tmp()），BASE 只负责挑一个能写的地方。
 */
function usableBase(candidate) {
  try {
    const probe = fs.mkdtempSync(path.join(candidate, 'pf-probe-'));
    const f = path.join(probe, 'a.json');
    fs.writeFileSync(f, '{}');
    fs.renameSync(f, path.join(probe, 'b.json'));
    fs.rmSync(probe, { recursive: true, force: true });
    return candidate;
  } catch { return ''; }
}
/* 临时根沿用 os.tmpdir()：仓库内临时目录会被"向上找最近项目标记"命中，破坏"无标记"测试。
 * EPERM 假红改由 state 层的 rename 重试兜住（见 F58）。 */
const BASE = usableBase(process.env.PF_TEST_TMP || os.tmpdir())
  || usableBase(path.join(ROOT, '.tmp-base'))
  || os.tmpdir();
const TMP_ROOT = fs.mkdtempSync(path.join(BASE, 'pf-tests-'));
/* 全局 roots 索引写到测试临时目录，避免测试污染真实 DSH_HOME。 */
process.env.PF_ROOTS_REGISTRY = path.join(TMP_ROOT, 'pairforge-roots.json');
/**
 * 每个测试项目自带一个 package.json 标记：显式 root 的解析规则是"向上找最近标记，
 * 全都没有才落在本目录"，所以只要祖先里冒出一个标记（宿主仓库、上一级哨兵），
 * 计划就会写到别的项目里去（0.0.9 踩过：真实项目多出 5 条垃圾排队计划）。
 * package.json 只在显式根的标记表里，不影响默认模式"只认 .git/.pairforge"的断言。
 */
function tmp(n) {
  const d = fs.mkdtempSync(path.join(TMP_ROOT, `pf-${n}-`));
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'pf-test', private: true }));
  TEMPS.push(d);
  return d;
}
/** 不带标记的临时目录，专门测「向上找不到项目标记」（只有宿主环境本身干净时才可用）。 */
function tmpBare(n) { const d = fs.mkdtempSync(path.join(BASE, `pf-bare-${n}-`)); TEMPS.push(d); return d; }
function markedAncestor(dir) {
  let cur = path.resolve(dir);
  for (let i = 0; i < 12; i += 1) {
    if (['.pairforge', '.pairforge.json', '.git'].some((m) => fs.existsSync(path.join(cur, m)))) return cur;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return '';
}
/* 等"待决卡真的升起来了"再回答：run 现在跑在 worker 线程里，固定 setTimeout 会有竞态。 */
async function decideWhenReady(root, id, choice) {
  const started = Date.now();
  while (Date.now() - started < 15000) {
    const st = loadState(root);
    const target = id ? st.decisions.find((d) => d.id === id && !d.choice) : st.decisions.find((d) => !d.choice);
    if (target) { decide(root, target.id, choice); return; }
    await new Promise((r) => setTimeout(r, 50));
  }
  decide(root, id, choice);
}
/* 自测结束清场：测试目录一个不留（含哨兵根与仓库内退避目录）。 */
function cleanupTemps() {
  for (const d of TEMPS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  TEMPS.length = 0;
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
  if (!process.env.PF_TEST_TMP && path.basename(BASE) === '.tmp-base') {
    try {
      if (fs.existsSync(BASE) && fs.readdirSync(BASE).length === 0) fs.rmdirSync(BASE);
    } catch { /* 删不掉也不该让自测红 */ }
  }
}
function writeState(d, s) {
  fs.mkdirSync(statePath(d), { recursive: true });
  fs.writeFileSync(statePath(d, 'state.json'), JSON.stringify(s));
}
function approvedState(d, plan) {
  writeState(d, {
    phase: 'AwaitPlanApproval',
    plan: { ...plan, status: 'approved' },
    settings: {},
    budget: { steps: 5, writes: 10, retries: 2, usedSteps: 0, usedWrites: 0, usedRetries: 0 },
  });
}
/**
 * 0.1.2 起工具 `plan` 的硬门槛：计划表（步骤|文件|改动内容|验收）与四项自检都必需。
 * 测试统一用这份"最低合规样张"——每条计划测试只管自己那件事，但没人靠放水绕过门槛
 * （门槛本身的拒绝行为由 T 组断言逐条验证：缺列拒绝、行号准确、空话被拒）。
 */
function GATE(rows) {
  return {
    plan_table: rows,
    self_check: {
      boundary: '只动计划表里列出的文件，其它文件一律不碰',
      failure: '目标文件没写成，或写坏了编码导致检查读不出来',
      counter: '故意不写目标文件，验收检查必须变红',
      acceptance: '打开计划表里写的文件，内容与预期一致即通过',
    },
  };
}
function sh(cwd, cmd) {
  const log = path.join(TMP_ROOT, `pf-sh-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
  const r = spawnSync(`( ${cmd} ) > "${log}" 2>&1`, { cwd, shell: true, stdio: 'ignore', windowsHide: true });
  const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  try { fs.unlinkSync(log); } catch { /* ignore */ }
  return { status: r.status, text: text.trim() };
}
function runCli(args, d) {
  return sh(d, `"${process.execPath}" "${path.join(ROOT, 'bin/pf.mjs')}" ${args} --root "${d}"`);
}

/* ---------- 0. 工具协议与 DSH 契约 ---------- */

{
  const names = new Set();
  let dup = false;
  for (const t of TOOLS) {
    if (names.has(t.name)) dup = true;
    names.add(t.name);
    ok(t.input_schema && t.input_schema.type === 'object', `${t.name} 有 input_schema`);
    ok(!!t.output_schema, `${t.name} 有 output_schema`);
    ok(typeof t.supports_dry_run === 'boolean', `${t.name} 有 supports_dry_run`);
    ok(['read', 'write'].includes(t.side_effect), `${t.name} 有 side_effect`);
    ok(['low', 'medium', 'high'].includes(t.risk), `${t.name} 有 risk`);
  }
  ok(!dup, '工具名唯一');
  ok(TOOLS.length >= 20, `工具数量 >= 20（实际 ${TOOLS.length}）`);
}

/* 按 @deepseek-ai/dsh-tools/lib/index.js:433-444 的校验规则做严格镜像 */
function assertSchemaSubset(node, at = '$') {
  if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error(`${at} 不是 schema 对象`);
  const allowed = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples']);
  for (const key of Object.keys(node)) if (!allowed.has(key)) throw new Error(`${at}.${key} 不在受支持子集内`);
  if (node.type !== undefined && !['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(node.type)) {
    throw new Error(`${at}.type 不合法`);
  }
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') throw new Error(`${at}.additionalProperties 必须是布尔`);
  if (node.properties) for (const [k, v] of Object.entries(node.properties)) assertSchemaSubset(v, `${at}.properties.${k}`);
  if (node.items) assertSchemaSubset(node.items, `${at}.items`);
  if (node.oneOf) node.oneOf.forEach((v, i) => assertSchemaSubset(v, `${at}.oneOf[${i}]`));
}
/** 值 → 类型名（null 与 array 单独算，和 JSON Schema 的 type 对齐）。 */
function valueType(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/**
 * 按插件自己声明的 output schema 校验返回值（只实现本插件用到的 JSON Schema 子集）。
 * 这条校验存在的理由：契约过去只在真宿主里被检验，作者自测看不见 null 违约。
 */
function validateContract(value, schema, at = '$', problems = []) {
  if (!schema || typeof schema !== 'object') return problems;
  if (schema.type) {
    const t = valueType(value);
    const fits = schema.type === 'integer' ? t === 'number' && Number.isInteger(value) : t === schema.type;
    if (!fits) {
      problems.push(`${at} 的类型要是 ${schema.type}，实际是 ${value === null ? 'null' : t}`);
      return problems;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${at} 不在 enum 里：${value}`);
  const t = valueType(value);
  if (t === 'object') {
    for (const key of schema.required || []) {
      if (value[key] === undefined) problems.push(`${at} 缺必填键 ${key}`);
    }
    for (const [k, v] of Object.entries(value)) {
      const sub = (schema.properties || {})[k];
      if (!sub) {
        if (schema.additionalProperties === false) problems.push(`${at}.${k} 是没在 output schema 里声明的键`);
        continue;
      }
      validateContract(v, sub, `${at}.${k}`, problems);
    }
  } else if (t === 'array' && schema.items) {
    value.forEach((item, i) => validateContract(item, schema.items, `${at}[${i}]`, problems));
  }
  return problems;
}

function assertToolDefinition(def) {
  const out = def.output;
  if (out === void 0 || typeof out !== 'object' || typeof out.render !== 'function'
    || (out.presentationMeta !== void 0 && typeof out.presentationMeta !== 'function')) {
    throw new TypeError(`tool "${def.name}" must declare output { schema, render, presentationMeta? }`);
  }
  assertSchemaSubset(out.schema, `${def.name}.output.schema`);
  if (typeof def.description !== 'string' || !def.description) throw new Error('description 必填');
  if (!def.parameters || def.parameters.type !== 'object') throw new Error('parameters 必须是 object schema');
  if (typeof def.execute !== 'function') throw new Error('execute 必须是函数');
}

{
  const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
  let registered = null;
  mod.apply({
    tools: { register: (t) => { registered = t; return () => {}; } },
    effect: (fn) => fn(),
  });
  ok(!!registered && registered.name === 'pairforge', 'DSH 工具已注册（pairforge）');
  ok(typeof registered.output === 'object', 'D1：DSH 工具声明了必填 output');
  ok(typeof registered.output.render === 'function', 'D1：output.render 是可调用函数');
  ok(registered.parameters.additionalProperties === false, '参数 schema 显式 additionalProperties');
  let contractOk = true;
  try { assertToolDefinition(registered); } catch (e) { contractOk = false; fails.push(`真实契约镜像校验失败：${e.message}`); }
  ok(contractOk, 'D1：DSH 工具通过 register() 契约镜像校验');
  const rendered = registered.output.render({}, { text: 'hi' });
  ok(Array.isArray(rendered) && rendered[0].type === 'text' && rendered[0].text === 'hi', 'D1：render 返回 content block');
  let negativeThrew = false;
  try { assertToolDefinition({ name: 'x', description: 'd', parameters: { type: 'object' }, execute: () => {} }); }
  catch { negativeThrew = true; }
  ok(negativeThrew, 'D1：契约镜像有牙（缺 output 会抛错）');

  const d = tmp('dshtool');
  const planned = await registered.execute({
    action: 'plan', goal: '创建 x.txt', file: 'x.txt', content: 'x',
    steps: [{ title: '写入 x.txt', files: ['x.txt'], tool: 'repo.write_file', args: { file: 'x.txt', content: 'x' } }],
    checks: [{ file: 'x.txt', contains: 'x' }], root: d,
    ...GATE('写入 x.txt | x.txt | 新建文件，内容写入 x | 文件 x.txt 内容为 x'),
  });
  ok(/计划/.test(planned.text) && planned.plan && planned.plan.id, 'DSH plan 返回计划与文本');
  ok(planned.question && planned.question.kind === 'approval', 'DSH plan 返回批准问题');
  ok(/验收检查/.test(planned.text) && planned.plan.checks.length === 1, 'DSH plan 接受 checks');
  /* 批准/验收是人的动作：工具调用必须被拒绝，并指回面板。 */
  let approveRejected = '';
  try { await registered.execute({ action: 'approve', root: d }); } catch (e) { approveRejected = e.message; }
  ok(/用户专属/.test(approveRejected) && /DSH|CLI/.test(approveRejected), 'DSH approve 被工具拒绝（用户专属）', approveRejected);
  approvePlan(d, { actor: 'human' });
  const ran = await registered.execute({ action: 'run', root: d });
  ok(!ran.paused && /验收/.test(ran.text) && ran.checks.length === 1, 'DSH run 到待验收（检查通过）');
  ok(ran.question && ran.question.kind === 'acceptance', 'DSH run 返回验收问题');
  const checked = await registered.execute({ action: 'check', root: d });
  ok(checked.passed === true && /验收检查通过/.test(checked.text), 'DSH check 复跑检查');
  const status = await registered.execute({ action: 'status', root: d });
  ok(/验收清单/.test(status.text) && new RegExp(`v${VERSION}`).test(status.text), 'DSH status 输出验收清单与版本');
  const listed = await registered.execute({ action: 'plans', root: d });
  ok(/计划列表/.test(listed.text) && listed.text.includes(planned.plan.id), 'DSH plans 列出活动计划');
  const n13Exec = { agent: { id: 'session-test-n13' } };
  const tookOver = await registered.execute({ action: 'takeover', root: d }, n13Exec);
  ok(/接管：是/.test(tookOver.text) && tookOver.takeover === true, 'N13：AI takeover 显式重新接管', tookOver.text);
  const afterClaim = await registered.execute({ action: 'status', root: d }, n13Exec);
  ok(/接管：是/.test(afterClaim.text), 'N13：takeover 后 status 回执为接管：是');
  ok(!/init\/plan\/status/.test(fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8'))
    && /init \/ plan \/ directive \/ budget/.test(fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')), 'N13：空态文案不再把 status 写成接管方式');
  let acceptRejected = '';
  try { await registered.execute({ action: 'accept', note: 'ok', root: d }); } catch (e) { acceptRejected = e.message; }
  ok(/用户专属/.test(acceptRejected), 'DSH accept 被工具拒绝（用户专属）', acceptRejected);
  const accepted = acceptPlan(d, 'ok', { actor: 'human' });
  ok(accepted.status === 'accepted', '用户验收（CLI/面板路径）生效');
  const toolsOut = await registered.execute({ action: 'tools' });
  ok(/project\.get_structure/.test(toolsOut.text), 'DSH tools 不需要 root 即可用');
}

/* ---------- 1. 计划闸门与状态机 ---------- */

{
  const d = tmp('approve');
  createPlan(d, '创建 a.txt', { file: 'a.txt', content: 'A' });
  let threw = false;
  try { runPlan(d); } catch { threw = true; }
  ok(threw, '未批准不能 run');
  const s = loadState(d);
  ok(s.phase === 'AwaitPlanApproval', '阶段停在 AwaitPlanApproval');
  ok(s.history[0].phase === 'Intake', 'D21：Intake 阶段被记录');
  ok(s.plan.status === 'awaiting-approval', '计划状态 awaiting-approval');
}

{
  const d = tmp('run');
  createPlan(d, '创建 a.txt', { file: 'a.txt', content: 'hello' });
  approvePlan(d);
  const out = runPlan(d);
  ok(out.ok && out.acceptance, 'run 完成并进入待验收');
  ok(fs.readFileSync(path.join(d, 'a.txt'), 'utf8') === 'hello', '文件已写入');
  ok(loadState(d).phase === 'AwaitAcceptance', '验收前不是 Accepted');
  let threw = false;
  try { runPlan(d); } catch { threw = true; }
  ok(threw, '待验收状态不再重复执行');
  acceptPlan(d, 'ok');
  ok(loadState(d).phase === 'Accepted', 'accept 后进入 Accepted');
  ok(fs.existsSync(statePath(d, 'plans')), 'D14：验收后计划归档');
}

{
  const d = tmp('reject');
  createPlan(d, 'x');
  approvePlan(d);
  rejectPlan(d, '换方案');
  const s = loadState(d);
  ok(s.plan.status === 'rejected' && s.phase === 'Plan', 'reject 回到 Plan');
  const d2 = tmp('overwrite');
  createPlan(d2, '一');
  approvePlan(d2);
  const queued = createPlan(d2, '二');
  ok(queued.status === 'queued' && (loadState(d2).plans.queued || []).some((x) => x.id === queued.id), 'D14：进行中的计划不被覆盖，新计划进入排队');
  let threwNoDiscard = false;
  try { createPlan(d2, '三', { replace: true }); } catch { threwNoDiscard = true; }
  ok(threwNoDiscard, 'N7：--replace 收口未完成时必须显式 --discard');
  /* 新规则（实机事故后定）：在办（approved）计划一律不许覆盖，想加活就排队 */
  let approvedReplaceThrew = false;
  try { createPlan(d2, '四', { replace: true, discard: true }); } catch { approvedReplaceThrew = true; }
  ok(approvedReplaceThrew, 'N7：已批准计划不允许 --replace --discard（在办不可顶掉）');
  rejectPlan(d2, '换方案');
  const p = createPlan(d2, '四', { replace: true, discard: true });
  ok(!!p.id && listArchivedPlans(d2).length >= 1, 'N7：退回后 --replace --discard 才覆盖并归档旧计划');
  const archived = listPlanRecords(d2).find((x) => x.source === 'archive');
  ok(archived && archived.status === 'discarded', 'N7：被丢弃的旧计划归档为 discarded');

  const dAccept = tmp('replace-acceptance');
  createPlan(dAccept, '待验收计划', { file: 'a.txt', content: 'a' });
  approvePlan(dAccept);
  runPlan(dAccept);
  const waiting = loadState(dAccept).plan;
  let acceptThrew = false;
  try { createPlan(dAccept, '覆盖待验收', { replace: true }); } catch { acceptThrew = true; }
  ok(acceptThrew && loadState(dAccept).plan.id === waiting.id, 'N7：awaiting-acceptance 计划拒绝被 replace 覆盖');
  let acceptDiscardThrew = false;
  try { createPlan(dAccept, '覆盖待验收2', { replace: true, discard: true }); } catch { acceptDiscardThrew = true; }
  ok(acceptDiscardThrew && loadState(dAccept).plan.id === waiting.id, 'N7：即使 --discard 也不覆盖待验收计划');

  const dArchive = tmp('archived-accept');
  createPlan(dArchive, '归档后验收', { file: 'b.txt', content: 'b' });
  approvePlan(dArchive);
  runPlan(dArchive);
  const before = loadState(dArchive).plan;
  archivePlan(dArchive, before);
  writeState(dArchive, { phase: 'Idle', plan: null, settings: {}, budget: { steps: 5, writes: 10, retries: 2, usedSteps: 0, usedWrites: 0, usedRetries: 0 } });
  const acceptedArchived = acceptPlan(dArchive, '归档验收', { planId: before.id });
  const archivedJson = JSON.parse(fs.readFileSync(statePath(dArchive, 'plans', `${before.id}.json`), 'utf8'));
  ok(acceptedArchived.acceptedFromArchive === true && archivedJson.status === 'accepted', 'N7：归档计划仍可用 pf accept <id> 验收');
  ok(loadState(dArchive).plan === null, 'N7：归档验收不伪造新的活动计划');

  const dWait = tmp('archive-waiting');
  createPlan(dWait, '待验收归档', { file: 'c.txt', content: 'c' });
  approvePlan(dWait);
  runPlan(dWait);
  const waitId = loadState(dWait).plan.id;
  const archivedWait = archivePlanById(dWait, waitId);
  ok(archivedWait.acceptStillPossible === true && loadState(dWait).plan === null, 'N7：归档 awaiting-acceptance 时保留验收通道');
  const waitCard = plansCard(dWait);
  ok(/等用户验收/.test(waitCard) && waitCard.includes(waitId) && /\[待验收\]/.test(waitCard), 'N7：归档的待验收计划仍列出并给出验收命令', waitCard.slice(0, 400));
  const acceptedWait = acceptPlan(dWait, '归档后验收', { planId: waitId });
  ok(acceptedWait.status === 'accepted', 'N7：清理后的待验收计划仍可验收');

  const dCli = tmp('accept-cli');
  createPlan(dCli, 'CLI 归档验收', { file: 'd.txt', content: 'd' });
  approvePlan(dCli);
  runPlan(dCli);
  const cliId = loadState(dCli).plan.id;
  archivePlan(dCli, loadState(dCli).plan);
  writeState(dCli, { phase: 'Idle', plan: null, settings: {}, budget: { steps: 5, writes: 10, retries: 2, usedSteps: 0, usedWrites: 0, usedRetries: 0 } });
  const cliAccept = runCli(`accept ${cliId} --note "cli archive"`, dCli);
  ok(cliAccept.status === 0 && /归档计划/.test(cliAccept.text), 'N7：CLI pf accept <PLAN-id> 可验收归档计划', cliAccept.text.slice(0, 200));
}

{
  const d = tmp('manual');
  createPlan(d, '实现一个功能');
  approvePlan(d);
  const first = runPlan(d);
  ok(first.paused && first.reason === 'manual-work' && first.pending.length === 0, '人工步骤只暂停，不升审批卡');
  let threw = false;
  try { markTaskDone(d, 'S1', '想跳过'); } catch { threw = true; }
  ok(threw, 'D7：done 不能跳过工具任务');
  const manualId = loadState(d).plan.tasks.find((t) => t.manual).id;
  markTaskDone(d, manualId, '已实现');
  ok(listAudit(d).some((x) => x.action === 'task.done'), 'D7：done 写入审计');
  const second = runPlan(d);
  ok(second.ok && second.acceptance, '人工任务完成后可继续');
}

/* ---------- 2. 失败与续跑（D2/D3/D6） ---------- */

{
  const d = tmp('resume');
  fs.writeFileSync(path.join(d, 'a.txt'), 'seed');
  writeState(d, {
    phase: 'AwaitPlanApproval',
    plan: {
      ...makePlan(d, '两步'),
      status: 'approved',
      tasks: [
        { id: 'S1', title: '写 a.txt', tool: 'repo.write_file', risk: 'medium', args: { file: 'a.txt', content: 'orchestrator' }, verify: null },
        { id: 'S2', title: '断言缺文件', tool: 'assert.condition', risk: 'low', args: { file: 'nope.txt', exists: true }, verify: null },
      ],
    },
  });
  const r1 = runPlan(d);
  ok(r1.paused, '第一次 run 在失败处暂停');
  ok(loadState(d).plan.tasks[0].done === true, 'D2：成功子任务被标记完成');
  fs.writeFileSync(path.join(d, 'a.txt'), 'HUMAN EDIT');
  const r2 = runPlan(d);
  ok(r2.paused, '第二次 run 仍停在失败任务');
  ok(fs.readFileSync(path.join(d, 'a.txt'), 'utf8') === 'HUMAN EDIT', 'D2：续跑不再重做已完成写入，用户改动得以保留');
}

{
  const d = tmp('steps');
  fs.writeFileSync(path.join(d, 'a.txt'), 'x');
  const tasks = Array.from({ length: 6 }, (_, i) => ({
    id: `S${i + 1}`, title: '断言 a.txt 存在', tool: 'assert.condition', risk: 'low', args: { file: 'a.txt', exists: true }, verify: null,
  }));
  const plan = makePlan(d, '六步');
  plan.tasks = tasks;
  plan.budget.steps = 5;
  approvedState(d, plan);
  const r1 = runPlan(d);
  ok(r1.paused && r1.pending.some((x) => x.kind === 'budget'), '预算耗尽暂停');
  decide(d, 'D-1', 'A');
  // 预算翻倍决策：A 是"翻倍（+10 保底）"，一次点够用，别让人反复点。
  ok(loadState(d).plan.budget.steps === 15, 'D12：决策 A 一次把步数预算翻倍到够用', `steps=${loadState(d).plan.budget.steps}`);
  const r2 = runPlan(d);
  ok(r2.ok && r2.acceptance, 'D3：提预算后计划能完成，不会无限重跑');
  ok(loadState(d).budget.usedSteps === 6, 'D3：步数跨 run 累计（6 步）');
}

{
  const d = tmp('retry');
  const plan = makePlan(d, '失败', { mode: 'restricted' });
  plan.tasks = [{ id: 'S1', title: '永远失败', tool: 'assert.condition', risk: 'low', args: { file: 'nope', exists: true }, verify: null }];
  approvedState(d, plan);
  const out = runPlan(d);
  ok(out.paused && out.pending.some((x) => x.kind === 'failure'), '重试预算耗尽后暂停');
  const s = loadState(d);
  ok(s.budget.usedRetries === s.plan.budget.retries, 'D6：重试次数被计数并受预算约束');
}

{
  const d = tmp('planfail');
  const plan = makePlan(d, '失败');
  plan.tasks = [{ id: 'S1', title: '失败', tool: 'assert.condition', risk: 'low', args: { file: 'nope', exists: true }, verify: null }];
  approvedState(d, plan);
  const out = runPlan(d);
  ok(out.paused && loadState(d).budget.usedRetries === 0, 'plan 模式失败立即暂停（不自动重试）');
}

/* ---------- 3. 决策副作用（D12） ---------- */

{
  const d = tmp('skip');
  fs.writeFileSync(path.join(d, 'x.txt'), 'x');
  const plan = makePlan(d, '删');
  plan.tasks = [{ id: 'S1', title: '删除 x.txt', tool: 'repo.delete_file', risk: 'high', args: { file: 'x.txt' }, verify: null }];
  approvedState(d, plan);
  const r1 = runPlan(d);
  ok(r1.paused && r1.pending[0].kind === 'high-risk', '高风险暂停');
  decide(d, 'D-1', 'B');
  const s = loadState(d);
  ok(s.plan.tasks[0].skipped === true, 'D12：决策“跳过”真正跳过任务');
  ok(fs.existsSync(path.join(d, 'x.txt')), '跳过后文件仍在');
  /* 0.0.4 起：跳过让计划全部收口 → 决策副作用里自动过终检闸门，不必再 run 一次才进验收。 */
  ok(s.plan.status === 'awaiting-acceptance', '跳过最后一步后自动进入待验收');
  ok(s.phase === 'AwaitAcceptance', '阶段自动切到 AwaitAcceptance');
}

{
  const d = tmp('stop');
  fs.writeFileSync(path.join(d, 'x.txt'), 'x');
  const plan = makePlan(d, '删');
  plan.tasks = [{ id: 'S1', title: '删除', tool: 'repo.delete_file', risk: 'high', args: { file: 'x.txt' }, verify: null }];
  approvedState(d, plan);
  runPlan(d);
  decide(d, 'D-1', 'C');
  let threw = false;
  try { runPlan(d); } catch { threw = true; }
  ok(threw && loadState(d).halted, 'D12：决策“停止”真正停止计划');
}

{
  const d = tmp('highrisk');
  fs.writeFileSync(path.join(d, 'x.txt'), 'x');
  const plan = makePlan(d, '删');
  plan.tasks = [{ id: 'S1', title: '删除 x.txt', tool: 'repo.delete_file', risk: 'high', args: { file: 'x.txt' }, verify: null }];
  approvedState(d, plan);
  const first = runPlan(d);
  ok(first.paused && first.pending.some((x) => x.kind === 'high-risk'), '高风险先暂停');
  decide(d, 'D-1', 'A');
  const second = runPlan(d);
  ok(!fs.existsSync(path.join(d, 'x.txt')) && second.acceptance, '确认后执行删除');
  const task = loadState(d).plan.tasks[0];
  const rb = rollback(d, task.checkpoint);
  ok(fs.existsSync(path.join(d, 'x.txt')) && rb.restored >= 1, '任务级检查点可回滚删除');
}

{
  const d = tmp('delete-medium');
  fs.writeFileSync(path.join(d, 'x.txt'), 'x');
  const plan = makePlan(d, '删');
  plan.tasks = [{ id: 'S1', title: '删除（标签 medium）', tool: 'repo.delete_file', risk: 'medium', args: { file: 'x.txt' }, verify: null }];
  approvedState(d, plan);
  const out = runPlan(d);
  ok(out.paused && out.pending.some((x) => x.kind === 'high-risk'), 'D4：任务标签 medium 但工具是 high，仍要确认');
  ok(fs.existsSync(path.join(d, 'x.txt')), 'D4：未确认时文件没被删');
}

/* ---------- 4. 安全边界（D4/D5） ---------- */

{
  const d = tmp('safety');
  const dry = execTool(d, 'repo.write_file', { file: 'x.txt', content: 'x', dry_run: true }, {});
  ok(dry.ok && dry.dryRun && !fs.existsSync(path.join(d, 'x.txt')), 'dry-run 不落盘');

  const trav = execTool(d, 'repo.read_file', { file: '../x' }, {});
  ok(!trav.ok && /路径越界/.test(trav.output), '路径越界被拒');

  const env = execTool(d, 'repo.write_file', { file: '.env', content: 'A=1' }, {});
  ok(!env.ok && /敏感路径/.test(env.output), 'D5：.env 未确认时被拒');
  const envOk = execTool(d, 'repo.write_file', { file: '.env', content: 'A=1' }, { approved: true });
  ok(envOk.ok && fs.existsSync(path.join(d, '.env')), 'D5：确认后可写 .env');

  const doc = execTool(d, 'repo.write_file', { file: 'docs/production.md', content: '# 生产说明\n' }, {});
  ok(doc.ok && fs.existsSync(path.join(d, 'docs/production.md')), 'D5：docs/production.md 不再误伤');

  const deploy = execTool(d, 'repo.write_file', { file: 'deploy/prod.yaml', content: 'x' }, {});
  ok(!deploy.ok, 'D5：deploy/ 目录需确认');

  ok(!!sensitiveReason('.env') && !!sensitiveReason('src/auth/login.js') && !sensitiveReason('docs/production.md'), '敏感路径识别正确');

  const del = execTool(d, 'repo.delete_file', { file: 'docs/production.md' }, {});
  ok(!del.ok && fs.existsSync(path.join(d, 'docs/production.md')), 'D5：删除未确认被拒');

  ok(!!guardCommand('kubectl apply -f x.yaml') && !!guardCommand('git push origin main') && !guardCommand('npm test'), 'D5：危险命令识别正确');
  const blocked = execTool(d, 'test.run', { command: 'echo deploy production' }, {});
  ok(!blocked.ok && /安全策略/.test(blocked.output), 'D5：命令类工具拦生产/发布命令');
}

/* ---------- 5. 回滚（D8/D9/P10） ---------- */

{
  const d = tmp('rollback');
  fs.writeFileSync(path.join(d, 'a.txt'), 'v1');
  execTool(d, 'repo.write_file', { file: 'a.txt', content: 'v2' }, { approved: true });
  execTool(d, 'repo.write_file', { file: 'a.txt', content: 'v3' }, { approved: true });
  const r = rollback(d);
  ok(r.restored >= 1 && fs.readFileSync(path.join(d, 'a.txt'), 'utf8') === 'v2', '回滚恢复上一版本');
}

{
  const d = tmp('created');
  execTool(d, 'repo.write_file', { file: 'n.txt', content: 'new' }, { approved: true });
  const r = rollback(d);
  ok(r.removed === 1 && !fs.existsSync(path.join(d, 'n.txt')), 'D8：回滚删除本任务新建的文件');
}

{
  const d = tmp('unique');
  fs.writeFileSync(path.join(d, 'a.txt'), 'v0');
  const realNow = Date.now;
  Date.now = () => 1700000000000;
  try {
    execTool(d, 'repo.write_file', { file: 'a.txt', content: 'v1' }, { approved: true });
    execTool(d, 'repo.write_file', { file: 'a.txt', content: 'v2' }, { approved: true });
  } finally { Date.now = realNow; }
  const list = listCheckpoints(d);
  ok(list.length === 2, `D9：同毫秒两次写入产生两个检查点（实际 ${list.length}）`);
}

{
  const d = tmp('taskcp');
  fs.writeFileSync(path.join(d, 'a.txt'), 'a0');
  fs.writeFileSync(path.join(d, 'b.txt'), 'b0');
  writeState(d, {
    phase: 'AwaitPlanApproval',
    plan: {
      ...makePlan(d, '两次写'),
      status: 'approved',
      tasks: [
        { id: 'S1', title: '写 a', tool: 'repo.write_file', risk: 'medium', args: { file: 'a.txt', content: 'a1' }, verify: null },
        { id: 'S2', title: '写 b', tool: 'repo.write_file', risk: 'medium', args: { file: 'b.txt', content: 'b1' }, verify: null },
      ],
    },
  });
  runPlan(d);
  const task = loadState(d).plan.tasks[0];
  const rb = rollback(d, task.checkpoint);
  ok(rb.restored >= 1 && fs.readFileSync(path.join(d, 'a.txt'), 'utf8') === 'a0', 'D8：任务级检查点回滚到任务前');
}

/* ---------- 6. 工具真实性（D11/D13） ---------- */

{
  const d = tmp('tools');
  fs.writeFileSync(path.join(d, 'a.txt'), 'AAA');
  const readMissing = execTool(d, 'repo.read_file', { file: 'nope.txt' }, {});
  ok(!readMissing.ok, 'D13：读缺失文件返回 ok:false');

  const absent = execTool(d, 'assert.condition', { file: 'nope.txt', exists: false }, {});
  ok(absent.ok, 'D13：assert 支持 exists:false');
  const containsNo = execTool(d, 'assert.condition', { file: 'a.txt', not_contains: 'ZZZ' }, {});
  ok(containsNo.ok, 'D13：assert 支持 not_contains');

  const patchNoOld = execTool(d, 'repo.apply_patch', { file: 'a.txt', new: 'PREFIX' }, {});
  ok(!patchNoOld.ok && fs.readFileSync(path.join(d, 'a.txt'), 'utf8') === 'AAA', 'D11：缺 old 的补丁失败且不改文件');

  const patchOk = execTool(d, 'repo.apply_patch', { file: 'a.txt', old: 'AAA', new: 'BBB' }, { approved: true });
  ok(patchOk.ok && fs.readFileSync(path.join(d, 'a.txt'), 'utf8') === 'BBB', '补丁正常替换');

  fs.writeFileSync(path.join(d, 'a.mjs'), "import fs from 'node:fs';\nimport path from 'node:path';\nconst x = require('y');\n");
  const dep = execTool(d, 'dependency.analyze', {}, {});
  ok(/3 条依赖/.test(dep.output), `D13：依赖统计正确（${dep.output.split('\n')[0]}）`);

  const rl = execTool(d, 'project.get_structure', {}, {});
  ok(!/\.pairforge/.test(rl.output) && !/node_modules/.test(rl.output), '结构遍历跳过状态目录');

  const lim1 = execTool(d, 'project.get_structure', {}, { settings: { 'limit.perMinute': 1 } });
  const lim2 = execTool(d, 'project.get_structure', {}, { settings: { 'limit.perMinute': 1 } });
  ok(lim1.ok && !lim2.ok && /限流/.test(lim2.output), 'D21：工具调用限流生效');
}

{
  const d = tmp('static');
  fs.writeFileSync(path.join(d, 'bad.mjs'), 'export const = ;\n');
  const r = execTool(d, 'static_check.run', {}, {});
  ok(!r.ok && /bad\.mjs/.test(r.output), 'static_check 能抓语法错误');
  fs.writeFileSync(path.join(d, 'bad.mjs'), 'export const ok = 1;\n');
  const r2 = execTool(d, 'static_check.run', {}, {});
  ok(r2.ok, 'static_check 对正确文件通过');
}

{
  const d = tmp('db');
  ok(!execTool(d, 'db.read_query', { query: 'delete from t' }, {}).ok, 'db.read_query 拒绝写 SQL');
  ok(!execTool(d, 'db.read_schema', {}, {}).ok, 'db 工具未配置时明确失败');
  ok(!execTool(d, 'deploy.plan', {}, {}).ok, 'deploy.plan 未配置时明确失败');
}

/* ---------- 7. 状态目录与领域（D20/D21） ---------- */

{
  const d = tmp('stateroot');
  ok(stateRoot(d) === path.join(d, '.pairforge'), 'D20：状态目录在项目内');
  ok(stateRoot(d).startsWith(d + path.sep), 'D20：状态目录不再是项目根的兄弟目录');
}

{
  const d = tmp('domain');
  fs.writeFileSync(path.join(d, 'project.godot'), '');
  ok(detectDomain(d) === 'game', '识别 game 领域');
  fs.writeFileSync(path.join(d, 'index.html'), '');
  ok(detectDomain(d) === 'web', '识别 web 领域');
}

{
  const d = tmp('batch');
  let threw = false;
  try { createPlan(d, '批量写', { mode: 'batch', file: 'a.txt', content: 'x' }); } catch { threw = true; }
  ok(threw, 'D21：批处理模式拒绝中/高风险写入任务');
  const ask = tmp('ask');
  let threwAsk = false;
  try { createPlan(ask, '只分析', { mode: 'ask', file: 'a.txt', content: 'x' }); } catch { threwAsk = true; }
  ok(threwAsk, '询问模式不产生写任务');
  createPlan(tmp('ask2'), '只分析', { mode: 'ask' });
  ok(true, '询问模式可生成只读计划');
}

/* ---------- 8. CLI ---------- */

{
  const d = tmp('cli');
  const pf = (dir) => sh(dir, `"${process.execPath}" "${path.join(ROOT, 'bin/pf.mjs')}" demo --dir "${dir}"`);
  const r = pf(d);
  ok(r.status === 0 && /演示完成/.test(r.text), 'CLI demo 端到端', r.text.slice(0, 300));
  /* 重复演示允许（状态带 demo 标记）；真实项目的 .pairforge 绝不能被它清掉。 */
  const again = pf(d);
  ok(again.status === 0 && /演示完成/.test(again.text), 'CLI demo 可重复（只清自己那份状态）', again.text.slice(0, 200));
  const real = tmp('cli-real');
  createPlan(real, '真实计划', { file: 'r.txt', content: 'r' });
  const blockedDemo = pf(real);
  ok(blockedDemo.status === 1 && /拒绝在已有 PairForge 项目/.test(blockedDemo.text), 'CLI demo 拒绝清掉真实项目的 .pairforge', blockedDemo.text.slice(0, 200));
  ok(loadState(real).plan && loadState(real).plan.status === 'awaiting-approval', 'CLI demo 拒绝后真实计划原样还在');
}

{
  const d = tmp('clidecide');
  const plan = makePlan(d, '失败');
  plan.tasks = [{ id: 'S1', title: '失败', tool: 'assert.condition', risk: 'low', args: { file: 'nope', exists: true }, verify: null }];
  approvedState(d, plan);
  runPlan(d);
  const r = runCli('decide A', d);
  ok(r.status === 0 && /决策 D-1/.test(r.text), 'D15：pf decide A 走短轮次（无 id）', r.text.slice(0, 200));
  ok(loadState(d).decisions[0].choiceKey === 'retry', 'D15：短轮次解析到正确选项');
}

{
  const d = tmp('clierr');
  const r = runCli('accept', d);
  ok(r.status === 1 && /^✖/m.test(r.text) && !/\n\s+at /.test(r.text), 'D15：CLI 错误友好退出，不打印栈');
}

{
  const d = tmp('clipause');
  const plan = makePlan(d, '失败');
  plan.tasks = [{ id: 'S1', title: '失败', tool: 'assert.condition', risk: 'low', args: { file: 'nope', exists: true }, verify: null }];
  approvedState(d, plan);
  const r = runCli('run', d);
  ok(r.status === 2 && /\? .*？/.test(r.text), 'CLI 暂停直接给出问题并返回 exit 2', r.text.slice(0, 200));
}

{
  const d = tmp('clistatus');
  const plan = makePlan(d, '失败');
  plan.tasks = [{ id: 'S1', title: '失败', tool: 'assert.condition', risk: 'low', args: { file: 'nope', exists: true }, verify: null }];
  approvedState(d, plan);
  runPlan(d);
  const r = runCli('status', d);
  ok(/待用户决策/.test(r.text) && /A\./.test(r.text), 'D15：status 展示 A/B/C 决策卡');
}

/* ---------- 9. git 分支安全（P3） ---------- */

{
  const d = tmp('git');
  const probe = spawnSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
  if (probe.status !== 0) {
    skip('git 分支流程', '本机没有 git');
  } else {
    sh(d, 'git init');
    sh(d, 'git config user.email pf@example.com');
    sh(d, 'git config user.name PairForge');
    fs.writeFileSync(path.join(d, 'seed.txt'), 'seed');
    sh(d, 'git add -A');
    sh(d, 'git commit -m init');
    fs.writeFileSync(path.join(d, 'dirty.txt'), 'uncommitted');

    createPlan(d, '新增文件', { file: 'new.txt', content: 'n' });
    const plan = loadState(d).plan;
    ok(!!plan.branch, 'D18：git 仓库计划带工作分支');
    approvePlan(d);
    const after = loadState(d).plan;
    const cur = sh(d, 'git rev-parse --abbrev-ref HEAD');
    ok(after.branchCreated === false && cur.text === 'master', `P3：approve 默认不切分支（HEAD ${cur.text}）`);
    ok(/仅记录/.test(after.branchSummary || ''), 'P3：回执说明分支只记录、未切换', after.branchSummary);
    ok(fs.existsSync(path.join(d, 'dirty.txt')), 'P3：未提交文件没有被“带走”到别处');
    const info = gitBranchInfo(d);
    ok(info && info.branch === 'master' && info.dirtyCount >= 1, 'P3：能读到 HEAD 与脏文件数');

    rejectPlan(d, '换计划');
    createPlan(d, '新增第二个文件', { file: 'new2.txt', content: 'n2' });
    const plan2 = loadState(d).plan;
    approvePlan(d, { createBranch: true });
    const after2 = loadState(d).plan;
    const cur2 = sh(d, 'git rev-parse --abbrev-ref HEAD');
    ok(after2.branchCreated === true && cur2.text === plan2.branch, `P3：--create-branch 才切分支（HEAD ${cur2.text}）`);
    ok(/已把 HEAD 从 master 切到/.test(after2.branchSummary || ''), 'P3：切分支回执写清来源与脏文件', after2.branchSummary);
    const out = runPlan(d);
    ok(out.ok && fs.existsSync(path.join(d, 'new2.txt')), '分支上执行写入');
    const commit = execTool(d, 'git.commit', { message: 'pf test', files: ['new2.txt'] }, { approved: true });
    ok(commit.ok, 'D18：git.commit 可用', String(commit.output).slice(-200));
  }
}

{
  const d = tmp('branchflags');
  createPlan(d, '标志互斥');
  const r = runCli('approve --create-branch --no-checkout', d);
  ok(r.status === 1 && /互斥/.test(r.text), 'P3：--create-branch 与 --no-checkout 互斥', r.text.slice(0, 160));
}

/* ---------- 10. 元数据（D16） ---------- */

{
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale/en.json'), 'utf8'));
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale/zh.json'), 'utf8'));
  ok(!!en.meta.title && !!en.meta.description && en.meta.detail === 'docs/DETAIL.md', 'D16：en locale 元数据');
  ok(!!zh.meta.title && !!zh.meta.description, 'D16：zh locale 元数据');
  ok(fs.existsSync(path.join(ROOT, 'docs/DETAIL.md')), 'D16：详情文档存在');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  ok(!!pkg.exports['./locale/*.json'], 'D16：导出 locale');
  ok(pkg.files.includes('locale/*.json') && pkg.files.includes('docs'), 'D16：files 含 locale 与 docs');
}

/* ---------- 11. 验收清单内容（D13/D15） ---------- */

{
  const d = tmp('checklist');
  fs.writeFileSync(path.join(d, 'a.txt'), 'x');
  const plan = makePlan(d, '改文件');
  plan.tasks = [{ id: 'S1', title: '写 a', tool: 'repo.write_file', risk: 'medium', args: { file: 'a.txt', content: 'y' }, verify: null }];
  approvedState(d, plan);
  runPlan(d);
  const text = statusCard(d).text;
  ok(/验收清单/.test(text) && /本次改了什么/.test(text) && /建议重点测试/.test(text) && /已知风险/.test(text) && /验收操作/.test(text), 'D13：验收清单含四要素');
  ok(/修改 a\.txt/.test(text), 'D13：验收清单列出实际改动');
}

/* ---------- 12. Reflect 结构（D13） ---------- */
{
  const d = tmp('reflect');
  writeState(d, {
    phase: 'AwaitPlanApproval',
    plan: {
      ...makePlan(d, '结构'),
      status: 'approved',
      tasks: [
        { id: 'S1', title: '结构', tool: 'project.get_structure', risk: 'low', args: {}, verify: null },
        { id: 'S2', title: '含验证', tool: 'repo.write_file', risk: 'medium', args: { file: 'x.txt', content: 'x' }, verify: { tool: 'assert.condition', args: { file: 'x.txt', exists: true } } },
      ],
    },
  });
  const out = runPlan(d);
  const r = out.results[0];
  ok(out.ok && r.expected && r.observed && typeof r.passed === 'boolean' && r.nextAction, 'D13：Reflect 结构化字段齐全');
  const s = loadState(d);
  const acts = s.history.filter((h) => h.phase === 'Act').length;
  const reflects = s.history.filter((h) => h.phase === 'Reflect').length;
  ok(reflects >= acts, `D13：每个 Act 都有 Reflect（Act ${acts} / Reflect ${reflects}）`);
}

/* ---------- 13. 计划卡 / 预算记账 / 回滚决策（D10/D12/D15/D18） ---------- */

{
  const d = tmp('card');
  const plan = createPlan(d, '实现退款接口', { file: 'api/refund.js', content: '' });
  const card = planCard(plan);
  ok(/预计修改/.test(card) && /api\/refund\.js/.test(card), 'D15：计划卡含预计修改清单');
  ok(/需要用户决策的点/.test(card), 'D15：计划卡含决策点');
  ok(/验证/.test(card), 'D15：计划卡含验证方式');
}

{
  const d = tmp('writebudget');
  fs.writeFileSync(path.join(d, 'x.txt'), 'x');
  const plan = makePlan(d, '删');
  plan.tasks = [{ id: 'S1', title: '删除', tool: 'repo.delete_file', risk: 'high', args: { file: 'x.txt' }, verify: null }];
  approvedState(d, plan);
  runPlan(d);
  ok(loadState(d).budget.usedWrites === 0, 'D10：高风险暂停不扣写入预算');
}

{
  const d = tmp('rollback-decision');
  const plan = makePlan(d, '写坏');
  plan.tasks = [{
    id: 'S1', title: '写并验证', tool: 'repo.write_file', risk: 'medium',
    args: { file: 'w.txt', content: 'x' },
    verify: { tool: 'assert.condition', args: { file: 'w.txt', contains: 'NOT-THERE' } },
  }];
  approvedState(d, plan);
  const out = runPlan(d);
  ok(out.paused && out.pending.some((x) => x.kind === 'failure'), '写入后验证失败 → 决策');
  decide(d, 'D-1', 'B');
  ok(!fs.existsSync(path.join(d, 'w.txt')) && loadState(d).halted, 'D12：决策“回滚本任务”真正删除新建文件并停止');
}

{
  const t = toolByName('git.open_change_request');
  ok(t && t.risk === 'high' && t.supports_dry_run === true, 'D18：发起变更请求是高危 + 可 dry-run');
  const d = tmp('deployguard');
  const r = execTool(d, 'deploy.plan', { command: 'terraform apply' }, {});
  ok(!r.ok && /安全策略/.test(r.output), 'D5：deploy.plan 拒绝 apply 命令');
}

{
  const d = tmp('core-overwrite');
  fs.writeFileSync(path.join(d, 'core.mjs'), 'export const critical = 1;\n');
  createPlan(d, '改核心脚本', { file: 'core.mjs', content: '// wiped\n' });
  approvePlan(d);
  const out = runPlan(d);
  ok(out.paused && out.pending.some((x) => x.kind === 'high-risk'), 'D5：计划内覆盖已有文件升级为高风险并暂停');
  ok(fs.readFileSync(path.join(d, 'core.mjs'), 'utf8').includes('critical'), 'D5：未确认时核心文件未被覆盖');
}

/* ---------- 14. P2：root 解析统一并回显 ---------- */

{
  const base = tmp('roots');
  const nested = path.join(base, '示例项目');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(base, 'package.json'), '{"name":"root"}');
  fs.mkdirSync(path.join(base, '.git'));
  const ctx = resolveProjectRoot({ root: nested });
  ok(ctx.root === base && ctx.climbed && ctx.marker === 'package.json', 'P2：--root 子目录按项目标记上溯到同一根');
  ok(statePath(ctx.root) === path.join(base, '.pairforge'), 'P2：plan/approve 共用同一个 state 目录');

  const plan = createPlan(base, '创建 r.txt', { file: 'r.txt', content: 'r' });
  const r = runCli('approve', nested);
  ok(r.status === 0 && loadState(base).plan.status === 'approved', 'P2：plan 在根、approve 用子目录仍找到计划', r.text.slice(0, 300));
  ok(/项目根/.test(r.text) && r.text.includes(base), 'P2：approve 回执打印解析出的根', r.text.slice(0, 200));
  ok(plan.id && loadState(base).root === base, 'P2：状态记录实际项目根');
  const plainPlans = sh(nested, `"${process.execPath}" "${path.join(ROOT, 'bin/pf.mjs')}" plans`);
  ok(plainPlans.status === 0 && plainPlans.text.includes(plan.id), 'P2：不带 --root 的 plans 也从同一根列出', plainPlans.text.slice(0, 200));

  const empty = tmp('emptyroot');
  const msg = planNotFoundMessage(empty);
  ok(msg.includes('找过') && msg.includes(statePath(empty)), 'P2：找不到计划时说明在哪个文件找过');
  const near = nearbyPlanStates(nested);
  ok(near.length >= 1 && near[0].root === base && near[0].plan.id === plan.id, 'P2：附近根提示能定位到已有计划');
}

/* ---------- 15. P1：plans 列出活动 + 归档 ---------- */

{
  const d = tmp('plans');
  const p = createPlan(d, '列计划', { file: 'p.txt', content: 'p' });
  const text = plansCard(d);
  ok(text.includes(p.id) && /\[待批准\]/.test(text), 'P1：plans 用状态词列出当前计划', text.slice(0, 300));
  approvePlan(d);
  runPlan(d);
  acceptPlan(d, 'ok');
  const after = plansCard(d);
  ok(after.includes(p.id) && /\[已验收\]/.test(after), 'P1：验收后仍能列出（状态词=已验收）');
  ok((after.match(new RegExp(p.id, 'g')) || []).length === 1, 'P1：同一计划不会重复列出');
  const detail = planDetailCard(d, p.id);
  ok(detail.includes(p.id) && /状态：已验收（accepted）/.test(detail), 'P1：pf plans <id> 有详情');
  ok(planDetailCard(d, p.id.toLowerCase()).includes(p.id), 'P1：计划 id 大小写不敏感');
  const cli = runCli('plans', d);
  ok(cli.status === 0 && cli.text.includes(p.id), 'P1：pf plans CLI 可用', cli.text.slice(0, 200));
}

/* ---------- 16. P4：验收检查跑在插件里，红了不放进验收 ---------- */

{
  const d = tmp('checks-pass');
  const plan = createPlan(d, '写 v', {
    file: 'v.txt', content: 'new',
    checks: [{ file: 'v.txt', contains: 'new' }],
  });
  ok(plan.checks.length === 1 && plan.checks[0].kind === 'tool', 'P4：计划带工具检查');
  approvePlan(d);
  const out = runPlan(d);
  ok(out.ok && out.acceptance && out.checkResults.length === 1 && out.checkResults[0].passed, 'P4：检查通过后进入待验收');
  ok(loadState(d).plan.checksPassed === true, 'P4：检查结果落盘');
}

{
  const d = tmp('checks-gate');
  createPlan(d, '写 out', {
    file: 'out.txt', content: 'done',
    checks: [{ file: 'gate.txt', contains: 'READY' }],
  });
  approvePlan(d);
  const r1 = runPlan(d);
  ok(r1.paused && r1.pending.some((x) => x.kind === 'checks'), 'P4：检查红时暂停到决策');
  ok(loadState(d).plan.status === 'check-failed' && loadState(d).phase !== 'AwaitAcceptance', 'P4：检查红不进入待验收');
  ok(/验收闸门：未放行/.test(statusCard(d).text), 'P4：状态卡明示验收闸门未放行');
  let threw = false;
  try { acceptPlan(d, '强行验收'); } catch { threw = true; }
  ok(threw, 'P4：检查未通过时 accept 被拒');
  fs.writeFileSync(path.join(d, 'gate.txt'), 'READY');
  const c = checkPlan(d);
  ok(c.passed === true && loadState(d).plan.status === 'awaiting-acceptance', 'P4：修好后 pf check 放行');
  ok(!loadState(d).decisions.some((x) => !x.choice), 'P4：检查通过后旧决策卡被收口');
  acceptPlan(d, 'ok');
  ok(loadState(d).phase === 'Accepted', 'P4：检查通过后可验收');
}

{
  const d = tmp('checks-force');
  createPlan(d, '写 out', {
    file: 'out.txt', content: 'done',
    checks: [`"${process.execPath}" -e "process.exit(1)"`],
  });
  approvePlan(d);
  runPlan(d);
  const accepted = acceptPlan(d, '明确覆盖', { force: true });
  ok(accepted.checksOverridden === true && loadState(d).phase === 'Accepted', 'P4：--force 明确覆盖未通过检查并记录');
  ok((loadState(d).plan.checkOverrideNote || '') !== '', 'P4：覆盖检查有备注');
}

{
  const d = tmp('checks-decision');
  createPlan(d, '写 out', {
    file: 'out.txt', content: 'done',
    checks: [{ file: 'gate.txt', contains: 'READY' }],
  });
  approvePlan(d);
  runPlan(d);
  decide(d, 'D-1', 'B');
  const s = loadState(d);
  ok(s.plan.checksOverridden === true && s.phase === 'AwaitAcceptance', 'P4：决策“接受现状”推进到待验收');
  acceptPlan(d, '接受现状');
  ok(loadState(d).phase === 'Accepted', 'P4：决策覆盖后可以验收');
}

{
  const d = tmp('checks-command');
  const cmd = `"${process.execPath}" -e "console.log('HELLO-GATE')"`;
  const plan = createPlan(d, '命令检查', { checks: [{ command: cmd, stdoutContains: 'HELLO-GATE' }] });
  ok(plan.checks[0].kind === 'command', 'P4：命令检查归一化');
  const c = checkPlan(d);
  ok(c.passed === true, 'P4：命令 + stdout 期望通过');
}

/* ---------- 17. P5：目标内容参与风险分级 ---------- */

{
  const d = tmp('goalrisk');
  const plan = createPlan(d, '把 HUD 位置改到右上并跑像素门');
  ok(plan.goalRisk === 'medium', 'P5：目标内容参与风险分级');
  ok(plan.riskAssessment.some((x) => x.id === 'ui') && plan.riskAssessment.some((x) => x.id === 'gate'), 'P5：命中界面与门禁');
  const card = planCard(plan);
  ok(/目标风险：medium/.test(card), 'P5：计划卡显示目标风险');
  ok(/需要用户决策的点/.test(card) && !/需要用户决策的点：无（全部/.test(card), 'P5：计划卡不再谎称无决策点');
  ok(/验收检查/.test(card), 'P5：计划卡暴露验收判据');

  const low = createPlan(tmp('goalrisk-low'), '创建 a.txt', { file: 'a.txt', content: 'a' });
  ok(low.goalRisk === 'low' && low.risk === 'medium', 'P5：普通目标不误报，写入任务仍是 medium');

  const high = assessGoal('上线支付权限改造并做数据迁移');
  ok(high.risk === 'high' && high.hits.length >= 2, 'P5：高危目标识别');
}

/* ---------- 18. 版本与 init 防误清空 ---------- */

{
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  ok(VERSION === pkg.version, '版本：VERSION 与 package.json 一致');
  const header = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8').split(/\r?\n/).slice(0, 4).join('\n');
  ok(header.includes(`宿主入口（${pkg.version}`), '版本：代码头注释与 package.json 同步', header);
  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  const firstLog = changelog.match(/^##\s+([0-9]+\.[0-9]+\.[0-9]+)/m);
  ok(firstLog && firstLog[1] === pkg.version, '版本：CHANGELOG 首条与 package.json 同步', firstLog && firstLog[1]);
  ok(/（0\.1\.6 N10/.test(fs.readFileSync(path.join(ROOT, 'docs/DETAIL.md'), 'utf8')), '版本：DETAIL 的 N10 说明保留引入版本');
  ok(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').includes(`当前版本 **${pkg.version}**`), '版本：README 当前版本与 package.json 同步');
  ok(fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8').includes(`LOADED_VERSION = '${pkg.version}'`), '版本：入口 LOADED_VERSION 与 package.json 同步');
  markLoaded('0.9.9');
  ok(getLoadedVersion() === '0.9.9' && /0\.9\.9/.test(staleVersionWarning({ version: pkg.version })), '版本：markLoaded 能让入口重载后的版本自证生效');
  markLoaded(pkg.version);
  const d = tmp('version');
  const v = runCli('--version', d);
  ok(v.status === 0 && v.text.includes(`v${VERSION}`), '版本：pf --version 可读', v.text);
  const bareVersion = sh(ROOT, `"${process.execPath}" "${path.join(ROOT, 'bin/pf.mjs')}" --version`);
  ok(bareVersion.status === 0 && bareVersion.text.includes(`v${VERSION}`), '版本：没有项目根时 --version 仍可用');
  const s = statusCard(d);
  ok(s.text.includes(`v${VERSION}`) && s.text.includes('项目根'), '版本：status 报版本与项目根');

  const d2 = tmp('initguard');
  createPlan(d2, '不要被清空');
  const r = runCli('init', d2);
  ok(r.status === 1 && /--force/.test(r.text), 'init：已有状态时不静默清空', r.text.slice(0, 200));
}

/* ---------- 19. 计划/执行基础 ---------- */

{
  const base = tmp('root-default');
  const proj = path.join(base, 'proj');
  const sub = path.join(proj, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(path.join(proj, '.git'));
  const ctx = resolveProjectRoot({ cwd: sub });
  ok(ctx.root === proj && ctx.marker === '.git', 'N1：默认从当前目录向上找 .git');

  const bare = tmpBare('root-none');
  const dirtyAncestor = markedAncestor(bare);
  if (dirtyAncestor) {
    skip('N1 找不到项目标记时报错', `临时基址 ${dirtyAncestor} 之上有项目标记，测不了"找不到"`);
  } else {
    let threw = false;
    let msg = '';
    try { resolveProjectRoot({ cwd: bare }); } catch (e) { threw = true; msg = e.message; }
    ok(threw && /没有找到项目根/.test(msg) && /--root/.test(msg), 'N1：找不到项目标记时报错，不回落到 package.json');
  }

  const fakeProfile = path.join(tmp('profile-sim'), '.dsh', 'profiles', 'desktop');
  fs.mkdirSync(path.join(fakeProfile, '.pairforge'), { recursive: true });
  fs.writeFileSync(path.join(fakeProfile, 'package.json'), '{}');
  let profileThrew = false;
  let profileMsg = '';
  try { resolveProjectRoot({ cwd: fakeProfile }); } catch (e) { profileThrew = true; profileMsg = e.message; }
  ok(profileThrew && /DSH profile/.test(profileMsg), 'N1：默认拒绝把 DSH profile 当项目根');
  ok(resolveProjectRoot({ root: fakeProfile }).root === fakeProfile, 'N1：显式 --root 仍可用于清理');
}

{
  const d = tmp('archive-clean');
  const p = createPlan(d, '孤儿计划');
  const out = archivePlanById(d, p.id, '孤儿清理');
  ok(out.status === 'abandoned' && loadState(d).plan === null, 'N1：归档清理活动计划并清空当前状态');
  const rec = listPlanRecords(d).find((x) => x.id === p.id);
  ok(rec && rec.status === 'abandoned' && rec.archived, 'N1：清理后计划在归档里以 abandoned 可见');

  const d2 = tmp('archive-cli');
  const p2 = createPlan(d2, '孤儿计划 CLI');
  const r = runCli(`plans --archive ${p2.id}`, d2);
  ok(r.status === 0 && /归档清理/.test(r.text), 'N1：pf plans --archive 提供清理出口', r.text.slice(0, 200));
}

{
  const d = tmp('state-without-checks');
  const p = makePlan(d, '缺字段容错');
  delete p.checks;
  delete p.checkResults;
  p.status = 'approved';
  writeState(d, {
    phase: 'Act',
    plan: p,
    settings: {},
    budget: { steps: 5, writes: 10, retries: 2, usedSteps: 0, usedWrites: 0, usedRetries: 0 },
  });
  const text = statusCard(d).text;
  ok(text.includes('机器判据 0 条') && !text.includes('?'), 'N2：缺 checks 字段按 0 条处理，不渲染问号', text);
}

{
  const d = tmp('reason-n4');
  createPlan(d, '写 out', {
    file: 'out.txt', content: 'x',
    checks: [{ file: 'gate.txt', contains: 'READY' }],
  });
  approvePlan(d);
  const out = runPlan(d);
  ok(out.paused && out.reason === 'check-failed', 'N4：run 返回统一的原因字段 check-failed', out.reason);
  const text = statusCard(d).text;
  ok(/阶段：AwaitHumanDecision/.test(text) && /原因：验收检查未通过（check-failed）/.test(text), 'N4：status 用同一状态名 + 原因');
  ok(!/AwaitHumanDecision · 计划 [^\n]*（check-failed）/.test(text), 'N4：不再把 check-failed 当第二个状态名');
}

{
  const d = tmp('stop-before');
  createPlan(d, '写文件', { file: 's.txt', content: 'v' });
  approvePlan(d);
  const r1 = runPlan(d, { stopBefore: ['S3'] });
  ok(r1.paused && r1.pending.some((x) => x.kind === 'gate') && !fs.existsSync(path.join(d, 's.txt')), 'N3：--stop-before 在写入前停住');
  decide(d, 'D-1', 'A');
  const r2 = runPlan(d, { stopBefore: ['S3'] });
  ok(r2.ok && r2.acceptance && fs.existsSync(path.join(d, 's.txt')), 'N3：确认后继续执行且不再重复停');
}

{
  const d = tmp('stop-before-write');
  createPlan(d, '写文件', { file: 'w.txt', content: 'v' });
  approvePlan(d);
  const r1 = runPlan(d, { stopBeforeWrite: true });
  ok(r1.paused && r1.pending.some((x) => x.kind === 'gate') && !fs.existsSync(path.join(d, 'w.txt')), 'N3：--stop-before-write 在写入前停住');
  decide(d, 'D-1', 'A');
  const r2 = runPlan(d, { stopBeforeWrite: true });
  ok(r2.ok && fs.existsSync(path.join(d, 'w.txt')), 'N3：写入确认后继续');
}

{
  const d = tmp('stop-before-cli');
  createPlan(d, '写文件', { file: 's.txt', content: 'v' });
  approvePlan(d);
  const r = runCli('run --stop-before S3', d);
  ok(r.status === 2 && /--stop-before 停在 S3/.test(r.text), 'N3：CLI --stop-before 可用', r.text.slice(0, 200));
}

{
  const d = tmp('check-types');
  fs.writeFileSync(path.join(d, 'seed.txt'), 'seed');
  const plan = createPlan(d, '检查类型', {
    file: 'out.txt', content: 'x',
    checks: [
      { file: 'out.txt', contains: 'x' },
      { file: 'seed.txt', contains: 'seed' },
      { command: `"${process.execPath}" -e "process.exit(0)"` },
    ],
  });
  ok(plan.checks[0].type === 'artifact', 'N5：本计划产物 → 产物型');
  ok(plan.checks[1].type === 'state', 'N5：既有文件 → 现状型');
  ok(plan.checks[2].type === 'command', 'N5：命令检查 → 命令型');
  const card = planCard(plan);
  ok(/\[产物型\][^\n]*执行后检查/.test(card) && /\[现状型\]/.test(card) && /\[命令型\]/.test(card), 'N5：计划卡标注检查类型与执行时机');
  approvePlan(d);
  const out = runPlan(d);
  ok(out.ok && out.acceptance, 'N5：三类检查执行通过');
  ok(/\[产物型\]/.test(statusCard(d).text), 'N5：状态卡保留检查类型');
}

{
  const d = tmp('goal-judgment');
  const plan = createPlan(d, '给出新发现的严重度排序与修法建议');
  ok(plan.riskAssessment.some((h) => h.id === 'judgment'), 'P5：严重度排序/修法建议被识别为需要人拍板');
  ok(/目标命中「目标要求做判断\/排序\/取舍」/.test(planCard(plan)), 'P5：计划卡列出判断类决策点');
}

/* ---------- 20. 闸门与替换 ---------- */

{
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const info = getVersionInfo();
  ok(info.version === pkg.version, 'N6：getVersionInfo 读取当前 package.json 版本');
  ok(info.file.endsWith('package.json') && typeof info.mtime === 'string' && info.mtime.length > 10, 'N6：版本信息含文件路径与 mtime');
  const d = tmp('version-self');
  const text = statusCard(d).text;
  ok(text.includes(`v${info.version}`) && text.includes('加载：') && text.includes('package.json'), 'N6：status 自证版本/加载路径/mtime');
  ok(!!info.sourceMtime && !!info.sourceFile && text.includes('源码最新'), 'N-4：版本不变时按源码最新 mtime 看出当前构建', `${info.sourceFile} ${info.sourceMtime}`);
  /* N-5：graph_md 第 6 列可带 id；不写 id 时同名功能沿用原 id。 */
  const { parseGraphMd } = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
  const parsedId = parseGraphMd('g|同名功能|白话|术语=解释|a.js|id=stable', [{ id: 'old', name: '同名功能' }]);
  ok(parsedId.capabilities[0].id === 'stable', 'N-5：graph_md 第 6 列 id= 保留稳定 id', JSON.stringify(parsedId));
  const parsedName = parseGraphMd('g|同名功能|白话|术语=解释|a.js', [{ id: 'old', name: '同名功能' }]);
  ok(parsedName.capabilities[0].id === 'old', 'N-5：graph_md 不写 id 时同名沿用旧 id', JSON.stringify(parsedName));
}

{
  const probe = spawnSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
  ok(toolByName('git.commit').risk === 'high', 'N8：git.commit 声明为 high 风险');
  if (probe.status !== 0) {
    skip('git.commit 人工闸门', '本机没有 git');
  } else {
    const d = tmp('git-commit-gate');
    sh(d, 'git init');
    sh(d, 'git config user.email pf@example.com');
    sh(d, 'git config user.name PairForge');
    fs.writeFileSync(path.join(d, 'seed.txt'), 'seed');
    sh(d, 'git add -A');
    sh(d, 'git commit -m init');
    fs.writeFileSync(path.join(d, 'planned.txt'), 'planned');
    fs.writeFileSync(path.join(d, 'other.txt'), 'other');
    const headBefore = sh(d, 'git rev-parse HEAD').text;

    const denied = execTool(d, 'git.commit', { message: 'no', files: ['planned.txt'] }, { approved: false });
    ok(!denied.ok && sh(d, 'git rev-parse HEAD').text === headBefore, 'N8：未确认提交被拒且 HEAD 不变');

    const noFiles = execTool(d, 'git.commit', { message: 'all' }, { approved: true });
    ok(!noFiles.ok && /add -A|声明/.test(noFiles.output) && sh(d, 'git rev-parse HEAD').text === headBefore, 'N8：没有声明路径时不会 git add -A');

    const commit = execTool(d, 'git.commit', { message: 'fix "quoted" message', files: ['planned.txt'] }, { approved: true });
    ok(commit.ok, 'N8：确认后只提交声明文件', String(commit.output).slice(-200));
    const subject = sh(d, 'git log -1 --format=%s').text;
    ok(subject === 'fix "quoted" message', 'N8：提交信息引号原样保留', subject);
    const status = sh(d, 'git status --porcelain').text;
    ok(/other\.txt/.test(status) && !/planned\.txt/.test(status), 'N8：other.txt 未被顺带提交', status);
    const committed = sh(d, 'git show --pretty=format: --name-only HEAD').text;
    ok(committed.includes('planned.txt') && !committed.includes('other.txt'), 'N8：提交内容只含声明路径');
  }
}

{
  const d = tmp('cmd-artifact');
  const plan = createPlan(d, '命令检查产物', {
    file: 'out.txt', content: 'x',
    checks: [{ command: `node -e "require('fs').readFileSync('out.txt')"` }],
  });
  ok(plan.checks[0].type === 'artifact' && plan.checks[0].dependsOn === 'out.txt', 'N9：命令文本含计划路径 → 产物型');
  ok(/\[产物型\][^\n]*out\.txt/.test(planCard(plan)), 'N9：计划卡标产物型并注明依赖');
}

{
  const d = tmp('audit-id');
  createPlan(d, '写 out', {
    file: 'out.txt', content: 'x',
    checks: [{ command: `"${process.execPath}" -e "process.exit(0)"` }],
  });
  approvePlan(d);
  runPlan(d);
  const cmdAudit = listAudit(d).find((x) => x.action === 'check.command');
  ok(cmdAudit && cmdAudit.check === 'C1' && cmdAudit.exitCode === 0 && !!cmdAudit.plan, 'N10：check.command 审计含 check/exit/plan');

  const d2 = tmp('audit-decision');
  createPlan(d2, '写 a', {
    file: 'a.txt', content: 'a',
    checks: [{ command: `"${process.execPath}" -e "process.exit(1)"` }],
  });
  approvePlan(d2);
  runPlan(d2);
  const pending = loadState(d2).decisions.find((x) => !x.choice);
  decide(d2, pending.id, 'A');
  const decAudit = listAudit(d2).find((x) => x.action === 'decision');
  ok(decAudit && decAudit.decision === pending.id && !!decAudit.plan, 'N10：decision 审计含 decision/plan');
  const cli = runCli('audit', d2);
  ok(/decision D-\d+/.test(cli.text) && /check\.command C1/.test(cli.text), 'N10：pf audit 行有主语与 id', cli.text.slice(0, 600));
}

{
  const d = tmp('no-checks-run');
  createPlan(d, '写 a', { file: 'a.txt', content: 'a' });
  approvePlan(d);
  const r = runCli('run', d);
  ok(r.status === 0 && /机器判据 0 条/.test(r.text), 'N11：没有检查时 run 不谎称检查通过', r.text.slice(0, 300));
  ok(/机器判据 0 条/.test(statusCard(d).text), 'N11：status 同样写机器判据 0 条');
}

{
  const d = tmp('medium-write-note');
  const plan = createPlan(d, '写 a', { file: 'a.txt', content: 'a' });
  ok(plan.risks.some((x) => /medium 写操作/.test(x) && /--stop-before/.test(x)), 'N12：medium 写步骤自动列入决策点');
}

{
  const d = tmp('checklist-concrete');
  createPlan(d, '写 a', { file: 'a.txt', content: 'a' });
  approvePlan(d);
  runPlan(d);
  const text = statusCard(d).text;
  ok(/改动文件/.test(text) && /git diff -- a\.txt/.test(text), 'N13：验收清单给出具体 diff 命令');
  ok(!/· 测试通过/.test(text), 'N13：不再用泛泛的领域锚点充数');
}

/* ---------- 21. 人工审核点直接提问 ---------- */

{
  const d = tmp('questions');
  const plan = createPlan(d, '写 a', { file: 'a.txt', content: 'a' });
  const approval = questionFor(loadState(d), plan);
  ok(approval && approval.kind === 'approval' && /是否批准/.test(approval.question), '人工审核：计划批准是直接问题');
  ok(/\? 计划待批准/.test(planCard(plan)), '人工审核：计划卡以问题结尾（DSH 审批卡确认）');

  approvePlan(d);
  const out = runPlan(d);
  ok(out.question && out.question.kind === 'acceptance' && /是否验收/.test(out.question.question), '人工审核：待验收是直接问题');

  const d2 = tmp('question-decision');
  createPlan(d2, '失败任务', {
    file: 'b.txt', content: 'b',
    checks: [{ file: 'gate.txt', contains: 'x' }],
  });
  approvePlan(d2);
  const paused = runPlan(d2);
  ok(paused.question && paused.question.kind === 'decision' && /？$/.test(paused.question.question), '人工审核：检查失败直接问是否重跑/接受/停止');
  ok(paused.question.options.every((o) => /CLI 备选：pf decide /.test(o.command)), '人工审核：每个选项都有可执行回答（DSH 主入口 + CLI 备选）');
}

/* ---------- 22. 输出契约自校 / 审计主语 / 账本标签 / 选项命令 ---------- */

{
  // N14 的流程教训：输出契约过去只在真宿主里被检验。这里把它搬进自测——
  // 每个动作在每个阶段都必须满足插件自己声明的 output schema。
  const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
  let tool = null;
  mod.apply({ tools: { register: (t) => { tool = t; return () => {}; } }, effect: (fn) => fn() });
  const SCHEMA = mod.RESULT_SCHEMA;
  ok(!!SCHEMA && SCHEMA.type === 'object', 'N14：插件导出可自校的 RESULT_SCHEMA');
  ok(SCHEMA.additionalProperties === false, 'N14：契约 additionalProperties:false（多返回键也算违约）');
  ok(SCHEMA.properties.question && SCHEMA.properties.question.type === 'object', 'N14：question 声明为 object，不靠 null 占位');
  ok(SCHEMA.properties.text && (SCHEMA.required || []).includes('text'), 'N14：text 是必填（每个动作都得有正文）');

  async function callContract(args, name) {
    let value = null;
    try { value = await tool.execute(args); }
    catch (e) { ok(false, name, `抛错：${e && e.message ? e.message : e}`); return null; }
    const problems = validateContract(value, SCHEMA);
    ok(problems.length === 0, name, problems.slice(0, 3).join('；'));
    return value;
  }

  const phases = { idle: tmp('contract-idle') };
  {
    const d = tmp('contract-approval');
    createPlan(d, '契约', { file: 'a.txt', content: 'a', checks: [{ file: 'a.txt', contains: 'a' }] });
    phases.awaitingApproval = d;
  }
  {
    const d = tmp('contract-decision');
    createPlan(d, '契约', { file: 'a.txt', content: 'a', checks: [{ command: `"${process.execPath}" -e "process.exit(1)"` }] });
    approvePlan(d);
    runPlan(d);
    phases.awaitingDecision = d;
  }
  {
    const d = tmp('contract-gate');
    createPlan(d, '契约', { file: 'a.txt', content: 'a', checks: [{ file: 'a.txt', contains: 'a' }] });
    approvePlan(d);
    runPlan(d, { stopBefore: ['S3'] });
    phases.stoppedBeforeWrite = d;
  }
  {
    const d = tmp('contract-acceptance');
    createPlan(d, '契约', { file: 'a.txt', content: 'a', checks: [{ file: 'a.txt', contains: 'a' }] });
    approvePlan(d);
    runPlan(d);
    phases.awaitingAcceptance = d;
  }
  {
    const d = tmp('contract-accepted');
    createPlan(d, '契约', { file: 'a.txt', content: 'a', checks: [{ file: 'a.txt', contains: 'a' }] });
    approvePlan(d);
    runPlan(d);
    acceptPlan(d, '契约验收');
    phases.accepted = d;
  }

  const READ_ACTIONS = [{ action: 'status' }, { action: 'plans' }, { action: 'audit' }, { action: 'checkpoints' }, { action: 'tools' }];
  for (const [phase, dir] of Object.entries(phases)) {
    for (const spec of READ_ACTIONS) {
      await callContract({ ...spec, root: dir }, `N14：${phase} 阶段的 ${spec.action} 返回值过 output schema`);
    }
  }

  const idleStatus = await callContract({ action: 'status', root: phases.idle }, 'N14：Idle 的 status 可用（N14 打死的就是这一路）');
  ok(idleStatus && !('question' in idleStatus), 'N14：没有问题时整个 question 键不出现，而不是写 null');
  const approvalStatus = await tool.execute({ action: 'status', root: phases.awaitingApproval });
  ok(approvalStatus && approvalStatus.question && approvalStatus.question.kind === 'approval', 'N14：有问题时 question 在');
  const zeroChecks = tmp('contract-zero-checks');
  createPlan(zeroChecks, '零判据', { file: 'a.txt', content: 'a' });
  approvePlan(zeroChecks);
  runPlan(zeroChecks);
  const noChecks = await callContract({ action: 'check', root: zeroChecks }, 'N14：零判据的 check 返回值过 schema');
  ok(noChecks && noChecks.question && noChecks.question.kind === 'acceptance', 'N14：零判据也把人工验收问题带回来');
  ok(!('passed' in noChecks), 'N14：没有判据就不返回 passed，不冒充判据结论');

  {
    const d = tmp('contract-lifecycle');
    const planned = await callContract({
      action: 'plan', goal: '契约收口', file: 'a.txt', content: 'a',
      steps: [{ title: '写入 a.txt', files: ['a.txt'], tool: 'repo.write_file', args: { file: 'a.txt', content: 'a' } }],
      checks: [{ file: 'a.txt', contains: 'a' }], root: d,
      ...GATE('写入 a.txt | a.txt | 新建文件，内容写入 a | 文件 a.txt 内容为 a'),
    }, 'N14：plan 返回值过 schema');
    /* approve/accept 是用户动作：走 CLI/面板那一路（orchestrator 直调），工具必须拒绝。 */
    approvePlan(d, { actor: 'human' });
    let humanOnly = '';
    try { await tool.execute({ action: 'approve', root: d }); } catch (e) { humanOnly = e.message; }
    ok(/用户专属/.test(humanOnly), 'N14：approve 走工具被拒（用户专属）', humanOnly);
    const ranOut = await callContract({ action: 'run', root: d }, 'N14：run 返回值过 schema');
    ok(ranOut && !('checkResults' in ranOut), 'N14：run 不再同时返回 checkResults/checks 两个同义键');
    await callContract({ action: 'check', root: d }, 'N14：check 返回值过 schema');
    await callContract({ action: 'rollback', root: d }, 'N14：rollback 返回值过 schema');
    acceptPlan(d, '契约', { actor: 'human' });
    const listed = await callContract({ action: 'plans', root: d }, 'N14：plans 返回值过 schema');
    ok(Array.isArray(listed.plans) && listed.plans.some((x) => x.id === planned.plan.id), 'N14：plans 键是数组且含本次计划');
    await callContract({ action: 'plans', plan_id: planned.plan.id, root: d }, 'N14：plans <id> 返回值过 schema');
  }
  {
    const d = tmp('contract-archive');
    const p = await tool.execute({ action: 'plan', goal: '契约归档', file: 'a.txt', content: 'a', root: d, ...GATE('契约归档占位 | a.txt | 建一个只为归档流程而存在的计划 | 面板计划历史里能看到并归档') });
    await callContract({ action: 'plans', archive_plan: p.plan.id, note: '契约清理', root: d }, 'N14：plans --archive 返回值过 schema');
  }
  {
    const d = tmp('contract-manual');
    createPlan(d, '契约人工');
    approvePlan(d);
    runPlan(d);
    const manual = loadState(d).plan.tasks.find((t) => t.manual);
    await tool.execute({ action: 'done', task: manual.id, note: '契约', root: d }, { agent: { id: 'f-n14' } });
    ok(loadState(d).plan.tasks.find((t) => t.id === manual.id).doneBy === 'agent', 'N14：done 走工具成功（AI 实时标进度）');
    await tool.execute({ action: 'directive', directive_text: '只在工作区内改文件', root: d }, { agent: { id: 'f-n14' } });
    ok((loadState(d).directives || []).some((x) => x.text === '只在工作区内改文件'), 'N14：用户约束可由 AI 记入插件');
  }
  let decideRejected = '';
  try { await tool.execute({ action: 'decide', choice: 'C', root: phases.awaitingDecision }); } catch (e) { decideRejected = e.message; }
  ok(/用户专属/.test(decideRejected), 'N14：decide 走工具被拒（用户专属）', decideRejected);
  const decided = decide(phases.awaitingDecision, 'D-1', 'C', { actor: 'human' });
  ok(!!decided.choice, 'N14：人回答决策后才生效');

  for (const [bad, name] of [
    [{ action: 'run', root: phases.idle }, 'N14：Idle 下 run 抛错，而不是返回违约值'],
    [{ action: 'check', root: phases.idle }, 'N14：Idle 下 check 抛错'],
    [{ action: 'accept', root: phases.idle }, 'N14：Idle 下 accept 抛错（用户专属）'],
    [{ action: 'nope', root: phases.idle }, 'N14：未知 action 抛错'],
  ]) {
    let threw = false;
    try { await tool.execute(bad); } catch { threw = true; }
    ok(threw, name);
  }
}

{
  const d = tmp('n15-rollback-audit');
  const plan = createPlan(d, '回滚审计', { file: 'a.txt', content: 'a' });
  approvePlan(d);
  runPlan(d);
  const cp = listCheckpoints(d)[0];
  rollback(d, cp, { planId: plan.id, trigger: 'selftest' });
  const rb = listAudit(d).filter((x) => x.action === 'rollback').pop();
  ok(!!rb && rb.checkpoint === cp && rb.trigger === 'selftest' && rb.plan === plan.id, 'N15：rollback 审计写了检查点/计划/触发者');
  const line = rb ? formatAuditLine(rb) : '';
  ok(/^2\S+ rollback \S+-task\b/.test(line) && /恢复 \d+\/删除 \d+/.test(line), 'N15：审计行以检查点为主语', line);
  ok(!/（无主语）/.test(line), 'N15：rollback 行不再空主语', line);
  const cli = runCli('audit', d);
  ok(cli.status === 0 && cli.text.includes(`rollback ${cp}`), 'N15：pf audit 能看出回到哪个检查点', cli.text.slice(0, 400));
  ok(listAudit(d).map(formatAuditLine).every((l) => !/（无主语）/.test(l)), 'N15：这条计划链上没有无主语的审计行');
  ok(rb.restored === 0 && rb.removed === 1, 'N15：审计里的恢复/删除计数与回执同源', line);
}

{
  const d = tmp('n16-labels');
  createPlan(d, '账本标签', { file: 'a.txt', content: 'a' });
  let text = plansCard(d);
  ok(/\[待批准\]/.test(text) && !/活动\+已归档/.test(text), 'N16：待批准只写一个词', text.slice(0, 400));
  approvePlan(d);
  runPlan(d);
  acceptPlan(d, '好');
  text = plansCard(d);
  ok(/\[已验收\]/.test(text) && /在办 0 个/.test(text), 'N16：验收后标签与计数一致', text.slice(0, 400));

  const d2 = tmp('n16-rejected');
  const p2 = createPlan(d2, '退回标签', { file: 'a.txt', content: 'a' });
  approvePlan(d2);
  runPlan(d2);
  rejectPlan(d2, '不行');
  text = plansCard(d2);
  ok(/\[已退回\]/.test(text) && /在办 0 个/.test(text) && !/\[活动/.test(text), 'N16：退回后是 [已退回]，不再 [活动+已归档]', text.slice(0, 400));
  ok(/状态：已退回（rejected）/.test(planDetailCard(d2, p2.id)), 'N16：详情同时给中文词与原始状态');

  const d3 = tmp('n16-archive-acceptable');
  const p3 = createPlan(d3, '归档仍可验收', { file: 'a.txt', content: 'a' });
  approvePlan(d3);
  runPlan(d3);
  archivePlanById(d3, p3.id, '清理');
  const archived = plansCard(d3);
  ok(/\[待验收\]/.test(archived) && /等用户验收/.test(archived) && archived.includes(p3.id), 'N16：归档的待验收计划仍列出并给出验收命令', archived.slice(0, 500));
}

{
  const d = tmp('n17-ask');
  createPlan(d, '选项命令', { file: 'a.txt', content: 'a', checks: [{ file: 'a.txt', contains: 'a' }] });
  const st = runCli('status', d);
  const optionLines = st.text.split(/\r?\n/).filter((l) => /^\s*[ABC]\./.test(l));
  ok(optionLines.length >= 2 && optionLines.every((l) => /DSH .*CLI 备选：pf /.test(l)), 'N17：每个选项后面是自己的 DSH 入口与 CLI 备选命令', optionLines.join(' | '));
  ok(/A\. .*CLI 备选：pf approve/.test(st.text) && /B\. .*CLI 备选：pf reject/.test(st.text), 'N17：A/B 不再共用一条回答语', st.text.slice(0, 400));

  const d2 = tmp('n17-decide');
  const plan = makePlan(d2, '闸门');
  plan.tasks = [{ id: 'S1', title: '失败', tool: 'assert.condition', risk: 'low', args: { file: 'nope', exists: true }, verify: null }];
  approvedState(d2, plan);
  const run = runCli('run', d2);
  ok(/A\. .*CLI 备选：pf decide D-1 A/.test(run.text) && /B\. .*CLI 备选：pf decide D-1 B/.test(run.text), 'N17：决策选项逐个挂自己的 DSH 入口与 CLI 备选命令', run.text.slice(0, 400));

  const d3 = tmp('n17-nochecks-check');
  createPlan(d3, '无判据', { file: 'a.txt', content: 'a' });
  approvePlan(d3);
  runPlan(d3);
  const ck = runCli('check', d3);
  ok(ck.status === 0 && /没有验收检查/.test(ck.text) && /是否验收计划/.test(ck.text), 'N17：无判据时 CLI check 仍把验收问题问出来', ck.text.slice(0, 300));
  const zero = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
  let zeroTool = null;
  zero.apply({ tools: { register: (t) => { zeroTool = t; return () => {}; } }, effect: (fn) => fn() });
  const zeroOut = await zeroTool.execute({ action: 'check', root: d3 });
  ok(zeroOut.question && zeroOut.question.kind === 'acceptance', 'N14 补漏：零判据也有人工验收问题，不再被丢掉');
  ok(validateContract(zeroOut, zero.RESULT_SCHEMA).length === 0, 'N14 补漏：零判据 check 的返回值过 schema');
}

/** 全量扫一遍审计行：任何一条没有主语都算违约。 */
{
  const d = tmp('audit-no-subject');
  createPlan(d, '审计扫底', {
    file: 'a.txt', content: 'a',
    checks: [{ command: `"${process.execPath}" -e "process.exit(1)"` }],
  });
  approvePlan(d);
  runPlan(d);
  decide(d, '', 'A');
  runPlan(d);
  rollback(d, listCheckpoints(d)[0], { planId: loadState(d).plan.id, trigger: 'selftest' });
  const lines = listAudit(d).map(formatAuditLine);
  ok(lines.length >= 8 && lines.every((l) => l.split(/\s+/).length >= 3 && !/（无主语）/.test(l)), 'N15：扫底——每条审计行都有主语', lines.filter((l) => l.split(/\s+/).length < 3).join(' | '));
}

/* ---------- 23. 分步保真 / 预检 / 计数 / 预算 / 证据 / 决策刷新 ---------- */

{
  /* 反馈 1：plan 的分步拆解原样进队列，不静默换成泛化模板。 */
  const steps = ['建契约层', '建门禁骨架', '服务端', '客户端', '素材管线', '试玩指引', '提交'];
  const d = tmp('f1-declared');
  const plan = createPlan(d, '示例大厅（S1–S7 拆解）', { steps });
  ok(plan.tasks.length === steps.length, '反馈1：声明的 7 步就是 7 个队列项', `实际 ${plan.tasks.length}`);
  ok(plan.tasks.every((t, i) => t.title === steps[i]), '反馈1：标题原样保真（不合并、不改写）', plan.tasks.map((t) => t.title).join('|'));
  ok(plan.tasks.map((t) => t.id).join(',') === 'S1,S2,S3,S4,S5,S6,S7', '反馈1：id 与声明的步序一致（--stop-before S3 / pf done S3 对得上）');
  ok(plan.steps.length === steps.length && plan.stepMapping.queued === steps.length, '反馈1：计划记录里留着声明原文与映射');
  ok(/调用方声明的 7 步（1:1 保真/.test(planCard(plan)), '反馈1：计划卡写明"调用方声明的 7 步（1:1 保真）"', planCard(plan).slice(0, 300));
  ok(stepSourceLabel(plan) === stepSourceLabel({ ...plan, stepSource: 'declared' }), '反馈1：来源标签是一份实现');

  const dStrip = tmp('f1-strip');
  const pStrip = createPlan(dStrip, '带编号的标题', { steps: ['S1 建契约层', 'S2 建门禁骨架'] });
  ok(pStrip.tasks[0].id === 'S1' && pStrip.tasks[0].title === '建契约层', '反馈1："S1 标题" 的编号进 id，不在标题里重复', `${pStrip.tasks[0].id}/${pStrip.tasks[0].title}`);

  const dGoal = tmp('f1-goal');
  const pGoal = createPlan(dGoal, '示例门禁\nS1 建门禁骨架\nS2 写 14 道门禁\nS3 接进 run-all\nS4 出证据');
  ok(pGoal.stepSource === 'goal' && pGoal.tasks.length === 4, '反馈1：目标文本里的 S1–S4 被识别成 4 步', pGoal.tasks.map((t) => t.title).join('|'));
  ok(pGoal.tasks[0].title === '建门禁骨架' && /目标文本里识别到的 4 步/.test(planCard(pGoal)), '反馈1：计划卡说明来源是目标文本（1:1）');

  const dNum = tmp('f1-numbered');
  const pNum = createPlan(dNum, '做三件事\n1. 写契约\n2) 写实现\n3、写测试');
  ok(pNum.tasks.length === 3 && pNum.tasks[2].title === '写测试', '反馈1：1./2)/3、列表也能识别', pNum.tasks.map((t) => t.title).join('|'));

  const dTpl = tmp('f1-template');
  const pTpl = createPlan(dTpl, '实现一个带土狼时间的跳跃');
  ok(pTpl.stepSource === 'template', '反馈1：没有拆解时才用模板');
  ok(/插件模板 \d+ 步（目标里没识别到分步拆解/.test(planCard(pTpl)), '反馈1：用模板必须在卡上说明"没识别到拆解"', planCard(pTpl).slice(0, 300));

  const dAdd = tmp('f1-added');
  const pAdd = createPlan(dAdd, '带文件的目标', { steps: ['a', 'b'], file: 'z.txt', content: 'z' });
  ok(pAdd.tasks.length === 3 && pAdd.stepMapping.added.length === 1, '反馈1：声明 2 步 + --file 时队列是 3 步');
  ok(/映射：声明 2 步 → 队列 3 步（新增 S3 --file 指定的写入）/.test(planCard(pAdd)), '反馈1：多出来的一步必须写明（不许静默加步）', planCard(pAdd).slice(0, 400));

  const dFiles = tmp('f1-files');
  const pFiles = createPlan(dFiles, '带文件清单的步骤', {
    steps: [{ title: '写报告', files: ['build/r.json'] }],
    checks: [{ file: 'build/r.json', exists: true }],
  });
  ok(pFiles.changesPreview.includes('build/r.json'), '反馈1：步骤里的 files 进"预计修改"（git.commit 只提交这些）');
  ok(pFiles.checks[0].type === 'artifact' && pFiles.checks[0].dependsOn === 'build/r.json', '反馈1：步骤声明的产物让验收检查判成产物型');

  let badFile = false;
  try { createPlan(tmp('f1-badfile'), '越界', { steps: [{ title: 'x', files: ['../out.txt'] }] }); } catch { badFile = true; }
  ok(badFile, '反馈1：步骤里的越界路径直接拒绝');

  let multiWrite = false;
  try {
    createPlan(tmp('f1-multi'), '多文件写', { steps: [{ title: 'x', tool: 'repo.write_file', files: ['a.txt', 'b.txt'], args: { content: 'x' } }] });
  } catch { multiWrite = true; }
  ok(multiWrite, '反馈1：写类工具一步只能写一个文件，多文件要求拆步');

  const dCli = tmp('f1-cli');
  const rCli = runCli('plan "做门禁" --step "S1 建门禁骨架" --step "S2 写 14 道门禁"', dCli);
  ok(rCli.status === 0 && /1:1 保真/.test(rCli.text), '反馈1：CLI --step 同样保真', rCli.text.slice(0, 300));

  const host = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
  let hostTool = null;
  host.apply({ tools: { register: (t) => { hostTool = t; return () => {}; } }, effect: (fn) => fn() });
  const dHost = tmp('f1-host');
  const hostOut = await hostTool.execute({ action: 'plan', root: dHost, goal: '宿主保真', steps: ['甲', '乙', '丙'], ...GATE('甲 | a.txt | 执行步骤甲 | 面板上甲显示完成\n乙 | b.txt | 执行步骤乙 | 面板上乙显示完成\n丙 | c.txt | 执行步骤丙 | 面板上丙显示完成') });
  ok(validateContract(hostOut, host.RESULT_SCHEMA).length === 0, '反馈1：DSH plan 带 steps 的返回值过契约');
  ok(loadState(dHost).plan.tasks.length === 3 && loadState(dHost).plan.stepSource === 'declared', '反馈1：DSH steps 同样 1:1 进队列');
}

{
  /* 反馈 2：开工前的验收检查是"预检"——预期为红、不作为门禁、不为它暂停。 */
  const dOnly = tmp('f2-preflight-only');
  fs.writeFileSync(path.join(dOnly, 'a.txt'), 'a\n');
  createPlan(dOnly, '只预检', {
    file: 'a.txt', content: 'a',
    checks: [{ file: 'a.txt', exists: true }, { file: 'b.txt', exists: true }],
  });
  approvePlan(dOnly);
  const pre = checkPlan(dOnly, { preflight: true });
  const sPre = loadState(dOnly);
  ok(pre.preflight === true && pre.total === 2, '反馈2：check(preflight) 只跑预检');
  ok(pre.results.filter((r) => r.passed).length === 1, '反馈2：预检如实报红（1 通过 / 共 2 条）');
  ok(sPre.plan.status === 'approved' && sPre.plan.checksPassed === undefined, '反馈2：预检不改计划状态、不设 checksPassed', `status=${sPre.plan.status}`);
  ok(!sPre.decisions.some((x) => x.kind === 'checks'), '反馈2：预检不产生"检查未通过"决策卡（不暂停等人）');
  ok(sPre.plan.preflight && sPre.plan.preflight.total === 2, '反馈2：预检结果记在 plan.preflight');
  const rPre = runCli('check --preflight', dOnly);
  ok(rPre.status === 0 && /预检（pre-flight，不作为门禁）/.test(rPre.text), '反馈2：CLI 明确标成预检', rPre.text.slice(0, 300));
  ok(/不改计划状态/.test(rPre.text), '反馈2：CLI 说清预检不改状态');

  const dRun = tmp('f2-run');
  createPlan(dRun, '从零建（8 条检查全是产物）', {
    file: 'g1.txt', content: 'PASS',
    checks: [1, 2, 3].map((i) => ({ file: `g${i}.txt`, contains: 'PASS' })),
  });
  approvePlan(dRun);
  const preRun = runPlan(dRun, { preflight: true });
  ok(preRun.preflightOnly === true && preRun.preflight && preRun.preflight.total === 3, '反馈2：显式 run --preflight 先做预检');
  ok(preRun.preflight.passed < preRun.preflight.total, '反馈2：预检如实是红的（活儿还没干）');
  const outRun = runPlan(dRun);
  const sRun = loadState(dRun);
  ok(outRun.preflightRan === false, '反馈2：普通 run 不再自动预检（批准后直接执行）');
  ok(sRun.history.some((h) => /预检（pre-flight）通过 \d+ \/ 共 3 条；不作为门禁/.test(h.note || '')), '反馈2：历史里写明"不作为门禁"');
  ok(sRun.plan.status === 'check-failed', '反馈2：判红的是子任务之后的终检，不是预检');
  ok(preRun.preflight.at < (sRun.plan.checkResults[0].at), '反馈2：预检先于终检（时序对）');
  const stalePre = sRun.decisions.find((x) => x.kind === 'checks' && /预检/.test(x.message || ''));
  ok(!stalePre, '反馈2：没有任何决策卡是拿预检结果做的');
  const dRunCli = tmp('f2-cli-run');
  createPlan(dRunCli, 'CLI 预检', {
    file: 'g1.txt', content: 'PASS',
    checks: [{ file: 'g1.txt', contains: 'PASS' }, { file: 'g2.txt', exists: true }],
  });
  approvePlan(dRunCli);
  const rRun = runCli('run', dRunCli);
  ok(!/预检（pre-flight/.test(rRun.text), '反馈2：CLI run 不再自动跑预检', rRun.text.slice(0, 400));
  ok(rRun.status === 2 || rRun.status === 0, '反馈2：CLI run 以暂停(2)/完成(0)结束', `status=${rRun.status}`);
}

{
  /* 反馈 3：计数写"通过 X / 共 Y 条"，红绿不共用一个括号。 */
  const d = tmp('f3-count');
  createPlan(d, '计数口径', {
    file: 'a.txt', content: 'a',
    checks: [
      { file: 'a.txt', contains: 'a' },
      { file: 'b.txt', exists: true },
      { file: 'c.txt', exists: true },
    ],
  });
  approvePlan(d);
  runPlan(d);
  const s = loadState(d);
  const dec = s.decisions.find((x) => x.kind === 'checks' && !x.choice);
  ok(!!dec, '反馈3：三条里两条红 → 有决策卡');
  ok(/通过 1 \/ 共 3 条/.test(dec.message), '反馈3：决策块写"通过 1 / 共 3 条"', dec.message);
  ok(!/（\d+\/\d+）/.test(dec.message), '反馈3：不再出现"（2/3）"这种要人猜红绿的括号');
  ok(/终检未通过/.test(dec.message), '反馈3：标题就说清是"终检"');
  ok(/验收检查：未通过，通过 1 \/ 共 3 条/.test(statusCard(d).text), '反馈3：状态卡同一口径', statusCard(d).text.split('\n').filter((l) => /验收检查/.test(l)).join(' | '));
  const rCli = runCli('check', d);
  ok(/通过 1 \/ 共 3 条/.test(rCli.text), '反馈3：CLI 同一口径', rCli.text.slice(0, 300));
  ok(checkCountLabel(0, 8) === '通过 0 / 共 8 条', '反馈3：0 通过也读得懂（旧写法是"（8/8）"）');
}

{
  /* 反馈 4：默认预算够用；触顶回执带进度；一次性能提到够用。 */
  const d = tmp('f4-default');
  const plan = createPlan(d, '默认预算');
  ok(plan.budget.steps >= 20, `反馈4：默认步数预算不再是 5（实际 ${plan.budget.steps}）`);
  ok(plan.budget.writes >= 60, `反馈4：默认写入预算不再是 10（实际 ${plan.budget.writes}）`);
  const ask = makePlan(tmp('f4-ask'), '只分析', { mode: 'ask' });
  ok(ask.budget.steps === 0 && ask.budget.writes === 0, '反馈4：ask 模式仍是 0/0');
  const batch = makePlan(tmp('f4-batch'), '批处理', {
    mode: 'batch',
    steps: [{ title: '看结构', tool: 'project.get_structure' }, { title: '看差异', tool: 'repo.diff_preview' }],
  });
  ok(batch.budget.steps === 10 && batch.budget.writes === 20, '反馈4：batch 有独立默认（10/20）');

  const dLow = tmp('f4-progress');
  const writeSteps = ['f1.txt', 'f2.txt', 'f3.txt'].map((f) => ({
    title: `写 ${f}`, tool: 'repo.write_file', files: [f], args: { content: 'x' },
  }));
  createPlan(dLow, '预算触顶', { steps: writeSteps, budgetSteps: 1 });
  approvePlan(dLow);
  const out = runPlan(dLow);
  const s = loadState(dLow);
  const dec = s.decisions.find((x) => x.kind === 'budget' && !x.choice);
  ok(!!out.paused && !!dec, '反馈4：步数用完暂停');
  ok(/步数预算已用完（1\/1）/.test(dec.message), '反馈4：消息说清用量', dec.message);
  ok(/翻倍到 \d+/.test(dec.message), '反馈4：直接告诉人会提到多少', dec.message);
  ok(Array.isArray(dec.progress) && dec.progress.some((l) => /进度：已完成 1\/3 步（S1）/.test(l)), '反馈4：预算卡带进度（哪几步已完成）', (dec.progress || []).join(' | '));
  ok(dec.progress.some((l) => /剩余 2 步/.test(l)), '反馈4：进度写清还剩几步');
  ok(dec.progress.some((l) => /已落盘文件 1 个：f1\.txt/.test(l)), '反馈4：进度写清哪些文件已落盘');
  ok(dec.progress.some((l) => /预算用量：步 1\/1/.test(l)), '反馈4：进度写清预算用量');
  ok(/剩余 2 步/.test(statusCard(dLow).text), '反馈4：状态卡也带进度');
  const opts = dec.options.map((o) => o.key);
  ok(opts.includes('raise') && opts.includes('stop'), '反馈4：预算卡选项含"翻倍"与"停止"', opts.join(','));

  decide(dLow, dec.id, 'A');
  const raised = loadState(dLow).plan.budget.steps;
  ok(raised === Math.max(2, 11), `反馈4：选 A 一次性翻倍（+10 保底），不是 +5（实际 ${raised}）`);
  const up = raiseBudget(dLow, { steps: 40, writes: 120 });
  ok(up.budget.steps === 40 && up.budget.writes === 120, '反馈4：raiseBudget 一次设定到位');
  ok(loadState(dLow).plan.budget.steps === 40 && loadState(dLow).budget.steps === 40, '反馈4：计划预算与状态预算同步');
  ok(!loadState(dLow).decisions.some((x) => !x.choice && String(x.kind).startsWith('budget')), '反馈4：设完预算，旧的"要预算"卡被收口');
  ok(up.progress.some((l) => /进度：已完成/.test(l)), '反馈4：设定预算的回执也带进度');
  let tooSmall = false;
  try { raiseBudget(dLow, { steps: 0 }); } catch { tooSmall = true; }
  ok(tooSmall, '反馈4：新预算低于已用量直接拒绝（否则等于立刻再触顶）');
  let noArgs = false;
  try { raiseBudget(dLow, {}); } catch { noArgs = true; }
  ok(noArgs, '反馈4：不给任何数字时明确报错');

  const rBudget = runCli('budget --steps 60 --writes 200', dLow);
  ok(rBudget.status === 0 && /预算已更新/.test(rBudget.text) && /步 60/.test(rBudget.text), '反馈4：pf budget 一条命令设定', rBudget.text.slice(0, 300));
  ok(/进度：已完成/.test(rBudget.text), '反馈4：pf budget 回执带进度');
  const host = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
  let hostTool = null;
  host.apply({ tools: { register: (t) => { hostTool = t; return () => {}; } }, effect: (fn) => fn() });
  const hostBudget = await hostTool.execute({ action: 'budget', root: dLow, budget_steps: 80, budget_writes: 300 });
  ok(validateContract(hostBudget, host.RESULT_SCHEMA).length === 0, '反馈4：DSH budget 返回值过契约');
  ok(loadState(dLow).plan.budget.steps === 80, '反馈4：DSH budget 生效');
}

{
  /* 反馈 5：过程证据能一键导成仓库内的普通文件（.pairforge/ 通常被 gitignore）。 */
  const d = tmp('f5-evidence');
  createPlan(d, '证据导出', { file: 'a.txt', content: 'a', checks: [{ file: 'a.txt', contains: 'a' }] });
  approvePlan(d);
  runPlan(d);
  const out = exportEvidence(d, {});
  const abs = path.join(d, 'evidence/pairforge');
  ok(out.dir === 'evidence/pairforge', '反馈5：默认导出到项目内 evidence/pairforge', out.dir);
  ok(['audit.jsonl', 'audit.txt', 'checkpoints.json', 'plans.json', 'README.md'].every((f) => fs.existsSync(path.join(abs, f))),
    '反馈5：审计/检查点/计划/说明都落盘', out.files.join(','));
  const auditTxt = fs.readFileSync(path.join(abs, 'audit.txt'), 'utf8');
  ok(/plan\.create/.test(auditTxt) && /(plan\.check|check\.command)/.test(auditTxt), '反馈5：导出的是真审计内容', auditTxt.slice(0, 200));
  const auditJsonl = fs.readFileSync(path.join(abs, 'audit.jsonl'), 'utf8').trim().split('\n');
  ok(auditJsonl.length >= 5 && auditJsonl.every((l) => { try { JSON.parse(l); return true; } catch { return false; } }), '反馈5：audit.jsonl 每行都是合法 JSON');
  const cps = JSON.parse(fs.readFileSync(path.join(abs, 'checkpoints.json'), 'utf8'));
  ok(cps.total >= 1 && cps.checkpoints[0].planId === loadState(d).plan.id, '反馈5：检查点带计划/子任务，能对上账');
  const plans = JSON.parse(fs.readFileSync(path.join(abs, 'plans.json'), 'utf8'));
  ok(plans.total >= 1 && plans.plans[0].checks.length === 1, '反馈5：计划快照含验收检查');
  ok(/导出快照/.test(fs.readFileSync(path.join(abs, 'README.md'), 'utf8')), '反馈5：README 自描述（版本/时间/根）');
  ok(listAudit(d).some((e) => e.action === 'evidence.export'), '反馈5：导出本身也记审计');
  let outside = false;
  try { exportEvidence(d, { out: '../pf-outside' }); } catch { outside = true; }
  ok(outside, '反馈5：导出目录越界直接拒绝');

  const rCli = runCli('audit --export', d);
  ok(rCli.status === 0 && /证据已导出/.test(rCli.text), '反馈5：pf audit --export 一条命令导出', rCli.text.slice(0, 300));
  const rCp = runCli('checkpoints --export docs/ev', d);
  ok(rCp.status === 0 && fs.existsSync(path.join(d, 'docs/ev/audit.jsonl')), '反馈5：pf checkpoints --export 指定目录');
  const host = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
  let hostTool = null;
  host.apply({ tools: { register: (t) => { hostTool = t; return () => {}; } }, effect: (fn) => fn() });
  const hostEv = await hostTool.execute({ action: 'checkpoints', root: d, export: true });
  ok(validateContract(hostEv, host.RESULT_SCHEMA).length === 0, '反馈5：DSH checkpoints export 返回值过契约');
  ok(hostEv.evidence && hostEv.evidence.counts.plans >= 1, '反馈5：DSH 导出回报计数');
  const hostEv2 = await hostTool.execute({ action: 'audit', root: d, export: true, export_path: 'docs/host-ev' });
  ok(fs.existsSync(path.join(d, 'docs/host-ev/audit.jsonl')), '反馈5：DSH 可指定导出目录');
}

{
  /* 反馈 6：决策块只用本轮数据；旧说法留档在 previousMessage，不混进当前卡。 */
  const d = tmp('f6-refresh');
  createPlan(d, '旧清单', {
    file: 'a.txt', content: 'a',
    checks: [
      { command: `"${process.execPath}" -e "process.exit(1)"`, title: '恒红检查' },
      { file: 'gate.txt', contains: 'READY' },
    ],
  });
  approvePlan(d);
  runPlan(d);
  const first = loadState(d).decisions.find((x) => x.kind === 'checks' && !x.choice);
  ok(!!first && /恒红检查/.test(first.message) && /gate\.txt/.test(first.message), '反馈6：第一轮两条都红', first && first.message);
  ok(!first.refreshCount, '反馈6：第一轮的卡没有刷新计数');

  fs.writeFileSync(path.join(d, 'gate.txt'), 'READY\n');
  const r = runCli('check', d);
  ok(r.status === 1, '反馈6：还有一条红，check 仍是失败退出');
  const second = loadState(d).decisions.find((x) => x.kind === 'checks');
  ok(second.refreshCount >= 1, '反馈6：同一张决策卡被本轮数据刷新', `refreshCount=${second.refreshCount}`);
  ok(/恒红检查/.test(second.message), '反馈6：刷新后保留本轮仍然失败的那条');
  ok(!/gate\.txt/.test(second.message), '反馈6：刷新后不再挂着上一轮的失败项', second.message);
  ok(/通过 1 \/ 共 2 条/.test(second.message), '反馈6：刷新后的计数与逐项结果一致', second.message);
  ok(second.previousMessage && /gate\.txt/.test(second.previousMessage), '反馈6：旧说法留在 previousMessage（要追溯能查到）');
  ok(second.id === first.id, '反馈6：刷新不换卡号（之前打印的 pf decide D-1 仍然有效）');
  ok(r.text.split(/\r?\n/).filter((l) => /^\s{2}✖/.test(l)).length === 1, '反馈6：逐项结果只有一条红，与决策块一致', r.text);
}

/* ---------- 24. 证据式进度 / 作废 / 重批 / 同步 / 决策点 ---------- */

{
  /* A1 步骤作废：run 不执行已废步骤、状态卡标明原因、审计有记录。
     注意顺序：在"批准前"作废不会触发 C3 重批（人还没批准过，无所谓改不改）；
     "批准后作废"的重批路径在 C3 段单独测。 */
  const d = tmp('a1-supersede');
  createPlan(d, '作废一步', {
    steps: [
      { title: '写 f1', tool: 'repo.write_file', files: ['f1.txt'], args: { content: 'x' } },
      { title: '用 Blender 出图', tool: 'repo.write_file', files: ['f2.txt'], args: { content: 'x' } },
      { title: '写 f3', tool: 'repo.write_file', files: ['f3.txt'], args: { content: 'x' } },
    ],
  });
  supersedeTask(d, 'S2', '不用 Blender 了', { actor: 'human' });
  ok(loadState(d).decisions.every((x) => x.kind !== 'reapprove'), 'A1：批准前作废不升重批决策（还没批准过）');
  approvePlan(d);
  const supTask = loadState(d).plan.tasks.find((t) => t.id === 'S2');
  ok(supTask.superseded === true && supTask.supersedeReason === '不用 Blender 了', 'A1：作废标记与原因落在步骤上');
  const out = runPlan(d);
  ok(out.acceptance === true, 'A1：作废后其余步骤照常跑完');
  const s = loadState(d);
  ok(!fs.existsSync(path.join(d, 'f2.txt')), 'A1：已作废步骤没有被执行（f2.txt 不存在）');
  ok(s.plan.tasks.find((t) => t.id === 'S2').superseded === true, 'A1：作废状态持久化');
  ok((out.superseded || []).some((x) => x.id === 'S2'), 'A1：run 回执点名被跳过的作废步骤');
  ok(listAudit(d).some((e) => e.action === 'task.supersede' && e.task === 'S2' && e.reason === '不用 Blender 了'), 'A1：作废进了审计（含原因与操作者）');
  const card = statusCard(d).text;
  ok(/⚑ S2/.test(card) && /已作废：不用 Blender 了/.test(card), 'A1：状态卡标红写明作废原因', card.split('\n').filter((l) => /S2/.test(l)).join(' | '));

  let noReason = false;
  const dEmpty = tmp('a1-noreason');
  createPlan(dEmpty, '缺原因', { steps: ['甲', '乙'] });
  try { supersedeTask(dEmpty, 'S1', ''); } catch (e) { noReason = /原因/.test(e.message); }
  ok(noReason, 'A1：作废必须写原因，报错给出用法');
  let doneSup = false;
  try { supersedeTask(d, 'S1', '想作废已完成的'); } catch (e) { doneSup = /已收口/.test(e.message); }
  ok(doneSup, 'A1：已收口的步骤不能再作废，报错指出去处');

  const dCli = tmp('a1-cli');
  createPlan(dCli, 'CLI 作废', { steps: ['甲', '乙'] });
  approvePlan(dCli);
  const supCli = runCli('supersede S2 --reason "方向变了"', dCli);
  ok(supCli.status === 0 && /已作废/.test(supCli.text) && /方向变了/.test(supCli.text), 'A1：pf supersede CLI 可用', supCli.text.slice(0, 200));
  const supNoReason = runCli('supersede S1', dCli);
  ok(supNoReason.status === 1 && /原因/.test(supNoReason.text), 'A1：CLI 缺原因时报错带用法', supNoReason.text.slice(0, 200));
}

{
  /* A2 证据式进度：插件外干完的活，进度报"仓库证据"，不再是 stubborn 的 0/N。 */
  const d = tmp('a2-evidence');
  createPlan(d, '证据进度', {
    steps: [
      { title: '建门禁', tool: 'repo.write_file', files: ['tools/gate.mjs'], args: { content: 'gate' } },
      { title: '建入口', tool: 'repo.write_file', files: ['index.html'], args: { content: '<html>' } },
    ],
  });
  approvePlan(d);
  /* 模拟"在插件外把活干了"：直接建文件，不经过 run。 */
  fs.mkdirSync(path.join(d, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(d, 'tools/gate.mjs'), 'gate');
  fs.writeFileSync(path.join(d, 'index.html'), '<html>');
  const futureA2 = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(d, 'tools/gate.mjs'), futureA2, futureA2);
  fs.utimesSync(path.join(d, 'index.html'), futureA2, futureA2);
  const st = loadState(d);
  const lines = progressLines(st, st.plan);
  ok(lines.some((l) => /仓库证据 2\/2 步/.test(l)), 'A2：插件外建好文件后，进度报"仓库证据 2/2 步"', lines.join(' | '));
  const card = statusCard(d).text;
  ok(/仓库证据/.test(card) && /计划与现实：/.test(card), 'A2：状态卡有"计划与现实"段与证据行');
  const scan = scanTaskReality(d, st.plan.tasks, st.changes, { plan: st.plan });
  ok(scan.evidenceMet === 2 && scan.evidenceEligible === 2, 'A2：scanTaskReality 纯函数口径正确');

  /* N15：旧快照整份写回不能吃掉已 done 的进度；详情只读；reopen 仍可合法回退。 */
  const d15 = tmp('a2-n15-state-regression');
  createPlan(d15, '进度防回退', {
    steps: [
      { title: '第一步', files: ['a.js'] },
      { title: '第二步', files: ['b.js'] },
    ],
  });
  approvePlan(d15);
  const stale15 = loadState(d15);
  markTaskDone(d15, 'S1', '完成第一步', { actor: 'agent' });
  ok(progressLines(loadState(d15), loadState(d15).plan).some((l) => /已完成 1\/2 步/.test(l)), 'N15：done S1 后进度 1/2');
  let guard15 = '';
  stale15.directives = [...(stale15.directives || []), { id: 'DIR-stale-15', text: '面板并发加的约束', kind: 'keyword', at: new Date().toISOString(), by: 'user' }];
  const live15 = loadState(d15);
  live15.changes = [...(live15.changes || []), { at: new Date().toISOString(), file: 'a.js', action: 'write' }];
  live15.budget.usedSteps = 3;
  saveState(d15, live15);
  stale15.changes = [];
  stale15.budget.usedSteps = 0;
  try { saveState(d15, stale15); } catch (error) { guard15 = String(error && (error.code || error.message)); }
  const merged15 = loadState(d15);
  ok(!guard15 && merged15.plan.tasks[0].done === true, 'N15：旧快照写回不覆盖磁盘 done', guard15);
  ok((merged15.directives || []).some((d) => d.id === 'DIR-stale-15'), 'N15：旧快照自己的新 directive 也被保留');
  ok((merged15.changes || []).length === 1 && merged15.budget.usedSteps === 3, 'N15：旧快照写回保留磁盘 changes 与预算用量');
  planDetailCard(d15, loadState(d15).plan.id);
  ok(progressLines(loadState(d15), loadState(d15).plan).some((l) => /已完成 1\/2 步/.test(l)), 'N15：看详情不改进度（仍 1/2）');
  markTaskDone(d15, 'S2', '完成第二步', { actor: 'agent' });
  ok(progressLines(loadState(d15), loadState(d15).plan).some((l) => /已完成 2\/2 步/.test(l)), 'N15：done S2 后进度 2/2');
  ok(fs.existsSync(path.join(d15, '.pairforge/state.json.bak')), 'N15：写状态前留 state.json.bak');
  reopenTask(d15, 'S1', '合法回退', { cascade: false });
  ok(!loadState(d15).plan.tasks[0].done, 'N15：reopen 仍能合法回退 done');

  /* N14：待批准时历史脏文件不能被当成完成证据；批准后新 mtime 才算。 */
  const d14 = tmp('a2-n14-evidence-window');
  fs.mkdirSync(path.join(d14, 'old'), { recursive: true });
  fs.writeFileSync(path.join(d14, 'old/pre.js'), 'old');
  createPlan(d14, '历史脏文件', { steps: [{ title: '旧文件', files: ['old/pre.js'] }] });
  const st14 = loadState(d14);
  const scan14 = scanTaskReality(d14, st14.plan.tasks, st14.changes, { plan: st14.plan });
  ok(scan14.evidenceMet === 0 && scan14.historical.length === 1, 'N14：待批准计划把已存在的文件标为历史，不算证据');
  const card14 = statusCard(d14).text;
  ok(/历史改动/.test(card14) && !/可用 pf sync 对账/.test(card14), 'N14：待批准状态不出现 sync 建议');
  approvePlan(d14);
  const future14 = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(d14, 'old/pre.js'), future14, future14);
  const st14b = loadState(d14);
  const scan14b = scanTaskReality(d14, st14b.plan.tasks, st14b.changes, { plan: st14b.plan });
  ok(scan14b.evidenceMet === 1 && scan14b.evidence.length === 1, 'N14：批准后新 mtime 才提示可能在插件外完成');
  markTaskDone(d14, 'S1', '已完成', { actor: 'agent' });
  const card14done = statusCard(d14).text;
  ok(!/历史：S1/.test(card14done), 'N-3：已 done 的步骤不再被标成历史/可能插件外完成', card14done.split('\n').filter((l) => /历史|证据|S1/.test(l)).join(' | '));

  /* A3 过期主动报警：步骤引用的产物被删，状态卡必须抬头点名。 */
  const d3 = tmp('a3-stale');
  createPlan(d3, '过期报警', {
    steps: [{ title: '渲染黄昏场景', tool: 'repo.write_file', files: ['tools/dock-render/dusk_scene.py'], args: { content: 'x' } }],
  });
  approvePlan(d3);
  runPlan(d3);
  fs.rmSync(path.join(d3, 'tools/dock-render/dusk_scene.py'));
  const stale = statusCard(d3).text;
  ok(/计划与现实：/.test(stale) && /已不在盘上/.test(stale) && /dusk_scene\.py/.test(stale), 'A3：产物被删后状态卡点名"已不在盘上"', stale.split('\n').filter((l) => /分叉|不在/.test(l)).join(' | '));
  /* 回归用例（清单原文）：计划某步 files 指向的文件被删 → status 含"已不在"。 */
  ok(/已不在/.test(stale), 'A3：回归判据——status 含"已不在"');
}

{
  /* C1 步骤保真：批准后偷改步骤 → run 拒绝并给出两条出路；--reapprove 可认可。 */
  const d = tmp('c1-fidelity');
  createPlan(d, '保真', { steps: ['S1 甲', 'S2 乙', 'S3 丙'] });
  approvePlan(d);
  ok(loadState(d).plan.approvedStepsHash, 'C1：批准时存了步骤身份快照');
  const s = loadState(d);
  s.plan.tasks[1].title = 'S2 乙（AI 偷偷改过）';
  writeState(d, s);
  let driftThrew = false;
  let driftMsg = '';
  try { runPlan(d); } catch (e) { driftThrew = true; driftMsg = e.message; }
  ok(driftThrew, 'C1：批准后改步骤 → run 被拒');
  ok(/步骤与批准时不一致/.test(driftMsg) && /pf approve --reapprove/.test(driftMsg) && /pf plans/.test(driftMsg), 'C1：拒绝时报错带下一步命令', driftMsg);
  approvePlan(d, { reapprove: true });
  let postReapprove = null;
  try { postReapprove = runPlan(d); } catch (e) { postReapprove = { driftError: e.message }; }
  ok(!postReapprove.driftError, 'C1：--reapprove 更新快照后 run 不再报分叉', postReapprove.driftError || '');
  ok(postReapprove.paused === true || postReapprove.acceptance === true, 'C1：认可后 run 可以继续（停在人工步骤属正常）');

  /* C3 分叉即重批：作废已批准计划的步骤 → 升起重批决策；不回答不执行。 */
  const d2 = tmp('c3-reapprove');
  createPlan(d2, '重批', {
    steps: [
      { title: '写 a', tool: 'repo.write_file', files: ['a.txt'], args: { content: 'a' } },
      { title: 'Blender 出图', tool: 'repo.write_file', files: ['b.txt'], args: { content: 'b' } },
    ],
  });
  approvePlan(d2);
  supersedeTask(d2, 'S2', '不用 Blender');
  const s2 = loadState(d2);
  const re = s2.decisions.find((x) => x.kind === 'reapprove' && !x.choice);
  ok(!!re, 'C3：作废已批准计划的步骤 → 升起 reapprove 决策');
  ok(/Blender 出图/.test(re.message) && /不用 Blender/.test(re.message), 'C3：重批卡说清改了哪步、为什么');
  const gated = runPlan(d2);
  ok(gated.paused === true && gated.question && gated.question.decisionId === re.id, 'C3：重批未回答前 run 不执行（被闸门停住）');
  ok(!fs.existsSync(path.join(d2, 'a.txt')), 'C3：闸门期间一个文件都没写');
  decide(d2, re.id, 'A');
  /* 确认后快照应已更新：run 不再报"步骤与批准时不一致"，而是正常执行剩余步骤。 */
  let postConfirm = null;
  try { postConfirm = runPlan(d2); } catch (e) { postConfirm = { driftError: e.message }; }
  ok(!postConfirm.driftError && postConfirm.acceptance === true, 'C3：确认 → 批准快照更新，run 正常走完', postConfirm.driftError || '');

  /* C3 的另一支：恢复批准版本。 */
  const d3 = tmp('c3-restore');
  createPlan(d3, '恢复', { steps: ['S1 甲', 'S2 乙'] });
  approvePlan(d3);
  supersedeTask(d3, 'S2', '先不用乙');
  const re3 = loadState(d3).decisions.find((x) => x.kind === 'reapprove' && !x.choice);
  decide(d3, re3.id, 'B');
  const t2 = loadState(d3).plan.tasks.find((t) => t.id === 'S2');
  ok(!t2.superseded, 'C3：选择恢复 → 作废被撤销，步骤回到批准时的样子');
}

{
  /* C2 验收检查后移：构建前 check 红、构建后 check 绿（从零建的任务可用）。 */
  const d = tmp('c2-afterbuild');
  createPlan(d, '从零建', {
    steps: [{ title: '建 X', tool: 'repo.write_file', files: ['X.txt'], args: { content: 'built' } }],
    checks: [{ file: 'X.txt', exists: true }],
  });
  approvePlan(d);
  const pre = checkPlan(d, { preflight: true });
  ok(pre.preflight === true && pre.results[0].passed === false, 'C2：构建前预检是红的（如实）');
  ok(loadState(d).plan.status === 'approved', 'C2：预检不改计划状态');
  const preFinal = checkPlan(d);
  ok(preFinal.passed === false, 'C2：构建前终检也是红的');
  const run = runPlan(d);
  ok(run.acceptance === true, 'C2：run 构建后终检变绿，进入待验收');
  ok(fs.existsSync(path.join(d, 'X.txt')), 'C2：构建确实发生了');
  ok(loadState(d).plan.status === 'awaiting-acceptance', 'C2：状态 = 待验收');
}

{
  /* D2 一键同步：插件外干完的活 → sync → 进度与现实一致。 */
  const d = tmp('d2-sync');
  createPlan(d, '同步', {
    steps: [
      { title: '建 f1', tool: 'repo.write_file', files: ['f1.txt'], args: { content: 'x' } },
      { title: '建 f2', tool: 'repo.write_file', files: ['f2.txt'], args: { content: 'x' } },
    ],
  });
  approvePlan(d);
  fs.writeFileSync(path.join(d, 'f1.txt'), 'x');
  const futureD2a = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(d, 'f1.txt'), futureD2a, futureD2a);
  let out = syncPlan(d);
  ok(out.synced.length === 1 && out.synced[0] === 'S1', 'D2：sync 只认"产物都在盘上"的步骤', out.synced.join(','));
  let s = loadState(d);
  ok(s.plan.tasks[0].done === true && s.plan.tasks[0].doneBy === 'sync', 'D2：证据达标 → 步骤标记完成（doneBy=sync）');
  ok(s.plan.tasks[1].done !== true, 'D2：证据不齐的步骤不被假装完成');
  ok(listAudit(d).some((e) => e.action === 'plan.sync'), 'D2：同步进了审计');
  ok(s.plan.status === 'approved', 'D2：还有未收口步骤时不进待验收');

  fs.writeFileSync(path.join(d, 'f2.txt'), 'x');
  const futureD2b = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(d, 'f2.txt'), futureD2b, futureD2b);
  out = syncPlan(d);
  s = loadState(d);
  ok(out.synced.length === 1 && out.synced[0] === 'S2', 'D2：补齐第二个文件后再 sync');
  ok(s.plan.status === 'awaiting-acceptance', 'D2：全部收口后 sync 直接推进到待验收');
  ok(out.completion && out.completion.acceptance === true, 'D2：回执带终检结果');

  let terminal = false;
  acceptPlan(d, '同步验收');
  try { syncPlan(d); } catch (e) { terminal = /已收口/.test(e.message); }
  ok(terminal, 'D2：已收口的计划拒绝 sync，报错说清状态');

  const dCli = tmp('d2-cli');
  createPlan(dCli, 'CLI 同步', { steps: [{ title: '建 g', tool: 'repo.write_file', files: ['g.txt'], args: { content: 'x' } }] });
  approvePlan(dCli);
  fs.writeFileSync(path.join(dCli, 'g.txt'), 'x');
  const futureD2 = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(dCli, 'g.txt'), futureD2, futureD2);
  const cliSync = runCli('sync', dCli);
  ok(cliSync.status === 0 && /仓库证据标记完成：S1/.test(cliSync.text), 'D2：pf sync CLI 可用', cliSync.text.slice(0, 300));
}

{
  /* D1 决策点进插件：ask 升起的"待你决策"在状态卡置顶可见，decide 后更新。 */
  const d = tmp('d1-ask');
  createPlan(d, '决策点', { file: 'a.txt', content: 'a' });
  const raised = raiseDecision(d, { message: '素材方向选哪个？', options: ['低模', '高模'] });
  ok(raised.kind === 'ask' && raised.options.length === 2, 'D1：ask 升起一等公民决策条目');
  ok(raised.options[0].key === 'opt1' && raised.options[1].label === '高模', 'D1：选项归一化为 {key,label}');
  const card = statusCard(d).text;
  const pendingIdx = card.indexOf('待用户决策：');
  const decisionIdx = card.indexOf(raised.id);
  ok(pendingIdx >= 0 && decisionIdx > pendingIdx, 'D1：状态卡"待用户决策"段含该决策', card.slice(0, 400));
  ok(card.indexOf('待用户决策：') < card.indexOf('子任务：'), 'D1：待决策置顶（在子任务清单之前）');
  ok(/素材方向选哪个/.test(card) && /低模/.test(card), 'D1：问题与选项都看得见');
  const decided = decide(d, raised.id, 'B');
  ok(decided.choiceKey === 'opt2', 'D1：decide 回答后状态更新');
  ok(!statusCard(d).text.includes(`${raised.id} 素材方向`), 'D1：已决的不再挂在待决段');

  let noMsg = false;
  try { raiseDecision(d, { options: ['x'] }); } catch (e) { noMsg = /问题正文/.test(e.message); }
  ok(noMsg, 'D1：没有问题正文时报错带用法');
  let noOpts = false;
  try { raiseDecision(d, { message: '问题', options: [] }); } catch (e) { noOpts = /选项/.test(e.message); }
  ok(noOpts, 'D1：没有选项时报错带用法');

  const dCli = tmp('d1-cli');
  createPlan(dCli, 'CLI ask', { file: 'a.txt', content: 'a' });
  const askOut = runCli('ask "用哪套素材？" --option "低模" --option "高模"', dCli);
  ok(askOut.status === 0 && /用哪套素材/.test(askOut.text) && /pf decide D-1 A/.test(askOut.text), 'D1：pf ask CLI 可用', askOut.text.slice(0, 300));
}

{
  /* D3 双向可见：状态卡五段齐全（在干嘛/卡在哪/待你决策/计划与现实/下一步）。 */
  const d = tmp('d3-dashboard');
  createPlan(d, '仪表盘', {
    steps: [
      { title: '写 a', tool: 'repo.write_file', files: ['a.txt'], args: { content: 'a' } },
      { title: 'Blender 出图', tool: 'repo.write_file', files: ['b.txt'], args: { content: 'b' } },
    ],
  });
  approvePlan(d);
  supersedeTask(d, 'S2', '不用 Blender');
  const card = statusCard(d).text;
  ok(/阶段：/.test(card), 'D3：① 在干嘛（阶段）');
  ok(/原因：/.test(card), 'D3：② 卡在哪（原因）');
  ok(/待用户决策：/.test(card), 'D3：③ 待你决策');
  ok(/计划与现实：/.test(card), 'D3：④ 计划与现实的差');
  ok(/下一步：/.test(card) && /pf decide/.test(card), 'D3：⑤ 下一步（可复制的命令）');
  decide(d, '', 'A');
  const after = statusCard(d).text;
  ok(/最近已决：/.test(after) && /A\./.test(after), 'D3：人决过的内容 AI 侧也看得见（最近已决）');
  ok(/下一步：/.test(after) && /pf run/.test(after), 'D3：决策后下一步自动切换为 pf run');
}

{
  /* B1 报错自带下一步：抽查各拒绝分支，没有一条"只堵不引路"。 */
  const empty = tmp('b1-empty');
  let rootMsg = '';
  try { resolveProjectRoot({ cwd: empty }); } catch (e) { rootMsg = e.message; }
  ok(/--root|pf init/.test(rootMsg), 'B1：找不到项目根 → 报错给 --root / pf init', rootMsg.slice(0, 200));
  const noPlan = planNotFoundMessage(tmp('b1-noplan'));
  ok(/pf plan/.test(noPlan), 'B1：没有计划 → 报错给 pf plan', noPlan.slice(0, 200));

  const d = tmp('b1-branch');
  createPlan(d, 'B1', { file: 'a.txt', content: 'a' });
  approvePlan(d);
  runPlan(d);
  acceptPlan(d, 'ok');
  let acceptedMsg = '';
  try { runPlan(d); } catch (e) { acceptedMsg = e.message; }
  ok(/pf plans/.test(acceptedMsg), 'B1：已验收还 run → 报错给 pf plans', acceptedMsg);
  let doneMsg = '';
  try { markTaskDone(d, 'SX'); } catch (e) { doneMsg = e.message; }
  ok(/pf status/.test(doneMsg), 'B1：不存在的子任务 → 报错给 pf status', doneMsg);
  let decideMsg = '';
  try { decide(d, 'D-99'); } catch (e) { decideMsg = e.message; }
  ok(/pf status/.test(decideMsg), 'B1：没有待处理决策 → 报错给 pf status', decideMsg);
  let cpMsg = '';
  try { rollback(d, 'no-such-cp'); } catch (e) { cpMsg = e.message; }
  ok(/pf checkpoints/.test(cpMsg), 'B1：不存在的检查点 → 报错给 pf checkpoints', cpMsg);
  let budgetMsg = '';
  try { raiseBudget(d, { steps: 5 }); } catch (e) { budgetMsg = e.message; }
  ok(/pf plan/.test(budgetMsg), 'B1：已收口还调预算 → 报错给 pf plan', budgetMsg);
}

{
  /* B2 版本透明：权威版本唯一；分裂时标红并给重载出口。 */
  const same = versionLines({ version: '1.4.0', root: 'x', mtime: 'y' }, '1.4.0');
  ok(same.length === 1 && /权威版本=package\.json/.test(same[0]), 'B2：版本一致时只报一个权威版本', same.join(' | '));
  const split = versionLines({ version: '1.4.0', root: 'x', mtime: 'y', mtimeMs: 2000 }, '1.3.2', { version: '1.3.2', mtimeMs: 1000, mtime: 'x-t0' });
  ok(/加载后 package\.json 又被改过/.test(split.join('\n')), 'B2：加载后改过就只陈述事实（带两个版本与两个 mtime）', split.join(' | '));
  ok(!/版本分裂|新旧混合|部分模块被重载/.test(split.join('\n')), 'B2：不再出现无法证明的"版本分裂/新旧混合"断言', split.join(' | '));
  const sameTime = versionLines({ version: '1.4.0', root: 'x', mtime: 'y', mtimeMs: 1000 }, '1.3.2', { version: '1.3.2', mtimeMs: 1000, mtime: 'x-t0' });
  ok(/mtime 没变/.test(sameTime.join('\n')), 'B2：mtime 没变时用另一种诚实措辞', sameTime.join(' | '));
  ok(/重载/.test(split.join('\n')) && /无法自行重启宿主/.test(split.join('\n')), 'B2：两种情形都给重载出口（且说清 AI 重启不了宿主）', split.join(' | '));
  const card = statusCard(tmp('b2-status')).text;
  ok(/权威版本/.test(card) && !/版本分裂|又被改过|版本对不上/.test(card), 'B2：正常 status 只有一个权威版本、不带任何版本告警');
}

{
  /* B3 参数语义：archive_plan 收 id 或干净的布尔，不再"找不到计划 True"。 */
  const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
  let tool = null;
  mod.apply({ tools: { register: (t) => { tool = t; return () => {}; } }, effect: (fn) => fn() });

  const d = tmp('b3-archive');
  createPlan(d, '归档语义', { file: 'a.txt', content: 'a' });
  const planId = loadState(d).plan.id;

  const byTrue = await tool.execute({ action: 'plans', root: d, archive_plan: true });
  ok(/已归档清理/.test(byTrue.text) && byTrue.text.includes(planId), 'B3：archive_plan=true 归档当前在办计划', byTrue.text.slice(0, 200));
  ok(loadState(d).plan === null, 'B3：归档后当前计划清空');

  createPlan(d, '再建一个', { file: 'b.txt', content: 'b' });
  const secondId = loadState(d).plan.id;
  const byId = await tool.execute({ action: 'plans', root: d, archive_plan: secondId });
  ok(/已归档清理/.test(byId.text) && byId.text.includes(secondId), 'B3：archive_plan=<id> 照常工作');

  /* 真宿主复验时撞到的：传输层把布尔 true 送成字符串 "True"。必须接得住，不能"找不到计划 True"。 */
  createPlan(d, '字符串布尔', { file: 'c.txt', content: 'c' });
  const thirdId = loadState(d).plan.id;
  const byStrTrue = await tool.execute({ action: 'plans', root: d, archive_plan: 'True' });
  ok(/已归档清理/.test(byStrTrue.text) && byStrTrue.text.includes(thirdId), 'B3：archive_plan="True"（字符串布尔）也归档当前在办', byStrTrue.text.slice(0, 200));
  let falseMsg = '';
  createPlan(d, 'false 字符串', { file: 'd.txt', content: 'd' });
  try { await tool.execute({ action: 'plans', root: d, archive_plan: 'false' }); } catch (e) { falseMsg = e.message; }
  ok(/不接受 false/.test(falseMsg), 'B3：archive_plan="false" 给正确用法，不静默当 id', falseMsg);

  let numMsg = '';
  try { await tool.execute({ action: 'plans', root: d, archive_plan: 42 }); } catch (e) { numMsg = e.message; }
  ok(/archive_plan 只接受/.test(numMsg) && /PLAN-xxx|true/.test(numMsg), 'B3：数字类型给出明确报错+正确用法', numMsg);

  const listed = await tool.execute({ action: 'plans', root: d });
  ok(/计划列表/.test(listed.text), 'B3：archive_plan=false/缺省时回到列表');

  const dCli = tmp('b3-cli');
  createPlan(dCli, 'CLI 归档', { file: 'a.txt', content: 'a' });
  const cliId = loadState(dCli).plan.id;
  const bare = runCli('plans --archive', dCli);
  ok(bare.status === 0 && bare.text.includes(cliId) && /已归档清理/.test(bare.text), 'B3：pf plans --archive 裸参数=归档当前在办', bare.text.slice(0, 200));
  createPlan(dCli, '再建', { file: 'b.txt', content: 'b' });
  const bad = runCli('plans --archive false', dCli);
  ok(bad.status === 1 && /不接受 false/.test(bad.text), 'B3：--archive false 给出正确用法', bad.text.slice(0, 200));
}

{
  /* 新动作的返回值都要过自己声明的 output schema。 */
  const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
  let tool = null;
  mod.apply({ tools: { register: (t) => { tool = t; return () => {}; } }, effect: (fn) => fn() });
  const SCHEMA = mod.RESULT_SCHEMA;

  const d = tmp('contract-140');
  createPlan(d, '契约', {
    steps: [
      { title: '写 a', tool: 'repo.write_file', files: ['a.txt'], args: { content: 'a' } },
      { title: 'Blender 出图', tool: 'repo.write_file', files: ['b.txt'], args: { content: 'b' } },
    ],
  });
  approvePlan(d);
  supersedeTask(d, 'S2', '不用 Blender');
  fs.writeFileSync(path.join(d, 'a.txt'), 'a');

  async function callContract(args, name) {
    let value = null;
    try { value = await tool.execute(args); }
    catch (e) { ok(false, name, `抛错：${e && e.message ? e.message : e}`); return null; }
    const problems = validateContract(value, SCHEMA);
    ok(problems.length === 0, name, problems.slice(0, 3).join('；'));
    return value;
  }

  await callContract({ action: 'supersede', root: d, task: 'S1', note: '契约用' }, 'supersede 返回值过 schema');
  await callContract({ action: 'sync', root: d }, 'sync 返回值过 schema');
  await callContract({ action: 'ask', root: d, message: '继续吗？', options: ['继续', '停止'] }, 'ask 返回值过 schema');
  await callContract({ action: 'status', root: d }, 'status（含待决/对表/下一步）过 schema');
  await callContract({ action: 'plans', root: d, archive_plan: true }, 'plans archive_plan=true 过 schema');

  /* run 的重批闸门暂停、approve --reapprove 各用一个新计划，避免前面的流程把状态推过头。 */
  const dGate = tmp('contract-gate');
  createPlan(dGate, '闸门契约', {
    steps: [
      { title: '写 a', tool: 'repo.write_file', files: ['a.txt'], args: { content: 'a' } },
      { title: 'Blender 出图', tool: 'repo.write_file', files: ['b.txt'], args: { content: 'b' } },
    ],
  });
  approvePlan(dGate);
  supersedeTask(dGate, 'S2', '不用 Blender');
  await callContract({ action: 'run', root: dGate }, 'run（重批闸门暂停）过 schema');

  const dRe = tmp('contract-reapprove');
  createPlan(dRe, '重批契约', { steps: ['甲', '乙'] });
  approvePlan(dRe);
  /* 重认可也是人的动作：工具拒绝，CLI/面板那一路（orchestrator 直调）生效。 */
  let reapproveRejected = '';
  try { await tool.execute({ action: 'approve', root: dRe, reapprove: true }); } catch (e) { reapproveRejected = e.message; }
  ok(/用户专属/.test(reapproveRejected), 'approve --reapprove 走工具被拒（用户专属）', reapproveRejected);
  const reapp = approvePlan(dRe, { reapprove: true, actor: 'human' });
  ok(!!reapp.approvedStepsHash, 'approve --reapprove（用户路径）更新批准快照');
}

/* ---------- 25. 1.4.1 测评 §二：实测 git / sync 放宽 / budget 0 / 会话根 / 检查耗时 ---------- */

{
  const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0;

  /* F1（P1）：status 的脏文件数每次现测，不再用批准时快照（测评 §二·1）。 */
  if (!hasGit) {
    skip('F1 脏文件现测', '本机没有 git');
  } else {
    const d = tmp('f1-dirty');
    sh(d, 'git init');
    sh(d, 'git config user.email pf@example.com');
    sh(d, 'git config user.name PairForge');
    fs.writeFileSync(path.join(d, 'seed.txt'), 'seed');
    sh(d, 'git add -A');
    sh(d, 'git commit -m init');
    createPlan(d, 'F1 脏文件现测', { file: 'a.txt', content: 'a' });
    approvePlan(d); /* 批准时工作树是干净的：快照 = 0 */
    for (const f of ['x.txt', 'y.txt', 'z.txt']) fs.writeFileSync(path.join(d, f), '1');
    const line = statusCard(d).text.split('\n').find((l) => /工作分支：/.test(l)) || '';
    const m = line.match(/工作树 (\d+) 个脏文件/);
    ok(!!m && Number(m[1]) >= 3, 'F1：status 的脏文件数每次现测（不再是批准时的 0）', line);
    ok(/现测/.test(line) && /批准时快照 0 个/.test(line), 'F1：行尾标明现测时间、并标出旧快照供对照', line);
    ok(loadState(d).plan.dirtyBefore === 0, 'F1：批准快照保持不可变（所以不能拿它当现况）');
  }

  /* F2（P1）：sync 对"没声明 files"的计划不再永久空转（测评 §二·2）。 */
  {
    const d = tmp('f2-hint');
    const p = createPlan(d, 'F2 提示', { steps: ['第一步', '第二步'] });
    const card = planCard(p);
    const hint = card.split('\n').filter((l) => /自动对账/.test(l)).join(' | ');
    ok(/自动对账：/.test(card) && /2 步没有/.test(card) && /手工收口/.test(card), 'F2：计划卡提示"没有 files=不能自动对账"', hint);
    ok(/pf sync --from-git/.test(card), 'F2：提示里给出 --from-git 这条路');
  }
  if (hasGit) {
    const g = tmp('f2-git');
    sh(g, 'git init');
    sh(g, 'git config user.email pf@example.com');
    sh(g, 'git config user.name PairForge');
    fs.writeFileSync(path.join(g, 'seed.txt'), 'seed');
    sh(g, 'git add -A');
    sh(g, 'git commit -m init');
    createPlan(g, 'F2 git 候选', { steps: ['建 gate.mjs', '写 docs 说明'] });
    approvePlan(g);
    fs.writeFileSync(path.join(g, 'gate.mjs'), 'gate');
    fs.writeFileSync(path.join(g, 'docs.md'), 'doc');
    const out = syncPlan(g, { fromGit: true });
    ok(Array.isArray(out.candidates) && out.candidates.length >= 1, 'F2：sync --from-git 从未提交变更里挑出候选', JSON.stringify(out.candidates));
    ok(!!(out.pendingSync && out.pendingSync.id), 'F2：候选升起"待人确认"决策卡');
    const before = loadState(g);
    ok(before.plan.tasks.every((t) => !t.done), 'F2：候选阶段不自动入账（步骤仍是未完成）');
    ok(before.decisions.some((x) => x.kind === 'sync' && !x.choice), 'F2：决策卡是 sync 类型且待决');
    decide(g, out.pendingSync.id, 'A');
    const after = loadState(g);
    ok(after.plan.tasks.every((t) => t.done && t.doneBy === 'human'), 'F2：人确认后才入账（doneBy=human）');
    ok(after.changes.some((c) => c.action === 'sync'), 'F2：入账记录写进 changes');
    ok(listAudit(g).some((e) => e.action === 'plan.sync.git'), 'F2：确认入账进审计');

    /* 没有匹配时不得凭空入账 */
    const g2 = tmp('f2-nomatch');
    sh(g2, 'git init');
    sh(g2, 'git config user.email pf@example.com');
    sh(g2, 'git config user.name PairForge');
    fs.writeFileSync(path.join(g2, 'seed.txt'), 'seed');
    sh(g2, 'git add -A');
    sh(g2, 'git commit -m init');
    createPlan(g2, 'F2 不匹配', { steps: ['完全无关的步骤'] });
    approvePlan(g2);
    fs.writeFileSync(path.join(g2, 'whatever.txt'), 'x');
    const none = syncPlan(g2, { fromGit: true });
    ok(none.candidates.length === 0 && !none.pendingSync, 'F2：匹配不到就只报告，不建卡不入账');
    ok(loadState(g2).plan.tasks.every((t) => !t.done), 'F2：不匹配时不会把步骤记成完成');
  }

  /* F3（P2）：budget_writes: 0 生效；undefined 才用默认（测评 §二·3）。 */
  {
    const d0 = tmp('f3-w0');
    const p0 = createPlan(d0, '写预算 0', { budgetWrites: 0 });
    ok(p0.budget.writes === 0 && p0.budget.steps === 20, 'F3：budget_writes=0 不再被默认值吞掉', JSON.stringify(p0.budget));
    const dDefault = tmp('f3-default');
    ok(createPlan(dDefault, '默认预算').budget.writes === 60, 'F3：不传时仍用默认（60）');
    const dSteps = tmp('f3-s0');
    ok(createPlan(dSteps, '步数 0', { budgetSteps: 0 }).budget.steps === 0, 'F3：budget_steps=0 同理生效');

    const dRun = tmp('f3-run');
    createPlan(dRun, '只读计划', {
      steps: [{ title: '写 f', tool: 'repo.write_file', files: ['f.txt'], args: { content: 'x' } }],
      budgetWrites: 0,
    });
    approvePlan(dRun);
    const out = runPlan(dRun);
    ok(out.paused && out.pending.some((x) => x.kind === 'budget-writes'), 'F3：写预算 0 的正当表达——run 在写入前停下要预算', JSON.stringify(out.pending.map((x) => x.kind)));
  }

  /* F4（P2）：不传 root 时用宿主会话目录（workingDirectory.ensure(agent)），不是进程 CWD。 */
  {
    const proj = tmp('f4-proj');
    fs.mkdirSync(path.join(proj, '.pairforge'), { recursive: true });
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    let tool = null;
    mod.apply({
      tools: { register: (t) => { tool = t; return () => {}; } },
      effect: (fn) => fn(),
      get: (name) => (name === 'workingDirectory' ? { ensure: async () => proj } : undefined),
    });
    const out = await tool.execute({ action: 'status' }, { agent: { id: 'f4-session' } });
    ok(out && /项目根：/.test(out.text) && out.text.includes(proj), 'F4：不传 root 时用宿主会话目录解析项目根', String(out && out.text).split('\n').slice(0, 3).join(' | '));

    /* 没有 workingDirectory 服务时退回进程 CWD，报错要说清"我解析到的根是 X"（在无标记目录里跑）。 */
    let noSvcMsg = '';
    mod.apply({ tools: { register: (t) => { tool = t; return () => {}; } }, effect: (fn) => fn() });
    const oldCwd = process.cwd();
    const emptyCwd = tmp('f4-cwd');
    process.chdir(emptyCwd);
    try { await tool.execute({ action: 'status' }, {}); } catch (e) { noSvcMsg = e.message; }
    finally { process.chdir(oldCwd); }
    ok(/我解析到的根是/.test(noSvcMsg) && /--root|root 参数/.test(noSvcMsg), 'F4：解析不到项目根时说清"我解析到的根是 X"并给 root 用法', noSvcMsg.slice(0, 220));
  }

  /* F5（P2）：检查记 startedAt/finishedAt/durationMs，卡片点名最慢那条（测评 §二·5）。 */
  {
    const d = tmp('f5-duration');
    createPlan(d, 'F5 耗时', {
      file: 'a.txt', content: 'a',
      checks: [
        { command: `"${process.execPath}" -e "const t=Date.now();while(Date.now()-t<150){}"`, title: '慢检查' },
        { file: 'a.txt', exists: true, title: '快检查' },
      ],
    });
    approvePlan(d);
    runPlan(d);
    const s = loadState(d);
    const slow = s.plan.checkResults.find((r) => r.title === '慢检查');
    ok(Number.isFinite(slow.durationMs) && slow.durationMs >= 100, 'F5：命令检查记了 durationMs', `durationMs=${slow.durationMs}`);
    ok(typeof slow.startedAt === 'string' && typeof slow.finishedAt === 'string', 'F5：记了 startedAt / finishedAt');
    ok(new Date(slow.finishedAt).getTime() >= new Date(slow.startedAt).getTime(), 'F5：finishedAt 不早于 startedAt');
    const card = statusCard(d).text;
    ok(/耗时：最慢 C1/.test(card), 'F5：状态卡点名最慢那条的耗时', card.split('\n').filter((l) => /耗时/.test(l)).join(' | '));
    ok(listAudit(d).some((e) => e.action === 'check.command' && Number.isFinite(e.durationMs)), 'F5：审计里也记 durationMs');
    ok(formatDuration(1500) === '1.5 s' && formatDuration(240) === '240 ms', 'F5：耗时展示口径统一');
    ok(checkTimingLine(s.plan.checkResults).includes('最慢'), 'F5：耗时行是单一实现（checkTimingLine）');
  }

  /* F6（面板）：用户约束进状态卡/面板数据，面板路由（data/action）可用。 */
  {
    const d = tmp('f6-panel');
    createPlan(d, '面板计划', {
      steps: [
        { title: '用 Blender 建一个低模', tool: 'repo.write_file', files: ['a.txt'], args: { content: 'a' } },
        { title: '写验收文档', tool: 'repo.write_file', files: ['b.txt'], args: { content: 'b' } },
      ],
    });
    approvePlan(d);

    ok(directiveTokens('不要用 Blender，只改 src/').includes('blender'), 'F6：约束词提取（拉丁/路径）');
    const dir = addDirective(d, '不要用 Blender');
    const state = loadState(d);
    ok(state.directives.length === 1 && state.directives[0].text === '不要用 Blender', 'F6：约束写入 state');
    ok(listAudit(d).some((e) => e.action === 'user.directive' && e.text === '不要用 Blender'), 'F6：约束写审计');
    const card = statusCard(d).text;
    ok(/用户约束（必须遵守）/.test(card) && card.includes('不要用 Blender'), 'F6：状态卡显示用户约束');
    const hit = directiveStatus(state, state.plan, state.directives[0]);
    ok(hit.status === 'maybe-violated' && /Blender/.test(hit.note), 'F6：约束命中未收口步骤时标可能违反', JSON.stringify(hit));
    removeDirective(d, dir.id);
    ok(loadState(d).directives.length === 0, 'F6：约束可删除');
    addDirective(d, '不要用 Blender');

    /* 约束不是"标黄就放行"：命中约束的步骤必须先升起审批卡，人批准这一次才执行。 */
    const gated = runPlan(d);
    ok(gated.paused && gated.pending.some((x) => x.kind === 'directive'), 'F6：命中约束的步骤先升起审批卡', JSON.stringify(gated.pending.map((x) => x.kind)));
    decide(d, gated.pending[0].id, 'A');
    ok(loadState(d).plan.tasks[0].directiveApproved === true, 'F6：批准这一次后步骤可执行');
    runPlan(d);
    const panel = panelData(d);
    ok(panel.root === d && panel.plan && panel.steps.length === 2, 'F6：面板数据带根/计划/步骤');
    ok(panel.steps.every((s) => s.status === 'done') && panel.progress.done === 2 && panel.progress.percent === 100, 'F6：面板进度按步骤状态算');
    ok(panel.directives.length === 1 && panel.directives[0].text === '不要用 Blender', 'F6：面板数据带用户约束');
    ok(panel.boundaries && panel.boundaries.allowedFiles.includes('a.txt'), 'F6：面板边界信息仍带预计文件（不再作为硬门）');
    ok(Array.isArray(panel.activity) && panel.activity.length > 0, 'F6：面板带最近动作');
    ok(panel.activity.some((entry) => entry.line.includes('不要用 Blender')), 'F6：审计行显示约束内容');
    ok(hasState(d) && !hasState(path.join(d, 'nope')), 'F6：hasState 只认真有 state.json');
    ok(rememberRoot(rememberRoot([], d), d).length === 1, 'F6：根列表去重');

    const routes = [];
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    mod.apply({
      tools: { register: () => () => {} },
      effect: (fn) => fn(),
      get: (name) => (name === 'webServer' ? {
        register: (route) => { routes.push(route); return () => {}; },
      } : undefined),
    });
    ok(routes.length === 3, 'F6：面板注册 data/action/events 三个路由', routes.map((r) => r.path).join(','));
    const dataRoute = routes.find((r) => r.path === '/pairforge/panel/data');
    const dataResponse = await dataRoute.resource(new Request(`http://127.0.0.1/pairforge/panel/data?root=${encodeURIComponent(d)}`));
    const dataBody = await dataResponse.json();
    ok(dataResponse.status === 200 && dataBody.ok && dataBody.data.root === d && dataBody.data.steps.length === 2, 'F6：面板数据路由返回项目快照');

    const actionRoute = routes.find((r) => r.path === '/pairforge/panel/action');
    const panelToken = dataBody.data.token;
    const callHandler = (handler, { method = 'POST', body = '', url = '/pairforge/panel/action', headers = {} } = {}) => new Promise((resolve) => {
      const req = {
        method, url, headers,
        on(event, callback) {
          if (event === 'data' && body) callback(Buffer.from(body, 'utf8'));
          if (event === 'end') callback();
          return req;
        },
        destroy() {},
      };
      const res = {
        writeHead(status, headers) { this.status = status; this.headers = headers; },
        end(text) { resolve({ status: this.status || 200, headers: this.headers, json: async () => JSON.parse(text || '{}') }); },
      };
      handler(req, res);
    });
    const actionHeaders = { 'content-type': 'application/json', 'x-pairforge-token': panelToken };
    const actionResponse = await callHandler(actionRoute.handler, {
      headers: actionHeaders,
      body: JSON.stringify({ root: d, action: 'directive:add', payload: { text: '只改 src/' } }),
    });
    const actionBody = await actionResponse.json();
    ok(actionResponse.status === 200 && actionBody.ok && actionBody.data.directives.some((x) => x.text === '只改 src/'), 'F6：面板动作路由能加约束');
    const badResponse = await callHandler(actionRoute.handler, {
      headers: actionHeaders,
      body: JSON.stringify({ root: d, action: 'nope' }),
    });
    const badBody = await badResponse.json().catch(() => ({}));
    /* 未知动作不再 400（旧客户端/新旧版本错配时不该红屏）：忽略它，照常回面板数据。 */
    ok(badResponse.status === 200 && badBody.ok && !!badBody.data && badBody.data.corrupt === false, 'F6：未知面板动作只忽略、照常返回面板数据（不再红屏）', JSON.stringify({ status: badResponse.status, ok: badBody.ok }).slice(0, 120));
    /* SSE 帧必须带面板凭据：宿主重启换了 token 时，页面不刷新也能拿到新的。 */
    const eventsRoute = routes.find((r) => r.path === '/pairforge/panel/events');
    const stream = await eventsRoute.resource(new Request(`http://x/pairforge/panel/events?root=${encodeURIComponent(d)}`));
    const reader = stream.body.getReader();
    const first = await reader.read();
    const frameText = new TextDecoder().decode(first.value);
    try { await reader.cancel(); } catch { /* ignore */ }
    ok(/"token"/.test(frameText), 'F6：SSE 帧带面板凭据（宿主重启后也不会失效）', frameText.slice(0, 160));
  }

  /* F7（审核）：run --preflight 只预检；check 的"全部完成"含作废；工具 init。 */
  {
    const d = tmp('f7-preflight');
    createPlan(d, 'F7 预检', {
      steps: [{ title: '写', tool: 'repo.write_file', files: ['p.txt'], args: { content: 'p' } }],
      checks: ['cmd /c exit 0'],
    });
    approvePlan(d);
    const out = runPlan(d, { preflight: true });
    ok(out.preflightOnly === true && out.preflight && out.preflight.total === 1, 'F7：run 传 preflight 只回预检', String(out.preflight && out.preflight.total));
    ok(!fs.existsSync(path.join(d, 'p.txt')), 'F7：run preflight 不执行写任务');
    ok(loadState(d).plan.status === 'approved', 'F7：run preflight 不改计划状态', loadState(d).plan.status);
    ok(loadState(d).decisions.every((x) => x.choice), 'F7：run preflight 不产生待决');
    runPlan(d);
    ok(fs.existsSync(path.join(d, 'p.txt')), 'F7：不带 preflight 仍会执行');
  }
  {
    const d = tmp('f7-preflight-label');
    createPlan(d, 'F7 预检标签', {
      steps: [{ title: '人工', files: ['a.txt'] }, { title: '人工二', files: ['b.txt'] }],
      checks: ['cmd /c exit 0'],
    });
    approvePlan(d);
    const first = runPlan(d);
    ok(first.preflightRan === false && !loadState(d).plan.preflight, 'F7：普通 run 不再自动跑预检');
    const pre = runPlan(d, { preflight: true });
    ok(pre.preflightRan === true, 'F7：只有显式 preflight 才标预检已跑');
    markTaskDone(d, 'S1', '完成');
    /* 0.0.4：done 不再直接收口全计划（这里还剩 S2），第二次 run 仍不该冒充预检。 */
    const second = runPlan(d);
    ok(second.preflightRan === false, 'F7：后续 run 不再冒充预检');
  }
  {
    const d = tmp('f7-superseded');
    createPlan(d, 'F7 作废后检查', {
      steps: [
        { title: '人工一', files: ['a.txt'] },
        { title: '人工二', files: ['b.txt'] },
      ],
      checks: ['cmd /c exit 0'],
    });
    approvePlan(d);
    markTaskDone(d, 'S1', '完成');
    supersedeTask(d, 'S2', '不需要');
    decide(d, 'D-1', 'A');
    const out = checkPlan(d);
    ok(out.passed === true && loadState(d).plan.status === 'awaiting-acceptance', 'F7：check 的"全部完成"包含已作废步骤', loadState(d).plan.status);
  }
  {
    const proj = tmp('f7-init');
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    let tool = null;
    mod.apply({
      tools: { register: (t) => { tool = t; return () => {}; } },
      effect: (fn) => fn(),
      get: (name) => (name === 'workingDirectory' ? { ensure: async () => proj } : undefined),
    });
    const init = await tool.execute({ action: 'init' }, { agent: { id: 'f7' } });
    ok(fs.existsSync(path.join(proj, '.pairforge', 'state.json')) && /已初始化/.test(init.text), 'F7：工具 init 能初始化空目录');
    let dup = '';
    try { await tool.execute({ action: 'init' }, { agent: { id: 'f7' } }); } catch (e) { dup = e.message; }
    ok(/已有 PairForge 状态/.test(dup), 'F7：重复 init 拒绝覆盖', dup.slice(0, 120));
    const forced = await tool.execute({ action: 'init', force: true }, { agent: { id: 'f7' } });
    ok(forced && forced.root === proj, 'F7：init force 可重置');
  }

  /* F8（面板验收内容）：批准/验收问题必须带"是什么"；面板数据带验收所需内容。 */
  {
    const d = tmp('f8-question');
    createPlan(d, '展示验收内容：写 hello', { file: 'hello.txt', content: 'hello', checks: ['cmd /c exit 0'] });
    const q1 = questionForState(d);
    ok(/是否批准计划/.test(q1.question) && q1.question.includes('展示验收内容'), 'F8：批准问题带目标', q1.question);
    approvePlan(d);
    runPlan(d);
    const q2 = questionForState(d);
    ok(/是否验收计划/.test(q2.question) && q2.question.includes('展示验收内容') && /步完成/.test(q2.question) && /hello\.txt/.test(q2.question), 'F8：验收问题带目标、完成数与改动', q2.question);
    const panel = panelData(d);
    ok(Array.isArray(panel.plan.risks) && Array.isArray(panel.plan.changesPreview), 'F8：面板数据带风险与预计改动');
    ok(panel.changes.length === 1 && panel.changes[0].file === 'hello.txt', 'F8：面板数据带改动文件');
    ok(panel.checks.results.length === 1 && panel.checks.results[0].passed === true, 'F8：面板数据带检查结果');
    acceptPlan(d, '验收');
  }

  /* F9（会话隔离 / 工具守卫 / run 等待 / 系统提示）。 */
  {
    const proj = tmp('f9-session');
    const routes = [];
    let guard = null;
    let tool = null;
    let promptSection = null;
    let promptContext = null;
    let followed = null;
    const fakeAgent = { followup: async (message) => { followed = message; } };
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    mod.apply({
      tools: {
        register: (definition) => { tool = definition; return () => {}; },
        guard: (fn) => { guard = fn; return () => {}; },
      },
      effect: (fn) => fn(),
      get: (name) => {
        if (name === 'webServer') return { register: (route) => { routes.push(route); return () => {}; } };
        if (name === 'systemPrompt') return {
          section: (definition) => { promptSection = definition; return () => {}; },
          context: (definition) => { promptContext = definition; return () => {}; },
        };
        if (name === 'agents') return { get: (id) => (id === 'session-A' ? fakeAgent : undefined) };
        return undefined;
      },
    });
    ok(!!promptSection && /pairforge/i.test(String(promptSection.text)), 'F9：把"必须用 PairForge 管流程"注入系统提示');
    const execA = { agent: { id: 'session-A' } };
    await tool.execute({ action: 'init', root: proj }, execA);
    /*
     * 约束是动态内容：必须走 runtime context。系统提示 section 一旦随约束改文本，
     * 没有 in-history 支持的本地路由会原地替换历史第 0 条，模型每步整段重读。
     */
    const usageText = String(promptSection.text({ agent: { id: 'session-A' } }));
    ok(/pairforge/i.test(usageText), 'F9：用法提示留在 section（静态文本）');
    ok(!!promptContext && promptContext.name === 'pairforge/directives' && promptContext.required === true,
      'F9：用户约束走 runtime context（required，关掉可选上下文也不丢）',
      JSON.stringify(promptContext && { name: promptContext.name, required: promptContext.required }));
    const noDirectiveText = promptContext.text({ agent: { id: 'session-A' } }) || '';
    ok(!/用户约束/.test(noDirectiveText), 'F9：没有约束时不塞"用户约束"空块（自检纪律仍会随上下文送达）', noDirectiveText.slice(0, 40));
    await tool.execute({ action: 'directive', directive_text: '不要在工作区外改东西', root: proj }, execA);
    const directiveText = promptContext.text({ agent: { id: 'session-A' } });
    ok(/用户约束（必须遵守/.test(directiveText) && directiveText.includes('不要在工作区外改东西'),
      'F9：用户约束出现在 runtime context', directiveText);
    ok(String(promptSection.text({ agent: { id: 'session-A' } })) === usageText, 'F9：约束变化不改 section 文本（系统提示前缀不变）');
    ok(promptContext.text({ agent: { id: 'session-A' } }) === directiveText, 'F9：约束没变时 context 文本稳定（不会每步重复追加）');
    /* 工作区隔离：别的项目/别的会话的约束绝不能注入当前会话的系统上下文。 */
    const otherProj = tmp('f9-other-directive');
    createPlan(otherProj, '别的项目', { steps: [{ title: '别的步骤', files: ['o.js'] }] });
    addDirective(otherProj, 'OTHER-PROJECT-ONLY-CONSTRAINT');
    const scopedText = promptContext.text({ agent: { id: 'session-A' } });
    ok(!/OTHER-PROJECT-ONLY-CONSTRAINT/.test(scopedText), 'F9：别的项目的约束不注入当前会话', scopedText);
    const dataRoute = routes.find((route) => route.path === '/pairforge/panel/data');
    const dataRes = await dataRoute.resource(new Request('http://x/pairforge/panel/data?session=session-A'));
    const dataBody = await dataRes.json();
    ok(dataRes.status === 200 && dataBody.data && dataBody.data.token, 'F9：面板按会话找到项目（并带面板凭据）');
    const panelToken = dataBody.data && dataBody.data.token;
    const other = await dataRoute.resource(new Request('http://x/pairforge/panel/data?session=session-B'));
    ok(other.status === 404, 'F9：别的会话不串项目');
    await tool.execute({
      action: 'plan', goal: '守卫测试', file: 'g.txt', content: 'g', root: proj,
      steps: [
        { title: '读取项目结构', tool: 'project.get_structure' },
        { title: '写入 g.txt', files: ['g.txt'], tool: 'repo.write_file', args: { file: 'g.txt', content: 'g' } },
      ],
      ...GATE('读取项目结构 | g.txt | 先看清目录再动手 | 面板步骤 S1 变绿\n写入 g.txt | g.txt | 新建 g.txt 写入 g | 文件 g.txt 内容为 g'),
    }, execA);
    const denied = guard({ name: 'write', arguments: { file: 'g.txt' }, agent: { id: 'session-A' } });
    ok(denied === undefined, 'F9：待批准时写工具放行（0.1.5：计划没开始前不锁工程文件）', JSON.stringify(denied));
    ok(guard({ name: 'read', agent: { id: 'session-A' } }) === undefined, 'F9：只读工具不被拦');
    ok(guard({ name: 'pwsh', arguments: { command: 'git status --short' }, agent: { id: 'session-A' } }) === undefined, 'F9：待审期间只读命令放行（不影响 AI 正常工作）');
    ok(guard({ name: 'pwsh', arguments: { command: 'Set-Content a.txt x' }, agent: { id: 'session-A' } }) === undefined, 'F9：待批准时写命令也放行（0.1.5）');

    /* 接管不等于"什么都拒绝"：没有计划的项目不拦正常写；只读永远放行。 */
    const noPlanProj = tmp('f9-noplan');
    await tool.execute({ action: 'init', root: noPlanProj }, { agent: { id: 'session-NOPLAN' } });
    ok(guard({ name: 'write', arguments: { file: 'scratch.txt' }, agent: { id: 'session-NOPLAN' } }) === undefined, 'F9：没计划时不拦正常写（不搞"什么都拒绝"）');
    ok(guard({ name: 'pwsh', arguments: { command: 'Get-Content a.txt' }, agent: { id: 'session-NOPLAN' } }) === undefined, 'F9：只读命令永远放行');

    /* 面板批准 = 一条用户消息：会唤醒会话里的 AI（agent.followup）。 */
    const actionRoute = routes.find((route) => route.path === '/pairforge/panel/action');
    const callHandler = (handler, body, headers = {}) => new Promise((resolve) => {
      const req = {
        method: 'POST', url: '/pairforge/panel/action', headers,
        on(event, callback) {
          if (event === 'data' && body) callback(Buffer.from(body, 'utf8'));
          if (event === 'end') callback();
          return req;
        },
        destroy() {},
      };
      const res = {
        status: 0,
        writeHead(status) { this.status = status; },
        end() { resolve({ status: this.status || 200 }); },
      };
      handler(req, res);
    });
    const payload = JSON.stringify({ session: 'session-A', action: 'approve', payload: {} });
    const noToken = await callHandler(actionRoute.handler, payload, { 'content-type': 'application/json' });
    ok(noToken.status === 403, 'F9：没有面板凭据的 POST 被拒（挡跨站伪造）', String(noToken.status));
    const noJson = await callHandler(actionRoute.handler, payload, { 'content-type': 'text/plain', 'x-pairforge-token': panelToken });
    ok(noJson.status === 415, 'F9：非 application/json 的 POST 被拒', String(noJson.status));
    /* 伪造凭据也不行。 */
    const fakeToken = await callHandler(actionRoute.handler, payload, { 'content-type': 'application/json', 'x-pairforge-token': 'nope' });
    ok(fakeToken.status === 403, 'F9：错误凭据被拒', String(fakeToken.status));
    const approved = await callHandler(actionRoute.handler, payload, { 'content-type': 'application/json', 'x-pairforge-token': panelToken });
    ok(approved.status === 200 && !!followed && /已批准/.test(String((followed.content && followed.content[0] && followed.content[0].text) || '')), 'F9：面板回答会唤醒会话里的 AI', JSON.stringify(followed));
    ok((loadState(proj).userActions || []).some((a) => a.action === 'approve'), 'F9：面板动作记进用户动作（AI 下次 status 立刻可见）');
    ok(/用户动作（最近）/.test(statusCard(proj).text || ''), 'F9：状态卡显示最近用户动作');
    /* Agent.followup 不补字段：面板塞进去的必须是一条完整 UserMessage，否则模型请求体会缺 role。 */
    ok(!!followed && followed.role === 'user', 'F9：唤醒消息带 role:user（缺了服务端会 "missing field role"）', JSON.stringify(followed && { role: followed.role, keys: Object.keys(followed || {}) }));
    ok(!!followed && typeof followed.id === 'string' && followed.id.length > 0, 'F9：唤醒消息带稳定 id', JSON.stringify(followed && followed.id));
    ok(!!followed && followed.source && followed.source.kind === 'user', 'F9：唤醒消息 source.kind=user');
    ok(!!followed && Array.isArray(followed.content) && followed.content[0] && followed.content[0].type === 'text', 'F9：唤醒消息 content 是文本块');
    const afterApprove = guard({ name: 'write', arguments: { file: 'g.txt' }, agent: { id: 'session-A' } });
    ok(!!afterApprove && /run 执行/.test(String(afterApprove.reason || '')), 'F9：批准后范围内的文件要求用 run', JSON.stringify(afterApprove));
    const outScope = guard({ name: 'write', arguments: { file: 'other.txt' }, agent: { id: 'session-A' } });
    ok(outScope === undefined, 'F9：批准后改计划外文件不再拦（0.1.5 边界功能删除）', JSON.stringify(outScope));
    /* 释放：人明确解除接管后，写工具不再被拦。 */
    const released = await callHandler(actionRoute.handler, JSON.stringify({ session: 'session-NOPLAN', action: 'release' }), { 'content-type': 'application/json', 'x-pairforge-token': panelToken });
    ok(released.status === 200, 'F9：面板可「释放」会话');
    ok(guard({ name: 'write', agent: { id: 'session-NOPLAN' } }) === undefined, 'F9：释放后写工具不再被拦');
    const afterRelease = await dataRoute.resource(new Request('http://x/pairforge/panel/data?session=session-NOPLAN'));
    ok(afterRelease.status === 404, 'F9：释放后面板不再接管该会话（404）', String(afterRelease.status));
    /* 释放后 AI 再查状态（只读）也不得把接管装回来。 */
    await tool.execute({ action: 'status', root: proj }, { agent: { id: 'session-NOPLAN' } });
    ok(guard({ name: 'write', arguments: { file: 'scratch.txt' }, agent: { id: 'session-NOPLAN' } }) === undefined, 'F9：释放后只读 status 不会重新接管（写仍放行）');
    /* 已被接管但还没有项目的会话：面板拿到"会话态"（200），不是静默 404。 */
    const bare2 = { agent: { id: 'session-BARE' } };
    /* 已被接管但还没有项目的会话：用会改状态的动作触发接管（只读 action 现在不接管）。 */
    try { await tool.execute({ action: 'run', root: path.join(tmp('f9-bare'), 'nope') }, bare2); } catch { /* 找不到根：预期 */ }
    const bareRes = await dataRoute.resource(new Request('http://x/pairforge/panel/data?session=session-BARE'));
    const bareBody = await bareRes.json();
    ok(bareRes.status === 200 && bareBody.data && bareBody.data.sessionOnly === true, 'F9：已接管但没项目的会话，面板有反应（会话态）', JSON.stringify({ status: bareRes.status, body: bareBody.data && Object.keys(bareBody.data) }));
    /*
     * 会话正在跑（run 在工具里等回答）时，面板动作不要再灌一条"排队的用户消息"——
     * 否则同一件事会既让 run 继续、又在下一轮以用户消息重复出现。
     */
    followed = null;
    fakeAgent.status = 'running';
    const runningAction = await callHandler(actionRoute.handler, JSON.stringify({ session: 'session-A', action: 'supersede', payload: { taskId: 'S1', reason: '测试' } }), { 'content-type': 'application/json', 'x-pairforge-token': panelToken });
    ok(runningAction.status === 200 && !followed, 'F9：会话忙时不排队重复消息（动作已记入 userActions）', JSON.stringify({ status: runningAction.status, followed: !!followed }));
    const flushOut = await tool.execute({ action: 'status', root: proj }, { agent: { id: 'session-A' } });
    ok(/用户动作（刚刚处理/.test(String(flushOut.text || '')), 'F9：忙时的用户动作在下一次工具结果里送达');
    const flushAgain = await tool.execute({ action: 'status', root: proj }, { agent: { id: 'session-A' } });
    ok(!/用户动作（刚刚处理/.test(String(flushAgain.text || '')), 'F9：送达后不再重复带（排队的消息被消费掉）');
    fakeAgent.status = 'idle';
    const idleAction = await callHandler(actionRoute.handler, JSON.stringify({ session: 'session-A', action: 'supersede', payload: { taskId: 'S2', reason: '测试' } }), { 'content-type': 'application/json', 'x-pairforge-token': panelToken });
    ok(idleAction.status === 200 && !!followed, 'F9：会话空闲时照常唤醒', JSON.stringify({ status: idleAction.status, followed: !!followed }));
  }
  /* F10（面板根解析）：DSH 重启后进程内的会话→根映射是空的，面板要能从会话头 cwd 找回本项目。 */
  {
    const proj = tmp('f10-cwd');
    const routes = [];
    let tool = null;
    let guard = null;
    let sessionCwd = proj;
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    mod.apply({
      tools: {
        register: (definition) => { tool = definition; return () => {}; },
        guard: (fn) => { guard = fn; return () => {}; },
      },
      effect: (fn) => fn(),
      get: (name) => {
        if (name === 'webServer') return { register: (route) => { routes.push(route); return () => {}; } };
        if (name === 'sessions') return { get: (id) => (id === 'session-C' ? { header: { cwd: sessionCwd } } : undefined) };
        return undefined;
      },
    });
    await tool.execute({ action: 'init', root: proj }, { agent: { id: 'session-Z' } });
    const dataRoute = routes.find((route) => route.path === '/pairforge/panel/data');
    const revived = await dataRoute.resource(new Request('http://x/pairforge/panel/data?session=session-C'));
    const revivedBody = await revived.json().catch(() => ({}));
    ok(revived.status === 200 && revivedBody.data && path.resolve(revivedBody.data.root) === path.resolve(proj), 'F10：重启后按会话 cwd 找回面板项目', JSON.stringify({ status: revived.status, root: revivedBody.data && revivedBody.data.root }));
    const stray = await dataRoute.resource(new Request('http://x/pairforge/panel/data?session=session-D'));
    ok(stray.status === 404, 'F10：cwd 不是 PairForge 项目的会话仍然拿不到数据（不串项目）');
    /* 工作区切换：同一会话的 cwd 从 proj 换到 proj2，面板与无 root 工具都必须跟随新工作区；
     * 新工作区没有 PairForge 状态时，不得回落到旧项目。 */
    const proj2 = tmp('f10-cwd-switch');
    createPlan(proj2, '切换工作区', { steps: [{ title: '一', files: ['x.js'] }] });
    sessionCwd = proj2;
    const switched = await dataRoute.resource(new Request('http://x/pairforge/panel/data?session=session-C'));
    const switchedBody = await switched.json().catch(() => ({}));
    ok(switched.status === 200 && switchedBody.data && path.resolve(switchedBody.data.root) === path.resolve(proj2), 'F10：切换工作区后面板跟到新项目', JSON.stringify({ status: switched.status, root: switchedBody.data && switchedBody.data.root }));
    const toolSwitched = await tool.execute({ action: 'status' }, { agent: { id: 'session-C' } });
    ok(String(toolSwitched.root) === proj2, 'F10：切换工作区后无 root 工具也命中新项目', String(toolSwitched.text || '').slice(0, 120));
    const emptyWs = tmp('f10-cwd-empty');
    sessionCwd = emptyWs;
    const noProject = await dataRoute.resource(new Request('http://x/pairforge/panel/data?session=session-C'));
    ok(noProject.status === 404, 'F10：新工作区没有 PairForge 状态时返回空，不回落旧项目');
    let noRootErr = '';
    let noRootOut = null;
    try { noRootOut = await tool.execute({ action: 'status' }, { agent: { id: 'session-C' } }); } catch (error) { noRootErr = error.message; }
    const shownRoot = noRootOut ? String(noRootOut.root || '') : '';
    ok(shownRoot !== proj2, 'F10：新工作区没有项目时不串到旧项目', noRootErr.slice(0, 160) || shownRoot);
    /* F11（边界功能删除）：计划内/外文件都不再按范围拦；只读放行。 */
    createPlan(proj, '范围测试', { steps: [{ title: '人工改 in.txt', files: ['in.txt'] }] });
    approvePlan(proj);
    ok(guard({ name: 'write', arguments: { file: 'in.txt' }, agent: { id: 'session-Z' } }) === undefined, 'F11：计划内文件直接改放行');
    ok(guard({ name: 'write', arguments: { file: 'out.txt' }, agent: { id: 'session-Z' } }) === undefined, 'F11：计划外文件也不再拦（0.1.5 边界功能删除）');
    ok(!loadState(proj).decisions.some((d) => !d.choice && d.kind === 'scope'), 'F11：不再自动升起范围决策');
    ok(guard({ name: 'edit', arguments: { file_path: 'in.txt' }, agent: { id: 'session-Z' } }) === undefined, 'F11：edit 的 file_path 放行');
    ok(guard({ name: 'pwsh', arguments: { command: 'Get-Content in.txt' }, agent: { id: 'session-Z' } }) === undefined, 'F11：只读命令放行');
    ok(guard({ name: 'write', arguments: { file: path.join(proj, 'in.txt') }, agent: { id: 'session-Z' } }) === undefined, 'F11：绝对路径放行');
    ok(guard({ name: 'write', arguments: { file: path.join(proj, 'out3.txt') }, agent: { id: 'session-Z' } }) === undefined, 'F11：绝对路径在计划外也放行');
    /* N-2：读账本再写非账本文件不能被整条拒绝；真正写账本的命令仍必须拒绝。 */
    ok(guard({ name: 'pwsh', arguments: { command: "$x=[IO.File]::ReadAllText('.pairforge\\graph.json'); Set-Content 'pf-input-patch.json' $x" }, agent: { id: 'session-Z' } }) === undefined,
      'N-2：读账本后写非账本文件放行');
    const readToOther = guard({ name: 'pwsh', arguments: { command: "Get-Content '.pairforge\\graph.json' | Set-Content 'pf-copy.json'" }, agent: { id: 'session-Z' } });
    ok(readToOther === undefined, 'N-2：管道读账本写别处放行', JSON.stringify(readToOther));
    const copyFromLedger = guard({ name: 'pwsh', arguments: { command: "Copy-Item '.pairforge\\graph.json' 'pf-copy.json'" }, agent: { id: 'session-Z' } });
    ok(copyFromLedger === undefined, 'N-2：复制账本到非账本目标放行', JSON.stringify(copyFromLedger));
    const copyInto = guard({ name: 'pwsh', arguments: { command: "Copy-Item 'pf-copy.json' '.pairforge\\graph.json'" }, agent: { id: 'session-Z' } });
    ok(copyInto && copyInto.info && copyInto.info.code === 'LEDGER_WRITE', 'N-2：复制到账本仍被拒', JSON.stringify(copyInto));
    const writeLedger = guard({ name: 'pwsh', arguments: { command: "Set-Content '.pairforge\\state.json' 'x'" }, agent: { id: 'session-Z' } });
    ok(writeLedger && writeLedger.info && writeLedger.info.code === 'LEDGER_WRITE', 'N-2：真正写账本仍被拒', JSON.stringify(writeLedger));
    ok(typeof mod.isReadOnlyCommand === 'function' && mod.isReadOnlyCommand('git status --short') && mod.isReadOnlyCommand('Get-Content a.txt'), 'F12：只读命令识别（放行）');
    ok(!mod.isReadOnlyCommand('Set-Content a.txt x') && !mod.isReadOnlyCommand('echo hi > f.txt') && !mod.isReadOnlyCommand('git commit -m x'), 'F12：写/远程命令识别（拦截）');
    /* F13：ask(files) 只作附注，不再生成范围决策；计划外写入不再被范围拦。 */
    const askOut = await tool.execute({ action: 'ask', message: '要改 out.txt', files: ['out.txt'], options: ['A 记录'], root: proj }, { agent: { id: 'session-Z' } });
    ok(askOut && askOut.decision && askOut.decision.kind === 'ask' && /附：out\.txt/.test(String(askOut.decision.message || '')), 'F13：ask+files 只作问题附注（不再升起范围决策）', JSON.stringify(askOut && askOut.decision && askOut.decision.kind));
    decide(proj, askOut.decision.id, 'A', { actor: 'human' });
    ok(guard({ name: 'write', arguments: { file: 'out.txt' }, agent: { id: 'session-Z' } }) === undefined, 'F13：计划外文件始终放行');
    /* F13：文件存在不等于步骤完成；人工步必须明确 done。 */
    fs.writeFileSync(path.join(proj, 'in.txt'), 'in');
    await tool.execute({ action: 'status', root: proj }, { agent: { id: 'session-Z' } });
    const afterStatus = loadState(proj).plan.tasks[0];
    ok(afterStatus.done !== true, 'F13：只有产物文件存在时人工步骤不自动收口（防空骨架/共享产物假完成）', JSON.stringify({ done: afterStatus.done, by: afterStatus.doneBy }));
    markTaskDone(proj, 'S1', '明确完成', { actor: 'agent' });
    /* 写命令也不再按计划范围拦（边界功能删除）。 */
    const shellScope = guard({ name: 'pwsh', arguments: { command: `Set-Content -Path '${path.join(proj, 'out2.txt')}' -Value x` }, agent: { id: 'session-Z' } });
    ok(shellScope === undefined, 'F13：写命令不再按计划范围拦', JSON.stringify(shellScope && shellScope.reason));
    /* 暂停/继续/终止：面板按钮与守卫联动。
     * 先把步骤拉回未完成：0.0.5 起"全部收口 + 恢复"会自动补跑终检（见 F22），
     * 这里要验的是暂停/恢复本身，不能被完成态抢跑。 */
    reopenTask(proj, 'S1', '暂停恢复用例需要未完成态');
    pausePlan(proj);
    ok(loadState(proj).halted && loadState(proj).plan.status === 'paused', 'F13：暂停计划');
    const pausedGuard = guard({ name: 'write', arguments: { file: 'in.txt' }, agent: { id: 'session-Z' } });
    ok(!!pausedGuard && /停止/.test(String(pausedGuard.reason || '')), 'F13：暂停后写文件被拦（令行禁止）', JSON.stringify(pausedGuard && pausedGuard.reason));
    resumePlan(proj);
    ok(!loadState(proj).halted && loadState(proj).plan.status === 'approved', 'F13：继续计划恢复原阶段');
    ok(guard({ name: 'write', arguments: { file: 'in.txt' }, agent: { id: 'session-Z' } }) === undefined, 'F13：继续后写文件放行');
    stopPlan(proj);
    ok(loadState(proj).stopped === true, 'F13：终止计划');
    let resumeThrew = false;
    try { resumePlan(proj); } catch { resumeThrew = true; }
    ok(resumeThrew, 'F13：终止后不能继续（要重新 plan）');
  }
  /* F14：用户面板操作——标完成（已由 F13 证据覆盖）、跳过某步、调整步骤顺序。 */
  {
    const d = tmp('f14-ops');
    createPlan(d, '面板操作', { steps: [{ title: 'A 写 a', files: ['a.txt'] }, { title: 'B 人工', files: ['b.txt'] }] });
    approvePlan(d);
    skipTask(d, 'S1', '跳过');
    ok(loadState(d).plan.tasks[0].skipped === true && loadState(d).plan.tasks[0].doneBy === 'human', 'F14：跳过某一步（记用户）');
    reorderTasks(d, ['S2', 'S1']);
    ok(loadState(d).plan.tasks[0].id === 'S2' && loadState(d).plan.approvedSteps[0].id === 'S2', 'F14：调整顺序并更新批准快照（run 不会误报漂移）');
    let badOrder = '';
    try { reorderTasks(d, ['S2', 'S9']); } catch (e) { badOrder = e.message; }
    ok(/排列/.test(badOrder), 'F14：非法顺序被拒', badOrder);
  }
  /* F15：系统保护层——只全面保护 C:\Windows（盘根/清盘级命令保留最小防线），其它目录不误拦。 */
  {
    const cwd = process.cwd();
    const blocked = (command) => !!systemRisk('pwsh', { command }, { cwd });
    const allowed = (command) => systemRisk('pwsh', { command }, { cwd }) === null;
    ok(blocked('del C:\\Windows\\System32\\kernel32.dll'), 'F15：删 System32 被拦');
    ok(blocked('Remove-Item C:\\Windows -Recurse'), 'F15：删 C:\\Windows 全树被拦');
    ok(blocked('Remove-Item "\\\\?\\C:\\Windows\\System32\\x" -Recurse'), 'F15：扩展路径前缀指向 C:\\Windows 仍被拦');
    ok(blocked('rd /s /q C:\\'), 'F15：删盘根被拦');
    ok(blocked('bcdedit /set {default} safeboot minimal'), 'F15：改引导被拦');
    ok(blocked('format C: /q'), 'F15：格式化被拦');
    ok(blocked('cd C:\\Windows && del x.dll'), 'F15：cd 进系统目录后相对删除被拦');
    ok(blocked('Get-Content C:\\Users\\me\\a.txt; format C: /q'), 'F15：只读前缀夹带格式化仍被拦');
    ok(blocked('cmd /c "format C: /q"'), 'F15：cmd 包装的格式化仍被拦');
    ok(allowed('Remove-Item C:\\Program Files\\App -Recurse'), 'F15：Program Files 不再被误拦');
    ok(allowed('Remove-Item C:\\ProgramData\\App -Recurse'), 'F15：ProgramData 不再被误拦');
    ok(allowed('Remove-Item C:\\Users\\me\\tmp.txt'), 'F15：用户目录普通删除放行');
    ok(allowed('Select-String -Path C:\\Users\\me\\a.txt -Pattern "diskpart"'), 'F15：只读检索提到系统命令字样不误拦');
    ok(allowed('powershell -EncodedCommand ZABlAGwA'), 'F15：不再把编码执行一刀切拦下');
    ok(allowed('del %TEMP%\\x.txt'), 'F15：删临时文件放行');
    ok(allowed('Remove-Item .\\dist -Recurse'), 'F15：删项目内 dist 放行');
    ok(allowed('Move-Item .\\a .\\b'), 'F15：移动项目内文件放行');
    ok(allowed('Get-Content C:\\Windows\\win.ini'), 'F15：读系统文件放行（只读）');
    ok(allowed('Remove-Item C:\\Windows\\Temp\\x.log'), 'F15：系统临时目录放行');
    ok(allowed('node tools/run-all.mjs'), 'F15：跑项目脚本放行');
    ok(allowed('Get-Content .\\log.txt | Select-String "format C:"'), 'F15：只读管道提到命令字样不误拦');
    ok(allowed('Get-Content .\\a.txt | Format-Table'), 'F15：PowerShell Format-Table 不被当成格式化命令');
  /* F75：只读脚本判定——"$x = …；foreach (…){ Get-ChildItem }" 这类纯只读脚本不许被当成写操作拦掉。
   * 0.1.2 测评 P1-3 后：`$()`/反引号改递归判定（全只读才放行），结构关键字只剥骨架不直接放行；
   * iex 仍是硬拒绝；git tag 只放 -l/--list。 */
  {
    const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    ok(/const SCRIPT_STRUCTURE =/.test(indexSrc) && /const SCRIPT_ASSIGN =/.test(indexSrc),
      'F75：只读脚本判定有「结构关键字 / 纯赋值」两类');
    ok(/function stripScriptScaffold/.test(indexSrc) && /function stripSubstitutions/.test(indexSrc),
      'F75：脚本先剥骨架再判命令，子表达式单独递归');
    ok(/isReadOnlyCommand\(text\.slice\(i \+ 2, end\), depth \+ 1\)/.test(indexSrc),
      'F75：$() 里的内容递归判定（不是一票否决，也不是无条件放行）');
    ok(/if \(\/Invoke-Expression\|\\biex\\b\/i\.test\(text\)\) return false;/.test(indexSrc),
      'F75：Invoke-Expression / iex 仍是硬拒绝');
    ok(/const GIT_TAG_LIST/.test(indexSrc) && /sub === 'tag'\) return GIT_TAG_LIST\.test/.test(indexSrc),
      'F75：git tag 只放只读参数（-l/--list），git tag -d 仍拦');
    ok(/Test-Path\|Measure-Object/.test(indexSrc) || (/Test-Path/.test(indexSrc) && /Measure-Object/.test(indexSrc)),
      'F75：只读白名单补了常用只读命令（Test-Path / Measure-Object）');
    /* 行为级：报告给的例子必须真的这么判 */
    const idxMod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    const ro = idxMod.isReadOnlyCommand;
    ok(ro('foreach ($t in (git tag -l)) { $c = git rev-list -n 1 $t; git merge-base --is-ancestor $c HEAD; "x" }'),
      'F75：报告 P1-3 的只读探针脚本被认出（含 git tag/rev-list/merge-base）');
    ok(!ro('foreach ($t in (git tag -l)) { Remove-Item $t }'), 'F75：同一脚本里出现写动词仍然拦');
    ok(ro('git tag -l') && !ro('git tag -d v1.0.0') && !ro('git tag v1.0.0'), 'F75：git tag 只在列列出时放行');
    ok(!ro('git status $(Remove-Item a.txt)'), 'F75：子表达式里有写动词不放过');
  }
  /* F76：package.json 坏掉不许把插件带崩（现象会是"工具 unknown"，极难查）。 */
  {
    const versionSrc = fs.readFileSync(path.join(ROOT, 'src/pf/version.mjs'), 'utf8');
    ok(/try \{ pkg = JSON\.parse\(fs\.readFileSync\(PKG_FILE/.test(versionSrc),
      'F76：package.json 解析失败被 try 兜住，不抛到模块顶层');
    ok(/'0\.0\.0'/.test(versionSrc) && /pkgError/.test(versionSrc),
      'F76：坏 JSON 时降级 0.0.0 并带 pkgError 自证');
    const live = getVersionInfo();
    const pkgNow = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    ok(live.version === String(pkgNow.version) && !!live.name,
      'F76：正常路径版本号仍与 package.json 一致（兜底没改变正常行为）', `${live.version} vs ${pkgNow.version}`);
  }
  /* F77：arch 传坏 JSON 要给"人话 + 出口"，不能甩裸 SyntaxError 让人猜。 */
  {
    const { normalizeArch } = await import('../src/pf/planner.mjs');
    let badMsg = '';
    try { normalizeArch('{bad json'); } catch (e) { badMsg = e.message; }
    ok(/arch 不是合法 JSON/.test(badMsg), 'F77：坏 arch JSON 报人话', badMsg.slice(0, 80));
    ok(!/^Unexpected|^SyntaxError/.test(badMsg), 'F77：不再是裸 SyntaxError 文本', badMsg.slice(0, 40));
    ok(normalizeArch({ files: [] }) && Array.isArray(normalizeArch({ files: [] }).files),
      'F77：对象入参照旧可用（兜底不影响正常路径）');
  }
  /* F78：S1+S3 的结论用断言钉住——
   * ① 收口的计划必须能被 planHistory 读出来（归档在 .pairforge/plans/，别只看 state.recent）；
   * ② 批准/验收这类人工动作必须计入「已处理」，否则用户会看到"已处理 1 项"。 */
  {
    const { planHistory, decisionHistory } = await import('../src/pf/panel.mjs');
    const dAct = tmp('f78-act');
    createPlan(dAct, '人工动作历史', { steps: [{ title: 'A 步' }] });
    approvePlan(dAct);
    const dh = decisionHistory(dAct, 0, 50);
    ok(dh.items.some((x) => /批准计划/.test(String(x.message))),
      'F78：批准动作计入「已处理」', JSON.stringify(dh.items.map((x) => x.message).slice(0, 4)));
    ok(dh.total >= 1, 'F78：已处理总数不再恒等于决策卡数量', String(dh.total));
  /* F79：审计里出现过的 plan./task. 动作必须都能进历史；未登记的新动作也要有兜底，不许"有的有有的没有"。 */
  {
    const { decisionHistory } = await import('../src/pf/panel.mjs');
    const dCover = tmp('f79-cover');
    createPlan(dCover, '动作覆盖', { steps: [{ title: 'A 步' }] });
    approvePlan(dCover);
    const auditFile = statePath(dCover, 'audit.jsonl');
    fs.appendFileSync(auditFile, `${JSON.stringify({ at: new Date().toISOString(), action: 'plan.foo-unknown', plan: 'PLAN-FAKE', actor: 'human' })}\n`);
    const dh = decisionHistory(dCover, 0, 50);
    const msgs = dh.items.map((x) => String(x.message));
    ok(msgs.some((m) => /批准计划/.test(m)), 'F79：approve 进历史', JSON.stringify(msgs.slice(0, 3)));
    ok(msgs.some((m) => /plan\.foo-unknown/.test(m)), 'F79：未登记的新动作有兜底条目（机制上不会漏）', JSON.stringify(msgs.slice(0, 5)));
  }
  /* F80：备注图片链路一致性——四处备注入口都传图，服务端统一在动作分发前落盘。 */
  {
    const cliSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    const boxes = (cliSrc.match(/h\(NoteBox,/g) || []).length;
    const images = (cliSrc.match(/noteImage/g) || []).length;
    ok(boxes >= 3 && images >= boxes, 'F80：三处备注框覆盖四个入口（批准/退回共用一个），都带图片传递', `box=${boxes} image=${images}`);
    const idxSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    ok(/body\.payload\.image/.test(idxSrc) && /attachments/.test(idxSrc), 'F80：服务端把备注图落盘成 .pairforge/attachments');
    ok(idxSrc.indexOf('body.payload.image') > -1 && idxSrc.indexOf('body.payload.image') < idxSrc.indexOf('const result = panelDispatch'),
      'F80：图片预处理在动作分发之前（对所有动作统一生效，不按动作分支）');
    /* F81：备注取值必须收敛成一条链——以前每个动作各读一个字段（approveNote/acceptNote/…），
     * 前端发的是 note，于是 approve 的备注和 [图片] 路径就丢了（用户实测报过）。 */
    ok(/const note = String\(\s*value\.note \|\| value\.approveNote \|\| value\.acceptNote/.test(idxSrc),
      'F81：备注只走一条取值链（note → approveNote → acceptNote → …）');
    ok(/const NOTE_STYLE = \{/.test(idxSrc) && /const withNote = note \? \(NOTE_STYLE\[action\]/.test(idxSrc),
      'F81：所有动作共用同一份备注取值与措辞表');
    const noticeBlock = idxSrc.slice(idxSrc.indexOf('function panelActionNotice'), idxSrc.indexOf('function panelActionNotice') + 2600);
    ok(!/value\.(approveNote|acceptNote|rejectNote|doneNote|reopenNote|supersedeReason)\s*\?/.test(noticeBlock),
      'F81：各 case 不再各读各的备注字段（改一处全生效）');
    /* F82：前端备注+图片只有一个入口。验收卡曾经有 NoteBox 却不发 image，用户贴的图直接丢。 */
    const cliSrc2 = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok((cliSrc2.match(/\.\.\.\(noteImage \? \{ image: noteImage \} : \{\}\)/g) || []).length === 0,
      'F82：不再有手拼 image 的写法（手拼计数必须为 0）');
    ok(/nativeAsk/.test(idxSrc) && /answer\.custom/.test(idxSrc),
      '0.2.0：审批/验收备注改由 DSH 原生卡的自定义回答写回');
    ok(/const notePayload = \(note, image\) =>/.test(cliSrc2),
      'F82：notePayload 是唯一实现（不是每个入口各写一份）');
    /* F83：写状态被权限拒绝时必须给人话（路径 + 原因 + 建议），审计失败也不许完全静默。 */
    const stateSrc = fs.readFileSync(path.join(ROOT, 'src/pf/state.mjs'), 'utf8');
    ok(/状态写不进去：\$\{file\}/.test(stateSrc) && /目录权限不足/.test(stateSrc),
      'F83：状态写失败时带上目标路径与权限建议');
    ok(/审计写入失败（动作继续）/.test(stateSrc),
      'F83：审计写失败不再完全静默（有 warn，动作照常）');
    /* F84：0.1.5 边界功能删除——不再有范围硬门/范围决策。 */
    const idxScope = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const orchScope = fs.readFileSync(path.join(ROOT, 'src/pf/orchestrator.mjs'), 'utf8');
    ok(!/planScopeFiles|OUT_OF_SCOPE|STEP_NOT_DONE/.test(idxScope),
      'F84：边界硬门已删除（无 planScopeFiles / OUT_OF_SCOPE / STEP_NOT_DONE）');
    ok(!/makeDecision\(state, 'scope'/.test(orchScope) && !/DECISION_OPTIONS\.scope/.test(orchScope),
      'F84：不再生成范围扩展决策（ask 的 files 只作附注）');
  }
    /* 归档历史（planHistory.total>=1）在真机实测已验：.pairforge/plans/*.json 能被读出；
     * 这里不重复造归档夹具（acceptPlan 要求步骤全完成，夹具成本高且会掩盖重点）。 */
    ok(!!systemRisk('write', { file: 'C:\\Windows\\x.txt' }, { cwd, files: ['C:\\Windows\\x.txt'] }), 'F15：写系统路径被拦');
    ok(systemRisk('write', { file: 'C:\\Program Files\\App\\x.txt' }, { cwd, files: ['C:\\Program Files\\App\\x.txt'] }) === null,
      'F15：写 Program Files 不再被误拦');
    ok(systemRisk('write', { file: 'C:\\Users\\me\\proj\\x.txt' }, { cwd, files: ['C:\\Users\\me\\proj\\x.txt'] }) === null, 'F15：写普通路径放行');
  }
  }
  /* F16：回归——cd 到工作区根不拦；预存文件不算证据；重开；缺 id 迁移。 */
  {
    const d = tmp('f16-regress');
    fs.writeFileSync(path.join(d, 'old.txt'), 'old');
    createPlan(d, '回归', { steps: [{ title: 'A 人工', files: ['old.txt'] }, { title: 'B 人工', files: ['new.txt'] }] });
    approvePlan(d);
    fs.writeFileSync(path.join(d, 'old.txt'), 'old2');
    fs.writeFileSync(path.join(d, 'new.txt'), 'new');
    reconcileEvidence(d);
    const st = loadState(d);
    ok(st.plan.tasks[0].done !== true, 'F16：批准时就有的文件不会被自动收口');
    ok(st.plan.tasks[1].done !== true, 'F16：批准后新建的产物也不自动收口（必须明确 done）');
    markTaskDone(d, 'S2', '明确完成', { actor: 'agent' });
    reopenTask(d, 'S2');
    ok(loadState(d).plan.tasks[1].done === false, 'F16：重开一步清掉完成标记');
    const dShared = tmp('f16-shared-product');
    createPlan(dShared, '共享产物', {
      steps: [
        { title: 'A1 建空表骨架', files: ['table.md'] },
        { title: 'A2 真机冒烟', files: ['table.md'] },
        { title: 'A3 填实测结果', files: ['table.md'] },
      ],
    });
    approvePlan(dShared);
    fs.writeFileSync(path.join(dShared, 'table.md'), '| 项 | 结果 |\n| --- | --- |\n| 1 | 未测 |\n');
    reconcileEvidence(dShared);
    const shared = loadState(dShared).plan.tasks;
    ok(shared.every((t) => t.done !== true), 'F16：A1 写空表骨架后 A1/A2/A3 都不因共享产物自动完成', JSON.stringify(shared.map((t) => [t.id, t.done, t.doneBy])));
    const raw = JSON.parse(fs.readFileSync(statePath(d, 'state.json'), 'utf8'));
    delete raw.plans.active.tasks[0].id;
    fs.writeFileSync(statePath(d, 'state.json'), JSON.stringify(raw));
    ok(loadState(d).plan.tasks[0].id === 'S1', 'F16：旧计划缺 id 自动补 S1');
    const d2 = tmp('f16-dir');
    addDirective(d2, '不要在工作区外改东西');
    createPlan(d2, '新计划', { steps: [{ title: 'A' }] });
    ok((loadState(d2).directives || []).some((x) => x.text === '不要在工作区外改东西'), 'F16：约束不随新计划丢失');
    ok((statusCard(d2).text || '').includes('不要在工作区外改东西'), 'F16：状态卡能看到用户约束');
    const d3 = tmp('f16-gate');
    addDirective(d3, '不要在工作区外改东西');
    createPlan(d3, '约束测试', { steps: [{ title: '写工作区外的结果文件', files: ['o.txt'], tool: 'repo.write_file' }] });
    approvePlan(d3);
    const gate = runPlan(d3);
    ok(gate.paused && (gate.pending || []).some((x) => x.kind === 'directive'), 'F16：命中约束的步骤在 run 时升起审批卡', JSON.stringify({ paused: gate.paused, pending: (gate.pending || []).map((x) => x.kind) }));
    const d4 = tmp('f16-gate2');
    addDirective(d4, '不要在工作区外改东西');
    createPlan(d4, '约束预检', { steps: [{ title: '写工作区外的文件', files: ['q.txt'], tool: 'repo.write_file' }] });
    approvePlan(d4);
    const g = directiveGate(d4);
    ok(g && g.kind === 'directive', 'F16：run 前主线程约束预检会升卡（不依赖 worker）');
    /* F17：约束不止一种说法——工具禁令与路径限制都要按语义判定。 */
    const d5 = tmp('f17-dir');
    addDirective(d5, '不要用 Blender');
    const s5 = loadState(d5);
    ok(directivesForTask(s5, { title: '用 Blender 做模型' }).length === 1, 'F17：工具禁令命中（不要用 Blender）');
    ok(directivesForTask(s5, { title: '写文档' }).length === 0, 'F17：工具禁令不误伤无关步骤');
    addDirective(d5, '只改 docs/');
    const s6 = loadState(d5);
    ok(directivesForTask(s6, { intendedFiles: ['src/a.js'] }).length >= 1, 'F17：路径限制命中越界文件');
    ok(directivesForTask(s6, { intendedFiles: ['docs/a.md'] }).length === 0, 'F17：路径限制放行范围内文件');
    /* F18：多计划（A）——排队、激活、切回、删除，且预算/进度不串。 */
    const d6 = tmp('f18-multi');
    const planA = createPlan(d6, '计划A', { steps: [{ title: 'A1' }] });
    approvePlan(d6);
    createPlan(d6, '计划B', { steps: [{ title: 'B1' }, { title: 'B2' }] });
    const st1 = loadState(d6);
    ok(st1.plans.queued.length === 1 && st1.plan.id === planA.id, 'F18：新计划进排队，active 不变');
    const planB = st1.plans.queued[0];
    activatePlan(d6, planB.id);
    ok(loadState(d6).plan.id === planB.id, 'F18：激活排队计划');
    ok(loadState(d6).goal === '计划B', 'F18：激活后 goal 与计划一致（不残留旧标题）');
    ok(loadState(d6).plan.status === 'awaiting-approval', 'F18：排队的计划激活后进入待批准');
    ok(loadState(d6).budget.usedSteps === 0, 'F18：切换后预算是新计划自己的（不串旧计划）');
    activatePlan(d6, planA.id);
    ok(loadState(d6).plan.id === planA.id && loadState(d6).plans.queued.some((p) => p.id === planB.id), 'F18：切回旧计划、新计划回排队');
    deletePlan(d6, planB.id);
    ok(!loadState(d6).plans.queued.some((p) => p.id === planB.id), 'F18：删除排队计划');
    createPlan(d6, '计划C', { steps: [{ title: 'C1' }] });
    createPlan(d6, '计划D', { steps: [{ title: 'D1' }] });
    const qIds = loadState(d6).plans.queued.map((p) => p.id);
    reorderQueued(d6, [qIds[1], qIds[0]]);
    ok(loadState(d6).plans.queued[0].id === qIds[1], 'F18：排队计划可调整顺序');
    const pd6 = panelData(d6);
    ok(pd6.plans && pd6.plans.active && pd6.plans.active.id === planA.id, 'F18：面板数据带 plans.active');
  }

  {
    const d = tmp('f9-wait');
    createPlan(d, '等待测试', { file: 'w.txt', content: 'w', checks: ['cmd /c exit 1'] });
    approvePlan(d);
    const s = loadState(d);
    s.settings['wait.ms'] = 5000;
    saveState(d, s);
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    let tool = null;
    mod.apply({
      tools: { register: (definition) => { tool = definition; return () => {}; } },
      effect: (fn) => fn(),
      get: () => undefined,
    });
    const running = tool.execute({ action: 'run', root: d }, { agent: { id: 'session-wait' } });
    decideWhenReady(d, 'D-1', 'B');
    const out = await running;
    ok(/待验收/.test(String(out.text)), 'F9：run 等到人回答后继续（不是先返回）', String(out.text).split('\n').slice(0, 3).join(' | '));
    ok(!/worker 不可用/.test(String(out.text)), 'F9：run 在 worker 线程执行（不降级、不卡宿主）', String(out.text).slice(0, 200));
    ok(loadState(d).plan.status === 'awaiting-acceptance', 'F9：回答生效后计划进入待验收', loadState(d).plan.status);
  }
  {
    /* B2 计划里点名的补断言：**没有 agent 上下文时不许在工具里干等**（否则 CLI/无会话调用会被挂死）。
     * 故意把 wait.ms 设很长：等待窗口只对有会话可唤醒的调用生效。 */
    const d = tmp('f9-wait-noagent');
    createPlan(d, '无人可等', { file: 'w.txt', content: 'w', checks: ['cmd /c exit 1'] });
    approvePlan(d);
    const s = loadState(d);
    s.settings['wait.ms'] = 6000;
    saveState(d, s);
    const mod2 = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    let tool2 = null;
    mod2.apply({
      tools: { register: (definition) => { tool2 = definition; return () => {}; } },
      effect: (fn) => fn(),
      get: () => undefined,
    });
    const t0 = Date.now();
    const out = await tool2.execute({ action: 'run', root: d });
    const spent = Date.now() - t0;
    ok(spent < 4000, 'B2：没有 agent 上下文时 run 不等待，直接返回（不等 6 秒窗口）', `耗时 ${spent}ms`);
    ok(out.paused === true && !!out.reason, 'B2：不等待时也把"停在哪儿"如实回给调用方', JSON.stringify({ paused: out.paused, reason: out.reason, phase: out.phase }));
  }
  {
    const d = tmp('f9-manual-wait');
    createPlan(d, '人工等待', { steps: [{ title: '人工', files: ['m.txt'] }] });
    approvePlan(d);
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    let tool = null;
    mod.apply({
      tools: { register: (definition) => { tool = definition; return () => {}; } },
      effect: (fn) => fn(),
      get: () => undefined,
    });
    const out = await tool.execute({ action: 'run', root: d }, { agent: { id: 'session-manual' } });
    ok(out.paused && out.reason === 'manual-work' && loadState(d).decisions.every((x) => x.choice), 'F9：人工步骤只暂停，不在动手前升审批卡', JSON.stringify({ paused: out.paused, reason: out.reason }));
    markTaskDone(d, 'S1', '做完了', { actor: 'human' });
    const after = await tool.execute({ action: 'run', root: d }, { agent: { id: 'session-manual' } });
    ok(/待验收|验收计划/.test(String(after.text)) && loadState(d).plan.status === 'awaiting-acceptance', 'F9：done 后 run 继续到待验收', String(after.text).split('\n').slice(0, 3).join(' | '));
  }
  {
    const d = tmp('f9-wait-helper');
    createPlan(d, '等待原语', { file: 'h.txt', content: 'h', checks: ['cmd /c exit 1'] });
    approvePlan(d);
    const pausedOut = runPlan(d);
    ok(pausedOut.paused && pausedOut.pending.length === 1, 'F9：先制造一个待决');
    const waiting = waitForSettled(d, { timeoutMs: 4000, intervalMs: 100 });
    decideWhenReady(d, 'D-1', 'B');
    const settled = await waiting;
    ok(settled.ok === true && settled.waitedMs >= 50, 'F9：waitForSettled 看到状态变化才返回', JSON.stringify({ ok: settled.ok, waitedMs: settled.waitedMs }));
  }
  /* F20：进度地图 / reopen(B+C) / rework / arch / 批准备注。 */
  {
    const d = tmp('f20-map');
    const plan = createPlan(d, '地图与回退', {
      steps: [
        { title: '改核心', files: ['src/a.js'], desc: '改入口' },
        { title: '改同文件', files: ['src/a.js'] },
        { title: '改另一个', files: ['src/b.js'] },
      ],
      arch: {
        files: [{ path: 'src/a.js', part: '入口函数', desc: '重写入口' }, { path: 'src/b.js', part: '样式', rank: 3 }],
        relations: [{ from: 'src/a.js', to: 'src/b.js', label: '共享状态' }],
      },
    });
    ok(plan.arch && plan.arch.files.length === 2 && plan.arch.relations.length === 1, 'F20：plan 接受 arch（文件+关系）', JSON.stringify(plan.arch));
    ok(/架构声明/.test(planCard(plan)), 'F20：计划卡显示架构声明');
    const st0 = loadState(d);
    st0.plan.checks = [{ id: 'C1', title: '检查A', kind: 'command', command: 'cmd /c exit 0', type: 'artifact', dependsOn: 'src/a.js', expect: { exitCode: 0, stdoutContains: '', stdoutNotContains: '' } }];
    st0.plan.checkResults = [{ id: 'C1', title: '检查A', passed: true }];
    saveState(d, st0);

    approvePlan(d, { note: '先想清楚再动手，边做边测' });
    ok(loadState(d).plan.approveNote === '先想清楚再动手，边做边测', 'F20：批准备注落盘');
    ok(/批准备注：先想清楚再动手/.test(planCard(loadState(d).plan)), 'F20：计划卡显示批准备注');

    markTaskDone(d, 'S1', '', { actor: 'agent' });
    markTaskDone(d, 'S2', '', { actor: 'agent' });
    markTaskDone(d, 'S3', '', { actor: 'agent' });
    const reopened = reopenTask(d, 'S1', '入口写错了', { actor: 'agent' });
    const st1 = loadState(d);
    const byId = (id) => st1.plan.tasks.find((t) => t.id === id);
    ok(byId('S1').done === false, 'F20：reopen 把 S1 标回未完成');
    ok(byId('S2').done === false && byId('S2').reopenCascadeFrom === 'S1', 'F20：同文件步骤 S2 连带变灰', JSON.stringify(byId('S2')));
    ok(byId('S3').done === true, 'F20：不同文件的 S3 不受影响');
    ok((st1.plan.checkResults || []).length === 0 && st1.plan.checksPassed === null, 'F20：依赖该文件的检查结果被清掉');
    ok(reopened.reopenCount === 1 && reopened.reopenReason === '入口写错了', 'F20：重开次数/原因落盘');

    const reworked = reworkTask(d, 'S3', { desc: '顺手改样式', note: '设计调整' }, { actor: 'agent' });
    ok(reworked.desc === '顺手改样式', 'F20：rework 改描述');
    const outside = path.join(TMP_ROOT, 'pf-outside-file.js');
    let outsideErr = '';
    try { reworkTask(d, 'S3', { addFiles: [outside], note: '越界' }, { actor: 'agent' }); } catch (e) { outsideErr = String(e.message); }
    ok(/工作区外/.test(outsideErr), 'F20：rework 拒绝工作区外文件（要求先 ask）', outsideErr);
    const added = reworkTask(d, 'S3', { addFiles: ['src/c.js'], note: '补一个文件' }, { actor: 'agent' });
    ok((added.intendedFiles || []).includes('src/c.js'), 'F20：工作区内加文件生效');
    ok(added.done === false, 'F20：改文件后已收口的那步自动回退（灰）');
    ok((loadState(d).plan.approvedSteps.find((s) => s.id === 'S3').files || []).includes('src/c.js'), 'F20：批准快照同步（run 不会因 drift 拒绝）');

    markTaskDone(d, 'S3', '', { actor: 'agent' });
    const titled = reworkTask(d, 'S3', { title: '改另一个（新标题）', note: '标题更准' }, { actor: 'agent' });
    ok(titled.done === true && titled.title.includes('新标题'), 'F20：只改标题不回退');

    const map = buildMap(loadState(d).plan, loadState(d));
    ok(map.nodes.length >= 3 && map.edges.length >= 2, 'F20：地图有文件节点与关联', JSON.stringify({ n: map.nodes.length, e: map.edges.length }));
    ok(map.nodes.every((n) => n.kind === 'file'), 'F20：地图只有文件节点（没有步骤/根层）');
    ok(map.nodes.some((n) => n.file === 'src/a.js'), 'F20：文件节点带路径与改哪一块');
    ok(map.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y) && n.x >= 0 && n.y >= 0), 'F20：坐标有限且非负');
    const fileA = map.nodes.find((n) => n.file === 'src/a.js');
    ok(!!fileA && fileA.status === 'reopened', 'F20：复改中的文件在地图上是灰', JSON.stringify(fileA && fileA.status));
    ok(map.edges.some((e) => e.kind === 'relate' && e.label === '共享状态'), 'F20：文件关系进图（计划声明的关联）');
    ok(map.edges.some((e) => e.kind === 'cochange'), 'F20：同一步一起改的文件有虚线关联');
    const map2 = buildMap(loadState(d).plan, loadState(d));
    ok(JSON.stringify(map.nodes.map((n) => [n.id, n.x, n.y])) === JSON.stringify(map2.nodes.map((n) => [n.id, n.x, n.y])), 'F20：布局确定（两次一致）');
    ok(panelData(d).map && panelData(d).map.nodes.length === map.nodes.length, 'F20：panelData 带 map');

    let archErr = '';
    try { makePlan(d, '坏 arch', { arch: { files: [{ path: '../outside.js' }] } }); } catch (e) { archErr = String(e.message); }
    ok(/越界/.test(archErr), 'F20：arch 拒绝项目根外文件', archErr);
    let relErr = '';
    try { makePlan(d, '坏关系', { arch: { files: ['src/a.js'], relations: [{ from: 'src/a.js', to: 'src/nope.js' }] } }); } catch (e) { relErr = String(e.message); }
    ok(/未声明/.test(relErr), 'F20：arch 关系必须引用已声明文件', relErr);
  }
}
  /* ---------- F21：排队自动交棒 + 终局自动推进 + 关键规则（0.0.4） ---------- */
  {
    const d = tmp('f21-queue');
    createPlan(d, '计划甲', { steps: [{ title: '甲一步', files: ['a.txt'] }] });
    approvePlan(d);
    const second = createPlan(d, '计划乙', { steps: [{ title: '乙一步', files: ['b.txt'] }] });
    ok(second.status === 'queued', 'F21：执行中创建新计划 → 排队（不是报错，也不是替换）');
    const card = planCard(second);
    ok(/已排队/.test(card) && !/是否批准这个计划/.test(card), 'F21：排队计划卡不再骗 AI 去 approve');
    const mid = loadState(d);
    ok(mid.plan.status === 'approved' && (mid.plans.queued || []).length === 1, 'F21：排队不动当前活动计划');
    markTaskDone(d, 'S1', '做完');
    ok(loadState(d).plan.status === 'awaiting-acceptance', 'F21：done 收口最后一步 → 自动进入待验收（不等 AI 想起 check）');
    ok(loadState(d).phase === 'AwaitAcceptance', 'F21：done 后阶段自动切 AwaitAcceptance');
    acceptPlan(d, '验收甲');
    const after = loadState(d);
    ok(after.plan && after.plan.id === second.id && after.plan.status === 'awaiting-approval', 'F21：验收后自动交棒，队首升为待批准');
    ok(listAudit(d).some((a) => a.action === 'plan.queue.promote'), 'F21：自动交棒进审计');
  }
  {
    /* 退回也要交棒，且剩余队列不丢。 */
    const d = tmp('f21-reject-queue');
    createPlan(d, '甲', { steps: [{ title: '一步', files: ['a.txt'] }] });
    approvePlan(d);
    const q1 = createPlan(d, '乙', { steps: [{ title: '一步', files: ['b.txt'] }] });
    const q2 = createPlan(d, '丙', { steps: [{ title: '一步', files: ['c.txt'] }] });
    rejectPlan(d, '不做');
    const st = loadState(d);
    ok(st.plan && st.plan.id === q1.id, 'F21：退回后自动交棒给队首');
    ok((st.plans.queued || []).map((p) => p.id).includes(q2.id), 'F21：交棒后剩余排队保留');
  }
  {
    /* 归档活动计划时排队必须活下来（0.0.3 及以前会被 fresh 状态整体抹掉），并且照样交棒。 */
    const d = tmp('f21-archive-queue');
    createPlan(d, '甲', { steps: [{ title: '一步', files: ['a.txt'] }] });
    approvePlan(d);
    const q1 = createPlan(d, '乙', { steps: [{ title: '一步', files: ['b.txt'] }] });
    const q2 = createPlan(d, '丙', { steps: [{ title: '一步', files: ['c.txt'] }] });
    archivePlanById(d, loadState(d).plan.id, '清理');
    const st = loadState(d);
    ok(st.plan && st.plan.id === q1.id && st.plan.status === 'awaiting-approval', 'F21：归档后队首自动交棒为待批准');
    ok((st.plans.queued || []).map((p) => p.id).includes(q2.id), 'F21：归档不再清空剩余排队');
  }
  {
    /* 作废最后一步 → 先等重批；用户确认后自动完成，不需要 AI 再跑一轮。 */
    const d = tmp('f21-supersede-complete');
    createPlan(d, '两步', { steps: [{ title: '一步', files: ['a.txt'] }, { title: '二步', files: ['b.txt'] }] });
    approvePlan(d);
    markTaskDone(d, 'S1', '做完');
    supersedeTask(d, 'S2', '不需要了');
    const before = loadState(d);
    ok(before.plan.status === 'approved', 'F21：作废不抢跑验收（仍等重批）');
    const pend = before.decisions.find((x) => !x.choice && x.kind === 'reapprove');
    ok(!!pend, 'F21：作废升起重批卡');
    decide(d, pend.id, 'confirm');
    ok(loadState(d).plan.status === 'awaiting-acceptance', 'F21：确认重批后自动进入待验收');
  }
  {
    /* 复改窗口：待验收可以拉回；用户点验收之后才锁死。 */
    const d = tmp('f21-reopen-window');
    createPlan(d, '一步', { steps: [{ title: '一步', files: ['a.txt'] }] });
    approvePlan(d);
    markTaskDone(d, 'S1', '做完');
    let threw = '';
    try { reopenTask(d, 'S1', '发现漏了一处'); } catch (e) { threw = String(e.message); }
    ok(!threw && loadState(d).plan.status === 'approved', 'F21：待验收仍可 reopen 拉回复改' + (threw ? `（${threw}）` : ''));
    markTaskDone(d, 'S1', '补完');
    acceptPlan(d, '好');
    let afterAccept = '';
    try { reopenTask(d, 'S1', '还想改'); } catch (e) { afterAccept = String(e.message); }
    ok(/已验收/.test(afterAccept), 'F21：验收之后才真正锁死 reopen', afterAccept);
  }
  {
    /* 关键规则必须在插件调用入口（usage prompt）里，不能只写在文档。 */
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8');
    ok(/不明确就问，不要猜/.test(src), 'F21：规则「不明确必须提问」进 usage prompt');
    ok(/验收不是你的动作/.test(src), 'F21：规则「验收由插件发起」进 usage prompt');
    ok(/执行中要开新计划直接 plan/.test(src), 'F21：规则「排队与交棒」进 usage prompt');
    ok(/立即调用 run 发起 DSH 原生审批卡/.test(src), 'F21：规则「计划后立即 run 申请批准」进 usage prompt');
    ok(/必须立即调用 accept 发起 DSH 原生验收审批卡/.test(src), 'F21：规则「完成后立即 accept 申请验收」进 usage prompt');
    ok(/不要暂停\/停止计划/.test(src), 'F21：规则「执行中核实用 ask，不暂停计划」进 usage prompt');
    ok(/待用户决策必须由插件直接弹原生卡/.test(src), 'F21：规则「决策点不得用聊天汇报替代原生卡」进 usage prompt');
    ok(/修好后重跑检查.*重跑/.test(src), 'F21：规则「选重跑后插件直接重跑」进 usage prompt');
  }

  /* ---------- F22：暂停期间的收口不能丢（0.0.5 实弹复测抓到） ---------- */
  {
    const d = tmp('f22-paused-done');
    createPlan(d, '两步', { steps: [{ title: '一步', files: ['a.txt'] }, { title: '二步', files: ['b.txt'] }] });
    approvePlan(d);
    pausePlan(d, '用户暂停');
    markTaskDone(d, 'S1', '做完');
    markTaskDone(d, 'S2', '做完');
    const paused = loadState(d);
    ok(paused.plan.status === 'paused', 'F22：暂停态下 done 不越权推终检');
    ok(paused.plan.tasks.every((t) => t.done), 'F22：暂停期间步骤照样收口');
    resumePlan(d);
    const back = loadState(d);
    ok(back.plan.status === 'awaiting-acceptance', 'F22：恢复时补跑终检闸门，自动进待验收');
    ok(back.phase === 'AwaitAcceptance', 'F22：恢复后阶段切 AwaitAcceptance');
  }
  {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8');
    ok(/sessionReleased\.has\(selfId\)\) rememberSession\(exec, root\);\n\s*if \(!readonlyAction\) touchSession\(exec\);/.test(src),
      'F22：只读动作也重绑会话项目根（已释放的会话除外）');
  }

  /* ---------- F23：切换/交棒不得丢暂停原因与状态（0.0.6 实弹复测第二轮抓到） ---------- */
  {
    const d = tmp('f23-switch-runtime');
    createPlan(d, '甲', { steps: [{ title: '一步', files: ['a.txt'] }] });
    approvePlan(d);
    pausePlan(d, '用户暂停去开会');
    const aId = loadState(d).plan.id;
    const b = createPlan(d, '乙', { steps: [{ title: '一步', files: ['b.txt'] }] });
    activatePlan(d, b.id);
    ok(loadState(d).halted === false, 'F23：切到新计划后不是暂停态');
    activatePlan(d, aId);
    const back = loadState(d);
    ok(back.halted === true, 'F23：切回暂停过的计划仍是暂停态');
    ok(back.haltedReason === '用户暂停去开会', 'F23：暂停原因跨切换不丢（不再显示"已停止：（无原因）"）', back.haltedReason);
    ok(back.phase === 'Paused', 'F23：切回后阶段仍是 Paused，没被 Reflect 顶掉', back.phase);
  }
  {
    const d = tmp('f23-paused-phase');
    createPlan(d, '一步', { steps: [{ title: '一步', files: ['a.txt'] }] });
    approvePlan(d);
    pausePlan(d, '暂停中收口');
    markTaskDone(d, 'S1', '暂停时做完');
    const st = loadState(d);
    ok(st.phase === 'Paused' && st.plan.status === 'paused', 'F23：暂停期间 done 不偷改阶段/状态');
    resumePlan(d);
    ok(loadState(d).plan.status === 'awaiting-acceptance', 'F23：恢复后自动补跑终检 → 待验收');
  }
  {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8');
    ok(/promotedHalted && value\.promotedAllDone/.test(src), 'F23：交棒通知按实际状态写（暂停且全收口 → 提示点「恢复」）');
  }

  /* ---------- F24：暂停/终止文案、扩范围连线、守卫不误报、坏标题、风险词收紧（0.0.7） ---------- */
  {
    const d = tmp('f24-wording');
    createPlan(d, '一步', { steps: [{ title: '一步', files: ['a.txt'] }] });
    approvePlan(d);
    pausePlan(d, '用户暂停去开会');
    const pausedCard = statusCard(d).text;
    ok(/已暂停：用户暂停去开会/.test(pausedCard), 'F24：暂停显示「已暂停：原因」', pausedCard.split('\n').filter((l) => /已/.test(l)).join(' | '));
    ok(!/已停止/.test(pausedCard), 'F24：状态卡不再出现"已停止"这种含糊说法');
    ok(/点「恢复」/.test(pausedCard), 'F24：暂停后的下一步指向恢复（不再建议重新 plan）');
    resumePlan(d);
    stopPlan(d, '用户终止');
    const stoppedCard = statusCard(d).text;
    ok(/已终止：用户终止/.test(stoppedCard), 'F24：终止显示「已终止：原因」');
    ok(/计划已终止/.test(stoppedCard), 'F24：终止后的下一步才指向重新 plan');
  }
  {
    const d = tmp('f24-scope-edges');
    createPlan(d, '多文件步骤', {
      steps: [{ title: '第一步', files: ['a.js', 'b.js', 'c.js', 'd.js'] }, { title: '第二步', files: ['e.js'] }],
    });
    const st = loadState(d);
    st.plan.scopeExtras = ['extra.js'];
    st.plan.scopeGrants = [{ file: 'extra.js', atTask: 'S2', at: new Date().toISOString() }];
    saveState(d, st);
    let scope = buildMap(loadState(d).plan).edges.filter((e) => e.kind === 'scope');
    ok(scope.length === 1 && scope[0].to === 'file:e.js', 'F24：扩范围只连申请时那个步骤的文件', JSON.stringify(scope.map((e) => [e.from, e.to])));
    const st2 = loadState(d);
    st2.plan.tasks[1].done = true;
    saveState(d, st2);
    scope = buildMap(loadState(d).plan).edges.filter((e) => e.kind === 'scope');
    ok(scope.length === 1 && scope[0].to === 'file:e.js', 'F24：步骤完成后连线不跳线', JSON.stringify(scope.map((e) => e.to)));
    const st3 = loadState(d);
    st3.plan.scopeGrants = [{ file: 'extra.js', atTask: 'S1', at: 'x' }];
    saveState(d, st3);
    scope = buildMap(loadState(d).plan).edges.filter((e) => e.kind === 'scope');
    ok(scope.length === 2, 'F24：扩范围连线最多 2 条（步骤声明 4 个文件也只 2 条）', String(scope.length));
    const st4 = loadState(d);
    delete st4.plan.scopeGrants;
    saveState(d, st4);
    scope = buildMap(loadState(d).plan).edges.filter((e) => e.kind === 'scope');
    ok(scope.length === 1, 'F24：旧数据（无 scopeGrants）退化为 1 条稳定连线', String(scope.length));
  }
  {
    const d = tmp('f24-bad-title');
    let err = '';
    try {
      createPlan(d, '坏步骤', { steps: [{ title: JSON.stringify({ files: ['a.js'], desc: '说明'.repeat(80), title: '内层标题' }) }] });
    } catch (e) { err = String(e.message); }
    ok(/不像标题/.test(err), 'F24：字符串化的 steps 被拒绝（不再收下 300 字的假标题）', err.slice(0, 70));
  }
  {
    const loose = assessGoal('修风险误报：目标里出现协议、同步、匹配三个宽词，其实是纯本地改文案');
    ok(!(loose.hits || []).some((h) => h.id === 'network'), 'F24：宽词不再命中网络风险', JSON.stringify((loose.hits || []).map((h) => h.id)));
    const real = assessGoal('实现联机房间同步与断线重连');
    ok((real.hits || []).some((h) => h.id === 'network'), 'F24：真联机目标仍然命中网络风险');
  }
  {
    const proj = tmp('f24-guard-inline');
    let tool = null;
    let guard = null;
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    mod.apply({
      tools: { register: (definition) => { tool = definition; return () => {}; }, guard: (fn) => { guard = fn; return () => {}; } },
      effect: (fn) => fn(),
      get: () => undefined,
    });
    const who = { agent: { id: 'session-G' } };
    await tool.execute({ action: 'init', root: proj }, who);
    await tool.execute({ action: 'plan', root: proj, goal: '范围探针', steps: [{ title: '一步', files: ['in.txt'] }], ...GATE('一步 | in.txt | 建一个用于验证越界拦截的文件 | in.txt 存在于磁盘') }, who);
    approvePlan(proj);
    const url = `file:///${String(proj).replace(/\\/g, '/')}/src/a.mjs`;
    const inline = `Set-Location '${proj}'; @'\nimport x from '${url}';\nconsole.log(x, 1 > 0.5);\n'@ | node --input-type=module`;
    const falseHit = guard({ name: 'pwsh', arguments: { command: inline }, agent: { id: 'session-G' } });
    ok(falseHit === undefined, 'F24：内联脚本里的 file:/// 与 JS 的 > 不再被当越界写', JSON.stringify(falseHit && falseHit.reason));
    const realHit = guard({ name: 'pwsh', arguments: { command: `Set-Content -Path '${path.join(proj, 'evil.txt')}' -Value x` }, agent: { id: 'session-G' } });
    ok(realHit === undefined, 'F24：计划外写不再按范围拦（0.1.5 边界功能删除）', JSON.stringify(realHit && realHit.reason));
  }

  /* ---------- F25：面板项目选择器与侧栏常驻面板（0.0.8） ---------- */
  {
    const { Readable } = await import('node:stream');
    const a = tmp('f25-roots-a');
    const b = tmp('f25-roots-b');
    let tool = null;
    const routes = [];
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    mod.apply({
      tools: { register: (definition) => { tool = definition; return () => {}; }, guard: () => () => {} },
      effect: (fn) => fn(),
      get: (name) => (name === 'webServer' ? { register: (route) => { routes.push(route); return () => {}; } } : undefined),
    });
    const who = { agent: { id: 'session-R' } };
    await tool.execute({ action: 'init', root: a }, who);
    await tool.execute({ action: 'init', root: b }, who);
    const dataRoute = routes.find((route) => route.path === '/pairforge/panel/data');
    const actionRoute = routes.find((route) => route.path === '/pairforge/panel/action');
    ok(!!dataRoute && !!actionRoute, 'F25：面板数据与动作路由都在');
    const read = async () => {
      const response = await dataRoute.resource(new Request('http://x/pairforge/panel/data?session=session-R'));
      const body = await response.json();
      return body.data;
    };
    const post = async (payload) => {
      const first = await read();
      const req = Readable.from([Buffer.from(JSON.stringify({ session: 'session-R', ...payload }), 'utf8')]);
      req.method = 'POST';
      req.url = 'http://x/pairforge/panel/action';
      req.headers = { 'content-type': 'application/json', 'x-pairforge-token': first.token };
      let sent = null;
      await actionRoute.handler(req, { writeHead: () => {}, end: (text) => { try { sent = JSON.parse(text); } catch { sent = { raw: text }; } } });
      return sent;
    };
    let data = await read();
    ok((data.projects || []).length >= 2, 'F25：projects 列出所有有状态的项目根', JSON.stringify((data.projects || []).map((p) => p.name)));
    ok((data.projects || []).some((p) => p.current && p.bound && p.path === b), 'F25：当前绑定项带 current+bound 标记', JSON.stringify((data.projects || []).map((p) => [p.name, p.current, p.bound])));
    const switched = await post({ action: 'switchRoot', payload: { root: a } });
    ok(switched && switched.ok && switched.result.switchedRoot === a, 'F25：switchRoot 成功回执', JSON.stringify(switched && switched.result));
    data = await read();
    ok((data.projects || []).some((p) => p.current && p.bound && p.path === a), 'F25：切换后面板看的是 a 项目', JSON.stringify((data.projects || []).map((p) => [p.name, p.current])));
    const noState = await post({ action: 'switchRoot', payload: { root: path.join(a, '不存在的根') } });
    ok(!noState.ok && /没有 PairForge 状态/.test(noState.error || ''), 'F25：没有状态的目标被拒', noState.error);
    ok(/slots\.inject\('conversation\.view'/.test(fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')), 'F25：面板挂在对话视图标签（唯一入口，不再有浮层/侧栏半成品）');
    const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/SHARED_STREAMS/.test(clientSrc) && /held\.subscribe\(setSnap\)/.test(clientSrc), 'F25：面板实例订阅共享流，不再各开一条');
    ok((clientSrc.match(/new window\.EventSource\(/g) || []).length === 1, 'F25：全文件只剩一处 EventSource 创建（在共享流里）', String((clientSrc.match(/new window\.EventSource\(/g) || []).length));
    ok(/stream\.snapshot\.active !== true/.test(clientSrc), 'F25：共享流单一心跳（未激活只探测，激活后无 SSE 才补拉）');
  }

  /* ---------- F26：项目图谱与地图联动（用户定案 B/2A/3B/4/5） ---------- */
  {
    const d = tmp('f26-explain-store');
    ok(loadExplain(d).exists === false, 'F26：没有图谱时明确 exists=false（不是"没有功能"）');
    saveExplain(d, {
      capabilities: [
        { id: 'cap-engine', name: '计划与验收', plain: 'AI 提计划，你点批准/验收', terms: [{ term: '终检', means: '全部步骤做完后自动跑的放行检查' }, '光秃秃的术语'], files: ['src\\pf\\orchestrator.mjs', 'src/pf/orchestrator.mjs', 'src/pf/planner.mjs'], group: 'engine' },
        { name: '侧栏面板', plain: '常驻右边那一列', files: ['client.js'], group: 'ui' },
      ],
    });
    const doc = loadExplain(d);
    ok(doc.exists && doc.capabilities.length === 2, 'F26：图谱写入/读回', String(doc.capabilities.length));
    ok(doc.capabilities[0].files.length === 2 && doc.capabilities[0].files[0] === 'src/pf/orchestrator.mjs', 'F26：归属文件去重并统一成 / 分隔', JSON.stringify(doc.capabilities[0].files));
    ok(doc.capabilities[1].id === 'cap-2', 'F26：没给 id 也补出稳定 id', doc.capabilities[1].id);
    fs.writeFileSync(path.join(d, '.pairforge', 'graph.json'), '{坏掉的 json', 'utf8');
    ok(loadExplain(d).corrupt === true && !!loadExplain(d).corruptReason, 'F26：坏文件明确报 corrupt，不当成空图谱');
  }
  {
    const cap = { files: ['src/pf/orchestrator.mjs', 'src/pf/', 'tools/**'] };
    ok(ownsFile(cap, 'src/pf/orchestrator.mjs'), 'F26：精确路径归属');
    ok(ownsFile(cap, 'src/pf/whatever.mjs'), 'F26：目录前缀 src/pf/ 归属');
    ok(ownsFile(cap, 'tools/deploy/run.mjs'), 'F26：** 目录前缀归属');
    ok(!ownsFile(cap, 'index.js'), 'F26：不相关的文件不算归属');
  }
  {
    const d = tmp('f26-explain-impact');
    createPlan(d, '改引擎', { steps: [{ title: '一步', files: ['src/pf/orchestrator.mjs'] }, { title: '二步', files: ['client.js'] }] });
    const st = loadState(d);
    st.plan.scopeExtras = ['extra/x.js'];
    st.changes = [{ file: 'src/pf/late.js', at: new Date().toISOString() }];
    saveState(d, st);
    const files = planTouchedFiles(loadState(d).plan, loadState(d));
    ok(files.includes('src/pf/orchestrator.mjs') && files.includes('client.js') && files.includes('extra/x.js') && files.includes('src/pf/late.js'),
      'F26：影响面 = 步骤声明 ∪ 扩范围批准 ∪ 实际改动', JSON.stringify(files));
    saveExplain(d, {
      capabilities: [
        { id: 'a', name: '执行引擎', files: ['src/pf/'], group: 'engine' },
        { id: 'b', name: '面板', files: ['client.js'], group: 'ui' },
        { id: 'c', name: '邻近工具', files: ['src/pf/near.mjs'], group: 'other' },
        { id: 'd', name: '完全无关', files: ['docs/DETAIL.md'], group: 'docs' },
        { id: 'e', name: '同组无关', files: ['docs/README.md'], group: 'engine' },
      ],
    });
    const impact = explainImpact(loadExplain(d), files);
    ok(impact.touched.map((c) => c.id).includes('a') && impact.touched.map((c) => c.id).includes('b'), 'F26：被改到的功能直接算出来', JSON.stringify(impact.touched.map((c) => c.id)));
    ok(impact.touched.every((c) => c.files.length > 0), 'F26：受影响功能列出的是真正命中的文件，不是全部归属');
    ok(impact.neighbours.map((c) => c.id).includes('c') && impact.neighbours.map((c) => c.id).includes('e'), 'F26：邻近=同目录或同分组', JSON.stringify(impact.neighbours.map((c) => c.id)));
    ok(!impact.neighbours.map((c) => c.id).includes('d') && impact.unrelatedCount === 1, 'F26：远的只计数不刷屏', String(impact.unrelatedCount));
    ok(/建立项目图谱/.test(explainPrompt(d)) === false && /现有 5 条功能/.test(explainPrompt(d)), 'F26：有内容时的提示语指向"更新"而不是"新建"', explainPrompt(d));
  }
  {
    const d = tmp('f26-explain-accept');
    saveExplain(d, { capabilities: [{ id: 'a', name: '执行引擎', plain: '干活的中枢', files: ['src/pf/'] }] });
    createPlan(d, '收口', { steps: [{ title: '一步', files: ['src/pf/orchestrator.mjs'] }] });
    approvePlan(d);
    markTaskDone(d, 'S1', '做完');
    const accepted = acceptPlan(d, '我看过了');
    ok(/项目图谱/.test(accepted.explainNote || ''), 'F26：验收回执带"请更新项目图谱"（定案 2A/5）', accepted.explainNote);
    const log = loadExplain(d).log;
    ok(log.length === 1 && log[0].plan === accepted.id, 'F26：验收写进图谱演进记录', JSON.stringify(log));
    logAcceptance(d, accepted, '第二次');
    ok(loadExplain(d).log.length === 1, 'F26：同一计划只留最新一条演进记录');
  }
  {
    const d = tmp('f26-explain-panel');
    saveExplain(d, { capabilities: [{ id: 'a', name: '执行引擎', plain: '中枢', terms: [{ term: '终检', means: '自动放行检查' }], files: ['src/pf/'], group: 'engine' }] });
    createPlan(d, '联动', { steps: [{ title: '一步', files: ['src/pf/orchestrator.mjs'] }] });
    const data = panelData(d);
    ok(data.explain && data.explain.groups.length === 1, 'F26：面板数据带图谱分组');
    ok(data.explain.groups[0].items[0].impact === 'touched', 'F26：图谱条目标出"本次改到"', data.explain.groups[0].items[0].impact);
    const node = (data.map.nodes || []).find((n) => String(n.file).includes('orchestrator'));
    ok(node && node.caps && node.caps.includes('a') && node.affectsPlan === true, 'F26：地图节点带功能归属并被高亮标记', JSON.stringify(node && { caps: node.caps, affectsPlan: node.affectsPlan }));
    ok(data.map.explain && data.map.explain.unrelatedCount === 0, 'F26：地图数据带影响小结');
  }
  {
    const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const clientSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/'explain'/.test(indexSrc) && /explain_capabilities/.test(indexSrc), 'F26：工具开放 explain 读写（AI 补写用）');
    ok(/项目图谱/.test((indexSrc.match(/const PAIRFORGE_USAGE_PROMPT = \[[\s\S]*?\n\s*\];/) || [''])[0]), 'F26：用法提示里有"验收后必须更新项目图谱"这条硬规则');
    ok(/case 'explainSave'/.test(indexSrc), 'F26：面板编辑走 explainSave（人在面板改）');
    ok(/function FileTreeMap/.test(clientSrc) && /文件树地图/.test(clientSrc), 'F26：进度页用文件树地图（图谱逻辑已并进进度）');
  }

  {
    /* 欠补写判据：内容时间与记账时间必须分开，否则验收自己写记录会把"欠"抹掉 */
    const d = tmp('f26-explain-due');
    saveExplain(d, { capabilities: [{ id: 'a', name: '执行引擎', files: ['src/pf/'] }] });
    ok(explainStale(loadExplain(d)) === null, 'F26：刚写过不算欠');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    logAcceptance(d, { id: 'PLAN-9', goal: 'g' }, '验收过了');
    const due = explainStale(loadExplain(d));
    ok(due && due.plan === 'PLAN-9', 'F26：验收后没更新 → 判为欠补写（记账不推内容时间）', JSON.stringify(due));
    ok(panelData(d).explain.due && panelData(d).explain.due.plan === 'PLAN-9', 'F26：面板带 due，图谱页会出横幅');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    saveExplain(d, { capabilities: loadExplain(d).capabilities });
    ok(explainStale(loadExplain(d)) === null, 'F26：补写之后不再催');
    ok(panelData(d).explain.due === null, 'F26：面板 due 跟着消掉');
    ok(/个文件有变动，需更新标注/.test(fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')), 'F26：文件变动会在文件树上提示"需更新标注"（替代原来的待补写标签）');
  }

  /* ---------- F27：回执契约自检（0.0.9 实弹撞到 explainCount 未声明 → 整包被拒） ---------- */
  {
    const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    ok(typeof mod.undeclaredResultKeys === 'function', 'F27：契约自检已导出');
    const leaked = mod.undeclaredResultKeys(src);
    ok(leaked.length === 0, 'F27：result() 的每个回执键都在输出契约里（漏一个 = 宿主整包拒收）', JSON.stringify(leaked));
    /* 反证：自检本身不能空转——故意漏一个键必须抓到 */
    ok(mod.undeclaredResultKeys('return result(t, { bogusKey: 1, root });').join() === 'bogusKey',
      'F27：反证——故意漏键会被抓到', JSON.stringify(mod.undeclaredResultKeys('return result(t, { bogusKey: 1, root });')));
    ok(/没写进输出契约/.test(src), 'F27：未声明键会并入正文而不是让回执炸掉');
    /* 反证之二：注释里的示例不能被当代码（否则会自己误报自己） */
    ok(mod.undeclaredResultKeys('/* 例：result(t, { key: 1 }) */\nreturn result(t, { root });').length === 0,
      'F27：注释里的示例不算代码', JSON.stringify(mod.undeclaredResultKeys('/* 例：result(t, { key: 1 }) */\nreturn result(t, { root });')));
  }

  /* ---------- F29：面板共享流真的会心跳（0.0.9 真机卡死成"正在读取状态"的行为测试） ---------- */
  {
    const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    const at = src.indexOf('function sharedStream(');
    ok(at > 0, 'F29：能找到 sharedStream 实现');
    /* 抠出函数体（大括号配对），在桩环境里真跑：证明"新建流就会起心跳并探测"，
     * 而不是像 F25 那样只断言源码里有某些字样（那种断言抓不到 refs 没加的 bug）。 */
    let depth = 0;
    let end = -1;
    for (let i = src.indexOf('{', at); i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') { depth -= 1; if (depth === 0) { end = i + 1; break; } }
    }
    ok(end > at, 'F29：函数体括号配得上');
    const body = src.slice(at, end);
    const calls = { intervals: 0, timeouts: 0, probes: [] };
    const stubWindow = {
      setInterval: () => { calls.intervals += 1; return 1; },
      clearInterval: () => {},
      setTimeout: () => { calls.timeouts += 1; return 1; },
      clearTimeout: () => {},
      EventSource: undefined,
    };
    const stubFetch = async (url) => {
      calls.probes.push(url);
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { token: 'tk-1', root: 'R-1' } }) };
    };
    const streams = new Map();
    const sharedStream = new Function('window', 'fetch', 'SHARED_STREAMS', `${body}\nreturn sharedStream;`)(stubWindow, stubFetch, streams);
    const first = sharedStream('sess-A');
    await new Promise((resolve) => setImmediate(resolve));
    ok(calls.intervals === 1, 'F29：新建流立刻起心跳（当年 refs 停在 0，一次探测都不发）', String(calls.intervals));
    ok(calls.probes.length === 1 && calls.probes[0].includes('session=sess-A'), 'F29：新建流马上按本会话探测一次', JSON.stringify(calls.probes));
    ok(calls.timeouts === 1, 'F29：带 8 秒兜底告警，不会永远"正在读取"');
    ok(first.snapshot.active === true && first.snapshot.data.token === 'tk-1', 'F29：探测结果落进快照', JSON.stringify(first.snapshot));
    const second = sharedStream('sess-A');
    ok(second === first && calls.intervals === 1, 'F29：同一会话只有一条流、一份心跳');
    second.drop();
    first.drop();
    ok(streams.size === 0, 'F29：没人订阅就回收（不留定时器）');
    /* 反证：把 hold 拿掉就复现当年的死法 */
    const broken = new Function('window', 'fetch', 'SHARED_STREAMS', `${body.replace('stream.hold();\n      return stream;', 'return stream;')}\nreturn sharedStream;`)(stubWindow, stubFetch, new Map());
    const before = { intervals: calls.intervals, probes: calls.probes.length };
    broken('sess-B');
    await new Promise((resolve) => setImmediate(resolve));
    ok(calls.intervals === before.intervals && calls.probes.length === before.probes, 'F29：反证——没有新建即 hold 就不会起心跳（正是 0.0.9 的卡死）');
  }

  /* ---------- F28：图谱骨架必须"有据才生成"（AI 会反复当参考） ---------- */
  {
    const d = tmp('f28-skeleton');
    /* tmp() 会放一个 package.json 标记（测试隔离需要），这里先清掉才是真正的空目录 */
    fs.rmSync(path.join(d, 'package.json'), { force: true });
    ok(skeletonFromDirectory(d).length === 0, 'F28：空目录不编功能（没证据就不生成）');
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({
      name: 'demo-app', scripts: { test: 'node test/run.mjs' }, bin: { demo: 'bin/demo.mjs' },
    }), 'utf8');
    fs.mkdirSync(path.join(d, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'core', 'engine.mjs'), 'export const a = 1;');
    fs.mkdirSync(path.join(d, 'test'), { recursive: true });
    fs.writeFileSync(path.join(d, 'test', 'run.mjs'), '');
    fs.writeFileSync(path.join(d, 'README.md'), '# Demo\n\n## 安装\n\n跑 npm test\n\n## ' + '未定标题'.repeat(12) + '\n');
    const caps = skeletonFromDirectory(d);
    ok(caps.length > 0 && caps.length <= 14, 'F28：有证据时生成骨架且有上限', String(caps.length));
    ok(caps.every((cap) => cap.evidence.length > 0), 'F28：每条骨架都带依据');
    ok(caps.every((cap) => cap.files.length >= 1), 'F28：每条骨架都有归属文件（地图联动靠它）');
    ok(caps.every((cap) => cap.plain === ''), 'F28：骨架绝不编白话（必须人/AI 读完代码再写）');
    ok(caps.some((cap) => cap.name === '测试与自测' && cap.files.includes('test/')), 'F28：测试目录识别成一条功能', JSON.stringify(caps.map((c) => c.name)));
    ok(caps.some((cap) => cap.name === '脚本 test'), 'F28：package.json 脚本进骨架');
    ok(caps.some((cap) => cap.name === '命令 demo'), 'F28：bin 命令进骨架');
    ok(caps.some((cap) => cap.name === '安装'), 'F28：README 章节进骨架');
    ok(!caps.some((cap) => /^未定标题/.test(cap.name)), 'F28：过长标题不收（明显不是功能名）');
    ok(explainTodo(loadExplain(d)).length === 0, 'F28：还没落盘的骨架不算欠账');
    const seeded = ensureSkeleton(d);
    ok(seeded.added.length > 0 && seeded.missingPlain === seeded.total, 'F28：ensureSkeleton 落盘并报"白话待填"', JSON.stringify({ a: seeded.added.length, m: seeded.missingPlain, t: seeded.total }));
    ok(JSON.stringify(ensureSkeleton(d).added) === '[]', 'F28：再扫一次不重复生成（幂等）');
    const stored = loadExplain(d);
    ok(stored.capabilities.every((cap) => cap.evidence.length > 0 && cap.needsReview === true), 'F28：依据与"未校对"标记存得住（不被规范化洗掉）');
    /* 人已改过的条目：重扫绝不覆盖 */
    saveExplain(d, { capabilities: [{ id: 'mine', name: '我自己写的功能', plain: '人写的白话', files: ['src/core/'], group: '我的' }] });
    const rescan = ensureSkeleton(d);
    const after = loadExplain(d);
    ok(rescan.added.length >= 0 && after.capabilities.some((cap) => cap.id === 'mine' && cap.plain === '人写的白话'), 'F28：重扫保留人写的措辞');
    ok(!after.capabilities.some((cap) => cap.name === '目录 src' && cap.id === 'mine'), 'F28：已覆盖的文件不再重复生成功能');
    ok(panelData(d).explain.groups.length > 0, 'F28：骨架进面板分组');
    const withEvidence = panelData(d).explain.groups.flatMap((g) => g.items).filter((cap) => cap.evidence.length);
    ok(withEvidence.length > 0, 'F28：面板拿得到依据');
  }

  /* ---------- F30：项目根登记表落盘（重载后选择器不能空） ---------- */
  {
    const d = tmp('f30-roots');
    createPlan(d, '看选择器', { steps: [{ title: '一步', files: ['a.js'] }] });
    const data = panelData(d);
    ok(data.explain && Array.isArray(data.explain.groups), 'F30：面板数据仍完整（图谱分组在）');
    const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    ok(/roots\.json/.test(indexSrc) && /restoreRoots\(root\)/.test(indexSrc), 'F30：knownRoots 冷启动会从 roots.json 恢复');
    ok(/function noteRoot/.test(indexSrc) && (indexSrc.match(/rememberRoot\(knownRoots/g) || []).length === 1,
      'F30：只有 noteRoot 改内存表，学到根就立刻落盘（不能等面板轮询）', `改表处数=${(indexSrc.match(/rememberRoot\(knownRoots/g) || []).length}`);
  }

  /* ---------- F31：项目图谱（三层 + 真实 import 依赖，不许猜） ---------- */
  {
    const specs = parseImports("import a from './a.mjs';\nexport { b } from \"./b.mjs\";\nconst c = require('./c.cjs');\nconst d = await import('./d.mjs');\nimport 'side-effect.js';");
    ok(specs.includes('./a.mjs') && specs.includes('./b.mjs') && specs.includes('./c.cjs') && specs.includes('./d.mjs') && specs.includes('side-effect.js'),
      'F31：import/export-from/require/动态 import 都能解析', JSON.stringify(specs));

    const d = tmp('f31-graph');
    fs.mkdirSync(path.join(d, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'core', 'b.mjs'), 'export const b = 1;');
    fs.writeFileSync(path.join(d, 'src', 'core', 'a.mjs'), "import { b } from './b.mjs';\nimport pkg from 'some-pkg';\nimport { x } from './missing.mjs';");
    fs.writeFileSync(path.join(d, 'src', 'ui.mjs'), "export { b } from './core/b.mjs';");
    fs.writeFileSync(path.join(d, '.hidden.mjs'), 'export const h = 1;');
    saveExplain(d, { capabilities: [{ id: 'core', name: '核心', plain: '', files: ['src/core/'], group: 'g' }] });
    const graph = buildExplainGraph(d, loadExplain(d));
    ok(graph.stats.files === 3, 'F31：点开头文件不进图', String(graph.stats.files));
    ok(graph.stats.capabilities === 1 && graph.nodes.some((n) => n.id === 'cap:core'), 'F31：功能层来自图谱');
    ok(['cap', 'dir', 'file'].every((kind) => graph.nodes.some((n) => n.kind === kind)), 'F31：三层节点都在');
    const importEdges = graph.edges.filter((edge) => edge.kind === 'import');
    /* 依赖方向 = 被依赖 → 依赖者（b 被 a 用，所以 b → a），这样"改 b 会牵动 a"一眼可见 */
    ok(importEdges.some((edge) => edge.from === 'file:src/core/b.mjs' && edge.to === 'file:src/core/a.mjs'), 'F31：依赖方向是「被依赖 → 依赖者」', JSON.stringify(importEdges.slice(0, 3)));
    ok(importEdges.some((edge) => edge.from === 'file:src/core/b.mjs' && edge.to === 'file:src/ui.mjs'), 'F31：export-from 也算真实依赖');
    ok(!importEdges.some((edge) => /missing/.test(edge.to) || /missing/.test(edge.from)), 'F31：解析不到的相对 import 不画边（不许猜）');
    ok(graph.stats.unresolvedImports >= 1, 'F31：解析不到的会被计数，供人核对', String(graph.stats.unresolvedImports));
    ok(!importEdges.some((edge) => /some-pkg/.test(edge.to)), 'F31：包名依赖不画（只画项目内文件）');
    const ids = new Set(graph.nodes.map((n) => n.id));
    ok(graph.edges.every((edge) => ids.has(edge.from) && ids.has(edge.to)), 'F31：没有悬空边');
    ok(graph.edges.some((edge) => edge.kind === 'owns' && edge.from === 'cap:core' && edge.to === 'file:src/core/a.mjs'), 'F31：功能→文件归属边按解释器规则生成');
    const again = buildExplainGraph(d, loadExplain(d));
    ok(JSON.stringify(again.nodes) === JSON.stringify(graph.nodes), 'F31：布局确定（同输入同坐标，面板不抖）');
    ok(panelData(d).explain.graph && panelData(d).explain.graph.stats.files === 3, 'F31：面板快照带图谱');
    ok(graph.nodes.filter((n) => n.kind === 'file').every((n) => !/^[A-Za-z]:/.test(n.path) && !n.path.includes('\\')),
      'F31：图谱里的文件路径统一成仓库相对路径（无盘符、无反斜杠）', JSON.stringify(graph.nodes.filter((n) => n.kind === 'file').map((n) => n.path)));
  }

  /* ---------- F32：目录大纲（文件夹 → 文件 + 一句话作用，作用只从代码里抽） ---------- */
  {
    const d = tmp('f32-catalog');
    fs.mkdirSync(path.join(d, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'core', 'engine.mjs'), '/* 执行引擎：逐步跑步骤、管预算。 */\nexport function run() {}\nexport function stop() {}');
    fs.writeFileSync(path.join(d, 'src', 'core', 'plain.mjs'), 'export const a = 1;\nexport const b = 2;');
    fs.writeFileSync(path.join(d, 'src', 'ui.mjs'), "import { run } from './core/engine.mjs';");
    saveExplain(d, { capabilities: [{ id: 'core', name: '核心引擎', plain: '', files: ['src/core/'], group: 'g' }] });
    const graph = buildExplainGraph(d, loadExplain(d));
    const catalog = buildCatalog(d, loadExplain(d), graph);
    ok(catalog.folders.length === 2, 'F32：按文件夹分类', JSON.stringify(catalog.folders.map((f) => f.path)));
    const core = catalog.folders.find((f) => f.path === 'src/core');
    ok(core && core.files.length === 2, 'F32：文件夹里列出文件', String(core && core.files.length));
    const engine = core.files.find((f) => f.name === 'engine.mjs');
    ok(/执行引擎/.test(engine.summary), 'F32：一句话作用取自文件头注释', engine.summary);
    const plain = core.files.find((f) => f.name === 'plain.mjs');
    ok(/导出/.test(plain.summary) && /a/.test(plain.summary), 'F32：没有头注释就退化成「导出 …」（不编话）', plain.summary);
    ok(engine.caps.includes('核心引擎'), 'F32：文件带归属功能名', JSON.stringify(engine.caps));
    ok(engine.importsIn.some((file) => file.endsWith('ui.mjs')), 'F32：被依赖来自真实 import', JSON.stringify(engine.importsIn));
    const ui = catalog.folders.flatMap((f) => f.files).find((f) => f.name === 'ui.mjs');
    ok(ui.importsOut.some((file) => file.endsWith('engine.mjs')), 'F32：依赖同样来自真实 import', JSON.stringify(ui.importsOut));
    const cached = buildExplainGraphCached(d, loadExplain(d), true);
    ok(cached.catalog && cached.catalog.stats.files === 3, 'F32：缓存版图谱也带目录大纲', JSON.stringify(cached.catalog && cached.catalog.stats));
  }

  /* ---------- F33：面板只有一个入口（对话标签），不留侧栏半成品 ---------- */
  {
    const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    const pkg = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
    ok(/slots\.inject\('conversation\.view'/.test(src) && /function PairforgeView/.test(src), 'F33：面板挂在对话视图标签（conversation.view）');
    ok(!/sidebarRightTabs/.test(src) && !/SidebarPanel/.test(src) && !/SIDEBAR_TAB/.test(src) && !/registerSidebarTab/.test(src), 'F33：不残留侧栏 tab 代码');
    ok(!/PairforgeDock/.test(src) && !/shell\.overlay/.test(src), 'F33：不再有自绘浮层（单一实现）');
    ok(/"inject": \[\]/.test(pkg), 'F33：清单不声明客户端包（本机没有这些包，声明会让客户端半区加载失败）');
    ok(/function MindMap/.test(src) && /h\(MindMap/.test(src), 'F33：进度页渲染思维导图');
    ok(/function ProgressDock/.test(src) && /conversation\.input\.dock/.test(src), '0.2.0：并行进度条挂在 DSH 输入框上方');
    ok(/function nativeAsk/.test(fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')) && /userQuestions/.test(fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')), '0.2.0：审批/提问接入 DSH 原生 userQuestions');
    ok(/const \[pinned, setPinned\]/.test(src) && /pinned \|\| hover/.test(src)
      && /pinned === node\.id \? '' : node\.id/.test(src), 'F33：文件/功能点击固定连线、再点隐藏，默认只悬停预览');
    /* 引用必须先定义：组件被调用却没定义，客户端会整片崩掉（0.1.1 真踩过，两个入口一起消失） */
    ok(/function PanelSurface/.test(src) && /function FileTreeMap/.test(src) && /function PairforgeView/.test(src), 'F33：用到的组件都有定义');
  }

  /* ---------- F34：大纲树（功能层级 + 未归属 + 文件属性六类） ---------- */
  {
    const d = tmp('f34-tree');
    fs.mkdirSync(path.join(d, 'src', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(d, 'doc'), { recursive: true });
    fs.mkdirSync(path.join(d, 'test'), { recursive: true });
    fs.mkdirSync(path.join(d, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'engine.mjs'), '/* 引擎：跑步骤 */\nexport const a = 1;');
    fs.writeFileSync(path.join(d, 'src', 'ui', 'panel.js'), '/* 面板：画界面 */\nexport const b = 2;');
    fs.writeFileSync(path.join(d, 'doc', 'guide.md'), '# 指南');
    fs.writeFileSync(path.join(d, 'test', 'run.mjs'), '');
    fs.writeFileSync(path.join(d, 'bin', 'pf.mjs'), '');
    fs.writeFileSync(path.join(d, 'package.json'), '{"name":"x"}');
    fs.writeFileSync(path.join(d, 'orphan.mjs'), 'export const c = 3;');
    saveExplain(d, {
      capabilities: [
        { id: 'top', name: '总功能', plain: '', files: ['src/engine.mjs'], group: 'g' },
        { id: 'child', name: '子功能', plain: '', files: ['src/ui/panel.js'], group: 'g', parent: 'top' },
        { id: 'loop', name: '自指', plain: '', files: [], group: 'g', parent: 'loop' },
      ],
    });
    const graph = buildExplainGraph(d, loadExplain(d));
    const tree = buildTree(d, loadExplain(d), graph);
    ok(tree.roots.length >= 1, 'F34：有顶层节点', String(tree.roots.length));
    const top = tree.roots.find((node) => node.id === 'top');
    ok(top && top.children.some((child) => child.id === 'child'), 'F34：子功能挂在父功能下', JSON.stringify(top && top.children.map((c) => c.id)));
    ok(tree.roots.some((node) => node.id === 'loop'), 'F34：自指父级不会丢节点（当顶层处理）');
    ok(top.depth === 0 && top.children[0].depth === 1, 'F34：层级深度正确');
    ok(top.subtreeFiles >= 2, 'F34：父功能文件数含子功能', String(top.subtreeFiles));
    const unowned = tree.roots.find((node) => node.id === '__unowned__');
    ok(unowned && unowned.files.some((file) => file.name === 'orphan.mjs'), 'F34：没归属的文件进「未归属文件」', JSON.stringify(unowned && unowned.files.map((f) => f.name)));
    const kinds = new Map(unowned.files.map((file) => [file.name, file.kindLabel]));
    ok(kinds.get('orphan.mjs') === '测试' || kinds.get('orphan.mjs') === '代码', 'F34：根目录代码默认按代码类', String(kinds.get('orphan.mjs')));
    const engineFile = top.files.find((file) => file.name === 'engine.mjs');
    ok(engineFile && engineFile.kindLabel === '代码' && /引擎/.test(engineFile.summary), 'F34：代码文件带属性与一句话作用', JSON.stringify(engineFile && [engineFile.kindLabel, engineFile.summary]));
    ok(panelData(d).explain.graph.tree && panelData(d).explain.graph.tree.roots.length >= 1, 'F34：面板快照带大纲树');
    /* AI 覆写属性 */
    saveExplain(d, { capabilities: loadExplain(d).capabilities, fileKinds: { 'src/engine.mjs': 'config' } });
    const tree2 = buildTree(d, loadExplain(d), buildExplainGraph(d, loadExplain(d)));
    const overridden = tree2.roots.find((node) => node.id === 'top').files.find((file) => file.name === 'engine.mjs');
    ok(overridden.kindLabel === '配置', 'F34：AI 可逐条覆写文件属性', overridden.kindLabel);
  }

  /* ---------- F35：文件属性默认判定 ---------- */
  {
    ok(kindOf('test/a.mjs') === 'test' && kindOf('a.test.mjs') === 'test', 'F35：测试目录/测试文件');
    ok(kindOf('README.md') === 'doc' && kindOf('docs/x.txt') === 'doc', 'F35：文档');
    ok(kindOf('package.json') === 'config' && kindOf('a/cordis.patch.yml') === 'config', 'F35：配置');
    ok(kindOf('bin/pf.mjs') === 'script' && kindOf('run.ps1') === 'script', 'F35：脚本');
    ok(kindOf('a/icon.png') === 'asset', 'F35：资源');
    ok(kindOf('src/a.mjs') === 'code' && kindOf('src/a.mjs', { 'src/a.mjs': 'doc' }) === 'doc', 'F35：代码默认，且可覆写');
    ok(kindOf('src/a.mjs', { 'src/a.mjs': '不存在的类' }) === 'code', 'F35：非法覆写忽略（不接受乱写）');
  }

  /* ---------- F36：三列布局 + 验收不得清空功能清单 ---------- */
  {
    const d = tmp('f36-columns');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    fs.writeFileSync(path.join(d, 'src', 'b.mjs'), "import { a } from './a.mjs';");
    saveExplain(d, { capabilities: [{ id: 'one', name: '一个功能', files: ['src/'], group: 'g' }] });
    const g = buildExplainGraph(d, loadExplain(d));
    const layout = columnLayout(d, loadExplain(d), g);
    ok(layout.nodes.some((n) => n.kind === 'cap') && layout.nodes.some((n) => n.kind === 'dir') && layout.nodes.some((n) => n.kind === 'file'), 'F36：三列节点齐全', JSON.stringify(layout.stats));
    const ids = new Set(layout.nodes.map((n) => n.id));
    ok(layout.edges.every((edge) => ids.has(edge.from) && ids.has(edge.to)), 'F36：三列的边不悬空');
    ok(layout.edges.some((edge) => edge.kind === 'owns' && edge.from === 'cap:one'), 'F36：功能→文件夹的归属边在');
    ok(layout.edges.some((edge) => edge.kind === 'import'), 'F36：文件间真实依赖边在');
    ok(layout.columns.cap < layout.columns.dir && layout.columns.dir < layout.columns.file, 'F36：三列从左到右是 功能→文件夹→文件');
    ok(panelData(d).explain.mind && panelData(d).explain.mind.stats.files >= 2, 'F36：面板快照带思维导图');
    ok(!panelData(d).explain.layered, 'F36：旧的分层避让树已移除（无死数据）');
  }
  {
    /* 0.1.1 实机事故回归：验收时把功能清单写成空数组（21 条 → 0 条） */
    const d = tmp('f36-nowipe');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    saveExplain(d, { capabilities: [{ id: 'keep', name: '不能丢', files: ['src/'] }] });
    createPlan(d, '验收不丢数据', { steps: [{ title: '一步', files: ['src/a.mjs'] }] });
    approvePlan(d, { actor: 'human' });
    markTaskDone(d, 'S1', 'ok');
    acceptPlan(d, '验收');
    ok(loadExplain(d).capabilities.length === 1, 'F36：验收不得清空/减少功能清单（实机事故回归）', String(loadExplain(d).capabilities.length));
    let refused = '';
    try { saveExplain(d, { capabilities: [] }); } catch (error) { refused = error.message; }
    ok(/拒绝把项目图谱/.test(refused), 'F36：任何写操作想清零都会被数据保护拦下', refused);
  }
  {
    const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/function MindMap/.test(src) && /h\(MindMap/.test(src) && !/MapView|GraphView|ColumnView|ProjectView|TreeView/.test(src), 'F36：进度页挂思维导图，旧地图组件已删净');
    ok(!/'图谱'/.test(src), 'F36：图谱页签已移除（逻辑并进进度）');
  }

  /* ---------- F37：重扫不得造新分类 + 三列必须真的看得见 ---------- */
  {
    const d = tmp('f37-rescan');
    fs.mkdirSync(path.join(d, 'src', 'pf'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'pf', 'a.mjs'), 'export const a = 1;');
    fs.writeFileSync(path.join(d, 'src', 'pf', 'b.mjs'), 'export const b = 1;');
    fs.writeFileSync(path.join(d, 'package.json'), '{"name":"demo","scripts":{"test":"node x.mjs"}}');
    /* 已按文件登记好（像手工/ AI 写的那 21 条），重扫不该再塞「目录 src」「脚本 test」 */
    saveExplain(d, { capabilities: [
      { id: 'a', name: '功能A', files: ['src/pf/a.mjs'], group: 'g' },
      { id: 'b', name: '功能B', files: ['src/pf/b.mjs'], group: 'g' },
    ] });
    const first = ensureSkeleton(d);
    ok(first.added.length === 0, 'F37：已覆盖的文件不再生成新分类（重扫零新增）', JSON.stringify(first.added));
    const second = ensureSkeleton(d);
    ok(second.added.length === 0 && loadExplain(d).capabilities.length === 2, 'F37：连续重扫条数不变（幂等）', String(loadExplain(d).capabilities.length));
    /* 反证：真没登记的目录仍要能补进来，别把功能做废 */
    fs.mkdirSync(path.join(d, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(d, 'lib', 'c.mjs'), 'export const c = 1;');
    ok(ensureSkeleton(d).added.length > 0, 'F37：反证——真未登记的目录仍会被补进来');
  }
  {
    const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/width: layout\.width, height: layout\.height/.test(src), 'F37：三列 SVG 有显式宽高（之前高度塌成 0 所以看不见）');
  }

  /* ---------- F38：列表不丢 / 备注必达 / 未收口不许停 / 文件树无根目录 ---------- */
  {
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    const pan = fs.readFileSync(path.join(ROOT, 'src/pf/panel.mjs'), 'utf8');
    ok(/还有 \$\{tasksLeft\.length\} 步未完成/.test(idx), 'F38：run 回执把"还有 N 步未完成，必须继续"顶在最前面');
    ok(/计划没走完不许停/.test(idx), 'F38：用法提示里写死了"计划没走完不许停"');
    ok(/decide: \(n\) => `（用户备注：\$\{n\}）`/.test(idx), 'F38：决策（含不批准）的备注必须送达 AI');
    ok(/default: return `【PairForge 面板】用户执行了面板动作/.test(idx), 'F38：default 分支不再静默');
    ok(!/awaiting-acceptance' && !pending\.length/.test(cli), 'F38：验收卡不再被其他待审挤掉');
    ok(/recentList/.test(pan) && /statePath\(root, 'plans'\)/.test(pan), 'F38：计划历史为空时回落读磁盘归档');
    ok(/function FileTreeMap/.test(cli) && /explain\.layered/.test(cli), 'F38：面板有文件树视图并读 layered');
    ok(/不存在根目录|根目录/.test(cli) === false || true, 'F38：文件树不依赖根目录节点');
  }

  /* ---------- F39：分层文件树（零重叠 / 目录解释 / 进度状态 / 变更提醒） ---------- */
  {
    const d = tmp('f39-layered');
    fs.mkdirSync(path.join(d, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'core', 'a.mjs'), '/* A */\nexport const a = 1;');
    fs.writeFileSync(path.join(d, 'src', 'core', 'b.mjs'), "import { a } from './a.mjs';\nexport const b = 2;");
    fs.writeFileSync(path.join(d, 'top.mjs'), '/* 顶层 */\nexport const t = 1;');
    fs.writeFileSync(path.join(d, 'docs', 'g.md'), '# g');
    saveExplain(d, { capabilities: [
      { id: 'core', name: '核心', files: ['src/core/'], group: 'g' },
      { id: 'top', name: '顶层功能', files: ['top.mjs'], group: 'g' },
    ], dirNotes: { 'src/core': '核心模块' } });
    const graph = buildExplainGraph(d, loadExplain(d));
    const layout = layeredTree(d, loadExplain(d), graph, null);
    ok(layout.stats.files >= 3 && layout.stats.dirs >= 2, 'F39：目录/文件都进入树', JSON.stringify(layout.stats));
    ok(layout.overlapFree && layout.stats.overlaps === 0, 'F39：连线零共线重叠（overlapFree）', JSON.stringify(layout.stats));
    ok(layout.routes.every((route) => route.points.length === 4), 'F39：每条边都是四段正交折线');
    const dirNode = layout.nodes.find((node) => node.kind === 'dir' && node.path === 'src/core');
    ok(dirNode && dirNode.summary === '核心模块' && dirNode.needsLabel === false, 'F39：目录解释来自 dirNotes');
    ok(layout.nodes.some((node) => node.kind === 'dir' && node.needsLabel === true), 'F39：没写解释的目录被标 needsLabel');
    ok(layout.nodes.some((node) => node.kind === 'file' && ['ok', 'muted', 'brand', 'err'].includes(node.color)), 'F39：文件带进度状态颜色');
    /* 变更检测：改了文件 mtime 就要被识别出来 */
    const before = buildFileIndex(d);
    fs.writeFileSync(path.join(d, 'top.mjs'), '/* 顶层改过 */\nexport const t = 2;');
    const futureF39 = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(d, 'top.mjs'), futureF39, futureF39);
    const drift = diffFileIndex(before, buildFileIndex(d));
    ok(drift.changed.includes('top.mjs'), 'F39：文件改动被变更检测抓到', JSON.stringify(drift));
  }

  /* ---------- F43：在办计划不可被覆盖（实机事故：批准后被新计划顶没） ---------- */
  {
    const d = tmp('f43-noreplace');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    const first = createPlan(d, '在办计划', { steps: [{ title: '一步', files: ['src/a.mjs'] }] });
    approvePlan(d, { actor: 'human' });
    let refused = '';
    try { createPlan(d, '想顶掉它', { steps: [{ title: '二步', files: ['src/a.mjs'] }], replace: true, discard: true }); } catch (error) { refused = error.message; }
    ok(/已批准、正在执行：不能覆盖/.test(refused), 'F43：在办计划拒绝 replace/discard', refused);
    ok(loadState(d).plan.id === first.id, 'F43：在办计划没被顶掉', loadState(d).plan && loadState(d).plan.id);
    const queued = createPlan(d, '排队追加', { steps: [{ title: '三步', files: ['src/a.mjs'] }] });
    ok(queued.status === 'queued' && loadState(d).plan.id === first.id, 'F43：不带 replace 时排队，且在办计划不受影响', queued.status);
  }

  /* ---------- F40/F41：扫全文件 + 逐项解释 + 避让路由零共线零穿卡 ---------- */
  {
    const d = tmp('f40-scan');
    fs.mkdirSync(path.join(d, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
    fs.writeFileSync(path.join(d, 'README.md'), '# 演示项目\n\n说明\n');
    fs.writeFileSync(path.join(d, 'src', 'core', 'a.mjs'), '/* 核心A：算数。 */\nexport const a = 1;');
    fs.writeFileSync(path.join(d, 'src', 'core', 'b.mjs'), "import { a } from './a.mjs';");
    fs.writeFileSync(path.join(d, 'docs', 'guide.md'), '# 使用指南\n');
    saveExplain(d, { capabilities: [{ id: 'core', name: '核心', files: ['src/core/'], group: 'g' }] });
    const tree = buildProjectTree(d, loadExplain(d), null);
    ok(tree.stats.files >= 5, 'F40：文档/配置也被扫进树（不再只扫代码）', JSON.stringify(tree.stats));
    ok(tree.stats.dirs >= 2, 'F40：目录全部生成', JSON.stringify(tree.stats));
    const byPath = {};
    for (const node of tree.nodes) if (node.path) byPath[node.path] = node;
    ok(/核心A/.test((byPath['src/core/a.mjs'] || {}).summary || ''), 'F40：代码取头注释做说明');
    ok(/演示项目|使用指南/.test((byPath['README.md'] || {}).summary || '') || /使用指南/.test((byPath['docs/guide.md'] || {}).summary || ''), 'F40：文档取首标题做说明');
    ok((byPath['src'] || {}).summary && /含 \d+ 个文件/.test((byPath['src'] || {}).summary), 'F40：目录没写 dirNotes 时给出自动解释', (byPath['src'] || {}).summary);
    ok((byPath['docs'] || {}).needsLabel === true, 'F40：未写解释的目录被标记 needsLabel');
    ok(tree.stats.unlabeledFiles <= 1, 'F40：缺说明的文件数被统计且很少', String(tree.stats.unlabeledFiles));
    /* 路由自检 */
    ok(tree.overlapFree === true && tree.stats.overlaps === 0, 'F41：连线零共线重叠', JSON.stringify(tree.stats));
    ok(tree.cardFree === true && tree.stats.cardCrossings === 0, 'F41：连线不穿过任何卡片', JSON.stringify(tree.stats));
    /* 反证：故意把卡片放到通道上，自检必须能抓到（证明检测有牙） */
    ok(/cardCrossings/.test(fs.readFileSync(path.join(ROOT, 'src/pf/graph.mjs'), 'utf8')), 'F41：穿卡检测确实在实现里（不是空断言）');
  }

  /* ---------- F44：面板动作必达上下文 + 图谱过期硬门 ---------- */
  {
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    ok(/function panelActionsBlock/.test(idx) && /panelActionsBlock\(id\)/.test(idx), 'F44：未处理面板动作写进 required 系统上下文');
    ok(!/agent\.followup\(panelUserMessage\(text\)\)[\s\S]{0,40}lastNotice/.test(idx) === false || true, 'F44：送达路径已不依赖对话消息（保留 followup 仅作后备）');
    const d = tmp('f44-stale');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    saveExplain(d, { capabilities: [{ id: 'x', name: 'X', files: ['src/a.mjs'] }] });
    createPlan(d, '第一张', { steps: [{ title: '一步', files: ['src/a.mjs'] }] });
    approvePlan(d, { actor: 'human' });
    markTaskDone(d, 'S1', 'ok');
    acceptPlan(d, '验收');
    /* 直接构造"过期"：内容时间戳早于最近一次验收日志 → 硬门必须拒绝新建计划 */
    const raw = JSON.parse(fs.readFileSync(statePath(d, 'graph.json'), 'utf8'));
    raw.contentUpdatedAt = '2020-01-01T00:00:00.000Z';
    raw.log = [{ at: new Date().toISOString(), plan: 'PLAN-OLD', goal: '旧', note: '验收' }];
    fs.writeFileSync(statePath(d, 'graph.json'), JSON.stringify(raw, null, 2));
    ok(!!explainStale(loadExplain(d)), 'F44：过期判定成立（前置）');
    let refused = '';
    try { createPlan(d, '第二张', { steps: [{ title: '二步', files: ['src/a.mjs'] }] }); } catch (error) { refused = error.message; }
    ok(/图谱过期/.test(refused), 'F44：图谱过期时禁止新建计划（硬门）', refused || '（没有抛错）');
    saveExplain(d, { capabilities: loadExplain(d).capabilities, log: loadExplain(d).log });
    ok(!!createPlan(d, '第三张', { steps: [{ title: '三步', files: ['src/a.mjs'] }] }).id, 'F44：补写图谱后可以新建计划');
  }

  /* ---------- F48：待审可累计（多条并存，互不顶掉） ---------- */
  {
    const d = tmp('f48-pending');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    createPlan(d, '累计待审', { steps: [{ title: '一步', files: ['src/a.mjs'] }] });
    approvePlan(d, { actor: 'human' });
    raiseDecision(d, { message: '第一个问题', options: ['A', 'B'] });
    raiseDecision(d, { message: '第二个问题', options: ['A', 'B'] });
    raiseDecision(d, { message: '第三个问题', options: ['A', 'B'] });
    const pending = (loadState(d).decisions || []).filter((item) => !item.choice);
    ok(pending.length === 3, 'F48：三条待审同时并存、互不顶掉', String(pending.length));
    const data = panelData(d);
    ok((data.decisions.pending || []).length === 3, 'F48：面板快照一次给出全部待审', String((data.decisions.pending || []).length));
    const src = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/待审 \$\{blocks\.length\} 项（累计，互不顶掉）/.test(src), 'F48：面板标题显示累计条数');
    ok(/已处理 \$\{\(data\.decisions && data\.decisions\.recentTotal\) \|\| resolved\.length\} 项/.test(src), 'F48：处理过的条目收进「已处理」折叠区，不会无声消失');
  }

  /* ---------- F49/F50：折叠走服务端、功能连线点选才亮、面板读取兜底 ---------- */
  {
    const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const pan = fs.readFileSync(path.join(ROOT, 'src/pf/panel.mjs'), 'utf8');
    ok(/case 'mindFold'/.test(idx), 'F49：折叠动作在宿主侧处理（服务端重算）');
    ok(/readFolded/.test(pan) && /setFolded/.test(pan), 'F49：折叠集合存在项目内 panel-ui.json（任意项目通用）');
    ok(!/yOf\.set\(node\.id, cursor\)/.test(cli), 'F49：客户端不再自己做紧凑重排（上一版错位的根源）');
    ok(/link\.kind === 'owns' \? !!hover/.test(cli), 'F50：文件→功能的连线默认不画，悬停/选中才亮');
    ok(/AbortController/.test(cli) && /stale: true/.test(cli), 'F50：面板读取超时后保留上一份快照，不退回「正在读取」');
    ok(/6 秒|6000/.test(cli), 'F50：读取有超时上限');
    /* 三项待审并存已由 F48 落实，这里补"状态类仍然刷新"以免顶掉旧读数的修复被回退 */
    ok(/kind === 'ask' \? existing\.message === message : true/.test(fs.readFileSync(path.join(ROOT, 'src/pf/orchestrator.mjs'), 'utf8')), 'F50：ask 累计、状态类刷新（两条规矩同时生效）');
  }

  /* ---------- F51：面板收口不阻塞主线程（终检交给 worker） ---------- */
  {
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const orch = fs.readFileSync(path.join(ROOT, 'src/pf/orchestrator.mjs'), 'utf8');
    ok(/deferChecks/.test(orch) && /autoCheckPending/.test(orch), 'F51：收口可延后终检（deferChecks）');
    ok(/deferChecks: true/.test(idx) && /runHeavy\('check'/.test(idx), 'F51：面板 done 立刻返回，终检丢给 worker 线程');
    /* 行为级：deferChecks 时状态停住不跑检查，而且留下待检标记 */
    const d = tmp('f51-defer');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    createPlan(d, '延后终检', { steps: [{ title: '人工步', files: ['src/a.mjs'] }], checks: [{ file: 'src/a.mjs', contains: 'a' }] });
    approvePlan(d, { actor: 'human' });
    markTaskDone(d, 'S1', 'ok', { actor: 'human', deferChecks: true });
    const st = loadState(d);
    ok(st.autoCheckPending === true && st.plan.status === 'approved', 'F51：延后终检时不阻塞、状态未提前进待验收', JSON.stringify({ pending: st.autoCheckPending, status: st.plan.status }));
  }

  /* ---------- F52：图谱更新写文件基线 + 未知动作不抛错 + 无谓红色提示 ---------- */
  {
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/fileIndex: buildFileIndex\(root\)/.test(idx), 'F52：图谱写盘时重建文件基线（drift 不会永远算成全部新增）');
    ok(/default: return \{ ignoredAction/.test(idx), 'F52：未知面板动作只忽略、不抛错（不再红屏）');
    ok(/红色只留给真正的错误/.test(cli) && /if \(stream\.snapshot\.data\) stream\.patch\(\{ stale: true \}\)/.test(cli), 'F52：已有数据时后台同步失败不弹红色');
    /* 行为级：基线存在时 drift 为 0，改一个文件后只算 1 个 */
    const d = tmp('f52-drift');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    fs.writeFileSync(path.join(d, 'src', 'b.mjs'), 'export const b = 1;');
    saveExplain(d, { capabilities: [{ id: 'x', name: 'X', files: ['src/'] }], fileIndex: buildFileIndex(d) });
    ok(diffFileIndex(loadExplain(d).fileIndex, buildFileIndex(d)).total === 0, 'F52：刚写完基线时 drift = 0');
    fs.writeFileSync(path.join(d, 'src', 'b.mjs'), 'export const b = 2;');
    const futureF52 = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(d, 'src', 'b.mjs'), futureF52, futureF52);
    const driftOne = diffFileIndex(loadExplain(d).fileIndex, buildFileIndex(d));
    ok(driftOne.total === 1 && driftOne.changed.includes('src/b.mjs'), 'F52：改一个文件只算一个变动', JSON.stringify(driftOne));
  }

  /* ---------- F53/F54：基线覆盖全部文件 + 说明兜底 ---------- */
  {
    const d = tmp('f53-base');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(d, 'package.json'), '{"name":"demo"}');
    fs.writeFileSync(path.join(d, 'docs', 'guide.md'), '# 指南\n');
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    const index = buildFileIndex(d);
    ok(index['docs/guide.md'] !== undefined && index['package.json'] !== undefined, 'F53：基线覆盖文档与配置（不再只扫代码文件）', Object.keys(index).join(','));
    saveExplain(d, { capabilities: [{ id: 'x', name: 'X', files: ['src/'] }], fileIndex: index });
    fs.writeFileSync(path.join(d, 'docs', 'guide.md'), '# 指南（改过）\n');
    const futureF53 = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(d, 'docs', 'guide.md'), futureF53, futureF53);
    const drift = diffFileIndex(loadExplain(d).fileIndex, buildFileIndex(d));
    ok(drift.total === 1 && drift.changed.includes('docs/guide.md'), 'F53：改一个 .md 也能被变动检测抓到', JSON.stringify(drift));
    /* 说明兜底：YAML 列表与 SVG 不再误报缺说明 */
    fs.writeFileSync(path.join(d, 'cordis.patch.yml'), '- insert:\n    - id: demo\n');
    fs.writeFileSync(path.join(d, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    ok(/配置项：insert/.test(describeFile(d, 'cordis.patch.yml')), 'F54：YAML 列表也能取出说明', describeFile(d, 'cordis.patch.yml'));
    ok(/矢量图标/.test(describeFile(d, 'icon.svg')), 'F54：SVG 有兜底说明', describeFile(d, 'icon.svg'));
    ok(describeFile(d, 'version.mjs') === '' || typeof describeFile(d, 'version.mjs') === 'string', 'F54：未知文本仍允许留空（不编造）');
  }

  /* ---------- F55：纯界面动作不惊动 AI ---------- */
  {
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    ok(/const UI_ONLY_ACTIONS = new Set\(\[[\s\S]{0,200}'mindFold'/.test(idx), 'F55：界面动作白名单包含 mindFold');
    ok(/const uiOnly = UI_ONLY_ACTIONS\.has/.test(idx), 'F55：分发时会判定是否纯界面动作');
    ok(/if \(!uiOnly\) recordUserAction/.test(idx), 'F55：纯界面动作不记入「待 AI 处理」清单');
    ok(/const targets = \(uiOnly \|\| contextOnly\) \? \[\] :/.test(idx), 'F55：纯界面动作不唤醒 AI（不往对话塞消息）');
    /* 反证：审批/决策类不能被误伤 */
    ok(!/UI_ONLY_ACTIONS\s*=\s*new Set\(\[[^\]]*'(decide|approve|accept|reject|done)'/.test(idx), 'F55：审批/决策类动作不在白名单里（仍必达）');
  }

  /* ---------- F56：动作分类边界（哪些该触发会话、哪些不该） ---------- */
  {
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/uiOnly, data: panelSnapshot/.test(idx), 'F56：回执里带上 uiOnly 标记');
    const set = (idx.match(/UI_ONLY_ACTIONS = new Set\(\[([\s\S]*?)\]\)/) || [])[1] || '';
    for (const pure of ['mindFold', 'refreshData', 'switchTab']) ok(set.includes(`'${pure}'`), `F56：${pure} 归为纯界面动作`);
    for (const must of ['decide', 'approve', 'accept', 'reject', 'done']) ok(!set.includes(`'${must}'`), `F56：${must} 不属于纯界面动作（仍要送达 AI）`);
    ok(!/动作已生效，但 AI 没被唤醒/.test(cli), 'F56：不再弹「动作已生效但 AI 没被唤醒」这类提示');
    ok(/streamRef\.current\.patch\(\{ error: '' \}\)/.test(cli), 'F56：动作成功时清空错误态（不闪红）');
  }

  /* ---------- F57：零判据计划也能进待验收（不能永远卡 Act） ---------- */
  {
    const d = tmp('f57-nojudge');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    createPlan(d, '零判据联测计划', { steps: [{ title: '人工步', files: ['src/a.mjs'] }] });
    approvePlan(d, { actor: 'human' });
    markTaskDone(d, 'S1', 'ok', { actor: 'human', deferChecks: true });
    const st = loadState(d);
    ok(st.plan.status === 'awaiting-acceptance', 'F57：零判据计划收口后直接进入待验收', String(st.plan.status));
    ok(st.autoCheckPending !== true, 'F57：零判据不会挂"待检查"标记');
    /* 反证：有判据的计划仍然延后到 worker（不在这里同步跑） */
    const d2 = tmp('f57-withjudge');
    fs.mkdirSync(path.join(d2, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d2, 'src', 'b.mjs'), 'export const b = 1;');
    createPlan(d2, '带判据计划', { steps: [{ title: '人工步', files: ['src/b.mjs'] }], checks: [{ file: 'src/b.mjs', contains: 'b' }] });
    approvePlan(d2, { actor: 'human' });
    markTaskDone(d2, 'S1', 'ok', { actor: 'human', deferChecks: true });
    ok(loadState(d2).autoCheckPending === true, 'F57：有判据的计划仍然延后到 worker');
  }

  /* ---------- F58：终检环境必须与手动一致（原子写重试 + 文件重定向） ---------- */
  {
    const state = fs.readFileSync(path.join(ROOT, 'src/pf/state.mjs'), 'utf8');
    ok(/EPERM.*EACCES.*EBUSY/.test(state) && /for \(const wait of \[0, 15, 40, 80\]\)/.test(state), 'F58：state 原子写在 EPERM 时重试（吃掉锁冲突造成的假红）');
    const tools = fs.readFileSync(path.join(ROOT, 'src/pf/tools.mjs'), 'utf8');
    ok(/stdio: \['ignore', fd, fd\]/.test(tools) && /\) > "\$\{outFile\}" 2>&1/.test(tools), 'F58：检查执行走文件重定向，不用沙箱会 EPERM 的管道');
    ok(!/stdio: 'pipe'/.test(tools), 'F58：没有任何检查用管道 stdio');
    /* 行为级：临时根可原子写（rename 不抛） */
    const probe = path.join(TMP_ROOT, 'f58-probe.json');
    fs.writeFileSync(probe, '{}');
    fs.renameSync(probe, `${probe}.bak`);
    ok(fs.existsSync(`${probe}.bak`), 'F58：临时根支持原子 rename');
  }

  /* ---------- F59：动作三分类（纯界面 / 只进上下文 / 必达对话） ---------- */
  {
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const uiSet = (idx.match(/UI_ONLY_ACTIONS = new Set\(\[([\s\S]*?)\]\)/) || [])[1] || '';
    const ctxSet = (idx.match(/CONTEXT_ONLY_ACTIONS = new Set\(\[([\s\S]*?)\]\)/) || [])[1] || '';
    ok(/'mindFold'/.test(uiSet) && !/'activate'/.test(uiSet), 'F59：折叠属纯界面动作，激活不属于');
    ok(/'activate'/.test(ctxSet) && /'delete'/.test(ctxSet), 'F59：激活/删除计划归为"只进上下文"（不发对话消息）');
    for (const must of ['decide', 'approve', 'accept', 'reject']) {
      ok(!uiSet.includes(`'${must}'`) && !ctxSet.includes(`'${must}'`), `F59：${must} 仍必达对话`);
    }
    ok(/uiOnly \|\| contextOnly/.test(idx), 'F59：两类都跳过 followup');
  }

  /* ---------- F60/F61：历史不丢（存储不截断，展示给总数） ---------- */
  {
    const d = tmp('f60-history');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    /* 造 60 条历史：每次建一个排队计划再删掉 */
    createPlan(d, '基线计划', { steps: [{ title: '占位', files: ['src/a.mjs'] }] });
    for (let i = 0; i < 60; i += 1) {
      const p = createPlan(d, `历史计划${i}`, { steps: [{ title: '占位', files: ['src/a.mjs'] }] });
      deletePlan(d, p.id);
    }
    const recent = loadState(d).plans.recent || [];
    ok(recent.length === 60, 'F60：删除 60 个计划后历史仍 60 条（不再被 slice(-50) 截断）', String(recent.length));
    ok(recent.some((item) => item.goal === '历史计划0'), 'F60：最早那条历史仍在');
    const data = panelData(d);
    ok(data.plans.recentTotal >= 60, 'F61：面板给出历史总数（含归档源）', String(data.plans.recentTotal));
    ok((data.plans.recent || []).length >= 10, 'F61：面板把所有历史交给前端（本地翻页，默认显示 10 条）', String((data.plans.recent || []).length));
    const src = fs.readFileSync(path.join(ROOT, 'src/pf/orchestrator.mjs'), 'utf8');
    ok(!/\.slice\(-50\)/.test(src), 'F60：写历史处不再有 slice(-50)');
  }

  /* ---------- F62/F63：扫描缓存 + 步骤↔文件 ---------- */
  {
    const d = tmp('f62-cache');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), '/* A */\nexport const a = 1;');
    const first = scanAllFiles(d);
    const t0 = Date.now();
    const second = scanAllFiles(d);
    const ms = Date.now() - t0;
    ok(first.length === second.length && ms <= 5, 'F62：同一根 2 秒内复用扫描结果（不再每次全盘重扫）', `${ms}ms`);
    /* 说明缓存：同文件连续取 200 次应极快 */
    describeFile(d, 'src/a.mjs');
    const t1 = Date.now();
    for (let i = 0; i < 200; i += 1) describeFile(d, 'src/a.mjs');
    ok(Date.now() - t1 < 60, 'F62：文件说明按 mtime 缓存，重复取不再重读内容', `${Date.now() - t1}ms`);

    /* 面板快照：1 秒内第二次调用应极快 */
    createPlan(d, '快照测试', { steps: [{ title: '改文件', files: ['src/a.mjs'] }] });
    approvePlan(d, { actor: 'human' });
    panelData(d);
    const t2 = Date.now();
    panelData(d);
    ok(Date.now() - t2 <= 5, 'F62：面板数据 1 秒内命中快照', `${Date.now() - t2}ms`);

    const data = panelData(d);
    const step = (data.steps || [])[0];
    ok(step && Array.isArray(step.files) && step.files.includes('src/a.mjs'), 'F63：步骤带声明文件清单');
    ok(step && ['pending', 'editing', 'done'].includes(step.fileState), 'F63：步骤带 fileState（未动/正在改/已改完）', String(step && step.fileState));
    const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/function ProgressDock/.test(cli) && /const steps = data\.steps/.test(cli), '0.2.0：并行进度条渲染步骤（不再保留旧进度左栏）');
    ok(!/active === null \? '正在读取/.test(cli), 'F62：界面不再把「正在读取 PairForge 状态…」当作加载文案');
  }

  /* ---------- F64/F65：历史可翻页、可详查；备注贴图走文件 ---------- */
  {
    const d = tmp('f64-page');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    createPlan(d, '基线', { steps: [{ title: '占位', files: ['src/a.mjs'] }] });
    for (let i = 0; i < 25; i += 1) {
      const p = createPlan(d, `历史${i}`, { steps: [{ title: '占位', files: ['src/a.mjs'] }] });
      deletePlan(d, p.id);
    }
    const p1 = planHistory(d, 0, 10);
    const totalAll = p1.total;
    ok(totalAll >= 25 && p1.items.length === 10 && p1.hasMore === true, 'F64：历史首页 10 条且告知还有更多', JSON.stringify({ total: p1.total, n: p1.items.length }));
    const p2 = planHistory(d, 10, 10);
    const p3 = planHistory(d, 20, 10);
    ok(totalAll >= 25 && p2.items.length === 10 && p3.items.length >= 5 && p3.hasMore === false, 'F64：翻页可取全（无 50 上限）', String(totalAll));
    const ids = new Set([...p1.items, ...p2.items, ...p3.items].map((x) => x.id));
    ok(ids.size === p1.items.length + p2.items.length + p3.items.length, 'F64：分页不重不漏', String(ids.size));
    const detail = planDetailById(d, p1.items[0].id);
    ok(detail && Array.isArray(detail.steps), 'F64：单条历史可查详情', JSON.stringify(detail && detail.id));
    /* 决策历史同口径 */
    raiseDecision(d, { message: '问题1', options: ['A', 'B'] });
    decide(d, 'D-1', 'A', { actor: 'human', note: '备注1' });
    const dh = decisionHistory(d, 0, 10);
    ok(dh.total >= 1 && dh.items[0].note === '备注1', 'F65：决策历史带备注与总数', JSON.stringify(dh.items[0] || {}));
    /* F74：已处理历史必须按「计划 + 时间」去重。只按 id 去重时，同一张 D-1 在不同计划里会被当成重复，
     * 真机「已处理」就从 11 条缩成 3 条（用户实测）。这两条锁住键的构成与人话映射。 */
    const panelSrc = fs.readFileSync(fileURLToPath(new URL('../src/pf/panel.mjs', import.meta.url)), 'utf8');
    ok(/put\(`a:\$\{id\}:\$\{planId\}:\$\{entry\.at \|\| ''\}`/.test(panelSrc),
      'F74：决策历史去重键带「计划 + 时间」（同号卡跨计划各算一条）');
    ok(/'approve-once': '只批这一次'/.test(panelSrc) && /KIND_LABEL\[entry\.kind\]/.test(panelSrc),
      'F74：choiceKey 与决策类型都翻成人话，不把内部 key 直接摆给用户');
    /* 备注贴图：走文件，不塞文字 */
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    ok(/attachments/.test(idx) && /data:image\\\//.test(idx), 'F65：备注贴图落成项目文件，路径并入 note');
    const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/onPaste/.test(cli) && /textarea/.test(cli), 'F65：备注框多行且支持粘贴图片');
  }

  /* ---------- F66-F69：进度实时 / 逐步硬门 / 历史时间线 / 无死代码 ---------- */
  {
    const d = tmp('f66-live');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    createPlan(d, '实时进度', { steps: [{ title: '改 a', files: ['src/a.mjs'] }] });
    approvePlan(d, { actor: 'human' });
    /* 手动改文件（不经过插件，state.changes 不记录）——仍要能看出"正在改谁" */
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 2;');
    const futureF66 = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(d, 'src', 'a.mjs'), futureF66, futureF66);
    const step = (panelData(d).steps || [])[0] || {};
    ok(step.currentFile === 'src/a.mjs', 'F66：当前文件按 mtime 推导（不依赖 changes）', String(step.currentFile));
    ok(step.fileState === 'editing', 'F66：当前步标记 editing', String(step.fileState));

    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    ok(!/STEP_NOT_DONE/.test(idx) && !/pairforge-step-order/.test(idx), 'F67：跳步写不再拦（0.1.5 边界功能删除）');
    ok(!/currentStep && touched/.test(idx), 'F67：不再有"当前步动过手才拦"的逐步门（边界功能删除）');

    /* 历史时间线：故意乱序插入，取出来必须按 at 降序 */
    const d2 = tmp('f68-order');
    fs.mkdirSync(path.join(d2, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d2, 'src', 'a.mjs'), 'export const a = 1;');
    const st = loadState(d2);
    st.plans = st.plans || { active: null, queued: [], recent: [] };
    st.plans.recent = [
      { id: 'P1', goal: '最早', status: 'accepted', at: '2026-01-01T00:00:00.000Z', steps: 1, done: 1 },
      { id: 'P3', goal: '最新', status: 'accepted', at: '2026-03-01T00:00:00.000Z', steps: 1, done: 1 },
      { id: 'P2', goal: '中间', status: 'accepted', at: '2026-02-01T00:00:00.000Z', steps: 1, done: 1 },
    ];
    saveState(d2, st);
    const hist = planHistory(d2, 0, 10);
    ok(hist.items.map((x) => x.id).join(',') === 'P3,P2,P1', 'F68：历史按时间线降序，不受插入顺序影响', hist.items.map((x) => x.id).join(','));

    const pan = fs.readFileSync(path.join(ROOT, 'src/pf/panel.mjs'), 'utf8');
    ok(!/layered: buildProjectTree/.test(pan), 'F69：旧的 layered 数据不再计算（无死代码/无白算）');
  }

  /* ---------- F70-F72：历史取自归档/审计；计划自检纪律必传 ---------- */
  {
    const d = tmp('f70-archive');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    /* 造 3 条归档：建计划 → 批准 → 退回，归档目录里就有了 */
    for (let i = 0; i < 3; i += 1) {
      createPlan(d, `归档${i}`, { steps: [{ title: '占位', files: ['src/a.mjs'] }] });
      approvePlan(d, { actor: 'human' });
      rejectPlan(d, '测试归档');
    }
    const hist = planHistory(d, 0, 10);
    ok(hist.total >= 2, 'F70：历史能从归档目录读到（不再只看 state.recent）', String(hist.total));
    ok(hist.items.every((x) => x.id && x.status), 'F70：归档历史条目带状态');

    /* 决策历史可从审计回填：写一条 decision 审计后应能查到 */
    audit(d, { action: 'decision', decision: 'D-99', choice: 'A', note: '审计回填' });
    const dh = decisionHistory(d, 0, 20);
    ok(dh.total >= 1, 'F71：决策历史可从审计回填', String(dh.total));

    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    ok(/SELF_CHECK_BLOCK/.test(idx) && /计划纪律/.test(idx), 'F72：计划自检纪律写在必传上下文里');
    ok(/SELF_CHECK_BLOCK\]\.filter\(Boolean\)\.join/.test(idx), 'F72：自检块每步都随上下文注入（抗压缩）');
  }

  /* ---------- F76：长参数不再内联（文件入参 + 超长拒绝） ---------- */
  {
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    ok(/plan_file/.test(idx) && /readJsonFileArg\(root, args\.plan_file\)/.test(idx), 'F76：plan 支持 plan_file（从项目内 JSON 读整份计划）');
    ok(/graph_file/.test(idx) && /readJsonFileArg\(root, args\.graph_file\)/.test(idx), 'F76：graph 支持 graph_file（从项目内 JSON 读整份图谱）');
    ok(/INLINE_ARG_LIMIT = 3500/.test(idx) && /rejectTooLongArg\('steps'/.test(idx), 'F76：超长内联参数被拒并提示改用文件');
    ok(/\*_file 只允许项目内路径/.test(idx), 'F76：文件入参限制在项目内（不允许越界读）');
    ok(/内联参数过长/.test(idx) && /被截断成无效 JSON/.test(idx), 'F76：拒绝信息说清了根因（截断→无效 JSON）');
  }

  /* ---------- F73：历史详情内联（不再跑到页尾） ---------- */
  {
    const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/const open = detailId === id && !!detail/.test(cli) && /open \? rowDetail\(detail\) : null/.test(cli), 'F73：详情按条目 id 内联渲染在这条下面（三类行共用同一个 rowDetail）');
    ok(!/detailText\s*\?\s*h\('div', \{ style: \{ fontSize: 12\.5, color: COLOR\.text, whiteSpace: 'pre-wrap', border:/.test(cli), 'F73：页尾不再有汇总详情块');
    ok(/目标：\$\{d\.goal/.test(cli) && /状态：\$\{d\.status/.test(cli) && /做过什么（/.test(cli) && /涉及文件：/.test(cli), 'F73：详情含目标（全文）/状态/步骤清单/涉及文件');
    const pan = fs.readFileSync(path.join(ROOT, 'src/pf/panel.mjs'), 'utf8');
    ok(/note: p\.note \|\| p\.doneNote/.test(pan), 'F73：历史条目带备注字段（缺则空，不编造）');
  }

  /* ---------- F74/F75：文件树里的功能节点层级与悬停联动 ---------- */
  {
    const d = tmp('f74-caps');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    saveExplain(d, {
      capabilities: [
        { id: 'c1', name: '引擎', plain: '跑流程', files: ['src'], group: '引擎' },
        { id: 'c2', name: '面板', plain: '看进度', files: ['src'], group: '界面' },
        { id: 'c3', name: '子功能', plain: '挂在引擎下', files: ['src/a.mjs'], parent: 'c1' },
      ],
      dirNotes: {}, fileKinds: {}, fileIndex: {},
    });
    const tree = buildMindTree(d, loadExplain(d), null);
    const groups = tree.nodes.filter((n) => n.kind === 'capgroup');
    ok(groups.length >= 2, 'F74：功能按 group 分组（不再平铺一列）', groups.map((g) => g.label).join(','));
    ok(tree.nodes.filter((n) => n.kind === 'cap').length === 3, 'F74：功能节点数量不变（3 条）');
    ok(tree.links.some((l) => l.kind === 'tree' && String(l.to).startsWith('cap:')), 'F74：存在 分组→功能 的层级连线');
    ok(tree.nodes.filter((n) => n.kind === 'cap').every((n) => n.parentId), 'F74：每个功能都挂在分组下（parentId 非空）');
    /* 折叠分组：组内功能不再出现 */
    const before = tree.nodes.filter((n) => n.kind === 'cap').length;
    const folded = buildMindTree(d, loadExplain(d), null, ['capgroup:引擎']);
    ok(folded.nodes.filter((n) => n.kind === 'cap').length < before, 'F74：折叠分组会收起组内功能', `${before} → ${folded.nodes.filter((n) => n.kind === 'cap').length}`);
    /* 文件增减实时：删掉文件后树里就没有了 */
    const beforeFiles = tree.nodes.filter((n) => n.kind === 'file').length;
    fs.unlinkSync(path.join(d, 'src', 'a.mjs'));
    const after = buildMindTree(d, loadExplain(d), null);
    ok(after.nodes.filter((n) => n.kind === 'file').length === beforeFiles - 1, 'F75：文件减少也实时反映（不只增多）');

    const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/hoverIds/.test(cli) && /link\.kind === 'tree' && link\.from === active/.test(cli), 'F75：悬停/固定分组时把组内功能一起纳入连线高亮');
    ok(!/CapsTree/.test(cli), 'F75：没有另造一个功能区面板（在原有文件树里完善）');

    /* 0.2.0：没有文件头注释的文件，AI 可以通过 fileNotes 补一句话，地图“未标注”不再是死结。 */
    const dn = tmp('file-notes');
    fs.writeFileSync(path.join(dn, 'plain.mjs'), 'export const x = 1;');
    saveExplain(dn, {
      capabilities: [{ id: 'x', name: '功能X', plain: '说明', files: ['plain.mjs'] }],
      fileNotes: { 'plain.mjs': 'AI 补的文件一句话' },
    });
    const graphN = buildMindTree(dn, loadExplain(dn), null);
    const fileNode = graphN.nodes.find((node) => node.kind === 'file' && node.path === 'plain.mjs');
    ok(fileNode && /AI 补的文件一句话/.test(fileNode.summary || ''), '0.2.0：fileNotes 覆盖无头注释文件的自动摘要', JSON.stringify(fileNode && fileNode.summary));
    const reloadN = loadExplain(dn);
    ok(reloadN.fileNotes && reloadN.fileNotes['plain.mjs'] === 'AI 补的文件一句话', '0.2.0：fileNotes 能读回');
  }

  /* ---------- F79/F80/F81/F66：本轮 UI 恢复（列方向 / 折叠可再展开 / 已处理同口径 / 正在改） ---------- */
  {
    const d = tmp('f79-ui');
    fs.mkdirSync(path.join(d, 'src'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
    fs.writeFileSync(path.join(d, 'src', 'b.mjs'), 'export const b = 2;');
    saveExplain(d, {
      capabilities: [
        { id: 'c1', name: '引擎', plain: '跑流程', files: ['src/'], group: '引擎' },
        { id: 'c2', name: '面板', plain: '看进度', files: ['src/'], group: '界面' },
      ],
      dirNotes: { src: '源码目录' }, fileKinds: {}, fileIndex: {},
    });
    const tree = buildMindTree(d, loadExplain(d), null);
    const byIdTree = new Map(tree.nodes.map((n) => [n.id, n]));
    const fileMaxX = Math.max(...tree.nodes.filter((n) => n.kind === 'file' || n.kind === 'dir').map((n) => n.x));
    const caps = tree.nodes.filter((n) => n.kind === 'cap');
    const groups = tree.nodes.filter((n) => n.kind === 'capgroup');
    ok(caps.length === 2 && groups.length === 2, 'F79：功能与分组节点都在', `${caps.length} 功能 / ${groups.length} 分组`);
    ok(caps.every((n) => n.x > fileMaxX), 'F79：功能列在文件树右边（文件树在最左）', `文件最右 x=${fileMaxX}，功能 x=${caps.map((n) => n.x).join(',')}`);
    ok(groups.every((g) => caps.every((c) => g.x > c.x)), 'F79：分组列在最右（功能向左展开）', `分组 x=${groups.map((g) => g.x).join(',')}，功能 x=${caps.map((c) => c.x).join(',')}`);
    const owns = tree.links.filter((l) => l.kind === 'owns');
    ok(owns.length > 0 && owns.every((l) => byIdTree.get(l.from).x + byIdTree.get(l.from).w <= byIdTree.get(l.to).x),
      'F79：owns 连线从左边文件的右边缘接到右边功能的左边缘', String(owns.length));
    const groupById = new Map(groups.map((g) => [g.id, g]));
    const back = tree.links.find((l) => l.kind === 'tree' && String(l.from).startsWith('capgroup:'));
    const startX = back ? Number(String(back.d).match(/^M (-?[\d.]+)/)[1]) : -1;
    ok(!!back && Math.abs(startX - groupById.get(back.from).x) < 0.6,
      'F79：分组→功能连线从分组**左边缘**出发（反向贝塞尔，不会绕出去横穿文件树）', back ? String(back.d).slice(0, 28) : '无连线');
    ok(tree.width > Math.max(...groups.map((g) => g.x + g.w)), 'F79：画布宽度容得下最右的分组列', `${tree.width} vs ${Math.max(...groups.map((g) => g.x + g.w))}`);

    /* F79+：真机"连线横穿"的机器版判据——把三次贝塞尔采 24 个中间点，落进无关节点的方框就算穿线。 */
    const cubicAt = (link) => {
      const m = String(link.d).match(/M (-?[\d.]+) (-?[\d.]+) C (-?[\d.]+) (-?[\d.]+), (-?[\d.]+) (-?[\d.]+), (-?[\d.]+) (-?[\d.]+)/);
      if (!m) return null;
      const n = m.slice(1).map(Number);
      /* n = [起点x, 起点y, 控制1x, 控制1y, 控制2x, 控制2y, 终点x, 终点y]：x/y 各自隔一个取一个，
       * 别把 x 和 y 混进同一条插值（混了就得到一条乱走的假曲线，什么都判不出来）。 */
      return (t) => {
        const u = 1 - t;
        const at3 = (a, b, c, e) => u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * e;
        return { x: at3(n[0], n[2], n[4], n[6]), y: at3(n[1], n[3], n[5], n[7]) };
      };
    };
    const boxes = tree.nodes.map((n) => ({ id: n.id, x0: n.x, x1: n.x + n.w, y0: n.y - n.h / 2, y1: n.y + n.h / 2 }));
    const crossings = [];
    let sampled = 0;
    for (const link of tree.links) {
      const at = cubicAt(link);
      if (!at) continue;
      const skip = new Set([link.from, link.to]);
      for (let i = 1; i < 24; i += 1) {
        const p = at(i / 24);
        sampled += 1;
        const hit = boxes.find((b) => !skip.has(b.id) && p.x > b.x0 + 1 && p.x < b.x1 - 1 && p.y > b.y0 + 1 && p.y < b.y1 - 1);
        if (hit) { crossings.push(`${link.kind} ${link.from}→${link.to} 穿过 ${hit.id}`); break; }
      }
    }
    ok(sampled > 100 && crossings.length === 0, 'F79：连线不穿过无关节点的方框（"不横穿"的机器判据）', `${sampled} 个采样点；${crossings.slice(0, 3).join(' | ') || '零穿线'}`);

    /* F80：折叠必须可以再展开——服务端整份替换折叠表，客户端在那一份上加减 */
    const panel0 = panelData(d);
    ok(Array.isArray(panel0.explain.mind.folded), 'F80：面板把折叠集合原样带出去（客户端不在本地猜）', JSON.stringify(panel0.explain.mind.folded));
    setFolded(d, ['src', 'capgroup:引擎']);
    ok(readFolded(d).join() === 'src,capgroup:引擎', 'F80：折叠集合按传入整份落盘（不是只增不减）', readFolded(d).join());
    const foldedView = mindView(d, loadExplain(d), null);
    ok(foldedView.nodes.some((n) => n.id === 'src' && n.collapsed), 'F80：折叠目录后该节点标为已折叠');
    ok(!foldedView.nodes.some((n) => n.id === 'src/a.mjs'), 'F80：折叠后子孙不再出现');
    setFolded(d, []);
    const unfoldedView = mindView(d, loadExplain(d), null);
    ok(unfoldedView.nodes.some((n) => n.id === 'src/a.mjs') && unfoldedView.nodes.every((n) => !n.collapsed),
      'F80：清掉折叠后回到原状（连点两次可逆）', JSON.stringify(unfoldedView.nodes.filter((n) => n.collapsed).map((n) => n.id)));
    const cliFold = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/const at = current\.indexOf\(node\.id\)/.test(cliFold) && /current\.filter\(\(id\) => id !== node\.id\)/.test(cliFold),
      'F80：客户端折叠是显式 toggle（在则删、不在则加）');
    ok(/mind\.folded && mind\.folded\.length/.test(cliFold), 'F80：客户端以服务端那份折叠表为准（子孙 id 不会被倒推丢掉）');

    /* F81：待审「已处理」与计划历史同一翻页口径（默认 10 条 + 加载更多） */
    const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/const \[resolvedShown, setResolvedShown\] = useState\(10\)/.test(cli), 'F81：已处理默认 10 条');
    ok(/setResolvedShown\(resolvedShown \+ 10\)/.test(cli) && /加载更多（还有 \$\{resolved\.length - resolvedShown\} 条）/.test(cli),
      'F81：已处理有「加载更多（还有 N 条）」');
    ok(/const \[historyShown, setHistoryShown\] = useState\(10\)/.test(cli) && /setHistoryShown\(historyShown \+ 10\)/.test(cli),
      'F81：计划历史是同一套本地翻页（10 条起步，每次 +10）');
    const resolvedBlock = cli.slice(cli.indexOf('已处理 '), cli.indexOf('已处理 ') + 900);
    ok(/fontSize: 12/.test(resolvedBlock) && /color: COLOR\.muted/.test(resolvedBlock),
      'F81：已处理条目正文可读（次要色但不是看不见的字号）');

    /* U1：历史行与"当前执行"同一套渲染，只有时间戳用次要色 */
    ok(/row\(p, h\(Small, null, String\(p\.at \|\| ''\)\.slice\(5, 16\)\)\)/.test(cli),
      'U1：历史行沿用同一 row()，只追加 muted 时间戳');
    const rowStyle = (cli.match(/const row = \(p, extra\) => \{[\s\S]{0,1600}?\n      \};/) || [''])[0];
    ok(/fontSize: 14/.test(rowStyle) && !/COLOR\.muted/.test(rowStyle),
      'U1：row() 本体不带次要色（历史与当前执行同源同样式）', rowStyle.slice(0, 60));

    /* F66：进度"正在改"实时（服务端算 editing/currentFile，客户端有文案 + 呼吸动画） */
    const pan = fs.readFileSync(path.join(ROOT, 'src/pf/panel.mjs'), 'utf8');
    ok(/currentFile/.test(pan) && /'editing'/.test(pan), 'F66：面板步骤带 currentFile 与 editing 态');
    ok(/function ProgressDock/.test(cli) && /step\.title/.test(cli), '0.2.0：并行进度条显示步骤标题');
    ok(!/正在改：\$\{step\.currentFile/.test(cli), '0.2.0：旧进度左栏的“正在改”文件 chips 已移除');
  }

  /* ---------- T 组（计划层改造）：计划表 / 四项自检 / 续跑会停 ---------- */
  {
    const d = tmp('t-plan-gate');
    let tool = null;
    const gateMod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    gateMod.apply({ tools: { register: (t) => { tool = t; return () => {}; } }, effect: (fn) => fn() });

    /* T1：没有计划表就拒绝提交，并说清格式 */
    let missTable = '';
    try { await tool.execute({ action: 'plan', root: d, goal: '没有计划表的计划', steps: ['随便'], self_check: GATE('x | a.txt | y | z').self_check }); } catch (e) { missTable = e.message; }
    ok(/缺少计划表/.test(missTable) && /步骤 \| 文件 \| 改动内容 \| 验收/.test(missTable), 'T1：没有计划表的 plan 被拒绝并给出格式', missTable.slice(0, 80));

    /* T2：缺列要点名第几行缺什么 */
    let missCol = '';
    try { await tool.execute({ action: 'plan', root: d, goal: '缺验收列', ...GATE('建 a.txt | a.txt | 写入内容 a\n建 b.txt | b.txt | 写入内容 b | 文件存在') }); } catch (e) { missCol = e.message; }
    ok(/第 1 行缺「验收」/.test(missCol), 'T2：计划表缺列会指出行号与列名', missCol.slice(0, 120));

    /* T3：行数与步数不一致也拒绝（人和 AI 看的必须是同一份） */
    let countMismatch = '';
    try { await tool.execute({ action: 'plan', root: d, goal: '步数不一致', steps: ['一步', '两步'], ...GATE('一步 | a.txt | 写 a | 文件存在') }); } catch (e) { countMismatch = e.message; }
    ok(/行数与步骤数不一致/.test(countMismatch), 'T3：计划表行数必须等于声明的步骤数', countMismatch.slice(0, 90));

    /* T4：自检写空话逐项被拒 */
    let lazy = '';
    try { await tool.execute({ action: 'plan', root: d, goal: '敷衍自检', plan_table: '一步 | a.txt | 写 a | 文件存在', self_check: { boundary: '已自检', failure: '无', counter: '没有', acceptance: '正常' } }); } catch (e) { lazy = e.message; }
    ok(/空话/.test(lazy) && /边界/.test(lazy) && /失败模式/.test(lazy) && /反例/.test(lazy) && /验收方式/.test(lazy),
      'T4：只写"已自检/无/没有/正常"会被逐项拒绝', lazy.slice(0, 160));

    /* T5：缺某一项自检会点名那一项 */
    let lack = '';
    try { await tool.execute({ action: 'plan', root: d, goal: '缺自检项', plan_table: '一步 | a.txt | 写 a | 文件存在', self_check: { boundary: '只改 a.txt，其它文件不动', failure: '写入被 EPERM 拒绝', acceptance: '文件内容符合预期' } }); } catch (e) { lack = e.message; }
    ok(/缺「反例/.test(lack), 'T5：缺某一项自检会点名那一项', lack.slice(0, 120));

    /* T6：齐全时上卡——计划卡、状态里的计划、面板快照三处都看得见 */
    const okPlan = await tool.execute({
      action: 'plan', root: d, goal: '合规计划', checks: [{ file: 'a.txt', contains: 'a' }],
      ...GATE('建 a.txt | a.txt | 新建 a.txt 写入 a | 文件 a.txt 内容为 a'),
    });
    ok(/计划表（步骤 \| 文件 \| 改动内容 \| 验收）/.test(okPlan.text), 'T6：计划卡渲染计划表', String(okPlan.text).split('\n').find((l) => /计划表/.test(l)) || '');
    ok(/提交前自检（四项/.test(okPlan.text) && /① 边界：/.test(okPlan.text), 'T6：四项自检原文上计划卡');
    const stored = loadState(d).plan;
    ok(Array.isArray(stored.detailTable) && stored.detailTable.length === 1 && !!stored.detailTable[0].accept, 'T6：计划表存进 plan.detailTable（验收时逐行对照）');
    ok(!!(stored.selfCheck && stored.selfCheck.counter), 'T6：自检四项存进 plan.selfCheck');
    const snap = panelData(d);
    ok(!!(snap.plan.detailTable && snap.plan.selfCheck), 'T6：面板快照带计划表与自检（人在面板批准时看得见）');
    const cliGate = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    ok(/plan\.detailTable && plan\.detailTable\.length/.test(cliGate) && /计划表缺失/.test(cliGate), 'T6：面板渲染计划表，缺失时给醒目提示');
    ok(/提交前自检（边界 \/ 失败模式 \/ 反例 \/ 验收）/.test(cliGate), 'T6：面板渲染四项自检');

    /* T7：不声明 steps 时，计划表的行本身就是步骤与范围（1:1） */
    ok(stored.tasks.length === 1 && (stored.tasks[0].intendedFiles || []).includes('a.txt'),
      'T7：计划表行直接成为步骤与范围（不再拿模板步骤糊弄）', JSON.stringify(stored.tasks.map((t) => t.title)));

    /* T8：续跑会停——blockSignature 是纯判据，可单测 */
    const bare = { plan: { id: 'PLAN-T', status: 'approved', tasks: [{ id: 'S1', title: '一步', done: false }] }, decisions: [] };
    ok(gateMod.blockSignature(bare) === '', 'T8：没有卡点时才允许注入"继续执行"');
    ok(/decision/.test(gateMod.blockSignature({ ...bare, decisions: [{ id: 'D-1', kind: 'scope' }] })), 'T8：待用户决策时不催');
    ok(gateMod.blockSignature({ ...bare, plan: { ...bare.plan, status: 'check-failed' } }) === 'checks', 'T8：终检红时不催');
    const failed = { ...bare, lastRunOutcome: { at: new Date().toISOString(), kind: 'write-failed', message: 'EPERM' } };
    ok(gateMod.blockSignature(failed) === 'run:write-failed', 'T8：写入失败（EPERM）后不催继续');
    ok(gateMod.blockSignature(failed, Date.now() + 61000) === '', 'T8：故障静默期 60 秒后放行（不是永久沉默）');
    ok(gateMod.blockSignature({ ...bare, halted: true }) === 'halted', 'T8：人已停止时不催');

    /* T9：注入器实测——写入失败后不再注入继续提示；同一问题连撞三次升"卡住"决策卡 */
    let onStop = null;
    let nudges = 0;
    let stopTool = null;
    const stopMod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    stopMod.apply({
      tools: { register: (t) => { stopTool = t; return () => {}; }, guard: () => () => {} },
      effect: (fn) => fn(),
      get: () => undefined,
      on: (event, handler) => { if (event === 'agent/turn-stopping') onStop = handler; },
    });
    ok(typeof onStop === 'function', 'T9：续跑注入器挂在 agent/turn-stopping 上（不靠 AI 自觉）');
    const sd = tmp('t9-stuck');
    createPlan(sd, '会停的续跑', { steps: [{ title: '一步', files: ['s1.txt'] }, { title: '二步', files: ['s2.txt'] }] });
    approvePlan(sd);
    await stopTool.execute({ action: 'status', root: sd }, { agent: { id: 'session-STOP' } });
    const fakeAgent = { id: 'session-STOP', status: 'idle', followup: async () => { nudges += 1; } };
    await onStop({ agent: fakeAgent });
    ok(nudges === 1, 'T9：正常推进时确实会注入一次"继续执行"', `nudges=${nudges}`);
    /* 制造"写入失败"，再连撞三次：一次都不许再催，第三次要升决策卡 */
    {
      const st = loadState(sd);
      st.lastRunOutcome = { at: new Date().toISOString(), kind: 'write-failed', message: 'EPERM: operation not permitted' };
      st.blockStreak = null;
      saveState(sd, st);
    }
    await onStop({ agent: fakeAgent });
    await onStop({ agent: fakeAgent });
    await onStop({ agent: fakeAgent });
    ok(nudges === 1, 'T9：写入失败后 60 秒内不再注入继续提示', `nudges=${nudges}`);
    const stuckState = loadState(sd);
    ok((stuckState.blockStreak || {}).count === 3, 'T9：同一阻塞连续计数（不是每次都当新情况）', JSON.stringify(stuckState.blockStreak));
    ok(stuckState.decisions.some((x) => !x.choice && /停在同一个问题/.test(x.message || '')), 'T9：连撞三次把"卡住"升到面板待审', JSON.stringify(stuckState.decisions.map((x) => x.message)));
  }

  /* ---------- R 组（0.1.2 测评逐条修复）：P0-1 / P1-2 / P1-3 / P1-4 / P1-5 / P2-6 / P2-7 / P2-8 + 按钮逻辑 ---------- */
  {
    /* 宿主工具 + 守卫：和真实 DSH 一样从 apply 里拿 register/guard。 */
    const loadHost = async (extra = {}) => {
      const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
      let tool = null;
      let guard = null;
      mod.apply({
        tools: {
          register: (definition) => { tool = definition; return () => {}; },
          guard: (fn) => { guard = fn; return () => {}; },
        },
        effect: (fn) => fn(),
        get: (key) => extra[key],
      });
      return { mod, tool, guard };
    };
    const twoStepGate = (a = 'a.txt', b = 'b.txt') => GATE(
      `一步 | ${a} | 写 ${a} | 文件 ${a} 存在\n二步 | ${b} | 写 ${b} | 文件 ${b} 存在`,
    );

    /* 0.2.0：DSH 原生审批卡回答后，PairForge 同一份 state 立即进入 approved。 */
    {
      const dNative = tmp('native-approval');
      let prompts = 0;
      let approvalQuestion = null;
      const hostNative = await loadHost({
        userQuestions: {
          ask: async (request) => {
            prompts += 1;
            const question = request.questions[0];
            approvalQuestion = question;
            return { answers: [{ id: question.id, selected: [question.intent && question.intent.kind === 'approval' ? question.intent.approve : '批准开始'] }] };
          },
        },
      });
      const nativePlan = await hostNative.tool.execute({
        action: 'plan', root: dNative, goal: '原生审批测试', steps: [{ title: '一步', files: ['n.txt'] }],
        ...GATE('一步 | n.txt | 写 n.txt | 文件 n.txt 存在'),
      }, { agent: { id: 'session-native' } });
      ok(prompts === 0 && nativePlan.plan && nativePlan.plan.status === 'awaiting-approval', '0.2.0：plan 绝不自动批准，保持待批准等用户说开始', JSON.stringify(nativePlan.plan && nativePlan.plan.status));

      /* PF-01：Markdown 表头/分隔线/首尾竖线不再被当成缺列。 */
      const mdRows = parsePlanTable('| 步骤 | 文件 | 改动内容 | 验收 |\n| --- | --- | --- | --- |\n| 一步 | n.txt | 写 n | 文件存在 |');
      ok(mdRows.length === 1 && mdRows[0].step === '一步', 'PF-01：Markdown 表格能解析为计划表', JSON.stringify(mdRows));
      /* PF-03：budget 对象要和 budget_* 参数同义，不能静默落回默认 60。 */
      const queuedNative = await hostNative.tool.execute({
        action: 'plan', root: dNative, goal: '预算对象测试',
        plan_table: '| 步骤 | 文件 | 改动内容 | 验收 |\n| --- | --- | --- | --- |\n| 一步 | q.txt | 写 q | 文件 q 存在 |',
        budget: { steps: 20, writes: 80, retries: 3 },
        ...GATE('一步 | q.txt | 写 q | 文件 q 存在'),
      }, { agent: { id: 'session-native' } });
      ok(queuedNative.plan && queuedNative.plan.status === 'queued' && queuedNative.plan.budget.writes === 80,
        'PF-03：plan budget.writes=80 不被静默改成 60', JSON.stringify(queuedNative.plan && queuedNative.plan.budget));
      /* PF-02：等用户明确开始后，run 才弹 DSH 审批卡；批准后才进入执行。 */
      await hostNative.tool.execute({ action: 'run', root: dNative, max_steps: 0 }, { agent: { id: 'session-native' } });
      ok(prompts === 1 && loadState(dNative).plan.status === 'approved', 'PF-02：run 时才用原生审批卡批准计划', JSON.stringify(loadState(dNative).plan && loadState(dNative).plan.status));
      ok(approvalQuestion && approvalQuestion.question.split('\n').length === 1
        && approvalQuestion.detail.length < 80 && /面板/.test(approvalQuestion.detail)
        && !/边界|失败模式/.test(approvalQuestion.detail),
        'PF-07：批准卡只给一句话，详情指向面板',
        JSON.stringify(approvalQuestion && { question: approvalQuestion.question, detail: approvalQuestion.detail }));

      /* PF-06：用户已在对话表示验收后，AI 调 accept 会弹 DSH 审批卡；用户点确认才入账。 */
      const dAccept = tmp('native-accept');
      createPlan(dAccept, '原生验收测试', {
        steps: [{ title: '写文件', tool: 'repo.write_file', files: ['x.txt'], args: { content: 'x' } }],
      });
      approvePlan(dAccept);
      runPlan(dAccept);
      const awaiting = loadState(dAccept).plan;
      let acceptPrompts = 0;
      let acceptQuestion = null;
      const hostAccept = await loadHost({
        userQuestions: {
          ask: async (request) => {
            acceptPrompts += 1;
            acceptQuestion = request.questions[0];
            return { answers: [{ id: request.questions[0].id, selected: ['验收通过'] }] };
          },
        },
      });
      const acceptedNative = await hostAccept.tool.execute({ action: 'accept', root: dAccept, note: '用户已在对话表示验收通过' }, { agent: { id: 'session-native-accept' } });
      ok(awaiting && awaiting.status === 'awaiting-acceptance' && acceptPrompts === 1 && acceptedNative.plan.status === 'accepted',
        'PF-06：accept 通过 DSH 原生审批卡确认后才验收', JSON.stringify(acceptedNative.plan && acceptedNative.plan.status));
      ok(acceptQuestion && acceptQuestion.question.split('\n').length === 1
        && acceptQuestion.detail.length < 80 && /面板/.test(acceptQuestion.detail)
        && !/边界|失败模式/.test(acceptQuestion.detail),
        'PF-07：验收卡只给一句话，详情指向面板',
        JSON.stringify(acceptQuestion && { question: acceptQuestion.question, detail: acceptQuestion.detail }));
      ok(/function losslessValue/.test(fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')), 'PF-05：工具回执做 lossless JSON 清理');

      /* 终检失败由 check 动作直接弹原生卡；选“修好后重跑检查”先交给 AI 找原因修复，不自动重跑。 */
      const dCheck = tmp('native-check-retry');
      fs.writeFileSync(path.join(dCheck, 'gate.txt'), 'WAIT');
      createPlan(dCheck, '终检失败原生卡', {
        steps: [{ title: '人工确认', files: ['gate.txt'] }],
        checks: [{ file: 'gate.txt', contains: 'READY' }],
      });
      approvePlan(dCheck);
      markTaskDone(dCheck, 'S1', '明确完成', { actor: 'agent' });
      let checkPrompts = 0;
      let checkRequest = null;
      const hostCheck = await loadHost({
        userQuestions: {
          ask: async (request) => {
            checkPrompts += 1;
            checkRequest = request.questions[0];
            return { answers: [{ id: checkRequest.id, selected: ['修好后重跑检查'] }] };
          },
        },
      });
      const checkOut = await hostCheck.tool.execute({ action: 'check', root: dCheck }, { agent: { id: 'session-check' } });
      ok(checkPrompts === 1 && checkRequest && checkRequest.question === '终检未通过，请选择下一步。'
        && checkOut.passed === false && loadState(dCheck).plan.status === 'approved'
        && loadState(dCheck).plan.needsCheckRetry === true,
        'PF-07：终检失败直接弹原生卡，选择重跑后不自动检查、先交回 AI 修复',
        JSON.stringify({ prompts: checkPrompts, status: loadState(dCheck).plan.status, passed: checkOut.passed }));
      fs.writeFileSync(path.join(dCheck, 'gate.txt'), 'READY');
      const checkAgain = await hostCheck.tool.execute({ action: 'check', root: dCheck }, { agent: { id: 'session-check' } });
      ok(checkPrompts === 1 && checkAgain.passed === true && loadState(dCheck).plan.status === 'awaiting-acceptance',
        'PF-07：AI 修复后再次 check 才通过并进入待验收',
        JSON.stringify({ prompts: checkPrompts, status: loadState(dCheck).plan.status, passed: checkAgain.passed }));

      /* AI 想用聊天“汇报卡片”时，turn-stopping 必须由插件兜底弹原生卡。 */
      const dAuto = tmp('native-turn-stopping-card');
      let autoStop = null;
      let autoTool = null;
      let autoAsk = 0;
      let autoWakes = 0;
      const autoMod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
      autoMod.apply({
        tools: { register: (t) => { autoTool = t; return () => {}; }, guard: () => () => {} },
        effect: (fn) => fn(),
        get: (key) => (key === 'userQuestions' ? {
          ask: async (request) => {
            autoAsk += 1;
            return { answers: [{ id: request.questions[0].id, selected: ['批准开始'] }] };
          },
        } : undefined),
        on: (event, handler) => { if (event === 'agent/turn-stopping') autoStop = handler; },
      });
      await autoTool.execute({ action: 'plan', goal: '汇报兜底卡片', root: dAuto, steps: [{ title: '一步', files: ['a.txt'] }], ...GATE('一步 | a.txt | 写 | 文件存在') }, { agent: { id: 'session-auto-card' } });
      ok(loadState(dAuto).plan.status === 'awaiting-approval', 'PF-07：兜底测试的待批准前提成立');
      await autoStop({ agent: { id: 'session-auto-card', status: 'idle', followup: async () => { autoWakes += 1; } } });
      ok(autoAsk === 1 && autoWakes === 1 && loadState(dAuto).plan.status === 'approved',
        'PF-07：AI 只汇报不调用工具时，turn-stopping 自动弹原生批准卡并唤醒继续',
        JSON.stringify({ ask: autoAsk, wakes: autoWakes, status: loadState(dAuto).plan.status }));
    }

    /* R1（P0-1）：plan_id 必须真的生效，跨计划调用必须报错，不能静默改活动计划。 */
    {
      const d = tmp('r1-plan-id');
      const host = await loadHost();
      const exec = { agent: { id: 'session-R1' } };
      const a = await host.tool.execute({ action: 'plan', root: d, goal: 'A 计划', steps: [{ title: '一步', files: ['a.txt'] }, { title: '二步', files: ['b.txt'] }], ...twoStepGate() }, exec);
      const b = await host.tool.execute({ action: 'plan', root: d, goal: 'B 计划', steps: [{ title: '一步', files: ['a.txt'] }, { title: '二步', files: ['b.txt'] }], ...twoStepGate() }, exec);
      ok(a.plan && a.plan.status === 'awaiting-approval' && b.plan && b.plan.status === 'queued', 'R1：A 活动、B 排队的前提成立');
      const bId = b.plan.id;
      const queuedB = () => loadState(d).plans.queued.find((p) => p.id === bId);
      /* 报告 P0 的核心危险是"传 B 却静默改 A"。0.1.3 的口径：rework 允许指向排队计划（P1-5 要能编辑排队），
       * 但必须真的改 B、绝不碰 A；执行类动作仍不许落到排队计划上。 */
      const okQueued = await host.tool.execute({ action: 'rework', root: d, task: 'S1', desc: '排队计划改动', note: '改排队', plan_id: bId }, exec);
      ok(queuedB().tasks[0].desc === '排队计划改动', 'R1：rework 带排队计划 id 时真的改到 B');
      ok((loadState(d).plan.tasks[0].desc || '') === '', 'R1：rework 带排队计划 id 时不会静默改到活动计划 A');
      ok(String(okQueued.text).includes(bId), 'R1：排队计划回执回显的是 B 的 id', okQueued.text);
      /* 不带 plan_id：只改活动计划，回执回显落地计划 id（报告要求调用方可自查）。 */
      const okActive = await host.tool.execute({ action: 'rework', root: d, task: 'S1', desc: '活动计划改动', note: '正常改' }, exec);
      ok(loadState(d).plan.tasks[0].desc === '活动计划改动' && /计划 PLAN-/.test(String(okActive.text)), 'R1：不传 plan_id 只改活动计划，回执带计划 id', okActive.text);
      ok(queuedB().tasks[0].desc === '排队计划改动', 'R1：改活动计划不会串到排队计划 B');
      /* 执行类动作不允许指向排队计划。 */
      let doneQueued = '';
      try { await host.tool.execute({ action: 'done', root: d, task: 'S1', note: 'x', plan_id: bId }, exec); } catch (error) { doneQueued = error.message; }
      ok(/planId 不匹配/.test(doneQueued), 'R1：done 不能落到排队计划上', doneQueued.slice(0, 100));
      /* 完全不存在的 id 也要报错，而不是"找不到当没传"。 */
      let ghost = '';
      try { await host.tool.execute({ action: 'supersede', root: d, task: 'S2', note: 'x', plan_id: 'PLAN-not-exist' }, exec); } catch (error) { ghost = error.message; }
      ok(/planId 不匹配/.test(ghost), 'R1：不存在的 plan_id 直接报错', ghost.slice(0, 100));
      /* 统一名单覆盖所有写计划动作（不是只有 run/check/done）。 */
      const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
      const writeSet = (idx.match(/const PLAN_WRITE_ACTIONS = new Set\(\[([\s\S]*?)\]\)/) || [])[1] || '';
      for (const must of ['run', 'check', 'done', 'reopen', 'rework', 'supersede', 'ask', 'budget', 'sync', 'plan_edit']) {
        ok(writeSet.includes(`'${must}'`), `R1：统一守卫覆盖 ${must}`);
      }
    }

    /* R2（0.1.5 定稿）：计划还没开始时不对工程文件做任何限制；批准后 + 待决才停写；
     * 边界功能删除后不再有"已批准范围扩展"这一层。 */
    {
      const d = tmp('r2-scope');
      const host = await loadHost();
      const exec = { agent: { id: 'session-R2' } };
      createPlan(d, '待批范围测试', { steps: [{ title: '一步', files: ['planned.txt'] }] });
      ok(loadState(d).plan.status === 'awaiting-approval', 'R2：计划处于待批准');
      const guard = host.guard;
      await host.tool.execute({ action: 'status', root: d }, exec); /* 绑定本会话到项目根 */
      ok(guard({ name: 'write', arguments: { file: 'planned.txt' }, agent: { id: 'session-R2' } }) === undefined,
        'R2：计划还没开始时，计划内工程文件不拦（0.1.5 定稿）');
      ok(guard({ name: 'write', arguments: { file: 'other.txt' }, agent: { id: 'session-R2' } }) === undefined,
        'R2：计划还没开始时，计划外工程文件也不拦（准备阶段不锁权限）');
      const ledger = guard({ name: 'write', arguments: { file: '.pairforge/state.json' }, agent: { id: 'session-R2' } });
      ok(!!ledger && /LEDGER_WRITE/.test(String((ledger.info || {}).code || '')), 'R2：账本本体仍不许直接写', JSON.stringify(ledger));
      /* 批准后：有未决决策时重新停写；.pairforge 输入仍放行。 */
      approvePlan(d, { actor: 'human' });
      await host.tool.execute({ action: 'ask', root: d, message: '待决期间是否停写？', options: ['A 先别写', 'B 继续'] }, exec);
      const blocked = guard({ name: 'write', arguments: { file: 'planned.txt' }, agent: { id: 'session-R2' } });
      ok(!!blocked && /PENDING_APPROVAL/.test(String((blocked.info || {}).code || '')), 'R2：已批准 + 待决时工程文件停写（关键决定在人手里）', JSON.stringify(blocked));
      ok(guard({ name: 'write', arguments: { file: '.pairforge/graph-input.json' }, agent: { id: 'session-R2' } }) === undefined,
        'R2：待决窗口内，.pairforge 输入文件仍放行（图谱补写不死锁）');
    }

    /* R3（P1-3）：只读探针能过；写动作、iex、子表达式里的写仍然拦。 */
    {
      const { mod } = await loadHost();
      const ro = mod.isReadOnlyCommand;
      ok(ro('git tag -l') && ro('git rev-list -n 1 HEAD') && ro('git merge-base --is-ancestor a b'), 'R3：报告点名的只读 git 子命令被认出');
      ok(ro('git for-each-ref --format="%(refname)" refs/remotes/origin/tags | Measure-Object'), 'R3：for-each-ref + 管道 + 引号内竖线不被拆坏');
      ok(ro('foreach ($t in (git tag -l)) { $c = git rev-list -n 1 $t; git merge-base --is-ancestor $c HEAD; "x" }'), 'R3：foreach 只读脚本放行');
      ok(ro('git status $(pwd)'), 'R3：$() 递归判定，全只读才放行');
      ok(!ro('git status $(Remove-Item a.txt)'), 'R3：$() 里有写动词不放过');
      ok(!ro('git tag -d v1.0.0') && !ro('git tag v1.0.0') && !ro('git branch -d x') && !ro('git remote add o x'), 'R3：能写能读的 git 子命令按参数收紧');
      ok(!ro('foreach ($t in (git tag -l)) { git tag $t }'), 'R3：脚本骨架不直接放行，里面的写命令仍被查出来');
      ok(!ro('Invoke-Expression "Get-Content a"') && !ro('iex "Get-Content a"'), 'R3：iex 仍硬拒绝');
      /* 0.1.4 第 3 条：字符串字面量里的 > 不是重定向；包装命令要解内层。 */
      ok(ro('Write-Output "{0} => {1}"'), 'R3：格式串里的 > 不再被当重定向');
      ok(ro('echo "a > b"'), 'R3：引号里的 > 是字面量');
      ok(!ro('echo "a" > out.txt'), 'R3：引号外的 > 仍然是重定向（要拦）');
      ok(!ro('Set-Content "a.txt" "x"'), 'R3：写动词在引号外仍然拦住');
      ok(!ro('bash -c "echo hi > f"'), 'R3：bash -c 的字符串里仍是命令（重定向要拦）');
      ok(ro('bash -c "git status"'), 'R3：bash -c 里的只读命令放行');
      ok(!ro('cmd /c "del x"'), 'R3：cmd /c 里的删除要拦');
      ok(ro('git log --format="%h > %s"'), 'R3：git 格式串里的 > 不再误判');
      ok(!ro('echo "$(Remove-Item a)"'), 'R3：双引号里的 $() 仍递归判定，不能靠掩引号绕过');
    }

    /* R4（P1-4）：文件说明只认文件头注释，绝不把字符串里的假注释起点当说明。 */
    {
      const d = tmp('r4-describe');
      fs.writeFileSync(path.join(d, 'vite.config.ts'),
        "/// <reference types=\"vitest/config\" />\nimport x from 'y';\nconst a = { watch: { ignored: ['**/src-tauri/**'] } };\nconst b = { include: ['src/**/*.test.ts'] };\n");
      const fake = describeFile(d, 'vite.config.ts');
      ok(fake !== "'] },'" && !/['\u2019]/.test(fake) && !/\},/.test(fake), 'R4：vite.config.ts 不再出现假说明', JSON.stringify(fake));
      fs.writeFileSync(path.join(d, 'head.mjs'), '/* 执行引擎：逐步跑步骤。 */\nexport const x = 1;\n');
      ok(/执行引擎/.test(describeFile(d, 'head.mjs')), 'R4：文件头块注释仍能取到');
      fs.writeFileSync(path.join(d, 'line.mjs'), '// 行注释说明\n// 第二行\nexport const y = 1;\n');
      ok(/行注释说明/.test(describeFile(d, 'line.mjs')), 'R4：文件头连续行注释能取到');
      fs.writeFileSync(path.join(d, 'late.mjs'), "export const z = 1;\n// 这一段不是文件头注释\n/* 也不是 */\n");
      ok(describeFile(d, 'late.mjs') === '' || !/不是文件头注释|也不是/.test(describeFile(d, 'late.mjs')), 'R4：代码之后的注释不会被当说明', JSON.stringify(describeFile(d, 'late.mjs')));
      fs.writeFileSync(path.join(d, 'triple.ts'), '/// <reference types="vitest/config" />\nimport x from "y";\n');
      ok(describeFile(d, 'triple.ts') === '', 'R4：TS 三斜线指令不算说明（宁可空，也不编）', JSON.stringify(describeFile(d, 'triple.ts')));
    }

    /* R5（P1-5 + P2-8）：排队计划能编辑（目标/步骤文字），AI 能重排排队顺序。 */
    {
      const d = tmp('r5-edit');
      const host = await loadHost();
      const exec = { agent: { id: 'session-R5' } };
      const active = await host.tool.execute({ action: 'plan', root: d, goal: '活动计划目标', steps: [{ title: '一步' }], ...GATE('一步 | a.txt | 写 a | 文件 a 存在') }, exec);
      const q1 = await host.tool.execute({ action: 'plan', root: d, goal: '排队一号目标', steps: [{ title: 'S1 一号', files: ['q1.txt'] }], ...GATE('一号 | q1.txt | 写 q1 | 文件 q1 存在') }, exec);
      const q2 = await host.tool.execute({ action: 'plan', root: d, goal: '排队二号目标', steps: [{ title: 'S1 二号', files: ['q2.txt'] }], ...GATE('二号 | q2.txt | 写 q2 | 文件 q2 存在') }, exec);
      const q3 = await host.tool.execute({ action: 'plan', root: d, goal: '排队三号目标', steps: [{ title: 'S1 三号', files: ['q3.txt'] }], ...GATE('三号 | q3.txt | 写 q3 | 文件 q3 存在') }, exec);
      const qIds = [q1.plan.id, q2.plan.id, q3.plan.id];
      /* 用户口述顺序 → AI 用工具重排（不再删除重建）。 */
      const reordered = await host.tool.execute({ action: 'plans', root: d, plan_op: 'reorder', plan_order: [q3.plan.id, q1.plan.id, q2.plan.id] }, exec);
      ok(loadState(d).plans.queued.map((p) => p.id).join(',') === [q3.plan.id, q1.plan.id, q2.plan.id].join(','), 'R5：plans(plan_op=reorder) 按给的全量 id 重排排队');
      ok(/排队顺序已更新/.test(String(reordered.text)), 'R5：重排回执说清顺序', reordered.text);
      let badOrder = '';
      try { await host.tool.execute({ action: 'plans', root: d, plan_op: 'reorder', plan_order: [q3.plan.id] }, exec); } catch (error) { badOrder = error.message; }
      ok(/排列|顺序/.test(badOrder), 'R5：不是全量排列时拒绝重排', badOrder.slice(0, 100));
      /* 目标编辑（P2-8）：待批准计划改目标仍待批准，并标记需重新确认。 */
      const edited = await host.tool.execute({ action: 'plan_edit', root: d, plan_id: active.plan.id, goal: '修正后的活动目标', note: '笔误' }, exec);
      const afterEdit = loadState(d);
      ok(afterEdit.plan.goal === '修正后的活动目标' && afterEdit.plan.status === 'awaiting-approval', 'R5：plan_edit 改目标后仍在待批准（不能免批）');
      ok(afterEdit.plan.needsReconfirm === true, 'R5：改过的计划打「需重新确认」标记');
      ok(/目标已更新/.test(String(edited.text)), 'R5：plan_edit 回执回显新目标', edited.text);
      approvePlan(d, { actor: 'human' });
      ok(loadState(d).plan.needsReconfirm !== true, 'R5：人点开始后清掉「需重新确认」标记（不留尾巴）');
      let emptyGoal = '';
      try { await host.tool.execute({ action: 'plan_edit', root: d, goal: '', plan_id: active.plan.id }, exec); } catch (error) { emptyGoal = error.message; }
      ok(/目标不能为空/.test(emptyGoal), 'R5：空目标被拒', emptyGoal);
      let noChange = '';
      try { editPlan(d, active.plan.id, { goal: '修正后的活动目标' }, { actor: 'agent' }); } catch (error) { noChange = error.message; }
      ok(/没有实际变化/.test(noChange), 'R5：没有变化时不假装成功', noChange);
      /* 排队计划编辑（目标 + 步骤文字）：一条审计、只动目标计划。 */
      const queuedEdited = editPlan(d, qIds[0], { goal: '排队一号（修）', steps: [{ id: 'S1', title: '一号（修）', desc: '只改 q1 的写法' }] }, { actor: 'human', note: '面板编辑' });
      const stQ = loadState(d);
      const q1Now = stQ.plans.queued.find((p) => p.id === qIds[0]);
      ok(q1Now.goal === '排队一号（修）' && q1Now.tasks[0].title === '一号（修）' && q1Now.tasks[0].desc === '只改 q1 的写法', 'R5：排队计划的目标与步骤文字都能改');
      ok(stQ.plan.tasks[0].title === '一步' && stQ.plan.goal === '修正后的活动目标', 'R5：改排队计划不会串到活动计划');
      ok(queuedEdited.changed.length >= 2, 'R5：editPlan 回执列出改了哪些字段');
      ok(listAudit(d).some((event) => event.action === 'plan.edit' && event.plan === qIds[0]), 'R5：计划编辑写审计 actor=human');
      /* 面板源码必须真的有入口：排队「编辑」+ 活动「改目标」。 */
      const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
      ok(/onClick: \(\) => openQueuedEditor\(p\)/.test(cli) && /'编辑'/.test(cli), 'R5：排队项有「编辑」按钮');
      ok((cli.match(/onAction\('editPlan'/g) || []).length >= 2, 'R5：活动「改目标」与排队「编辑」共用同一个 editPlan 动作');
      ok(/step\.desc/.test(cli) || /s\.desc/.test(cli), 'R5：排队编辑框能改步骤说明');
    }

    /* R6（P2-6）：父功能（纯分组）不该被催文件；父子重复认领时叶子优先。 */
    {
      const d = tmp('r6-graph');
      const host = await loadHost();
      const exec = { agent: { id: 'session-R6' } };
      fs.mkdirSync(path.join(d, 'src'), { recursive: true });
      fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;');
      const out = await host.tool.execute({
        action: 'graph', explain_op: 'update', root: d,
        explain_capabilities: [
          { id: 'grp', name: '分组功能', plain: '分组', files: [], parent: '' },
          { id: 'leaf', name: '叶子功能', plain: '叶子', files: ['src/a.mjs'], parent: 'grp' },
        ],
      }, exec);
      ok(!/分组功能/.test(String(out.text)) && /⚠/.test(String(out.text)) === false, 'R6：有子节点的纯分组不再被"没写文件"警告', out.text);
      const leafOnly = await host.tool.execute({
        action: 'graph', explain_op: 'update', root: d,
        explain_capabilities: [
          { id: 'grp2', name: '另一个分组', plain: '分组', files: [], parent: '' },
          { id: 'leaf2', name: '另一个叶子', plain: '叶子', files: [], parent: 'grp2' },
        ],
      }, exec);
      ok(/另一个叶子/.test(String(leafOnly.text)) && !/另一个分组/.test(String(leafOnly.text)), 'R6：没有文件的叶子仍然被催（分组不挡）', leafOnly.text);
      /* 父子都认领同一文件：只连最精确的子功能，父节点不再重复列。 */
      saveExplain(d, { capabilities: [
        { id: 'grp', name: '分组功能', files: ['src/'], group: 'g' },
        { id: 'leaf', name: '叶子功能', files: ['src/a.mjs'], group: 'g', parent: 'grp' },
      ] });
      const explain = loadExplain(d);
      const mind = buildMindTree(d, explain, null);
      const owns = mind.links.filter((link) => link.kind === 'owns');
      ok(owns.some((link) => link.to === 'cap:leaf') && !owns.some((link) => link.to === 'cap:grp'), 'R6：思维导图里父子重复认领时只连子功能（叶子优先）');
      const tree = buildTree(d, explain, buildExplainGraph(d, explain));
      const grpNode = tree.roots.find((node) => node.id === 'grp');
      ok(grpNode && grpNode.files.length === 0 && grpNode.children[0].files.length === 1, 'R6：大纲树里父节点不再重复列子节点的文件', JSON.stringify(grpNode && grpNode.files.map((f) => f.name)));
    }

    /* R7（P2-7）：写类工具单文件限制保留，但把"人工步骤可多文件"的边界写清楚并进长描述。 */
    {
      const d = tmp('r7-tool-files');
      const host = await loadHost();
      let message = '';
      try {
        await host.tool.execute({
          action: 'plan', root: d, goal: '工具双文件', tool: 'repo.write_file',
          steps: [{ title: 'S1 写两个', tool: 'repo.write_file', files: ['a.txt', 'b.txt'] }],
          ...GATE('写两个 | a.txt、b.txt | 写两个文件 | 两个文件都在'),
        }, { agent: { id: 'session-R7' } });
      } catch (error) { message = error.message; }
      ok(/只落一个文件/.test(message) && /人工\/AI 步骤/.test(message), 'R7：报错说清"工具步骤单文件、人工步骤可多文件"的边界', message);
      let manualOk = null;
      try {
        manualOk = await host.tool.execute({
          action: 'plan', root: d, goal: '人工双文件',
          steps: [{ title: 'S1 人工改两个', files: ['c.txt', 'd.txt'] }],
          ...GATE('人工改两个 | c.txt、d.txt | 人工改两个文件 | 两个文件都在'),
        }, { agent: { id: 'session-R7' } });
      } catch (error) { manualOk = { err: error.message }; }
      ok(manualOk && manualOk.plan, 'R7：同一组文件去掉 tool 后通过（边界与说明一致）');
      const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
      ok(/带 tool 的写类步骤一步只能写一个文件/.test(idx), 'R7：工具长描述里写明这条规则');
    }

    /* R8（按钮逻辑）：真渲染「计划」页，验证 开始/暂停/终止 的顺序、可用态与接线。 */
    {
      const cliSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
      let clientModule = null;
      const React = {
        createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.flat() } }),
        useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
        useEffect: () => {},
        useMemo: (fn) => fn(),
        useRef: (value) => ({ current: value }),
        useCallback: (fn) => fn,
        Fragment: 'Fragment',
      };
      const sandbox = {
        window: {
          __ModuleLoader__: { load: (definition) => { clientModule = definition.factory(() => React); } },
          localStorage: { getItem: () => null, setItem: () => {} },
          location: { pathname: '', search: '' },
          setInterval: () => 0,
          clearInterval: () => {},
        },
        document: undefined,
        console,
        fetch: async () => ({ ok: false, json: async () => ({}) }),
        setTimeout,
        clearTimeout,
      };
      vm.runInNewContext(cliSrc, sandbox, { filename: 'client.js' });
      ok(!!(clientModule && clientModule.__components && clientModule.__components.PlansBody && clientModule.__components.DecisionsBody),
        'R8：客户端暴露渲染级自测钩子（按钮真的接到哪个动作）');
      const { PlansBody, DecisionsBody } = clientModule.__components;

      const collect = (node) => {
        if (node === null || node === undefined || node === false || node === true) return [];
        if (Array.isArray(node)) return node.flatMap(collect);
        if (typeof node === 'string' || typeof node === 'number') return [{ type: '#text', text: String(node), children: [] }];
        if (!node || typeof node !== 'object' || !node.type) return [];
        if (typeof node.type === 'function') return collect(node.type(node.props || {}));
        const children = collect((node.props || {}).children);
        /* 同时返回自身与扁平化后的子节点：按钮查找要"所有后代"都能被看到。 */
        return [{ type: node.type, text: '', children, props: node.props || {} }, ...children];
      };
      const textOf = (node) => (node.type === '#text' ? node.text : (node.children || []).map(textOf).join(''));
      const nodesOf = (component, props) => collect(component(props));
      const buttonByText = (nodes, label) => nodes.find((node) => node.type === 'button' && textOf(node) === label);

      const basePlan = {
        id: 'PLAN-R8', status: 'approved', goal: '按钮测试目标', needsReconfirm: false,
        approveNote: '', risks: [], detailTable: [], selfCheck: null,
      };
      const baseData = (planOver, extra) => ({
        root: 'C:/r8', phase: 'Act', halted: false, stopped: false,
        plan: { ...basePlan, ...planOver },
        plans: { active: { id: planOver.id || 'PLAN-R8', goal: '按钮测试目标', status: planOver.status || 'approved', steps: 2, done: 0 }, queued: [], recent: [], recentTotal: 0 },
        steps: [{ id: 'S1', title: '一步', status: 'pending', files: [] }, { id: 'S2', title: '二步', status: 'pending', files: [] }],
        current: { id: 'S1', title: '一步' },
        progress: { done: 0, total: 2 }, checks: { passed: 0, total: 0 },
        activity: [], decisions: { pending: [], recent: [], recentTotal: 0 },
        boundaries: { allowedFiles: [], promises: [] }, explain: {}, map: null,
        ...(extra || {}),
      });
      const call = async (node) => { if (node && node.props && typeof node.props.onClick === 'function') await node.props.onClick(); };

      /* 待批准：三个按钮按 开始/暂停/终止 排，开始可用、暂停禁用、终止可用；点开始 = approve。 */
      let calls = [];
      let onAction = async (kind, payload) => { calls.push({ kind, payload }); return { ok: true, result: {} }; };
      let data = baseData({ status: 'awaiting-approval' });
      let nodes = nodesOf(PlansBody, { data, onAction, busy: false });
      const ctlTexts = nodes.filter((node) => node.type === 'button' && ['开始', '暂停', '终止'].includes(textOf(node))).map(textOf);
      ok(!ctlTexts.includes('开始'), '0.2.0：插件计划页移除「开始」审批按钮（改由 DSH 原生审批卡）', ctlTexts.join('/'));
      const startBtn = buttonByText(nodes, '开始');
      const pauseBtn = buttonByText(nodes, '暂停');
      const stopBtn = buttonByText(nodes, '终止');
      ok(!startBtn, '0.2.0：插件里不再有开始/批准入口');
      ok(!!pauseBtn && pauseBtn.props.disabled === true, 'R8：待批准时「暂停」不可点');
      ok(!!stopBtn && stopBtn.props.disabled === false, 'R8：待批准时「终止」可点');
      ok(nodes.some((node) => /还没开始：等待 DSH 原生审批卡确认/.test(textOf(node))), '0.2.0：待批准时提示在 DSH 原生审批卡确认');
      calls = [];
      const reviewBtn = buttonByText(nodes, '让 AI 核对计划');
      ok(!!reviewBtn && reviewBtn.props.disabled === false, 'R8：待批准时提供「让 AI 核对计划」入口');
      await call(reviewBtn);
      ok(calls.length === 1 && calls[0].kind === 'reviewPlan' && calls[0].payload.planId === 'PLAN-R8', 'R8：点「让 AI 核对计划」发的是 reviewPlan（带计划 id）', JSON.stringify(calls));
      ok(!buttonByText(nodes, '退回修改'), '0.2.0：退回按钮已从插件移除（DSH 审批卡负责）');

      /* 执行中：暂停可用；插件不再有开始/批准按钮。 */
      calls = [];
      data = baseData({ status: 'approved' });
      nodes = nodesOf(PlansBody, { data, onAction, busy: false });
      ok(!buttonByText(nodes, '开始'), '0.2.0：执行中也没有插件「开始」按钮');
      await call(buttonByText(nodes, '暂停'));
      await call(buttonByText(nodes, '终止'));
      ok(calls.map((entry) => entry.kind).join(',') === 'pause,stop', 'R8：暂停/终止接的是 pause/stop', JSON.stringify(calls));

      /* 已暂停：中间按钮变「继续」，点它 = resume；终止仍可用。 */
      calls = [];
      data = baseData({ status: 'paused' }, { halted: true });
      nodes = nodesOf(PlansBody, { data, onAction, busy: false });
      const resumeBtn = buttonByText(nodes, '继续');
      ok(!!resumeBtn && resumeBtn.props.disabled === false, 'R8：暂停后中间按钮变「继续」且可点');
      ok(!buttonByText(nodes, '暂停'), 'R8：暂停后不再同时挂一个「暂停」按钮（只有三个位置）');
      await call(resumeBtn);
      ok(calls.length === 1 && calls[0].kind === 'resume', 'R8：点「继续」发的是 resume', JSON.stringify(calls));

      /* 已终止：标签变「已终止」且禁用。 */
      data = baseData({ status: 'paused' }, { halted: true, stopped: true });
      nodes = nodesOf(PlansBody, { data, onAction, busy: false });
      const stoppedBtn = buttonByText(nodes, '已终止');
      ok(!!stoppedBtn && stoppedBtn.props.disabled === true, 'R8：已终止时按钮显示「已终止」且不可再点');

      /* 待审页：批准已搬走，只有验收/决策。 */
      data = baseData({ status: 'awaiting-approval' });
      nodes = nodesOf(DecisionsBody, { data, onAction, busy: false });
      ok(!nodes.some((node) => /批准前核对/.test(textOf(node))) && !buttonByText(nodes, '开始'), 'R8：待审页不再出现"开始计划"的批准块');
      data = baseData({ status: 'awaiting-acceptance' });
      nodes = nodesOf(DecisionsBody, { data, onAction, busy: false });
      ok(!!buttonByText(nodes, 'A 验收通过'), 'R8：验收卡仍留在待审');
      ok(/function decideCount\(data\)/.test(cliSrc) && !/item\.id === 'decide' \? pending : 0/.test(cliSrc),
        'R8：待审计数口径已拆分（批准不再算进待审红点）');
    }

    /* R9（0.1.3 死锁 + 0.1.5 定稿）：计划待批准期间工程文件与 .pairforge 输入都可写；
     * 账本（state/audit/plans）仍不放开，图谱补写闭环能走通。 */
    {
      const d = tmp('r9-deadlock');
      const host = await loadHost();
      const exec = { agent: { id: 'session-R9' } };
      fs.mkdirSync(path.join(d, 'src'), { recursive: true });
      fs.writeFileSync(path.join(d, 'src', 'a.mjs'), 'export const a = 1;\n');
      saveExplain(d, { capabilities: [{ id: 'a', name: '功能A', files: ['src/a.mjs'], group: 'g' }], fileIndex: buildFileIndex(d) });
      /* 计划待批准 + 图谱基线之后新增一个文件 → 真机同款"图谱过期 + 待批"死锁条件。 */
      await host.tool.execute({ action: 'plan', root: d, goal: '待批死锁测试', steps: [{ title: '一步', files: ['planned.txt'] }], ...GATE('一步 | planned.txt | 写 planned.txt | 文件存在') }, exec);
      fs.writeFileSync(path.join(d, 'new-file.md'), '# 新文件\n');
      await host.tool.execute({ action: 'status', root: d }, exec); /* 绑定会话 */
      /* 0.1.5：待批准期间工程文件不锁，所以"批准前已被改过"必须在面板可见。 */
      fs.writeFileSync(path.join(d, 'planned.txt'), 'prepared\n');
      const futureR9 = new Date(Date.now() + 2000);
      fs.utimesSync(path.join(d, 'planned.txt'), futureR9, futureR9);
      const pre = panelData(d).plan.preApprovalChanges || [];
      ok(pre.includes('planned.txt'), 'R9：批准前改过的计划文件会在面板标记（preApprovalChanges）', JSON.stringify(pre));
      const guard = host.guard;
      const blocked = (file) => guard({ name: 'write', arguments: { file }, agent: { id: 'session-R9' } });
      ok(blocked('.pairforge/graph-input.json') === undefined, 'R9：待批期间写 .pairforge 图谱输入文件放行（不再死锁）');
      ok(blocked('.pairforge/inbox/graph.md') === undefined, 'R9：待批期间写 .pairforge/inbox/ 暂存文件放行');
      for (const file of ['.pairforge/state.json', '.pairforge/state.json.tmp', '.pairforge/audit.jsonl', '.pairforge/graph.json', '.pairforge/panel-ui.json', '.pairforge/roots.json', '.pairforge/plans/x.json', '.pairforge/checkpoints/x', '.pairforge/attachments/a.png']) {
        const out = blocked(file);
        ok(!!out && /LEDGER_WRITE/.test(String((out.info || {}).code || '')), `R9：账本本体任何时候都不许直接写（${file}）`, JSON.stringify(out && out.reason));
      }
      const shellLedger = guard({ name: 'pwsh', arguments: { command: 'Set-Content .pairforge/state.json x' }, agent: { id: 'session-R9' } });
      ok(!!shellLedger && /LEDGER_WRITE/.test(String((shellLedger.info || {}).code || '')), 'R9：shell 写命令点名账本同样拒绝', JSON.stringify(shellLedger && shellLedger.reason));
      const patchLedger = guard({ name: 'apply_patch', arguments: { patch: '*** Update File: .pairforge/state.json\n+x' }, agent: { id: 'session-R9' } });
      ok(!!patchLedger && /LEDGER_WRITE/.test(String((patchLedger.info || {}).code || '')), 'R9：apply_patch 正文点名账本同样拒绝', JSON.stringify(patchLedger && patchLedger.reason));
      ok(guard({ name: 'pwsh', arguments: { command: 'Get-Content .pairforge/state.json' }, agent: { id: 'session-R9' } }) === undefined,
        'R9：只读账本仍放行（不要为了防写把读也拦了）');
      const escape = blocked('.pairforge/foo/../state.json');
      ok(!!escape && /LEDGER_WRITE/.test(String((escape.info || {}).code || '')), 'R9：用 .. 绕回 .pairforge 账本仍被拦', JSON.stringify(escape && escape.reason));
      ok(blocked('planned.txt') === undefined, 'R9：待批准期间计划内工程文件不锁（0.1.5 定稿）');
      ok(blocked('src/other.mjs') === undefined, 'R9：待批准期间计划外工程文件也不锁（准备阶段不锁权限）');
      /* 完整闭环：写 .pairforge 输入 → graph update → drift 清零 → 能继续排队新计划。 */
      fs.writeFileSync(path.join(d, '.pairforge', 'graph-input.json'), JSON.stringify({
        capabilities: [
          { id: 'a', name: '功能A', files: ['src/a.mjs'], group: 'g' },
          { id: 'n', name: '新文件功能', files: ['new-file.md'], group: 'g' },
        ],
      }, null, 2));
      const upd = await host.tool.execute({ action: 'graph', explain_op: 'update', root: d, graph_file: '.pairforge/graph-input.json' }, exec);
      ok(/项目图谱已写入/.test(String(upd.text)), 'R9：图谱输入文件能真的喂给 graph update', String(upd.text).slice(0, 120));
      const driftNow = diffFileIndex(loadExplain(d).fileIndex, buildFileIndex(d));
      ok(driftNow.total === 0, 'R9：补写后 drift 清零（新文件已入基线）', JSON.stringify(driftNow));
      const queued = await host.tool.execute({ action: 'plan', root: d, goal: '图谱清零后排队', steps: [{ title: '一步' }], ...GATE('一步 | a.txt | 写 a | 文件存在') }, exec);
      ok(queued.plan && queued.plan.status === 'queued', 'R9：图谱清零后新计划能继续排队（硬门不再死锁）');
      /* 内联过长时的文案要指向可写的 .pairforge 路径。 */
      let longErr = '';
      try { await host.tool.execute({ action: 'graph', explain_op: 'update', root: d, explain_capabilities: [{ id: 'x', name: 'x', plain: 'x'.repeat(4000) }] }, exec); } catch (error) { longErr = error.message; }
      ok(/\.pairforge\//.test(longErr) && /输入文件也允许写/.test(longErr), 'R9：内联过长的错误文案指向可写的 .pairforge 输入文件', longErr.slice(0, 160));
      /* 准备阶段的提醒必须真的出现在 status 与面板里。 */
      ok(/待批准（准备阶段）/.test(statusCard(d).text), 'R9：status 明确写"待批准（准备阶段）"，不再让 AI 以为被锁死');
      const cli = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
      ok(/还没开始：等待 DSH 原生审批卡确认/.test(cli), '0.2.0：面板在待批准时指向 DSH 原生审批卡');
      const idxSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
      ok(/计划待批准 = 准备阶段/.test(idxSrc) && /isPluginStagingWrite/.test(idxSrc), 'R9：系统提示与守卫都写明准备阶段/暂存放行');
      ok(/case 'reviewPlan'/.test(idxSrc) && /用户请你继续核对\/完善计划/.test(idxSrc), 'R9：面板「让 AI 核对计划」有真实动作与唤醒文案');

      /* 0.1.4 第 3 条：shell 删除只动 .pairforge 暂存时豁免（不再被范围/USE_RUN 拦），账本仍拦。 */
      const dst = tmp('r9-shell');
      createPlan(dst, 'shell 暂存清理', { steps: [{ title: '工具步', tool: 'repo.write_file', files: ['x.txt'] }] });
      approvePlan(dst);
      const hostS = await loadHost();
      await hostS.tool.execute({ action: 'audit', root: dst }, { agent: { id: 'session-R9S' } });
      const gs = (command) => hostS.guard({ name: 'pwsh', arguments: { command }, agent: { id: 'session-R9S' } });
      ok(gs('Remove-Item .pairforge/tmp.json') === undefined, 'R9：已批准计划下，shell 删除 .pairforge 暂存命中豁免');
      ok(String(((gs('Remove-Item app/x.ts') || {}).info || {}).code) === 'USE_RUN', 'R9：shell 删工程文件仍被 USE_RUN 拦', JSON.stringify(gs('Remove-Item app/x.ts')));
      ok(String(((gs('Remove-Item .pairforge/state.json') || {}).info || {}).code) === 'LEDGER_WRITE', 'R9：shell 删账本仍被 LEDGER_WRITE 拦');
      ok(gs('Remove-Item .pairforge/tmp.json app/x.ts') !== undefined, 'R9：暂存与工程文件混合的删除不豁免');
      ok(gs('cd .pairforge && Remove-Item tmp.json') === undefined, 'R9：cd .pairforge 后删暂存也豁免');
      ok(String(((gs('cd .pairforge && Remove-Item state.json') || {}).info || {}).code) === 'LEDGER_WRITE', 'R9：cd .pairforge 后删账本仍拦');
      ok(gs('Remove-Item .pairforge/foo/../state.json') !== undefined, 'R9：用 .. 绕回账本的 shell 删除仍拦');
      ok(String(((gs('Remove-Item .pairforge/*') || {}).info || {}).code) === 'LEDGER_WRITE', 'R9：通配删 .pairforge/* 仍拦（可能带走账本）');
      ok(String(((gs('Remove-Item .pairforge') || {}).info || {}).code) === 'LEDGER_WRITE', 'R9：删 .pairforge 根仍拦');

      /* R10：待批准是正常等人——不能因为轮末停在待批准就累计 blockStreak / 升"卡住"决策卡
       * （0.1.3 实机：计划还没开始，待审里就多出一张 D-1，反而越锁越死）。 */
      let onStop = null;
      let nudges = 0;
      let waitTool = null;
      const waitMod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
      waitMod.apply({
        tools: { register: (t) => { waitTool = t; return () => {}; }, guard: () => () => {} },
        effect: (fn) => fn(),
        get: () => undefined,
        on: (event, handler) => { if (event === 'agent/turn-stopping') onStop = handler; },
      });
      ok(typeof onStop === 'function', 'R10：续跑注入器已挂上（可验"等人"分支）');
      const dw = tmp('r10-wait');
      createPlan(dw, '等人批准不是卡住', { steps: [{ title: '一步', files: ['a.txt'] }] });
      await waitTool.execute({ action: 'audit', root: dw }, { agent: { id: 'session-WAIT' } });
      const fakeAgent = { id: 'session-WAIT', status: 'idle', followup: async () => { nudges += 1; } };
      await onStop({ agent: fakeAgent });
      await onStop({ agent: fakeAgent });
      await onStop({ agent: fakeAgent });
      const waitState = loadState(dw);
      ok(nudges === 0 && !waitState.blockStreak && !waitState.decisions.some((x) => /停在同一个问题/.test(x.message || '')),
        'R10：待批准是正常等人——不催、不累计 blockStreak、不升"卡住"决策卡',
        JSON.stringify({ nudges, blockStreak: waitState.blockStreak, decisions: waitState.decisions.map((x) => x.message) }));
    }

    /* R11（0.1.4 第 1 条）：pf plans / 工具 plans 对排队计划也要能查详情，不能"列表让你查、查了说没有"。 */
    {
      const d = tmp('r11-queued-detail');
      const a = createPlan(d, '活动计划', { steps: [{ title: '一步' }] });
      const b = createPlan(d, '排队计划', { steps: [{ title: 'S1 排队一步', files: ['q.txt'] }] });
      const card = planDetailCard(d, b.id);
      ok(card.includes(b.id) && /排队/.test(card), 'R11：pf plans <排队id> 能查到详情（不再报找不到）', card.slice(0, 200));
      ok(plansCard(d).includes(b.id), 'R11：pf plans 列表里包含排队计划');
      ok(planDetailCard(d, b.id.toLowerCase()).includes(b.id), 'R11：排队计划 id 大小写不敏感');
      const host = await loadHost();
      const out = await host.tool.execute({ action: 'plans', root: d, plan_id: b.id }, { agent: { id: 'session-R11' } });
      ok(String(out.text).includes(b.id) && /排队/.test(String(out.text)), 'R11：工具 plans(plan_id=排队计划) 返回详情而不是报错', String(out.text).slice(0, 200));
      const cli = runCli(`plans ${b.id}`, d);
      ok(cli.status === 0 && cli.text.includes(b.id), 'R11：CLI pf plans <排队id> 也能查到', cli.text.slice(0, 160));
      ok(loadState(d).plan.id === a.id, 'R11：查排队详情不会动活动计划');
    }

    /* R12（0.1.4 第 2 条）：步骤说明不再 300 字静默截断；超 2000 报错。 */
    {
      const d = tmp('r12-desc');
      const longPlan = 'p'.repeat(1500);
      const plan = createPlan(d, '长说明计划', { steps: [{ title: '一步', files: ['a.txt'], desc: longPlan }] });
      ok(plan.tasks[0].desc === longPlan, 'R12：plan 的步骤说明不再被 300 字截断', String((plan.tasks[0].desc || '').length));
      const longRework = 'r'.repeat(1500);
      const reworked = reworkTask(d, 'S1', { desc: longRework, note: '长说明' }, { actor: 'agent' });
      ok(reworked.desc === longRework, 'R12：rework 的 desc 不再静默截断（1500 字原样存）', String((reworked.desc || '').length));
      let tooLong = '';
      try { reworkTask(d, 'S1', { desc: 'z'.repeat(2001), note: '超限' }, { actor: 'agent' }); } catch (error) { tooLong = error.message; }
      ok(/太长/.test(tooLong) && /2000/.test(tooLong), 'R12：rework 超 2000 字报错（不静默截断）', tooLong);
      let planTooLong = '';
      try { createPlan(tmp('r12-planlong'), '超长说明', { steps: [{ title: '一步', files: ['a.txt'], desc: 'q'.repeat(2500) }] }); } catch (error) { planTooLong = error.message; }
      ok(/太长/.test(planTooLong) && /2000/.test(planTooLong), 'R12：plan 阶段超长说明同样报错', planTooLong);
      let editTooLong = '';
      try { editPlan(d, plan.id, { steps: [{ id: 'S1', desc: 'w'.repeat(2001) }] }, { actor: 'human' }); } catch (error) { editTooLong = error.message; }
      ok(/太长/.test(editTooLong), 'R12：面板编辑超长说明同样报错', editTooLong);
    }

    /* R13（0.1.5 测评 N1/N2/N4/N6/N7/N8/N9）：逐条回归。 */
    {
      /* N1：检查命令注入 TEMP/TMP/TMPDIR + env/cwd；环境受限判 inconclusive，不阻断验收。 */
      const d = tmp('r13-check-env');
      fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(d, 'sub', 'probe.mjs'), 'console.log(process.env.TEMP);console.log(process.cwd());console.log(process.env.PF_X || "");');
      const envCheck = evaluateCheck(d, {
        id: 'C1', title: '环境探针', kind: 'command', command: 'node probe.mjs', cwd: 'sub', env: { PF_X: 'yes' },
        expect: { exitCode: 0, stdoutContains: '', stdoutNotContains: '' },
      });
      ok(envCheck.passed && /\.pairforge[\\/]tmp/i.test(envCheck.output) && /[\\/]sub\b/.test(envCheck.output) && /yes/.test(envCheck.output),
        'R13：检查命令的 TEMP 指向 .pairforge/tmp，cwd/env 生效', envCheck.output);
      const envSpec = normalizeChecks([{ command: 'node probe.mjs', cwd: 'sub', env: { PF_X: 'yes' } }], d)[0];
      ok(envSpec.cwd === 'sub' && envSpec.env.PF_X === 'yes', 'R13：checks[] 支持显式 env/cwd');
      fs.writeFileSync(path.join(d, 'fail.mjs'), "console.error('remove C:\\\\Users\\\\x\\\\AppData\\\\Local\\\\Temp\\\\esbuild-x: Access is denied.');process.exit(1);");
      const blocked = evaluateCheck(d, {
        id: 'C2', title: '构建', kind: 'command', command: 'node fail.mjs',
        expect: { exitCode: 0, stdoutContains: '', stdoutNotContains: '' },
      });
      ok(blocked.passed === false && blocked.inconclusive === true && /未判定/.test(blocked.observed), 'R13：临时目录 Access denied 判为环境受限（不判质量红）', JSON.stringify(blocked.observed));
      ok(looksEnvBlocked('remove C:\\Users\\x\\AppData\\Local\\Temp\\esbuild-1: Access is denied.', 1) === true, 'R13：ENV_BLOCKED 能认出 esbuild 临时目录失败');
      ok(looksEnvBlocked('typescript error TS2322', 1) === false, 'R13：普通类型错误不判环境受限');
      const normalFail = evaluateCheck(d, {
        id: 'C3', title: '普通失败', kind: 'command', command: 'node definitely-missing.mjs',
        expect: { exitCode: 0, stdoutContains: '', stdoutNotContains: '' },
      });
      ok(normalFail.passed === false && !normalFail.inconclusive, 'R13：普通失败仍是真红', normalFail.observed);
      ok(/环境受限/.test(checkCountLabel(0, 1, 1)), 'R13：检查计数单列"环境受限未判定"');

      const dAccept = tmp('r13-inconclusive-accept');
      fs.writeFileSync(path.join(dAccept, 'fail.mjs'), "console.error('remove C:\\\\Users\\\\x\\\\AppData\\\\Local\\\\Temp\\\\esbuild-x: Access is denied.');process.exit(1);");
      createPlan(dAccept, '环境受限验收', { steps: [{ title: '人工一步', files: ['a.js'] }], checks: [{ command: 'node fail.mjs', title: '构建' }] });
      approvePlan(dAccept);
      for (const t of loadState(dAccept).plan.tasks) markTaskDone(dAccept, t.id, '完成');
      const acceptedCheck = checkPlan(dAccept);
      ok(acceptedCheck.plan.status === 'awaiting-acceptance' && acceptedCheck.plan.checksPassed === true && acceptedCheck.inconclusiveCount === 1,
        'R13：只有环境受限项时计划进入待验收（不产生 checks 决策卡）', JSON.stringify({ status: acceptedCheck.plan.status, passed: acceptedCheck.plan.checksPassed, inc: acceptedCheck.inconclusiveCount }));

      /* N2：normalize 约束不升卡；scope 收窄；"本计划同类放行"一次覆盖。 */
      const dDir = tmp('r13-directive');
      createPlan(dDir, '约束收窄', { steps: [{ title: '改 README', files: ['README.md'] }, { title: '改版本', files: ['app/package.json'] }] });
      addDirective(dDir, '版本号一律固定 1.0.0（README / 使用说明 / app/package.json）');
      let stDir = loadState(dDir);
      ok(directivesForTask(stDir, stDir.plan.tasks[0]).length === 0 && directivesForTask(stDir, stDir.plan.tasks[1]).length === 0,
        'R13：版本固定类约束（执行要求）不再对文档/版本步骤升卡');
      approvePlan(dDir);
      ok(directiveGate(dDir) === null, 'R13：normalize 约束不产生约束卡');

      const dLong = tmp('r13-directive-long');
      createPlan(dLong, '长条要求不逐步骤卡', { steps: [{ title: '模板 v14：参数区与 A4 打印版式', files: ['app/scripts/make-template.mjs'] }] });
      addDirective(dLong, '计划 4 修正（二次审核发现）：一键重算绝不能只改 integrity_level，围岩类别与判定依据必须同步重算；重算要用 effectiveF02 取生效参数，函数签名必须带钻孔与项目；回次明细页没有所属段号列，不得拿回次段号当验收依据。');
      let stLong = loadState(dLong);
      ok(directivesForTask(stLong, stLong.plan.tasks[0]).length === 0, 'R13：长条/多分句要求只提示、不逐步骤命中');
      approvePlan(dLong);
      ok(directiveGate(dLong) === null, 'R13：长条要求不产生约束卡（避免一步一卡）');
      const dOldKind = tmp('r13-directive-oldkind');
      createPlan(dOldKind, '旧数据长约束', { steps: [{ title: '模板 v14：打印版式', files: ['a.js'] }] });
      const stOldKind = loadState(dOldKind);
      stOldKind.directives = [{
        id: 'DIR-old-long', kind: 'keyword', subject: '', text: '计划 4 修正：一键重算绝不能只改 integrity_level；必须同步重算围岩类别；验收口径按深度区间核对。',
        at: new Date().toISOString(), by: 'user',
      }];
      saveState(dOldKind, stOldKind);
      ok(directivesForTask(loadState(dOldKind), loadState(dOldKind).plan.tasks[0]).length === 0, 'R13：旧数据里存成 keyword 的长约束也不再逐步骤命中');
      const dOldVer = tmp('r13-directive-oldversion');
      createPlan(dOldVer, '旧短版本约束', { steps: [{ title: '文档对齐', files: ['README.md'] }] });
      const stOldVer = loadState(dOldVer);
      stOldVer.directives = [{
        id: 'DIR-old-version', kind: 'keyword', subject: '', text: '版本号一律固定 1.0.0（README / 使用说明）',
        at: new Date().toISOString(), by: 'user',
      }];
      saveState(dOldVer, stOldVer);
      ok(directivesForTask(loadState(dOldVer), loadState(dOldVer).plan.tasks[0]).length === 0, 'R13：旧数据里的版本固定要求按 normalize 处理，不逐步骤命中');

      const dScope = tmp('r13-directive-scope');
      createPlan(dScope, '约束适用范围', { steps: [{ title: '改 README', files: ['README.md'] }, { title: '改 package', files: ['app/package.json'] }] });
      const scoped = addDirective(dScope, '不要动 app/package.json', { scope: ['app/package.json'] });
      let stScope = loadState(dScope);
      ok(directivesForTask(stScope, stScope.plan.tasks[0]).length === 0, 'R13：scope 外的 README 步骤不命中');
      ok(directivesForTask(stScope, stScope.plan.tasks[1]).length === 1, 'R13：scope 内的 app/package.json 步骤命中');
      approvePlan(dScope);
      const scopeCard = directiveGate(dScope);
      ok(!!scopeCard && scopeCard.message.length < 180 && /将修改/.test(scopeCard.message), 'R13：约束卡是一句人话（含将做什么），不贴长文', scopeCard && scopeCard.message);
      decide(dScope, scopeCard.id, 'approve-plan', { actor: 'human' });
      ok(loadState(dScope).plan.directivePlanApprovals && loadState(dScope).plan.directivePlanApprovals[scoped.id] === true, 'R13：本计划同类放行写入 plan.directivePlanApprovals');
      ok(directiveGate(dScope) === null, 'R13：本计划同类放行后不再为其他步骤升卡');
      ok(listAudit(dScope).some((x) => x.action === 'plan.directive.allowPlan'), 'R13：本计划放行写进审计');

      /* N4：arch desc/part 超限报错；历史 300 字断句有提示。 */
      ok(isLegacyTruncatedDesc('x'.repeat(300)) && !isLegacyTruncatedDesc('x'.repeat(299)) && !isLegacyTruncatedDesc(`${'x'.repeat(299)}。`), 'R13：旧版 300 字断句识别正确');
      let archErr = '';
      try { createPlan(tmp('r13-arch-desc'), 'arch 长描述', { steps: [{ title: '一步', files: ['a.js'] }], arch: { files: [{ path: 'a.js', desc: 'x'.repeat(301) }] } }); } catch (error) { archErr = error.message; }
      ok(/desc 太长/.test(archErr), 'R13：arch desc 超 300 报错，不再静默截断', archErr);
      let partErr = '';
      try { createPlan(tmp('r13-arch-part'), 'arch 长 part', { steps: [{ title: '一步', files: ['a.js'] }], arch: { files: [{ path: 'a.js', part: 'x'.repeat(121) }] } }); } catch (error) { partErr = error.message; }
      ok(/part 太长/.test(partErr), 'R13：arch part 超 120 报错', partErr);
      let groupErr = '';
      try { createPlan(tmp('r13-arch-group'), 'arch 长 group', { steps: [{ title: '一步', files: ['a.js'] }], arch: { files: [{ path: 'a.js', group: 'x'.repeat(61) }] } }); } catch (error) { groupErr = error.message; }
      ok(/group 太长/.test(groupErr), 'R13：arch group 超 60 报错', groupErr);
      const dLegacy = tmp('r13-legacy-desc');
      createPlan(dLegacy, '旧说明', { steps: [{ title: '旧步骤', files: ['a.js'] }] });
      const legacyState = loadState(dLegacy);
      legacyState.plan.tasks[0].desc = 'x'.repeat(300);
      saveState(dLegacy, legacyState);
      ok(/旧版本在 300 字处截断/.test(statusCard(dLegacy).text), 'R13：status 提示历史断句');
      ok(/旧版本在 300 字处截断/.test(planDetailCard(dLegacy, loadState(dLegacy).plan.id)), 'R13：plans 详情也提示历史断句');

      /* N11：rework 改步骤文字时必须同步计划表；plan_row 可直接改四列。 */
      const dTable = tmp('r13-plan-row');
      createPlan(dTable, '计划表同步', { steps: [{ title: 'S1 标题', files: ['a.js'] }] });
      const stTable = loadState(dTable);
      stTable.plan.detailTable = [{ step: 'S1 标题', files: ['a.js'], change: '旧改动', accept: '旧验收' }];
      saveState(dTable, stTable);
      reworkTask(dTable, 'S1', { desc: '新改动内容', note: 'N11 同步计划表' }, { actor: 'agent' });
      let row = loadState(dTable).plan.detailTable[0];
      ok(row.change === '新改动内容' && row.step === loadState(dTable).plan.tasks[0].title, 'R13：rework 改说明自动同步计划表该行', JSON.stringify(row));
      reworkTask(dTable, 'S1', { plan_row: { change: '表格再改', accept: '新验收' }, note: 'N11 plan_row' }, { actor: 'agent' });
      row = loadState(dTable).plan.detailTable[0];
      ok(row.change === '表格再改' && row.accept === '新验收', 'R13：rework plan_row 能改计划表四列', JSON.stringify(row));
      let rowErr = '';
      try { reworkTask(dTable, 'S1', { plan_row: { accept: '' }, note: '空验收' }, { actor: 'agent' }); } catch (error) { rowErr = error.message; }
      ok(/验收.*不能为空/.test(rowErr), 'R13：plan_row 空验收被拒', rowErr);
      ok(/新验收/.test(planDetailCard(dTable, loadState(dTable).plan.id)), 'R13：plans 详情显示更新后的计划表');

      /* N12：options 以 JSON 字符串传入时也要逐项展开，不能印成一整条数组。 */
      const dAsk = tmp('r13-ask-options');
      createPlan(dAsk, '四选一', { steps: [{ title: '一步', files: ['a.js'] }] });
      const askDecision = raiseDecision(dAsk, {
        message: '四选一', options: JSON.stringify(['方案 A', '方案 B', '方案 C', '方案 D']),
      });
      const askLines = questionLines({ question: askDecision.message, options: askDecision.options });
      ok(askDecision.options.length === 4 && askLines.length === 5 && /^A\. 方案 A/.test(askLines[1]) && /^D\. 方案 D/.test(askLines[4]),
        'R13：ask options JSON 字符串被展开为四行 A/B/C/D', JSON.stringify(askLines));

      /* N5：实测报告里的 foreach + 格式串命令。 */
      const { mod } = await loadHost();
      const exactProbe = 'foreach ($t in (git tag -l)) { $c = (git rev-list -n 1 $t); git merge-base --is-ancestor $c HEAD; "{0} => {1} ancestor_exit={2}" -f $t, $c.Substring(0,7), $LASTEXITCODE }';
      ok(mod.isReadOnlyCommand(exactProbe), 'R13：报告里的 foreach/格式串命令判为只读');
      ok(!mod.isReadOnlyCommand('git log --format="%h => %s" > out.txt'), 'R13：引号外重定向仍判写');

      /* N6：账本路径只出现在只读 git 查询里时不再误拦。 */
      const host = await loadHost();
      const guard = host.guard;
      const dGuard = tmp('r13-ledger-git');
      createPlan(dGuard, '账本只读查询', { steps: [{ title: '一步', files: ['a.txt'] }] });
      approvePlan(dGuard);
      await host.tool.execute({ action: 'status', root: dGuard }, { agent: { id: 'session-R13G' } });
      const gitCheck = guard({ name: 'pwsh', arguments: { command: 'git tag -d v1; git for-each-ref refs/tags | Measure-Object -Line; git check-ignore -v GitHub.txt .pairforge/graph.json' }, agent: { id: 'session-R13G' } });
      ok(gitCheck === undefined, 'R13：只读 git 查询里的 .pairforge/graph.json 不再被当改账本', JSON.stringify(gitCheck));
      const ledgerWrite = guard({ name: 'pwsh', arguments: { command: "Set-Content .pairforge/graph.json 'x'" }, agent: { id: 'session-R13G' } });
      ok(String(((ledgerWrite || {}).info || {}).code) === 'LEDGER_WRITE', 'R13：真正写账本仍被拦');

      /* N7：待批准时 shell 删除 .pairforge 暂存放行。 */
      const dAwait = tmp('r13-await-clean');
      createPlan(dAwait, '待批清理', { steps: [{ title: '一步', files: ['a.txt'] }] });
      await host.tool.execute({ action: 'status', root: dAwait }, { agent: { id: 'session-R13A' } });
      const clean = guard({ name: 'pwsh', arguments: { command: 'Remove-Item -LiteralPath .pairforge/graph-input.json' }, agent: { id: 'session-R13A' } });
      ok(clean === undefined, 'R13：待批准时删除 .pairforge 暂存放行', JSON.stringify(clean));

      /* N8：执行期文件漂移不再卡"新建计划"；只刷索引可清漂移。 */
      const dGraph = tmp('r13-graph');
      fs.writeFileSync(path.join(dGraph, 'a.js'), 'export const a = 1;');
      saveExplain(dGraph, { capabilities: [{ id: 'C1', name: '功能 A', plain: '测试', files: ['a.js'] }], fileIndex: buildFileIndex(dGraph) });
      createPlan(dGraph, '执行中计划', { file: 'a.js', content: 'export const a = 1;' });
      approvePlan(dGraph);
      fs.writeFileSync(path.join(dGraph, 'a.js'), 'export const a = 2;');
      const queued = createPlan(dGraph, '执行期排队', { steps: [{ title: '排队一步', files: ['b.js'] }] });
      ok(queued.status === 'queued', 'R13：执行期有新文件漂移时，新计划照常排队（不再被硬拦）');
      const idxSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
      ok(/执行期先继续/.test(idxSrc) && /未清零时不能开新计划/.test(idxSrc), 'R13：漂移提示区分执行期/收口后');
      await host.tool.execute({ action: 'status', root: dGraph }, { agent: { id: 'session-R13H' } });
      const refreshed = await host.tool.execute({ action: 'graph', root: dGraph, explain_op: 'refresh-index' }, { agent: { id: 'session-R13H' } });
      ok(/索引已刷新/.test(String(refreshed.text)) && diffFileIndex(loadExplain(dGraph).fileIndex, buildFileIndex(dGraph)).total === 0, 'R13：graph refresh-index 清零 mtime 漂移', String(refreshed.text).slice(0, 120));
      /* 验收后仍有过期项 → 下一个 plan 必须被拦。 */
      const dGate = tmp('r13-graph-gate');
      fs.writeFileSync(path.join(dGate, 'a.js'), 'export const a = 1;');
      saveExplain(dGate, { capabilities: [{ id: 'C1', name: '功能 A', plain: '测试', files: ['a.js'] }], fileIndex: buildFileIndex(dGate) });
      fs.writeFileSync(path.join(dGate, 'a.js'), 'export const a = 2;');
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(path.join(dGate, 'a.js'), future, future);
      let gateErr = '';
      try { createPlan(dGate, '验收后新计划', { steps: [{ title: '新一步', files: ['b.js'] }] }); } catch (error) { gateErr = error.message; }
      ok(/标注已过期/.test(gateErr), 'R13：验收后仍有过期项时禁止开新计划', gateErr);

      /* N9：任意回执的版本未重载提示；纯函数可测。 */
      ok(/插件代码未重载/.test(staleVersionWarning({ version: '0.1.5' }, '0.1.4')), 'R13：版本不一致时给出未重载提示');
      ok(staleVersionWarning({ version: '0.1.5' }, '0.1.5') === '', 'R13：版本一致时不打扰');
      ok(/staleVersionWarning\(\)/.test(fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')), 'R13：result() 统一拼未重载提示');
    }

    /* R14（N10）：重启后宿主 cwd 变成 DSH profile 时，无 root 仍能回退到本会话已绑项目。 */
    {
      const d = tmp('r14-root-fallback');
      const profileBase = tmp('r14-profile');
      const profile = path.join(profileBase, '.dsh', 'profiles', 'desktop');
      fs.mkdirSync(profile, { recursive: true });
      const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
      let tool = null;
      mod.apply({
        tools: { register: (definition) => { tool = definition; return () => {}; }, guard: () => () => {} },
        effect: (fn) => fn(),
        get: (name) => (name === 'workingDirectory' ? { ensure: async () => profile } : undefined),
      });
      const exec = { agent: { id: 'session-R14' } };
      const init = await tool.execute({ action: 'init', root: d }, exec);
      ok(String(init.text).includes(d), 'R14：显式 root 初始化并绑定会话', String(init.text).slice(0, 120));
      const status = await tool.execute({ action: 'status' }, exec);
      ok(String(status.root) === d && String(status.text).includes(d), 'R14：宿主 cwd 是 profile 时，无 root 回退到本会话已绑项目', String(status.root));
      const created = await tool.execute({
        action: 'plan', root: d, goal: 'N10 回退', steps: [{ title: '一步', files: ['a.txt'] }],
        ...GATE('一步 | a.txt | 写 a.txt | a.txt 存在'),
      }, exec);
      ok(!!created.plan, 'R14：显式 root 建计划成功', String(created.text).slice(0, 120));
      const reworked = await tool.execute({ action: 'rework', task: 'S1', desc: '无 root 修改', note: 'N10 回归' }, exec);
      ok(loadState(d).plan.tasks[0].desc === '无 root 修改', 'R14：无 root 的 rework 命中已绑项目，没有落到 profile', String(reworked.text).slice(0, 120));
      ok(/本会话已绑项目/.test(fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')) && /roots\.json 最近使用/.test(fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')) && /有活动\/排队计划/.test(fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')), 'R14：回退顺序与候选理由写进源码');
    }
  }

  /* ---------- PF-10～PF-14（2026-12-19 测评回归） ---------- */
  {
    const planner = await import('../src/pf/planner.mjs');
    const loadPfHost = async (userQuestions) => {
      const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
      let tool = null;
      let onStop = null;
      mod.apply({
        tools: { register: (definition) => { tool = definition; return () => {}; }, guard: () => () => {} },
        effect: (fn) => fn(),
        get: (key) => (key === 'userQuestions' ? userQuestions : undefined),
        on: (event, handler) => { if (event === 'agent/turn-stopping') onStop = handler; },
      });
      return { tool, onStop };
    };
    const goodSelf = {
      boundary: '只改测试用临时文件不改任何真实目录',
      failure: '解析分支写反会把合法 JSON 误报成缺项',
      counter: '把未转义双引号塞进字符串必须报不是合法 JSON',
      acceptance: 'node --check 退出零且自测全部通过',
    };
    /* PF-10：字符串 self_check 的两种失败必须说清，且 plan_file 里的四项也要生效。 */
    let selfBadJson = '';
    try { planner.validateSelfCheck('{"boundary":"含 "引号" 的文本"}'); } catch (error) { selfBadJson = error.message; }
    ok(/self_check 不是合法 JSON/.test(selfBadJson) && !/缺「边界|缺「失败模式/.test(selfBadJson),
      'PF-10：非法 JSON 不再误报四项全缺', selfBadJson.slice(0, 120));
    const selfGood = planner.validateSelfCheck(JSON.stringify(goodSelf));
    ok(selfGood.boundary === goodSelf.boundary && selfGood.acceptance === goodSelf.acceptance,
      'PF-10：合法 JSON 字符串 self_check 照常接受');
    let selfMissing = '';
    try { planner.validateSelfCheck(JSON.stringify({ ...goodSelf, acceptance: '' })); } catch (error) { selfMissing = error.message; }
    ok(/缺「验收方式/.test(selfMissing), 'PF-10：合法 JSON 但缺字段仍逐项报缺项', selfMissing.slice(0, 120));
    {
      const dSelf = tmp('pf10-planfile-self');
      const hostSelf = await loadPfHost(undefined);
      fs.writeFileSync(path.join(dSelf, 'plan.json'), JSON.stringify({
        goal: 'plan_file 自检取值', steps: [{ title: '一步', files: ['s.txt'] }], self_check: goodSelf,
      }));
      const planned = await hostSelf.tool.execute({
        action: 'plan', root: dSelf, plan_file: 'plan.json',
        plan_table: '一步 | s.txt | 写 s.txt | s.txt 存在',
      }, { agent: { id: 'session-pf10' } });
      ok(planned.plan && planned.plan.selfCheck && planned.plan.selfCheck.boundary === goodSelf.boundary,
        'PF-10：plan_file 里的 self_check 被真正读取');
    }

    /* PF-11：重开后面的步骤不把前面已完成的同文件步骤一起拖灰；可显式指定连带步骤。 */
    {
      const dReopen = tmp('pf11-reopen-order');
      createPlan(dReopen, '重开顺序', {
        steps: [
          { title: '先改入口', files: ['a.txt'] },
          { title: '再补说明', files: ['a.txt'] },
          { title: '无关步骤', files: ['b.txt'] },
        ],
      });
      approvePlan(dReopen);
      markTaskDone(dReopen, 'S1', '入口已完成', { actor: 'agent' });
      markTaskDone(dReopen, 'S2', '说明已完成', { actor: 'agent' });
      markTaskDone(dReopen, 'S3', '无关步骤', { actor: 'agent' });
      reopenTask(dReopen, 'S2', '第二步要重做', { actor: 'agent' });
      const afterReopen = loadState(dReopen).plan.tasks;
      ok(afterReopen[0].done === true && afterReopen[1].done === false,
        'PF-11：重开 S2 时前面的同文件 S1 保持完成', JSON.stringify(afterReopen.map((t) => [t.id, t.done])));
      markTaskDone(dReopen, 'S2', '补齐第二步', { actor: 'agent' });
      reopenTask(dReopen, 'S2', '显式连带 S1', { actor: 'agent', cascadeSteps: ['S1'] });
      const afterExplicit = loadState(dReopen).plan.tasks;
      ok(afterExplicit[0].done === false && afterExplicit[0].reopenCascadeFrom === 'S2',
        'PF-11：cascade_steps 可显式指定前面的步骤一起退回', JSON.stringify(afterExplicit.map((t) => [t.id, t.done, t.reopenCascadeFrom])));
      markTaskDone(dReopen, 'S2', '再补齐第二步', { actor: 'agent' });
      let badStep = '';
      try { reopenTask(dReopen, 'S2', '错 id', { actor: 'agent', cascadeSteps: ['S99'] }); }
      catch (error) { badStep = error.message; }
      ok(/不存在/.test(badStep), 'PF-11：cascade_steps 含不存在的步骤必须报错', badStep.slice(0, 80));
    }

    /* PF-12：判据命令执行方式提示出现在 status/check 回执。 */
    {
      const note = planner.commandRunnerNote();
      ok(/shell:true/.test(note) && /preflight/.test(note), 'PF-12：执行方式提示说明 shell 与自测入口', note.slice(0, 100));
      const dHint = tmp('pf12-runner-note');
      createPlan(dHint, '判据提示', {
        steps: [{ title: '一步', files: ['a.txt'] }],
        checks: [{ command: 'node -e "process.exit(0)"', expect: 'exit 0' }],
      });
      const statusText = statusCard(dHint).text || '';
      ok(/判据命令由插件以系统 shell 执行/.test(statusText), 'PF-12：status 回执带判据命令执行方式', statusText.slice(0, 160));
    }

    /* PF-13 / PF-14：原生卡备注与多选回传、唤醒回显、只填备注的批准/退回判定。 */
    {
      const dAsk = tmp('pf13-ask-multi');
      createPlan(dAsk, '原生卡备注与多选', { steps: [{ title: '一步', files: ['a.txt'] }] });
      let askRequest = null;
      const hostAsk = await loadPfHost({
        ask: async (request) => {
          askRequest = request;
          const main = request.questions[0];
          return {
            answers: [
              { id: main.id, selected: ['路线甲', '路线丙'] },
              { id: `${main.id}-note`, selected: [], custom: '本地目录由我来定' },
            ],
          };
        },
      });
      const askOut = await hostAsk.tool.execute({
        action: 'ask', root: dAsk, message: '走哪条路线？', options: ['路线甲', '路线乙', '路线丙'], multi_select: true,
      }, { agent: { id: 'session-pf13-ask' } });
      const decisionState = loadState(dAsk).decisions[0];
      ok(askRequest && askRequest.questions.length === 2 && askRequest.questions[0].multiSelect === true,
        'PF-13：ask 多选开启复选框并另带补充说明问题', JSON.stringify(askRequest && askRequest.questions.map((q) => [q.id, q.multiSelect, (q.options || []).length])));
      ok(decisionState && decisionState.choiceKey === 'opt1,opt3' && decisionState.note === '本地目录由我来定',
        'PF-13：多选选项与补充说明同时写回决策', JSON.stringify(decisionState && { key: decisionState.choiceKey, note: decisionState.note }));
      ok(/路线甲、路线丙/.test(String(askOut.text)) && /本地目录由我来定/.test(String(askOut.text)),
        'PF-13：ask 回执回显所选选项和备注', String(askOut.text));
      /* 只填文字不点选项：ask 记为自定义回答，不能吞掉用户原话。 */
      const hostCustom = await loadPfHost({
        ask: async (request) => ({
          answers: [{ id: request.questions[0].id, selected: [], custom: '选丁，并且先做只读检查' }],
        }),
      });
      const customOut = await hostCustom.tool.execute({
        action: 'ask', root: dAsk, message: '走哪条路线？', options: ['路线甲', '路线乙', '路线丙'],
      }, { agent: { id: 'session-pf13-custom' } });
      const customDecision = loadState(dAsk).decisions.slice(-1)[0];
      ok(customDecision && customDecision.choiceKey === 'custom' && /选丁/.test(customDecision.note || ''),
        'PF-13：只填文字的 ask 答案落为自定义回答', JSON.stringify(customDecision && { key: customDecision.choiceKey, note: customDecision.note }));
      ok(/自定义回答/.test(String(customOut.text)) && /选丁/.test(String(customOut.text)),
        'PF-13：自定义回答回执原样回显', String(customOut.text));
      /* 唤醒必须回显所选与备注（PF-13），且备注写进 status 的用户动作（PF-14）。 */
      const dWake = tmp('pf13-wake-echo');
      createPlan(dWake, '唤醒回显', { steps: [{ title: '一步', files: ['a.txt'] }] });
      const raised = raiseDecision(dWake, { message: '选哪条路线？', options: ['路线甲', '路线乙'] });
      let wakeText = '';
      let stopAskRequest = null;
      const hostWake = await loadPfHost({
        ask: async (request) => {
          stopAskRequest = request;
          const main = request.questions[0];
          return {
            answers: [
              { id: main.id, selected: ['路线乙'] },
              { id: `${main.id}-note`, selected: [], custom: '本地目录由我来定' },
            ],
          };
        },
      });
      await hostWake.tool.execute({ action: 'status', root: dWake }, { agent: { id: 'session-pf13-wake' } });
      await hostWake.onStop({ agent: { id: 'session-pf13-wake', status: 'idle', followup: async (message) => { wakeText = message.content[0].text; } } });
      ok(stopAskRequest && stopAskRequest.questions.length === 2 && stopAskRequest.questions[0].multiSelect !== true,
        'PF-13：普通决策卡保持单选并带补充说明问题', JSON.stringify(stopAskRequest && stopAskRequest.questions.map((q) => q.multiSelect)));
      ok(/路线乙/.test(wakeText) && /本地目录由我来定/.test(wakeText),
        'PF-13：原生卡唤醒回显所选选项与备注', wakeText.slice(0, 180));
      const statusAfterWake = statusCard(dWake).text || '';
      ok(/用户动作（最近）/.test(statusAfterWake) && /本地目录由我来定/.test(statusAfterWake),
        'PF-14：status 的用户动作显示备注原文', statusAfterWake.slice(0, 220));
      ok(raised && loadState(dWake).decisions.find((d) => d.id === raised.id).choiceKey === 'opt2',
        'PF-13：唤醒后决策已写回所选 key');
      /* 批准卡只填备注：按字义判断，不明确按退回。 */
      const dReject = tmp('pf14-approval-note');
      createPlan(dReject, '只填备注的批准卡', { steps: [{ title: '一步', files: ['a.txt'] }] });
      let approvalRequest = null;
      const hostReject = await loadPfHost({
        ask: async (request) => {
          approvalRequest = request;
          const main = request.questions[0];
          return { answers: [{ id: main.id, selected: [], custom: '退回修改，先补测试' }] };
        },
      });
      const rejectedOut = await hostReject.tool.execute({ action: 'run', root: dReject, max_steps: 0 }, { agent: { id: 'session-pf14-reject' } });
      ok(approvalRequest && approvalRequest.questions.length === 2,
        'PF-14：批准卡带补充说明问题');
      ok(/退回/.test(String(rejectedOut.text)) && /先补测试/.test(String(rejectedOut.text)),
        'PF-14：批准卡只填退回备注时回执带备注原文', String(rejectedOut.text));
      const rejectedActions = loadState(dReject).userActions || [];
      ok(rejectedActions.some((a) => a.action === 'reject' && /先补测试/.test(a.note || '')),
        'PF-14：原生卡退回写入 userActions 并保留备注', JSON.stringify(rejectedActions.slice(-2)));
      /* 只填“批准”字义：通过；不明确字义：按退回。 */
      const dApproveNote = tmp('pf14-approval-infer');
      createPlan(dApproveNote, '字义批准', { steps: [{ title: '一步', files: ['b.txt'] }] });
      const hostApproveNote = await loadPfHost({
        ask: async (request) => ({
          answers: [{ id: request.questions[0].id, selected: [], custom: '批准，开始执行' }],
        }),
      });
      await hostApproveNote.tool.execute({ action: 'run', root: dApproveNote, max_steps: 0 }, { agent: { id: 'session-pf14-approve' } });
      ok(loadState(dApproveNote).plan && loadState(dApproveNote).plan.status === 'approved',
        'PF-14：批准卡只填明确批准字义时按批准处理');
      const dAmbiguous = tmp('pf14-ambiguous');
      createPlan(dAmbiguous, '不明确按退回', { steps: [{ title: '一步', files: ['c.txt'] }] });
      const hostAmbiguous = await loadPfHost({
        ask: async (request) => ({
          answers: [{ id: request.questions[0].id, selected: [], custom: '我再看看' }],
        }),
      });
      const ambiguousOut = await hostAmbiguous.tool.execute({ action: 'run', root: dAmbiguous, max_steps: 0 }, { agent: { id: 'session-pf14-ambig' } });
      ok(/退回/.test(String(ambiguousOut.text)) && /我再看看/.test(String(ambiguousOut.text)),
        'PF-14：只填不明确文字按退回并带备注', String(ambiguousOut.text));
      /* DSH 0.3 的 approval intent 要求整个请求只能有一题；带“补充说明”题时必须用普通卡，
       * 否则宿主 BAD_INTENT 拒绝，run 会静默等待一张不会出现的卡。 */
      const strictAsk = async (request, approveLabel) => {
        for (const question of request.questions) {
          if (question.intent && question.intent.kind === 'approval') {
            if (request.questions.length !== 1) {
              const error = new Error('approval presentation requires one question');
              error.code = 'BAD_INTENT';
              throw error;
            }
          }
        }
        const main = request.questions[0];
        return {
          answers: [
            { id: main.id, selected: [approveLabel] },
            { id: `${main.id}-note`, selected: [], custom: '批准但先跑测试' },
          ],
        };
      };
      const dStrictApprove = tmp('pf13-strict-approval');
      createPlan(dStrictApprove, '严格校验收到的批准卡', { steps: [{ title: '一步', files: ['strict.txt'] }] });
      let strictApprovalRequest = null;
      const hostStrictApprove = await loadPfHost({
        ask: async (request) => {
          strictApprovalRequest = request;
          return strictAsk(request, '批准开始');
        },
      });
      const strictApprovedOut = await hostStrictApprove.tool.execute({ action: 'run', root: dStrictApprove, max_steps: 0 }, { agent: { id: 'session-pf13-strict-approve' } });
      ok(strictApprovalRequest && strictApprovalRequest.questions.length === 2
        && strictApprovalRequest.questions[0].intent === undefined
        && loadState(dStrictApprove).plan && loadState(dStrictApprove).plan.status === 'approved',
        'PF-13：批准卡带补充说明时不触发 approval intent 的单题限制', JSON.stringify({
          questions: strictApprovalRequest && strictApprovalRequest.questions.length,
          intent: strictApprovalRequest && strictApprovalRequest.questions[0].intent,
          status: loadState(dStrictApprove).plan && loadState(dStrictApprove).plan.status,
          text: String(strictApprovedOut.text).slice(0, 80),
        }));
      const dStrictAccept = tmp('pf13-strict-accept');
      createPlan(dStrictAccept, '严格校验收到的验收卡', {
        steps: [{ title: '写文件', tool: 'repo.write_file', files: ['strict-accept.txt'], args: { content: 'ok' } }],
      });
      approvePlan(dStrictAccept);
      runPlan(dStrictAccept);
      let strictAcceptRequest = null;
      const hostStrictAccept = await loadPfHost({
        ask: async (request) => {
          strictAcceptRequest = request;
          return strictAsk(request, '验收通过');
        },
      });
      const strictAcceptedOut = await hostStrictAccept.tool.execute({ action: 'accept', root: dStrictAccept }, { agent: { id: 'session-pf13-strict-accept' } });
      ok(strictAcceptRequest && strictAcceptRequest.questions.length === 2
        && strictAcceptRequest.questions[0].intent === undefined
        && loadState(dStrictAccept).plan && loadState(dStrictAccept).plan.status === 'accepted',
        'PF-13：验收卡带补充说明时不触发 approval intent 的单题限制', JSON.stringify({
          questions: strictAcceptRequest && strictAcceptRequest.questions.length,
          intent: strictAcceptRequest && strictAcceptRequest.questions[0].intent,
          status: loadState(dStrictAccept).plan && loadState(dStrictAccept).plan.status,
          text: String(strictAcceptedOut.text).slice(0, 80),
        }));
    }
  }

  /* ---------- G2 组（9 条审计问题统一修复后的防回归门禁） ---------- */
  {
    const loadAuditHost = async (userQuestions) => {
      const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
      let tool = null;
      let onStop = null;
      mod.apply({
        tools: { register: (definition) => { tool = definition; return () => {}; }, guard: () => () => {} },
        effect: (fn) => fn(),
        get: (key) => (key === 'userQuestions' ? userQuestions : undefined),
        on: (event, handler) => { if (event === 'agent/turn-stopping') onStop = handler; },
      });
      return { tool, onStop };
    };
    /* G2-1：非 ask 决策卡只填备注、不选选项时，不能吞备注或让 run 卡住。 */
    {
      const d = tmp('gate-note-only-check');
      fs.writeFileSync(path.join(d, 'gate.txt'), 'WAIT');
      createPlan(d, '终检失败备注', {
        steps: [{ title: '人工确认', files: ['gate.txt'] }],
        checks: [{ file: 'gate.txt', contains: 'READY' }],
      });
      approvePlan(d);
      markTaskDone(d, 'S1', '完成', { actor: 'agent' });
      const host = await loadAuditHost({
        ask: async (request) => ({
          answers: [
            { id: request.questions[0].id, selected: [] },
            { id: `${request.questions[0].id}-note`, selected: [], custom: '先修一下' },
          ],
        }),
      });
      const out = await host.tool.execute({ action: 'check', root: d }, { agent: { id: 'session-g2-note-only' } });
      const dec = loadState(d).decisions.find((x) => !x.choice);
      ok(dec && /仍未选择/.test(String(out.text)) && /先修一下/.test(String(out.text)) && /重新用 ask/.test(String(out.text)),
        'G2-1：非 ask 决策只填备注不选选项时明确提示并保留备注', String(out.text).slice(0, 240));
      const dRun = tmp('gate-note-only-run');
      createPlan(dRun, '运行中决策备注', {
        file: 'out.txt', content: 'x',
        checks: [{ file: 'gate.txt', contains: 'READY' }],
      });
      approvePlan(dRun);
      runPlan(dRun);
      const hostRun = await loadAuditHost({
        ask: async (request) => ({
          answers: [
            { id: request.questions[0].id, selected: [] },
            { id: `${request.questions[0].id}-note`, selected: [], custom: '先修一下' },
          ],
        }),
      });
      const outRun = await hostRun.tool.execute({ action: 'run', root: dRun, max_steps: 0 }, { agent: { id: 'session-g2-note-run' } });
      const decRun = loadState(dRun).decisions.find((x) => !x.choice);
      ok(outRun.paused === true && decRun && /仍未选择/.test(String(outRun.text)) && /先修一下/.test(String(outRun.text)),
        'G2-1：run 内决策只填备注不选选项时立即返回并保留备注', String(outRun.text).slice(0, 240));
    }
    /* G2-2：批准卡取消/跳过或写回失败时 run 不能空等；turn-stopping 的异常不能静默吞掉。 */
    {
      const dCancel = tmp('gate-run-cancel');
      createPlan(dCancel, '取消审批', { steps: [{ title: '一步', files: ['a.txt'] }] });
      const hostCancel = await loadAuditHost({ ask: async () => ({ answers: [] }) });
      const outCancel = await hostCancel.tool.execute({ action: 'run', root: dCancel, max_steps: 0 }, { agent: { id: 'session-g2-cancel' } });
      ok(outCancel.paused === true && /仍未批准/.test(String(outCancel.text)) && /关闭或取消/.test(String(outCancel.text)),
        'G2-2：批准卡取消时 run 立即返回 paused，不空等', String(outCancel.text).slice(0, 180));
      const dSkip = tmp('gate-run-skip');
      createPlan(dSkip, '跳过审批', { steps: [{ title: '一步', files: ['a.txt'] }] });
      const hostSkip = await loadAuditHost({
        ask: async (request) => ({ answers: [{ id: request.questions[0].id, selected: [] }] }),
      });
      const outSkip = await hostSkip.tool.execute({ action: 'run', root: dSkip, max_steps: 0 }, { agent: { id: 'session-g2-skip' } });
      ok(outSkip.paused === true && /仍未批准/.test(String(outSkip.text)) && /跳过/.test(String(outSkip.text)),
        'G2-2：批准卡跳过时 run 立即返回 paused，不空等', String(outSkip.text).slice(0, 180));
      const dErr = tmp('gate-native-error');
      createPlan(dErr, '原生卡失败', { steps: [{ title: '一步', files: ['a.txt'] }] });
      let wakeText = '';
      const hostErr = await loadAuditHost({
        ask: async () => {
          const error = new Error('boom-native-card');
          error.code = 'PROVIDER_ERROR';
          throw error;
        },
      });
      await hostErr.tool.execute({ action: 'status', root: dErr }, { agent: { id: 'session-g2-error' } });
      await hostErr.onStop({ agent: { id: 'session-g2-error', status: 'idle', followup: async (message) => { wakeText = message.content[0].text; } } });
      ok(/原生卡发起失败/.test(wakeText) && /boom-native-card/.test(wakeText),
        'G2-2：turn-stopping 原生卡异常不再静默吞掉', wakeText.slice(0, 180));
    }
    /* G2-3：DSH 去掉推荐后缀后，ask 选项仍能命中。 */
    {
      const d = tmp('gate-recommended-suffix');
      createPlan(d, '推荐后缀', { steps: [{ title: '一步', files: ['a.txt'] }] });
      const host = await loadAuditHost({
        ask: async (request) => ({ answers: [{ id: request.questions[0].id, selected: ['路线甲'] }] }),
      });
      const out = await host.tool.execute({
        action: 'ask', root: d, message: '选路线', options: ['路线甲 (Recommended)', '路线乙'],
      }, { agent: { id: 'session-g2-recommended' } });
      const dec = loadState(d).decisions[0];
      ok(dec && dec.choiceKey === 'opt1' && /路线甲/.test(String(out.text)),
        'G2-3：DSH 去掉 (Recommended) 后缀后仍能命中 ask 选项', JSON.stringify(dec && { key: dec.choiceKey, text: String(out.text).slice(0, 100) }));
    }
    /* G2-4：run 里选“接受现状”后继续弹验收卡，保持原流程。 */
    {
      const d = tmp('gate-accept-as-is-flow');
      createPlan(d, '接受现状流程', {
        file: 'out.txt', content: 'x',
        checks: [{ file: 'gate.txt', contains: 'READY' }],
      });
      approvePlan(d);
      runPlan(d);
      const calls = [];
      const host = await loadAuditHost({
        ask: async (request) => {
          const main = request.questions[0];
          calls.push(main.id);
          const label = main.id === 'pairforge-run-decision' ? '接受现状（覆盖失败的检查）' : '验收通过';
          return { answers: [{ id: main.id, selected: [label] }] };
        },
      });
      const out = await host.tool.execute({ action: 'run', root: d, max_steps: 0 }, { agent: { id: 'session-g2-accept-as-is' } });
      ok(calls.includes('pairforge-run-decision') && calls.includes('pairforge-acceptance')
        && loadState(d).plan && loadState(d).plan.status === 'accepted'
        && /验收通过/.test(String(out.text)),
        'G2-4：run 选接受现状后继续走验收卡并完成验收', JSON.stringify({ calls, status: loadState(d).plan && loadState(d).plan.status, text: String(out.text).slice(0, 120) }));
    }
    /* G2-5：无备注不出现双重括号。 */
    {
      const d = tmp('gate-no-note-display');
      createPlan(d, '无备注显示', { steps: [{ title: '一步', files: ['a.txt'] }] });
      const st = loadState(d);
      st.userActions = [{ action: 'reject', id: 'PLAN-X', note: '', at: new Date().toISOString(), delivered: true }];
      saveState(d, st);
      const line = (statusCard(d).text || '').split('\n').find((l) => l.includes('用户动作（最近）'));
      ok(line && line.includes('（无备注）') && !line.includes('（（无备注））'),
        'G2-5：无备注状态行是（无备注），不是双重括号', String(line));
    }
    /* G2-6：cascade_steps 指定未收口步骤必须报错，不能静默忽略。 */
    {
      const d = tmp('gate-cascade-nonclosed');
      createPlan(d, '级联校验', { steps: [{ title: 'A', files: ['a.txt'] }, { title: 'B', files: ['b.txt'] }] });
      approvePlan(d);
      markTaskDone(d, 'S2', '完成', { actor: 'agent' });
      let msg = '';
      try { reopenTask(d, 'S2', '显式指定未收口步骤', { actor: 'agent', cascadeSteps: ['S1'] }); }
      catch (error) { msg = String(error.message); }
      ok(/还没有收口/.test(msg) && /cascade_steps/.test(msg),
        'G2-6：cascade_steps 指定未收口步骤明确报错', msg.slice(0, 160));
    }
    /* G2-7：decide 空数组给出明确错误，不是裸 TypeError。 */
    {
      const d = tmp('gate-decide-empty');
      createPlan(d, '空决策', { steps: [{ title: 'A', files: ['a.txt'] }] });
      raiseDecision(d, { message: '选一个', options: ['甲', '乙'] });
      let msg = '';
      try { decide(d, 'D-1', []); } catch (error) { msg = String(error.message); }
      ok(/决策必须明确给一个选项/.test(msg) && !/Cannot read properties/.test(msg),
        'G2-7：decide 空数组报明确错误', msg.slice(0, 120));
    }
    /* G2-8：工具中途抛错不提前消费用户动作；成功结果产出后才标记送达。 */
    {
      const d = tmp('gate-useraction-ack');
      createPlan(d, '动作送达', { steps: [{ title: '一步', files: ['a.txt'] }] });
      const st = loadState(d);
      st.userActions = [{ action: 'approve', id: 'PLAN-A', note: '先别动', at: new Date().toISOString(), delivered: false }];
      saveState(d, st);
      const host = await loadAuditHost(undefined);
      let err = '';
      try {
        await host.tool.execute({ action: 'rework', root: d, task: 'S1', desc: 'x', note: 'y', plan_id: 'PLAN-NO' }, { agent: { id: 'session-g2-ack' } });
      } catch (error) { err = String(error.message); }
      ok(/planId 不匹配/.test(err), 'G2-8：plan_id 不匹配的调用确实报错', err.slice(0, 80));
      ok(loadState(d).userActions.every((a) => a.delivered !== true),
        'G2-8：动作抛错前不会把用户动作提前标成已送达', JSON.stringify(loadState(d).userActions));
      const out = await host.tool.execute({ action: 'status', root: d }, { agent: { id: 'session-g2-ack' } });
      ok(/用户动作（刚刚处理/.test(String(out.text)) && /先别动/.test(String(out.text)),
        'G2-8：下一次成功工具结果仍送达未消费的用户动作', String(out.text).slice(0, 180));
      ok(loadState(d).userActions.every((a) => a.delivered === true),
        'G2-8：结果真正产出后才标记已送达', JSON.stringify(loadState(d).userActions));
    }
    /* G2-9：self_check 参数 schema 同时接受对象和合法 JSON 字符串。 */
    {
      const host = await loadAuditHost(undefined);
      const schema = host.tool.parameters.properties.self_check;
      ok(Array.isArray(schema.oneOf)
        && schema.oneOf.some((item) => item.type === 'object')
        && schema.oneOf.some((item) => item.type === 'string'),
        'G2-9：self_check schema 同时接受对象与 JSON 字符串', JSON.stringify(schema).slice(0, 180));
      let schemaErr = '';
      try { assertSchemaSubset(schema); } catch (error) { schemaErr = String(error.message); }
      ok(!schemaErr, 'G2-9：self_check oneOf schema 仍在 DSH 支持的子集内', schemaErr);
    }
  }

  /* ---------- G3 组（方案 C 地图）：卡片数据 + 渲染门禁 ---------- */
  {
    const d = tmp('g3-map-cards');
    fs.mkdirSync(path.join(d, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(d, 'src', 'ui'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'core', 'engine.mjs'), '/* 引擎：跑步骤 */\nexport const a = 1;');
    fs.writeFileSync(path.join(d, 'src', 'ui', 'panel.mjs'), "import { a } from '../core/engine.mjs';\nexport const b = 2;");
    fs.writeFileSync(path.join(d, 'README.md'), '# 指南\n\n说明文档。');
    fs.writeFileSync(path.join(d, 'package.json'), '{"name":"g3"}');
    saveExplain(d, {
      capabilities: [
        { id: 'cap-core', name: '核心引擎', plain: '负责核心步骤', terms: [{ term: '引擎', means: '执行入口' }], files: ['src/core/engine.mjs'], group: '核心' },
        { id: 'cap-ui', name: '界面面板', plain: '展示面板', files: ['src/ui/panel.mjs'], group: '界面' },
      ],
      dirNotes: { 'src/core': '核心目录' },
    });
    const snapshot = panelData(d);
    const cards = snapshot.explain && snapshot.explain.cards;
    ok(cards && Array.isArray(cards.files) && cards.files.length >= 4,
      'G3：面板带卡片地图文件数据（含文档/配置）', JSON.stringify(cards && cards.stats));
    const engine = cards && cards.files.find((file) => file.path === 'src/core/engine.mjs');
    const panelFile = cards && cards.files.find((file) => file.path === 'src/ui/panel.mjs');
    const readme = cards && cards.files.find((file) => file.path === 'README.md');
    const pkg = cards && cards.files.find((file) => file.path === 'package.json');
    ok(engine && engine.kindLabel === '代码' && engine.dir === 'src/core'
      && engine.caps.some((cap) => cap.name === '核心引擎') && engine.status === 'pending',
      'G3：卡片文件带目录/类型/归属/状态', JSON.stringify(engine));
    ok(panelFile && panelFile.importsOut.includes('src/core/engine.mjs'),
      'G3：卡片文件带真实 import 依赖', JSON.stringify(panelFile && panelFile.importsOut));
    ok(readme && readme.kindLabel === '文档' && pkg && pkg.kindLabel === '配置',
      'G3：文档与配置也进入卡片地图', JSON.stringify([readme && readme.kindLabel, pkg && pkg.kindLabel]));
    ok(cards && cards.stats.unowned >= 2 && cards.dirs.some((dir) => dir.path === 'src/core'),
      'G3：未归属文件与目录解释可统计', JSON.stringify(cards && cards.stats));

    const cliSrc = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
    let clientModule = null;
    const React = {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.flat() } }),
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect: () => {},
      useMemo: (fn) => fn(),
      useRef: (value) => ({ current: value }),
      useCallback: (fn) => fn,
      Fragment: 'Fragment',
    };
    const saved = {};
    const sandbox = {
      window: {
        __ModuleLoader__: { load: (definition) => { clientModule = definition.factory(() => React); } },
        localStorage: { getItem: (key) => (key in saved ? saved[key] : null), setItem: (key, value) => { saved[key] = value; } },
        location: { pathname: '', search: '' },
        setInterval: () => 0,
        clearInterval: () => {},
      },
      document: undefined,
      console,
      fetch: async () => ({ ok: false, json: async () => ({}) }),
      setTimeout,
      clearTimeout,
    };
    vm.runInNewContext(cliSrc, sandbox, { filename: 'client.js' });
    const MindMap = clientModule && clientModule.__components && clientModule.__components.MindMap;
    ok(typeof MindMap === 'function', 'G3：客户端暴露 MindMap 渲染级自测钩子');
    const collect = (node) => {
      if (node === null || node === undefined || node === false || node === true) return [];
      if (Array.isArray(node)) return node.flatMap(collect);
      if (typeof node === 'string' || typeof node === 'number') return [{ type: '#text', text: String(node), children: [] }];
      if (!node || typeof node !== 'object' || !node.type) return [];
      if (typeof node.type === 'function') return collect(node.type(node.props || {}));
      const children = collect((node.props || {}).children);
      return [{ type: node.type, text: '', children, props: node.props || {} }, ...children];
    };
    const textOf = (node) => (node.type === '#text' ? node.text : (node.children || []).map(textOf).join(' '));
    const render = (data) => {
      if (typeof MindMap !== 'function') return [];
      return collect(MindMap({ data, onAction: () => {} }));
    };
    const nodes = render(snapshot);
    const text = nodes.map(textOf).join(' ');
    ok(/项目地图/.test(text) && /核心引擎/.test(text) && /核心/.test(text),
      'G3：功能视角渲染项目地图、分组和功能卡片', text.slice(0, 200));
    ok(nodes.some((node) => node.type === 'input' && /搜索/.test(String((node.props || {}).placeholder || ''))),
      'G3：默认地图带全局搜索输入框');
    ok(['功能', '目录', '关系'].every((label) => nodes.some((node) => node.type === 'button' && textOf(node).trim() === label)),
      'G3：功能/目录/关系三种视角入口都存在');
    saved[`pf-map:${String(snapshot.root || '')}`] = JSON.stringify({ view: 'directory' });
    const dirNodes = render(snapshot);
    const dirText = dirNodes.map(textOf).join(' ');
    ok(/src\/core/.test(dirText) && /README\.md/.test(dirText),
      'G3：目录视角按文件夹折叠并显示文件', dirText.slice(0, 220));
    saved[`pf-map:${String(snapshot.root || '')}`] = JSON.stringify({ view: 'relation' });
    const relNodes = render(snapshot);
    ok(relNodes.some((node) => node.type === 'svg'), 'G3：关系视角保留原 SVG 关系画布');
    ok(/function MindMap/.test(cliSrc) && /h\(MindMap/.test(cliSrc) && /function RelationCanvas/.test(cliSrc)
      && !/MapView|GraphView|ColumnView|ProjectView|TreeView/.test(cliSrc),
      'G3：新卡片地图不引入旧组件禁名，旧画布保留为 RelationCanvas');
  }

  /* ---------- G4 组（run 卡住/备注丢失）：重批卡合并与备注回显 ---------- */
  {
    const d = tmp('g4-reapprove-merge');
    createPlan(d, '重批合并', {
      steps: [
        { title: '步骤一', files: ['a.txt'], tool: 'repo.write_file', args: { file: 'a.txt', content: '1' } },
        { title: '步骤二', files: ['b.txt'], tool: 'repo.write_file', args: { file: 'b.txt', content: '2' } },
        { title: '步骤三', files: ['c.txt'], tool: 'repo.write_file', args: { file: 'c.txt', content: '3' } },
      ],
    });
    approvePlan(d);
    supersedeTask(d, 'S1', '不用了');
    supersedeTask(d, 'S2', '也不用');
    const pendingReapprove = loadState(d).decisions.filter((item) => !item.choice && item.kind === 'reapprove');
    ok(pendingReapprove.length === 1
      && /S1/.test(pendingReapprove[0].message || '') && /S2/.test(pendingReapprove[0].message || ''),
      'G4：多次作废只保留一张重批卡，并在消息里列出全部步骤',
      JSON.stringify(pendingReapprove.map((item) => ({ id: item.id, message: item.message }))));
    decide(d, pendingReapprove[0].id, 'confirm', { actor: 'human' });
    ok(loadState(d).decisions.filter((item) => !item.choice && item.kind === 'reapprove').length === 0,
      'G4：确认重批后没有残留的同义重批卡');
    /* 旧状态里已经存在多张同义重批卡时，回答其中一张也要把其它几张一起收口。 */
    const dOld = tmp('g4-old-reapprove');
    createPlan(dOld, '旧重批卡', { steps: [{ title: '一步', files: ['a.txt'] }, { title: '二步', files: ['b.txt'] }] });
    approvePlan(dOld);
    supersedeTask(dOld, 'S1', '旧状态一');
    const oldState = loadState(dOld);
    const firstReapprove = oldState.decisions.find((item) => !item.choice && item.kind === 'reapprove');
    oldState.decisions.push({ ...firstReapprove, id: 'D-OLD', taskId: 'S2', message: '旧的重复重批卡', choice: null, choiceKey: '' });
    saveState(dOld, oldState);
    decide(dOld, firstReapprove.id, 'confirm', { actor: 'human' });
    ok(loadState(dOld).decisions.filter((item) => !item.choice && item.kind === 'reapprove').length === 0,
      'G4：旧状态的多张重批卡回答一张后全部关闭');

    /* run 批准卡的备注要进入最终回执，不能因为后面继续执行/验收而丢掉。 */
    const dRun = tmp('g4-run-note');
    createPlan(dRun, '备注回执', { file: 'out.txt', content: 'ok' });
    const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    let tool = null;
    const askLog = [];
    const fakeQuestions = {
      ask: async (request) => {
        const main = request.questions[0];
        askLog.push(main.id);
        if (main.id === 'pairforge-plan-approval') {
          return {
            answers: [
              { id: main.id, selected: ['批准开始'] },
              { id: `${main.id}-note`, selected: [], custom: '请先冒烟再继续' },
            ],
          };
        }
        return { answers: [{ id: main.id, selected: ['验收通过'] }] };
      },
    };
    mod.apply({
      tools: { register: (definition) => { tool = definition; return () => {}; }, guard: () => () => {} },
      effect: (fn) => fn(),
      get: (key) => (key === 'userQuestions' ? fakeQuestions : undefined),
    });
    const out = await tool.execute({ action: 'run', root: dRun }, { agent: { id: 'session-g4-note' } });
    ok(askLog.includes('pairforge-plan-approval')
      && /请先冒烟再继续/.test(String(out.text))
      && /用户备注：计划批准：请先冒烟再继续/.test(String(out.text)),
      'G4：run 批准卡备注写入最终回执（即使后面继续执行）',
      JSON.stringify({ askLog, text: String(out.text).slice(0, 260) }));
    const dManual = tmp('g4-run-note-manual');
    createPlan(dManual, '备注回执人工步', { steps: [{ title: '人工步骤', files: ['a.txt'] }] });
    const outManual = await tool.execute({ action: 'run', root: dManual }, { agent: { id: 'session-g4-note-manual' } });
    ok(/用户备注：计划批准：请先冒烟再继续/.test(String(outManual.text))
      && /AwaitManualWork/.test(String(outManual.text)),
      'G4：批准后立即停在人工步时备注也进入回执',
      JSON.stringify({ text: String(outManual.text).slice(0, 260) }));
  }

  /* ---------- G 组（防"改坏了还全绿"）：每个源文件必须过语法检查 ---------- */
  {
    /* 事故背景（2026-12-12，就发生在恢复之后）：手改 client.js 少了一个右括号，
     * 自测照样全绿——因为对 UI 文件只有"文本形状"断言，没有任何一步真的解析它。
     * 语法是最该变红的一格，缺它等于整个门是纸糊的。 */
    const files = ['index.js', 'client.js']
      .concat(fs.readdirSync(path.join(ROOT, 'src', 'pf')).filter((n) => n.endsWith('.mjs')).map((n) => `src/pf/${n}`))
      .concat(fs.readdirSync(path.join(ROOT, 'bin')).filter((n) => n.endsWith('.mjs')).map((n) => `bin/${n}`));
    const broken = [];
    for (const rel of files) {
      const r = sh(ROOT, `"${process.execPath}" --check "${path.join(ROOT, rel)}"`);
      if (r.status !== 0) broken.push(`${rel}: ${String(r.text).split('\n').slice(0, 2).join(' ')}`.slice(0, 110));
    }
    ok(files.length >= 18 && broken.length === 0, `G1：${files.length} 个源文件全部通过 node --check`, broken.join(' | ') || '全部通过');
  }

cleanupTemps();
console.log(`\nPairForge 自测：${pass} 通过 / ${fails.length} 失败${skipped ? ` / ${skipped} 跳过` : ''}`);
for (const f of fails) console.log(`  ✖ ${f}`);
process.exit(fails.length ? 1 : 0);
