/*
 * PairForge 宿主入口（0.2.0，2026-12-19：审批/提问交给 DSH 原生，插件只留计划/地图/约束）。
 *
 * 这一层只做四件事：
 *  1) 注册 pairforge 工具（plan / run / check / status …），把 src/pf/** 的能力端给 AI；
 *  2) 挂面板三条路由（data / action / events），把状态端给人；
 *  3) 挂工具守卫，把"关键决定"卡住（待批准、待决策、系统关键路径）；
 *  4) 把纪律注入系统提示与运行时上下文（用法提示静态进 section，约束/待办动态进 context）。
 *
 * 状态机、预算、检查、图谱这些逻辑都不在这里——这里只负责"接线"，
 * 因此本文件里出现的每个回执键都必须在 RESULT_SCHEMA 里声明（漏一个键 = 宿主整包拒收）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import {
  emptyState, isDshProfilePath, resolveProjectRoot, loadState, listAudit, listPlanRecords,
  formatAuditLine, saveState, statePath, audit,
} from './src/pf/state.mjs';
import { systemRisk, hasDestructiveVerb } from './src/pf/systemguard.mjs';
import {
  createPlan, approvePlan, runPlan, acceptPlan, rejectPlan, decide, statusCard, markTaskDone,
  checkPlan, plansCard, planDetailCard, archivePlanById, reasonLabel, questionForState,
  questionLines, raiseBudget, raiseDecision, supersedeTask, syncPlan, checkTimingLine, reconcileEvidence,
  pausePlan, resumePlan, stopPlan, skipTask, reorderTasks, reopenTask, reworkTask, directiveGate,
  activatePlan, deletePlan, reorderQueued, editPlan, userNoteText,
} from './src/pf/orchestrator.mjs';
import { checkCountLabel, commandRunnerNote, formatDuration, parsePlanTable, planCard, toolHelp, validatePlanTable, validateSelfCheck } from './src/pf/planner.mjs';
import { rollback, listCheckpoints } from './src/pf/safety.mjs';
import { exportEvidence } from './src/pf/evidence.mjs';
import { getVersionInfo, markLoaded, staleVersionWarning } from './src/pf/version.mjs';
import {
  addDirective, decisionHistory, hasState, panelData, planDetailById, planHistory, rememberRoot, removeDirective, setFolded,
} from './src/pf/panel.mjs';
import { buildExplainGraphCached, buildFileIndex, diffFileIndex } from './src/pf/graph.mjs';
import { waitForSettled } from './src/pf/wait.mjs';
import {
  ensureSkeleton, explainImpact, explainPrompt, explainStale, explainTodo, loadExplain, planTouchedFiles, saveExplain,
} from './src/pf/explain.mjs';

/**
 * 本份代码的版本（每次发版与 package.json 同步）。不能依赖 version.mjs 里 import 时的常量：
 * DSH 重载只重新求值入口时，那个模块可能被缓存；由入口调用 markLoaded 才能让“已重载”生效。
 */
const LOADED_VERSION = '0.2.0';
markLoaded(LOADED_VERSION);

export const name = 'pairforge';
export const inject = ['tools'];

/* ---------- 输出契约 ---------- */

/**
 * 返回值的 JSON Schema。dsh-tools 的 register() 要求 ToolDefinition 必须带
 * output.{schema, render}，缺字段会直接报 `tool "pairforge" must declare output {...}`。
 *
 * 契约是双向的：这里声明的每个字段，execute() 要么给出类型正确的值，要么**整个键不出现**
 * （type:"object" 不接受 null，宿主会因为一个 null 丢掉整条结果）；
 * additionalProperties:false 意味着"返回了没声明的键"同样算违约。
 */
const QUESTION_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['decision', 'approval', 'acceptance'] },
    question: { type: 'string' },
    options: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          label: { type: 'string' },
          letter: { type: 'string' },
          command: { type: 'string', description: '选中该项时应执行的可执行命令' },
        },
        additionalProperties: true,
      },
    },
    planId: { type: 'string' },
    decisionId: { type: 'string' },
  },
  additionalProperties: true,
};

export const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: '用户可读结果（卡片正文）' },
    plan: { type: 'object', additionalProperties: true, description: 'plan/run/check 涉及的计划对象' },
    plans: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '当前 + 归档计划记录' },
    state: { type: 'object', additionalProperties: true, description: 'status 动作的状态快照' },
    decision: { type: 'object', additionalProperties: true, description: 'ask/directive 动作落定的对象' },
    directive: { type: 'object', additionalProperties: true, description: 'directive 动作记录的约束' },
    task: { type: 'object', additionalProperties: true, description: 'done/reopen/rework 动作涉及的子任务' },
    rollback: { type: 'object', additionalProperties: true, description: 'rollback 结果（checkpoint/restored/removed）' },
    checkpoints: { type: 'array', items: { type: 'string' }, description: '检查点名称列表' },
    audit: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '审计事件列表' },
    paused: { type: 'boolean', description: '是否暂停等待用户决定' },
    phase: { type: 'string', description: '当前阶段' },
    reason: { type: 'string', description: '暂停原因（与 status 的"原因"一致）' },
    question: QUESTION_SCHEMA,
    pending: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '待处理决策' },
    results: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '逐子任务执行结果' },
    decisions: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '全部决策记录' },
    checks: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '验收检查结果' },
    preflight: { type: 'object', additionalProperties: true, description: '预检快照：预期为红，不作为门禁' },
    progress: { type: 'array', items: { type: 'string' }, description: '进度行（完成了哪些 / 落了哪些盘 / 还剩几步）' },
    passedCount: { type: 'integer', description: '通过条数（和 checks 一起看，别让人从 X/Y 里猜红绿）' },
    inconclusiveCount: { type: 'integer', description: '环境受限未判定条数（不计入失败，不阻断验收）' },
    checksTotal: { type: 'integer', description: '计划声明的验收检查总条数（终检可能还没跑）' },
    budget: { type: 'object', additionalProperties: true, description: 'budget 动作的预算快照' },
    evidence: { type: 'object', additionalProperties: true, description: '证据导出结果（目录与文件清单）' },
    sync: { type: 'object', additionalProperties: true, description: 'sync 动作的对表结果（synced/divergences/candidates/completion）' },
    superseded: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: '已作废步骤（id + reason）；run 不会执行它们',
    },
    changed: { type: 'array', items: { type: 'string' }, description: 'plan_edit 实际改了哪些字段（目标 / 步骤标题 / 步骤说明）' },
    order: { type: 'array', items: { type: 'string' }, description: 'plans(reorder) 之后的排队顺序（计划 id 数组）' },
    passed: { type: 'boolean', description: '验收检查是否通过' },
    overridden: { type: 'boolean', description: '是否明确覆盖了未通过的验收检查' },
    stopped: { type: 'boolean', description: '计划是否已终止' },
    explainCount: { type: 'integer', description: '项目图谱里的功能条数（graph 动作）' },
    version: { type: 'string', description: '插件版本' },
    root: { type: 'string', description: '解析后的项目根' },
    takeover: { type: 'boolean', description: 'takeover：本会话是否已重新接管' },
  },
  required: ['text'],
  additionalProperties: false,
};

const textBlock = (text) => [{ type: 'text', text }];

/** 待办的用户动作：在下一次工具调用结果里带给 AI，然后清掉（避免轮末又重复一条）。 */
let pendingNotice = '';
let pendingNoticeAck = null;
function userActionKey(entry) {
  return JSON.stringify([entry && entry.at, entry && entry.action, entry && entry.id, entry && entry.note]);
}
function flushUserActions(root) {
  pendingNoticeAck = null;
  try {
    const state = loadState(root);
    const pending = (state.userActions || []).filter((a) => a.delivered !== true);
    if (!pending.length) return '';
    /* 先只收集本次要送达的动作，真正产出工具结果时才标记 delivered（见 ackUserActions）。
     * 这样动作执行途中抛错不会把还没送达的用户动作吃掉（issue 8）。 */
    pendingNoticeAck = { root, keys: new Set(pending.map(userActionKey)) };
    const bits = pending.map((a) => `${a.action}${a.id ? ` ${a.id}` : ''}（${userNoteText(a.note)}）`).join('、');
    return `用户动作（刚刚处理，别忽略）：${bits}\n请立刻按它继续，不要等用户再发消息。`;
  } catch { return ''; }
}

/** 只有结果真正要交回宿主时才把本次已写入回执的用户动作标成 delivered。 */
function ackUserActions() {
  const ack = pendingNoticeAck;
  pendingNoticeAck = null;
  if (!ack) return;
  try {
    const state = loadState(ack.root);
    let changed = false;
    for (const a of state.userActions || []) {
      if (a && a.delivered !== true && ack.keys.has(userActionKey(a))) { a.delivered = true; changed = true; }
    }
    if (changed) saveState(ack.root, state);
  } catch { /* 确认送达失败不阻塞回执 */ }
}

/**
 * 契约自检：扫本文件里 `result(…, { key: … })` 用到的键，有没有漏写进 RESULT_SCHEMA。
 * 漏一个键 = 宿主整包拒收回执（副作用已经发生、AI 却看不到结果），所以这事必须在测试里炸，
 * 不能等运行时才撞。近似实现：只看单行的对象字面量（多行/计算属性抓不到）——够用且不误报。
 */
export function undeclaredResultKeys(source) {
  const declared = new Set(Object.keys(RESULT_SCHEMA.properties));
  const missing = new Set();
  /* 先去掉注释：注释里写示例会被当成代码误报。 */
  const code = String(source || '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const call of code.matchAll(/result\([^;]*?,\s*\{([^{}]*)\}\s*\)/g)) {
    for (const pair of call[1].split(',')) {
      const key = pair.trim().replace(/\.\.\..*$/, '').split(':')[0].trim();
      if (!key || !/^[A-Za-z_$][\w$]*$/.test(key)) continue;
      if (!declared.has(key)) missing.add(key);
    }
  }
  return [...missing];
}

/**
 * 只保留真实存在的可选键：把 null 塞进 type:"object" 字段会让宿主整包拒收结果。
 * 未声明的键也照样并进正文——否则副作用已发生、回执却被丢掉，AI 会把成功当失败去重试。
 */
/**
 * 确保 `.pairforge/` 被 git 忽略（N1 回归：检查命令的 TEMP 落在 `.pairforge/tmp` 时，
 * `git status --porcelain` 不能因此变脏）。只在已经有 `.git` 或 `.gitignore` 时动，不凭空造文件。
 */
function ensureGitignore(target) {
  const gitignore = path.join(target, '.gitignore');
  const hasGit = fs.existsSync(path.join(target, '.git'));
  if (!hasGit && !fs.existsSync(gitignore)) return false;
  let text = '';
  try { text = fs.readFileSync(gitignore, 'utf8'); } catch { text = ''; }
  if (/^\s*\/?\.pairforge\/?\s*$/m.test(text)) return false;
  const next = `${text.replace(/\s*$/, '')}${text.trim() ? '\n' : ''}.pairforge/\n`;
  try { fs.writeFileSync(gitignore, next, 'utf8'); } catch { return false; }
  return true;
}

/** DSH tool output 要求 lossless JSON：去掉 undefined/函数/非有限数，断环，别让“计划建成但回执报错”。 */
function losslessValue(value, seen = new WeakSet()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'bigint') return value.toString();
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined;
  if (type === 'object') {
    if (seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) {
      const arr = value.map((item) => { const safe = losslessValue(item, seen); return safe === undefined ? null : safe; });
      seen.delete(value);
      return arr;
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const safe = losslessValue(item, seen);
      if (safe !== undefined) out[key] = safe;
    }
    seen.delete(value);
    return out;
  }
  return undefined;
}

function result(text, extra = {}) {
  const declared = RESULT_SCHEMA.properties;
  const value = {};
  const dropped = [];
  for (const [key, got] of Object.entries(extra)) {
    if (got === undefined || got === null) continue;
    if (declared[key]) {
      const safe = losslessValue(got);
      if (safe !== undefined) value[key] = safe;
    } else dropped.push(`${key}=${String(JSON.stringify(got)).slice(0, 160)}`);
  }
  let body = text;
  if (dropped.length) body += `\n（⚠ 回执字段没写进输出契约，已并入正文以免整包被拒：${dropped.join('、')}——请补 RESULT_SCHEMA）`;
  const versionWarn = staleVersionWarning();
  if (versionWarn && !/加载后 package\.json|版本对不上/.test(body)) body = `${versionWarn}\n${body}`;
  value.text = pendingNotice ? `${pendingNotice}\n${body}` : body;
  pendingNotice = '';
  ackUserActions();
  return value;
}

/** 问题块：把"该问用户的话"直接拼成可转述的一行；用户回答通道是 DSH 原生卡。 */
function questionText(question) {
  const lines = questionLines(question, '');
  if (!lines.length) return '';
  lines.push('（由 DSH 原生审批/提问卡或对话确认；不要把用户指向插件面板按钮，pf 仅作 CLI 备选。）');
  return lines.join('\n');
}

/** 只填文字没点选项时的批准/退回判断：明确反对优先，不明确按退回（安全默认）。 */
function approvalIntentFromText(text) {
  const value = String(text || '');
  const rejectRe = /退回|打回|修改|拒绝|驳回|不同意|不批准|不通过|不验收|不行|不要|暂不|先不|取消|reject|decline|request changes|\bno\b/i;
  const approveRe = /批准|同意|通过|验收|可以|开始|确认|approve|accept|\bok\b|\byes\b/i;
  if (rejectRe.test(value)) return false;
  if (approveRe.test(value)) return true;
  return false;
}

/** DSH 客户端会从单选答案里去掉推荐后缀（(Recommended)：/（推荐）），匹配时两边都认。 */
function stripRecommendedSuffix(label) {
  return String(label || '').replace(/\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i, '');
}

function selectedOptionLabels(options, selectedLabels) {
  const selected = new Set((selectedLabels || []).map(String));
  return (options || []).filter((option) => {
    const label = String(option && option.label || '');
    return selected.has(label) || selected.has(stripRecommendedSuffix(label)) || selected.has(String(option && option.key || ''));
  });
}

function answerHasLabel(answer, label) {
  const selected = answer && Array.isArray(answer.selected) ? answer.selected.map(String) : [];
  return selected.includes(String(label)) || selected.includes(stripRecommendedSuffix(label));
}

function noNativeAnswer(reason) {
  return { selected: [], custom: '', __noAnswer: true, reason };
}

/** 让 DSH 原生提问卡问人；没有原生服务（CLI/测试）时返回 null，保留原来的待办语义。
 *  主问题之外固定加一题可选的“补充说明”（无选项，纯文本）：单选卡里输入文字会替换所选选项，
 *  分开一题才能同时保留“选了哪项”和“用户写的条件/备注”（PF-13）。 */
async function nativeAsk(exec, spec) {
  if (!userQuestionsService || typeof userQuestionsService.ask !== 'function' || !exec || !exec.agent) return null;
  const options = (spec.options || []).map((label) => ({ label: String(label) }));
  const question = {
    id: spec.id || 'pairforge',
    question: spec.question,
    header: spec.header || 'PairForge',
    ...(spec.detail ? { detail: spec.detail } : {}),
    ...(options.length ? { options } : {}),
    ...(spec.multiSelect === true ? { multiSelect: true } : {}),
    ...(spec.intent ? { intent: spec.intent } : {}),
  };
  const noteId = `${question.id}-note`;
  const questions = [question];
  /* 注意：DSH 0.3 的 userQuestions 要求 approval intent 整个请求只能有一题；
   * 这里为了保留备注固定追加“补充说明”题，所以调用方不再传 approval intent（否则会被宿主
   * 以 BAD_INTENT 拒绝，run 看起来就像一直卡住）。 */
  if (spec.note !== false) {
    questions.push({
      id: noteId,
      header: '补充说明',
      question: '补充说明（可选）：如需附加条件或备注请写在这里；没有就点“跳过”。',
    });
  }
  try {
    const result = await userQuestionsService.ask({
      agent: exec.agent,
      questions,
      ...(exec.signal ? { signal: exec.signal } : {}),
    });
    const answers = result && Array.isArray(result.answers) ? result.answers : [];
    const main = answers.find((item) => item.id === question.id) || null;
    if (!main) return noNativeAnswer('cancelled');
    const noteAnswer = answers.find((item) => item.id === noteId) || null;
    const note = [main.custom, noteAnswer && noteAnswer.custom]
      .map((value) => String(value || '').trim()).filter(Boolean).join('\n');
    const merged = note ? { ...main, custom: note } : { ...main };
    const selected = Array.isArray(merged.selected) ? merged.selected : [];
    if (!selected.length && !String(merged.custom || '').trim()) return { ...merged, __noAnswer: true, reason: 'skipped' };
    return merged;
  } catch (error) {
    const code = error && error.code;
    /* 用户主动关闭/取消卡片时保持原来的“待人工处理”语义；BAD_INTENT 等配置错误必须暴露，
     * 不能静默返回 null 让 run 干等一张不会出现的卡。 */
    if (code === 'ASK_CANCELLED' || code === 'ASK_ABORTED' || code === 'ASK_TIMED_OUT') return noNativeAnswer(code);
    throw error;
  }
}

/**
 * 把原生卡上的决策答案写回状态：支持多选（multi_select）和只填文字不点选项的自定义回答。
 * 返回 picked（实际命中的选项对象）与 note，供回执/唤醒原样回显给 AI。
 */
function applyNativeDecision(root, decision, answer) {
  const options = decision.options || [];
  const selected = answer && Array.isArray(answer.selected) ? answer.selected.map(String) : [];
  const picked = selectedOptionLabels(options, selected);
  const note = String(answer && answer.custom || '').trim();
  if (picked.length) {
    const choice = picked.length > 1 ? picked.map((option) => option.key) : picked[0].key;
    const done = decide(root, decision.id, choice, { actor: 'human', note });
    recordNativeUserAction(root, 'decide', { id: decision.id, note });
    return { done, picked, note, customOnly: false };
  }
  if (note && decision.kind === 'ask') {
    const done = decide(root, decision.id, null, { actor: 'human', note });
    recordNativeUserAction(root, 'decide', { id: decision.id, note });
    return { done, picked: [], note, customOnly: true };
  }
  return { done: null, picked: [], note, customOnly: false, needsSelection: true };
}

/** 计划批准走 DSH 原生审批卡；返回 null 表示原生服务不可用/用户跳过。 */
async function nativePlanApproval(exec, root, plan) {
  if (!plan || plan.status !== 'awaiting-approval') return null;
  const approveLabel = '批准开始';
  const rejectLabel = '退回修改';
  const answer = await nativeAsk(exec, {
    id: 'pairforge-plan-approval',
    header: '计划批准',
    question: `是否批准计划 ${plan.id} 并开始执行？`,
    detail: '详情见 PairForge 面板的「计划」页。',
    options: [approveLabel, rejectLabel],
  });
  if (!answer) return null;
  if (answer.__noAnswer) return { approved: false, rejected: false, cancelled: true, reason: answer.reason || 'cancelled' };
  const custom = String(answer.custom || '').trim();
  let choice = '';
  if (answerHasLabel(answer, approveLabel)) choice = 'approve';
  else if (answerHasLabel(answer, rejectLabel)) choice = 'reject';
  else if (custom) choice = approvalIntentFromText(custom) ? 'approve' : 'reject';
  if (!choice) return null;
  const note = custom || '（无备注）';
  if (choice === 'approve') {
    try { approvePlan(root, { actor: 'human', note }); } catch (error) { return { approved: false, rejected: false, error: String((error && error.message) || error) }; }
    recordNativeUserAction(root, 'approve', { planId: plan.id, note: custom });
    return { approved: true, rejected: false, note: custom };
  }
  if (choice === 'reject') {
    try { rejectPlan(root, note, { actor: 'human' }); } catch (error) { return { approved: false, rejected: false, error: String((error && error.message) || error) }; }
    recordNativeUserAction(root, 'reject', { planId: plan.id, note: custom });
    return { approved: false, rejected: true, note: custom };
  }
  return null;
}

/** 计划验收走 DSH 原生验收卡；返回 null 表示原生服务不可用/用户跳过。 */
async function nativeAcceptanceGate(exec, root, plan) {
  if (!plan || plan.status !== 'awaiting-acceptance') return null;
  const acceptLabel = '验收通过';
  const returnLabel = '退回修改';
  const answer = await nativeAsk(exec, {
    id: 'pairforge-acceptance',
    header: '计划验收',
    question: `计划 ${plan.id} 已完成，是否验收通过？`,
    detail: '详情见 PairForge 面板的「计划」和「地图」页。',
    options: [acceptLabel, returnLabel],
  });
  if (!answer) return null;
  if (answer.__noAnswer) return { accepted: false, rejected: false, cancelled: true, reason: answer.reason || 'cancelled' };
  const custom = String(answer.custom || '').trim();
  let choice = '';
  if (answerHasLabel(answer, acceptLabel)) choice = 'accept';
  else if (answerHasLabel(answer, returnLabel)) choice = 'reject';
  else if (custom) choice = approvalIntentFromText(custom) ? 'accept' : 'reject';
  if (!choice) return null;
  const note = custom || '（无备注）';
  if (choice === 'accept') {
    try { acceptPlan(root, note, { actor: 'human' }); }
    catch (error) { return { accepted: false, rejected: false, error: String((error && error.message) || error) }; }
    recordNativeUserAction(root, 'accept', { planId: plan.id, note: custom });
    return { accepted: true, rejected: false, note: custom };
  }
  if (choice === 'reject') {
    try { rejectPlan(root, note, { actor: 'human' }); }
    catch (error) { return { accepted: false, rejected: false, error: String((error && error.message) || error) }; }
    recordNativeUserAction(root, 'reject', { planId: plan.id, note: custom });
    return { accepted: false, rejected: true, note: custom };
  }
  return null;
}

const output = {
  schema: RESULT_SCHEMA,
  render(_args, value) {
    if (value && typeof value === 'object' && typeof value.text === 'string' && value.text) return textBlock(value.text);
    return textBlock(JSON.stringify(value ?? null, null, 2));
  },
  presentationMeta(args, value) {
    return {
      action: args && args.action ? String(args.action) : '',
      phase: value && value.phase ? String(value.phase) : '',
      paused: !!(value && value.paused),
    };
  },
};

/* ---------- 项目根与会话 ---------- */

/**
 * 没传 root 时优先用"宿主上报的会话目录"（workingDirectory 服务），
 * profile/进程 CWD 只作最后兜底——旧实现直接拿进程 CWD（desktop profile），
 * 于是每轮都得手动传 root，忘一次浪费一整轮往返。
 */
let hostWorkingDirectory = null;

/** 无 root 时的候选：目录必须存在、且不是 DSH profile。 */
function rootCandidate(value) {
  if (!value) return '';
  try {
    const abs = path.resolve(String(value));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return '';
    if (isDshProfilePath(abs)) return '';
    return abs;
  } catch { return ''; }
}

function rootLooksLikeProject(root) {
  try {
    return ['.pairforge', '.pairforge.json', '.git', 'package.json']
      .some((m) => fs.existsSync(path.join(root, m)));
  } catch { return false; }
}

function rootHasPlan(root) {
  try {
    const st = loadState(root);
    return !!st.plan || (((st.plans && st.plans.queued) || []).length > 0);
  } catch { return false; }
}

/**
 * 无 root 时的回退顺序（0.1.5 测评 N10）：
 * ① 本会话已绑定的项目根；② 宿主上报的会话目录（真实项目时）；③ roots.json 最近使用的根；
 * ④ 有活动/排队计划的根。全都没有才让 resolveProjectRoot 报错，并在错误里列出候选。
 * 目的：DSH 重启后宿主 CWD 可能变成 profile 目录，不能因此让已绑项目的会话每次手传 root；
 * 同时仍然拒绝把计划默认写进 profile。
 */
async function resolveRootWithSession(root, exec) {
  if (root) return resolveProjectRoot({ root, cwd: process.cwd() }).root;
  const id = agentIdOf(exec);
  loadGlobalRoots();
  const candidates = [];
  const seen = [];
  const add = (value, why) => {
    const abs = rootCandidate(value);
    if (!abs) return;
    if (!seen.some((x) => x.root.toLowerCase() === abs.toLowerCase())) seen.push({ root: abs, why });
    if (!candidates.some((x) => x.root.toLowerCase() === abs.toLowerCase())) candidates.push({ root: abs, why });
  };
  /* ② 宿主会话目录：正常时就是项目根；工作区切换后它优先于旧绑定。
   * 拿到真实工作区却找不到项目，就不允许回落到上次会话/全局根（否则任务会串项目）。 */
  let sessionCwd = '';
  if (hostWorkingDirectory && exec && exec.agent) {
    try {
      const dir = await hostWorkingDirectory.ensure(exec.agent);
      if (typeof dir === 'string' && dir) sessionCwd = dir;
    } catch { /* 会话目录不可得：继续候选 */ }
  }
  if (!sessionCwd && id) sessionCwd = sessionCwdOf(id);
  /* 宿主有时上报 profile（重启后的旧行为），但会话头有真实工作区；
   * 真实会话工作区优先，不能被 profile 逼回旧绑定。 */
  if (id && (!sessionCwd || isDshProfilePath(sessionCwd))) {
    const storeCwd = sessionCwdOf(id);
    if (storeCwd && !isDshProfilePath(storeCwd)) sessionCwd = storeCwd;
  }
  const hasWorkspace = !!(sessionCwd && !isDshProfilePath(sessionCwd));
  const hostRoot = rootCandidate(sessionCwd);
  if (hasWorkspace && hostRoot && rootLooksLikeProject(hostRoot)) add(hostRoot, '宿主会话目录');
  /* ① 本会话自己的绑定：只有没有工作区上下文，或绑定与当前工作区同一项目时才用。 */
  const bound = id ? sessionRoots.get(id) : '';
  const sameWorkspace = !!(hasWorkspace && bound && sessionCwd
    && (path.resolve(sessionCwd) === path.resolve(bound)
      || path.resolve(sessionCwd).startsWith(`${path.resolve(bound)}${path.sep}`)));
  if (bound && (!hasWorkspace || sameWorkspace)) add(bound, '本会话已绑项目');
  /* ③ roots.json 最近使用 + ④ 有活动/排队计划的根。
   * 只在真正没有工作区上下文（profile / 拿不到 cwd）时启用；有真实工作区时不再拿历史项目兜底。 */
  if (!hasWorkspace && isDshProfilePath(sessionCwd || process.cwd())) {
    for (const entry of knownRoots) {
      if (!usableRoot(entry.root)) continue;
      if (rootHasPlan(entry.root)) add(entry.root, '有活动/排队计划');
      else add(entry.root, 'roots.json 最近使用');
    }
  }
  if (candidates.length) {
    const chosen = candidates[0].root;
    if (id && !sessionReleased.has(id)) rememberSession(exec, chosen);
    return chosen;
  }
  try {
    return resolveProjectRoot({ root: '', cwd: sessionCwd || process.cwd() }).root;
  } catch (error) {
    const listed = seen.length
      ? seen.map((x) => `${x.root}（${x.why}）`).join('；')
      : '本会话未绑定项目、roots.json 没有可用的最近根、没有活动/排队计划';
    throw new Error(`${error.message}\n  候选根：${listed}\n  请显式传 root：DSH 工具用 root 参数，CLI 用 --root <项目根>。`);
  }
}

/** init 的根：显式 root > 会话目录 > 进程 CWD（init 允许目录还没有任何项目标记）。 */
async function resolveInitRoot(rootArg, exec) {
  if (rootArg) return path.resolve(rootArg);
  if (hostWorkingDirectory && exec && exec.agent) {
    try {
      const dir = await hostWorkingDirectory.ensure(exec.agent);
      if (typeof dir === 'string' && dir) return path.resolve(dir);
    } catch { /* 会话目录不可得：退回进程 CWD */ }
  }
  return path.resolve(process.cwd());
}

/** 最近用过的项目根（无 session 上下文时的兜底；支持多项目切换）。 */
let knownRoots = [];
/** 全局项目根登记表：DSH 重启后 sessionRoots/knownRoots 都是空的，roots.json 又在各项目里，
 *  没有入口就找不到"最近使用"。这里在 DSH_HOME 存一份索引；只存根路径，不写计划。 */
const ROOTS_REGISTRY = process.env.PF_ROOTS_REGISTRY
  || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'pairforge-roots.json');

function loadGlobalRoots() {
  if (knownRoots.length) return;
  try {
    const raw = JSON.parse(fs.readFileSync(ROOTS_REGISTRY, 'utf8'));
    const roots = Array.isArray(raw.roots) ? raw.roots : [];
    knownRoots = roots
      .filter((r) => typeof r === 'string' && r && usableRoot(rootCandidate(r)))
      .map((root) => ({ root: rootCandidate(root) }));
  } catch { /* 没有全局索引就按原逻辑 */ }
}

function persistGlobalRoots() {
  const list = knownRoots.filter((entry) => usableRoot(rootCandidate(entry.root))).map((entry) => entry.root);
  if (!list.length) return;
  try {
    fs.mkdirSync(path.dirname(ROOTS_REGISTRY), { recursive: true });
    fs.writeFileSync(ROOTS_REGISTRY, `${JSON.stringify({ roots: list }, null, 2)}\n`, 'utf8');
  } catch { /* 全局索引写不了不影响当前项目 */ }
}

/** 会话 → 项目根：面板按会话取项目，绝不把别的会话的项目端给当前会话。 */
const sessionRoots = new Map();
/** root → 绑定过它的会话（多会话共享同一项目时，动作要唤醒所有相关会话）。 */
const sessionsByRoot = new Map();

/** 活着的 Agent 注册表：面板回答后用它把会话里的 AI 唤醒继续。 */
let agentRegistry = null;
/** 活着的会话存储：面板按会话取项目时用它把 sessionId 还原成会话目录。 */
let sessionStore = null;
/** DSH 原生提问/审批服务：PairForge 不再自己画审批卡，人在 DSH 里回答。 */
let userQuestionsService = null;

/** 面板动作凭据：只发给面板数据路由，POST 时必须带回（挡跨站表单 / 无关页面脚本伪造"用户回答"）。 */
const panelToken = randomUUID();

/** 已被 PairForge 接管的会话（第一次调用 pairforge 就登记；由人在面板「释放」）。 */
const sessionTouched = new Set();
/** 人主动"释放"过的会话：在 AI 再次使用 pairforge 之前，不再按 cwd 自动接管。 */
const sessionReleased = new Set();
/** 最近一次面板唤醒（按会话记文案与时间），防连点重复灌用户消息。 */
const lastNotice = new Map();
/** 正在工具里等用户决策的会话：此时不要再灌 followup（等待循环自己会看到）。 */
const waitingSessions = new Set();

function agentIdOf(exec) {
  return exec && exec.agent && exec.agent.id ? String(exec.agent.id) : '';
}

/** 会话当前工作区（DSH session.header.cwd）；没有或拿不到就是空串。 */
function sessionCwdOf(sessionId) {
  if (!sessionId) return '';
  try {
    const live = sessionStore && typeof sessionStore.get === 'function' ? sessionStore.get(sessionId) : null;
    return live && live.header ? String(live.header.cwd || '') : '';
  } catch { return ''; }
}

/** 换绑时同步清掉旧 root 的会话集合，避免旧项目动作把那场会话再唤醒一遍。 */
function clearSessionRoot(sessionId) {
  const id = String(sessionId || '');
  if (!id) return;
  const old = sessionRoots.get(id);
  sessionRoots.delete(id);
  if (old) {
    const set = sessionsByRoot.get(old);
    if (set) {
      set.delete(id);
      if (!set.size) sessionsByRoot.delete(old);
    }
  }
}

function setSessionRoot(sessionId, root) {
  const id = String(sessionId || '');
  if (!id) return;
  const old = sessionRoots.get(id);
  if (old && old !== root) {
    const previous = sessionsByRoot.get(old);
    if (previous) {
      previous.delete(id);
      if (!previous.size) sessionsByRoot.delete(old);
    }
  }
  if (!root) { sessionRoots.delete(id); return; }
  sessionRoots.set(id, root);
  const set = sessionsByRoot.get(root) || new Set();
  set.add(id);
  sessionsByRoot.set(root, set);
}

/** 只按会话自己的工作区找 PairForge 项目；工作区切走或没有项目就返回 null，绝不跟别的会话/上次项目走。 */
function sessionRootFor(sessionId) {
  const id = String(sessionId || '');
  if (!id || sessionReleased.has(id)) return null;
  const cwd = sessionCwdOf(id);
  if (cwd && !isDshProfilePath(cwd)) {
    /* 真实工作区：以 cwd 解析出的项目为准；这里没有 .pairforge 就没有，旧绑定直接作废。 */
    const current = rootFromSessionCwd(id);
    if (current) return current;
    clearSessionRoot(id);
    return null;
  }
  /* 拿不到工作区 / 宿主只给 profile 时，才允许用本会话自己的绑定（不跨会话）。 */
  const bound = sessionRoots.get(id) || '';
  return bound && usableRoot(bound) ? bound : null;
}

function touchSession(exec) {
  const id = agentIdOf(exec);
  if (id) { sessionTouched.add(id); sessionReleased.delete(id); }
}

function releaseSession(sessionId) {
  const id = String(sessionId || '');
  if (!id) return false;
  const had = sessionTouched.delete(id);
  clearSessionRoot(id);
  lastNotice.delete(id);
  sessionReleased.add(id);
  return had;
}

function sessionUseOf(sessionId) {
  return !!(sessionId && sessionTouched.has(String(sessionId)));
}

function rememberSession(exec, root) {
  const id = agentIdOf(exec);
  if (!id || !root) return;
  setSessionRoot(id, root);
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * 本进程里还没记过这个会话时，用会话头的 cwd 反推项目根。
 *
 * 为什么需要：sessionRoots 只在 pairforge 工具调用时写入，DSH 重启 / 会话恢复后就是空的，
 * 面板于是"本会话还没用 PairForge"而隐身，但项目其实一直在。会话头的 cwd 是宿主自己给的事实，
 * 用它解析 `.pairforge` 既不需要 AI 先调用一次工具，也不会串到别的会话。
 */
function rootFromSessionCwd(sessionId) {
  if (!sessionId) return null;
  if (sessionReleased.has(String(sessionId))) return null;
  try {
    const live = sessionStore && typeof sessionStore.get === 'function' ? sessionStore.get(sessionId) : null;
    const cwd = live && live.header ? live.header.cwd : '';
    if (!cwd) return null;
    const root = resolveProjectRoot({ root: '', cwd }).root;
    if (!root || !hasState(root)) return null;
    setSessionRoot(sessionId, root);
    return root;
  } catch { return null; }
}

/**
 * 面板可用的根：有计划状态，或者至少有个 .pairforge/（例如只保存了项目图谱、没留计划历史）。
 * 清空计划历史不该让图谱页整个 404。
 */
function usableRoot(root) {
  if (!root) return false;
  if (hasState(root)) return true;
  try { return fs.existsSync(statePath(root)); } catch { return false; }
}

function pickRootFromUrl(value) {
  const url = new URL(value || '/', 'http://127.0.0.1');
  const session = url.searchParams.get('session');
  if (session) {
    /* 会话给了就只认这个会话当前工作区的项目：没有就返回空，绝不回落到别的会话/全局根。 */
    const root = sessionRootFor(session);
    return usableRoot(root) ? root : null;
  }
  const requested = url.searchParams.get('root');
  if (usableRoot(requested)) return requested;
  return null;
}

function pickRoot(request) {
  return pickRootFromUrl(request.url);
}

/** 面板顶部项目选择器的数据：哪些项目有状态、哪个是本会话绑定的、哪个正在看。 */
function projectEntries(current, session) {
  const bound = session ? (sessionRootFor(session) || '') : '';
  return knownRoots
    .filter((entry) => usableRoot(entry.root))
    .map((entry) => {
      let plan = null;
      try {
        const st = loadState(entry.root);
        if (st && st.plan) plan = { id: st.plan.id, status: st.plan.status };
      } catch { /* 状态读不出来也照样列出来，只是没有状态标记 */ }
      const segs = String(entry.root).split(/[\\/]+/).filter(Boolean);
      return {
        path: entry.root,
        name: segs[segs.length - 1] || entry.root,
        bound: entry.root === bound,
        current: entry.root === current,
        plan,
      };
    })
    .sort((a, b) => (Number(b.bound) - Number(a.bound))
      || (Number(b.current) - Number(a.current))
      || a.name.localeCompare(b.name));
}

/**
 * 项目根登记表落盘：knownRoots 只在内存里，宿主一重启就空，面板选择器会显示不出任何项目
 * （0.0.9 实测日志里就是 "projects":[]）。每个项目的 .pairforge/roots.json 存一份全表，
 * 冷启动时从当前根的文件里恢复；只在表变化时写，不让 2 秒轮询都落盘。
 */
let lastRootsSignature = '';
function restoreRoots(current) {
  if (knownRoots.length || !current) return;
  let saved = [];
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(current, 'roots.json'), 'utf8'));
    if (Array.isArray(raw.roots)) saved = raw.roots.filter((r) => typeof r === 'string' && r);
  } catch { /* 没有归档也要把当前根列出来 */ }
  const all = [...new Set([current, ...saved])];
  knownRoots = all.map((root) => ({ root }));
}

function persistRootsIfChanged() {
  const list = knownRoots.filter((entry) => usableRoot(entry.root));
  if (!list.length) return;
  const signature = list.map((entry) => entry.root).join('|');
  if (signature === lastRootsSignature) return;
  for (const entry of list) {
    try {
      fs.writeFileSync(statePath(entry.root, 'roots.json'), `${JSON.stringify({ roots: list.map((x) => x.root) }, null, 2)}\n`, 'utf8');
    } catch { /* 落盘失败不影响内存表，下次再试 */ }
  }
  lastRootsSignature = signature;
}

/** 记住一个项目根：内存表 + **立刻落盘**。不能等面板轮询才存——用户不开面板就永远存不下来。 */
function noteRoot(value) {
  knownRoots = rememberRoot(knownRoots, value);
  persistRootsIfChanged();
  persistGlobalRoots();
  return knownRoots;
}

function panelSnapshot(root, session = '') {
  restoreRoots(root);
  persistRootsIfChanged();
  return {
    ...panelData(root),
    /* roots 保留（旧面板与测试都在读）；projects 是带标签与状态的选择器数据。 */
    roots: knownRoots.filter((entry) => usableRoot(entry.root)).map((entry) => entry.root),
    projects: projectEntries(root, session),
    currentRoot: root,
  };
}

/* ---------- 面板动作 → 复用既有函数（同一套审计与状态机） ---------- */

/**
 * 回执里必须写清"改的是哪个计划"：0.1.2 测评 P0 的根因之一就是回执只报步骤 id，
 * 跨计划同名时调用方看不出落点。传了 plan_id 就回显它（已在入口校验命中），否则取活动计划。
 */
function planEcho(root, args, state) {
  const supplied = String((args && args.plan_id) || '').trim();
  if (supplied) return supplied;
  const st = state || loadState(root);
  return (st.plan && st.plan.id) || '（无计划）';
}

function panelDispatch(action, root, payload = {}) {
  switch (action) {
    case 'decide': {
      /* 决策入账只走 decide 一处；0.1.5 起边界功能删除，不再有 scopeExtras 的副作用。 */
      return decide(root, payload.id || '', payload.choice, { actor: 'human', note: payload.note || '' });
    }
    case 'approve': return approvePlan(root, { note: payload.note || '', actor: 'human' });
    case 'supersede': return supersedeTask(root, payload.taskId, payload.reason || '', { actor: 'human' });
    case 'accept': {
      const accepted = acceptPlan(root, payload.note || '', { force: !!payload.force, planId: payload.planId || '', actor: 'human' });
      const st = loadState(root);
      const next = st.plan && String(st.plan.id) !== String(accepted.id) ? st.plan : null;
      if (!next) return accepted;
      const tasks = next.tasks || [];
      return {
        ...accepted,
        promotedPlan: next.id,
        promotedStatus: next.status,
        promotedHalted: !!st.halted,
        promotedAllDone: tasks.length > 0 && tasks.every((t) => t.done || t.skipped || t.superseded),
      };
    }
    case 'reject': return rejectPlan(root, payload.note || '', { planId: payload.planId || '', actor: 'human' });
    case 'directive:add':
    case 'directiveAdd': return addDirective(root, payload.text || '', { scope: payload.scope });
    case 'directive:remove':
    case 'directiveRemove': return removeDirective(root, payload.id || payload.directiveId);
    case 'pause': return pausePlan(root, payload.note || '');
    case 'resume': return resumePlan(root);
    case 'stop': return stopPlan(root, payload.note || '');
    case 'done': {
      /* 面板收口：先立刻把状态写回并返回，终检交给 worker 线程跑——
       * 这样哪怕检查跑半分钟，面板读取也不会被主线程堵住（之前就是这里卡成"正在读取"）。 */
      const markedTask = markTaskDone(root, payload.taskId, payload.note || '', { actor: 'human', deferChecks: true });
      const marked = panelDoneWithPhase(root, markedTask);
      try {
        const st = loadState(root);
        if (st.autoCheckPending) {
          runHeavy('check', root).then(() => {
            try { const after = loadState(root); after.autoCheckPending = false; saveState(root, after); } catch { /* 忽略 */ }
          }).catch(() => { /* 终检失败由状态自己反映 */ });
        }
      } catch { /* 读不到状态就退化为已收口 */ }
      return marked;
    }
    case 'skip': return skipTask(root, payload.taskId, payload.note || '');
    case 'reorder': return reorderTasks(root, payload.order || []);
    case 'reopen': return reopenTask(root, payload.taskId, payload.note || '', { actor: 'human' });
    case 'rework': return reworkTask(root, payload.taskId, {
      title: payload.title, desc: payload.desc, files: payload.files, addFiles: payload.addFiles, note: payload.note || '',
      planRow: payload.planRow || payload.plan_row,
    }, { actor: 'human', planId: payload.planId || '' });
    /* 计划本身（目标 / 排队计划步骤文字）：与 AI 的 plan_edit / rework 共用同一实现。 */
    case 'editPlan': return editPlan(root, payload.planId || '', {
      goal: payload.goal, steps: payload.steps, note: payload.note || '面板编辑',
    }, { actor: 'human' });
    case 'activate': {
      /* 执行中的计划不能被切换（避免把 AI 正在跑的活切走）：先暂停/终止再切换。 */
      const st = loadState(root);
      if (st.plan && st.plan.status === 'approved' && !st.halted && st.phase === 'Act') {
        throw new Error(`计划 ${st.plan.id} 正在执行中：先「暂停」或「终止」再切换计划。`);
      }
      return activatePlan(root, payload.planId || payload.taskId || '');
    }
    case 'explainSave': return saveExplain(root, payload.data || {});
    case 'explainRescan': return ensureSkeleton(root);
    /* 思维导图折叠：存折叠集合，布局由服务端重算（客户端不重排）。 */
    case 'mindFold': return setFolded(root, payload.folded || []);
    /* 历史分页（计划 / 决策同口径）：只读，不惊动 AI。 */
    case 'historyPage': {
      const kind = String(payload.history || 'plans');
      const offset = Number(payload.offset || 0) || 0;
      const limit = Math.min(50, Number(payload.limit || 10) || 10);
      return kind === 'decisions' ? decisionHistory(root, offset, limit) : planHistory(root, offset, limit);
    }
    /* 单条计划详情（只读）。 */
    case 'planDetail': return planDetailById(root, payload.planId || payload.taskId || '');
    case 'delete': return deletePlan(root, payload.planId || payload.taskId || '');
    case 'reorderPlans': return reorderQueued(root, payload.order || []);
    /* 准备阶段的显式入口：用户点「让 AI 核对计划」→ 叫醒 AI 继续核对/完善（不改状态）。 */
    case 'reviewPlan': {
      const plan = loadState(root).plan;
      return { reviewPlan: true, id: plan ? plan.id : '', plan: plan ? plan.id : '', goal: plan ? plan.goal : '' };
    }
    /* 未知动作不抛错：新旧版本错配 / 旧客户端点击时只忽略并提示，不把界面变成红屏。 */
    default: return { ignoredAction: String(action) };
  }
}

/* ---------- 面板路由 ---------- */

/** 没项目时的会话态：AI 已用过插件，但还没有 init/plan。 */
function sessionOnlyData(session) {
  return {
    token: panelToken,
    session,
    sessionOnly: true,
    touched: sessionUseOf(session),
    message: 'AI 已在本会话使用 PairForge，但还没有项目状态：让它 init / plan；不想被接管就点「释放」。',
  };
}

async function panelDataRoute(request) {
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  const session = url.searchParams.get('session') || '';
  const root = pickRoot(request);
  if (root) {
    return jsonResponse({ ok: true, data: { ...panelSnapshot(root, session), token: panelToken, session, touched: true } });
  }
  /* 调用过 pairforge、但还没有项目：也要让面板有反应（而不是静默隐身）。 */
  if (session && sessionUseOf(session)) return jsonResponse({ ok: true, data: sessionOnlyData(session) });
  return jsonResponse({
    ok: false,
    error: session
      ? '本会话还没用过 PairForge：让 AI 在本会话里用一次 pairforge 的写动作（init / plan / directive / budget…）就会接管本会话；也可以点面板上的「重新接管本会话」。'
      : '还没有可显示的 PairForge 项目：先在会话里让 AI 用一次 pairforge（例如 status），或在 URL 上带 root。',
  }, 404);
}

function readRequestBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** POST 动作必须用 handler 路由（resource 路由只回 GET/HEAD）。 */
async function panelActionHandler(req, res) {
  const send = (status, value) => {
    const text = JSON.stringify(value);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  };
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end('method not allowed'); return; }
  /* 只认面板（同源页面里拿到 token 的那一份）：挡跨站表单 / 无关脚本伪造"用户回答"。 */
  const token = String(req.headers['x-pairforge-token'] || '');
  if (token !== panelToken) return send(403, { ok: false, error: '缺少面板凭据（x-pairforge-token）：面板动作只能从本插件的面板发起。' });
  const type = String(req.headers['content-type'] || '');
  if (!/^application\/json\b/i.test(type)) return send(415, { ok: false, error: '面板动作必须是 application/json' });
  try {
    const raw = await readRequestBody(req);
    const body = JSON.parse(raw || '{}');
    const session = String(body.session || '');
    /* 释放：人明确说本会话不用 PairForge 管，清掉接管与项目绑定（不碰任何文件）。 */
    if (body.action === 'release') {
      const mapped = sessionRootFor(session) || '';
      const had = releaseSession(session);
      auditRelease(session, mapped || body.root || '');
      return send(200, { ok: true, data: null, result: { released: had, session } });
    }
    /* N13：人点「重新接管本会话」。释放后没有项目映射，先按本会话当前工作区找回；
     * 有真实工作区但没有 PairForge 项目时返回空，不拿别的项目兜底。 */
    if (body.action === 'claim') {
      if (!session) return send(400, { ok: false, error: '缺少 session：重新接管只作用于具体会话。' });
      const cwd = sessionCwdOf(session);
      let workspaceRoot = '';
      if (cwd && !isDshProfilePath(cwd)) {
        try { workspaceRoot = resolveProjectRoot({ root: '', cwd }).root; } catch { /* 当前目录没有项目标记 */ }
      }
      const wanted = [
        String((body.payload && body.payload.root) || body.root || ''),
        workspaceRoot,
        ...(cwd && !isDshProfilePath(cwd) ? [] : knownRoots.map((entry) => entry.root)),
      ].filter(Boolean);
      const target = wanted.find((candidate) => hasState(candidate)) || '';
      if (!target) {
        return send(400, { ok: false, error: '没有可接管的项目：先让 AI 用一次带 root 的写动作（init/plan），或在面板选择项目。' });
      }
      setSessionRoot(session, target);
      sessionTouched.add(session);
      sessionReleased.delete(session);
      noteRoot(target);
      audit(target, { action: 'panel.claim', session, actor: 'human' });
      return send(200, { ok: true, data: panelSnapshot(target, session), result: { claimed: target }, woke: false });
    }
    /* 项目选择器：人明确指定本会话看哪个项目。只改本会话绑定，不接管会话、不碰任何文件。 */
    if (body.action === 'switchRoot') {
      const target = String((body.payload && body.payload.root) || '');
      if (!session) return send(400, { ok: false, error: '缺少 session：项目选择只作用于具体会话。' });
      if (!target || !hasState(target)) return send(400, { ok: false, error: `目标项目没有 PairForge 状态：${target || '（空）'}` });
      setSessionRoot(session, target);
      noteRoot(target);
      audit(target, { action: 'panel.switch-root', session, actor: 'human' });
      return send(200, { ok: true, data: panelSnapshot(target, session), result: { switchedRoot: target }, woke: false });
    }
    let root = null;
    if (session) {
      root = sessionRootFor(session);
      if (root && !hasState(root)) root = null;
    } else if (body.root && hasState(body.root)) {
      root = body.root;
    }
    if (!root) root = pickRootFromUrl(req.url);
    if (!root) return send(400, { ok: false, error: '没有可操作的项目。' });
    /* 备注贴图：先把图片落盘（不塞进文字备注），再把相对路径拼进 note，dispatch 与后续上下文都能看到。 */
    const rawImage = body && body.payload && typeof body.payload.image === 'string' ? body.payload.image : '';
    if (rawImage) {
      try {
        const match = rawImage.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
        if (match) {
          const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
          const dir = statePath(root, 'attachments');
          fs.mkdirSync(dir, { recursive: true });
          const name = `note-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`;
          fs.writeFileSync(path.join(dir, name), Buffer.from(match[2], 'base64'));
          body.payload.note = [String(body.payload.note || ''), `[图片] .pairforge/attachments/${name}`].filter(Boolean).join('\n');
          delete body.payload.image;
        }
      } catch { /* 贴图失败不影响主动作 */ }
    }
    const result = panelDispatch(body.action, root, body.payload || {});
    /* 纯界面动作（折叠/翻页等）不打扰 AI：不记待处理、不 followup、不往对话里塞消息。 */
    const uiOnly = UI_ONLY_ACTIONS.has(String(body.action));
    const contextOnly = CONTEXT_ONLY_ACTIONS.has(String(body.action));
    if (!uiOnly) recordUserAction(root, body.action, body.payload || {});
    /* 唤醒所有绑定到同一项目的会话（多 agent 协同时 A 建计划、B 点批准，A 也要收到）；
     * contextOnly（激活/删除计划等）只进上下文，不往对话里塞消息。 */
    const targets = (uiOnly || contextOnly) ? [] : new Set([...(sessionsByRoot.get(root) || []), ...(session ? [session] : [])]);
    let woke = false;
    for (const target of targets) {
      if (await notifySessionAgent(target, body.action, result)) woke = true;
    }
    send(200, { ok: true, uiOnly, data: panelSnapshot(root, session), result: summarizePanelResult(result), woke });
  } catch (error) {
    send(400, { ok: false, error: String(error && error.message ? error.message : error) });
  }
}

/** 释放动作不依赖项目：有状态目录才留审计。 */
function auditRelease(session, root) {
  try {
    if (root && hasState(root)) audit(root, { action: 'panel.release', session: session || null, actor: 'human' });
  } catch { /* 审计失败不影响释放 */ }
}

function summarizePanelResult(value) {
  if (!value || typeof value !== 'object') return null;
  const picked = {};
  for (const key of ['id', 'kind', 'status', 'message', 'choice', 'text', 'doneNote', 'supersedeReason', 'approveNote', 'rejectNote', 'acceptNote', 'reopenNote', 'haltedReason', 'explainNote', 'pfPhase', 'promotedPlan', 'promotedStatus', 'promotedHalted', 'promotedAllDone', 'switchedRoot', 'released', 'claimed', 'ignoredAction', 'items', 'total', 'hasMore', 'offset', 'limit', 'goal', 'steps', 'files', 'createdAt', 'approvedAt', 'note']) {
    if (value[key] !== undefined) picked[key] = value[key];
  }
  return picked;
}

/** 面板 done 之后把计划阶段带回来：唤醒文案要说得清"已自动进入待验收"，而不是空泛的一句"请继续"。 */
function panelDoneWithPhase(root, task) {
  try {
    const st = loadState(root);
    return { ...task, pfPhase: st.phase || '' };
  } catch {
    return task;
  }
}

/**
 * 交棒之后到底处于什么状态，必须按实际状态说。
 * 0.0.5 的文案硬编码"已自动进入待批准"，把暂停中的计划也写成待批准，用户被指向不存在的按钮。
 */
function promoteNotice(value) {
  if (!value.promotedPlan) return '';
  if (value.promotedHalted && value.promotedAllDone) {
    return `下一个计划 ${value.promotedPlan} 已自动交棒：它的步骤已全部收口但处于暂停中——请点「恢复」，插件会自动跑终检并进入待验收。`;
  }
  if (value.promotedHalted) return `下一个计划 ${value.promotedPlan} 已自动交棒，但它处于暂停中——请点「恢复」再继续。`;
  if (value.promotedStatus === 'awaiting-approval') return `下一个计划 ${value.promotedPlan} 已自动交棒为待批准——请提醒用户批准。`;
  return `下一个计划 ${value.promotedPlan} 已自动交棒（当前状态：${value.promotedStatus || '未知'}）。`;
}

/** 把面板动作翻译成一句"用户回答"，供唤醒 AI 用。 */
function panelActionNotice(action, input) {
  const value = input || {};
  const id = value.id || '';
  /* 备注与图片只用一条取值链：以前每个动作各读一个字段（approveNote/acceptNote/rejectNote/doneNote/reopenNote/
   * supersedeReason/note），前端发的是 note，于是 approve 这类动作的备注和 [图片] 路径就丢了。
   * 收敛到一处，改一次全生效，不再"改了一个忘了另一个"。 */
  const note = String(
    value.note || value.approveNote || value.acceptNote || value.rejectNote || value.supersedeReason
    || value.doneNote || value.reopenNote || '',
  ).trim();
  /* 措辞按动作各自保留（面板与既有断言依赖这些字样），但 note 的来源只有一处。
   * 想改文案只动这张表，不会再出现"改了 approve 忘了 reject"。 */
  const NOTE_STYLE = {
    approve: (n) => `，批准备注：${n}`, accept: (n) => `：${n}`, reject: (n) => `：${n}`,
    supersede: (n) => `：${n}`, pause: (n) => `：${n}`, stop: (n) => `：${n}`,
    done: (n) => `（备注：${n}）`, skip: (n) => `：${n}`, reopen: (n) => `（备注：${n}）`,
    decide: (n) => `（用户备注：${n}）`,
  };
  const withNote = note ? (NOTE_STYLE[action] || ((n) => `，备注：${n}`))(note) : '';
  const noteNone = note ? '' : '（无备注）';
  switch (action) {
    case 'decide': return `【PairForge 面板】已处理决策 ${id}（${value.choice || ''}）${withNote}${noteNone}。请据此继续。`;
    case 'approve': return `【PairForge 面板】已批准计划 ${id}${withNote}。请继续执行（run）。`;
    case 'accept': return `【PairForge 面板】已验收计划 ${id}${withNote}${noteNone}。${promoteNotice(value)}${value.explainNote ? `\n${value.explainNote}` : ''}`;
    case 'reject': return `【PairForge 面板】已退回计划 ${id}${withNote}${noteNone}。请按退回意见修改后重新 plan。`;
    case 'supersede': return `【PairForge 面板】已作废 ${id}${withNote}。请继续。`;
    case 'pause': return `【PairForge 面板】用户已暂停计划 ${id}${withNote}。请立刻停下，等用户继续。`;
    case 'resume': return `【PairForge 面板】用户已恢复计划 ${id}。请继续执行（run）。`;
    case 'stop': return `【PairForge 面板】用户已终止计划 ${id}${withNote}。请停止，不要再执行。`;
    case 'done': return `【PairForge 面板】用户已把 ${id} 标记完成${withNote}。${value.pfPhase === 'AwaitAcceptance'
      ? '全部步骤已收口，插件已自动跑终检并进入待验收：AI 必须立即调 accept 发起 DSH 原生验收审批卡（用户点验收才生效；AI 不能静默代验收，也不要自己宣布完成）。'
      : '请继续。'}`;
    case 'skip': return `【PairForge 面板】用户跳过了 ${id}${withNote}。请继续。`;
    case 'reorder': return `【PairForge 面板】用户调整了 ${id} 的步骤顺序。请按新顺序继续（run）。`;
    case 'reopen': return `【PairForge 面板】用户重开了 ${id}${withNote}。请按新要求补做，然后等用户收口。`;
    case 'reorderPlans': return '【PairForge 面板】用户调整了排队计划顺序（排在前面的优先）。请按新顺序安排后续工作。';
    case 'reviewPlan': return `【PairForge 面板】用户请你继续核对/完善计划 ${id || value.plan || ''}（还没开始执行）：先读代码与项目图谱，逐项核对步骤覆盖、文件范围、验收判据；需要改就用 rework / plan_edit 改计划，补图谱可写 .pairforge/ 下的输入文件再用 graph_file 传入。计划没开始前工程文件不拦（如果为验证改了，要在对话里说明、让用户批准前看 diff）；核对完立即 run 发起 DSH 原生审批卡，不要停在聊天里等开始。`;
    /* 不再静默：任何没单独写文案的面板动作，也要让 AI 知道"用户点了什么"，备注一并带上。 */
    default: return `【PairForge 面板】用户执行了面板动作 ${action}${id ? `（对象 ${id}）` : ''}${withNote}。请据此继续。`;
  }
}

/**
 * 面板回答要作为一条**完整用户消息**进会话。
 *
 * Agent.followup(input) 不在内部补 role/id：它把 input 原样塞进 inbox，随后被当成
 * 会话里的一条 user 消息发给模型。只给 `{ content, source }` 时，模型请求体里会出现
 * 没有 `role` 的消息，服务端反序列化直接失败（"missing field `role`"），整轮报废。
 * 这里按 MessageBase 造齐 id / role / content / source 四个字段。
 */
export function panelUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text || '') }],
    source: { kind: 'user' },
  };
}

/* 纯界面动作：点了只改视图，不该惊动 AI，也不该在对话里留一条消息。 */
const UI_ONLY_ACTIONS = new Set([
  'mindFold', 'mindZoom', 'mindPan', 'switchTab', 'refreshData', 'explainRescan', 'release',
  'historyPage', 'planDetail',
]);
/* 只写上下文、不往对话塞消息的动作：AI 该知道，但没必要在聊天里插一条。 */
const CONTEXT_ONLY_ACTIONS = new Set([
  'activate', 'delete', 'reorderPlans', 'switchRoot', 'explainSave', 'editPlan',
]);

/**
 * 长内容一律走文件：模型把超长中文 JSON 塞进工具参数时容易被输出预算截断，
 * 上游就把整轮判成 "tool input is invalid JSON"。提供文件入参 + 超长内联直接拒绝并给出做法。
 */
const INLINE_ARG_LIMIT = 3500;

function readJsonFileArg(root, rel) {
  if (!rel) return null;
  const base = path.resolve(root);
  const file = path.resolve(base, String(rel));
  if (!file.startsWith(base)) throw new Error(`*_file 只允许项目内路径：${rel}`);
  if (!fs.existsSync(file)) throw new Error(`找不到 ${rel}：先用 write 把 JSON 写进项目，再传 *_file`);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { throw new Error(`${rel} 不是合法 JSON：${error.message}`); }
}

function readTextFileArg(root, rel) {
  if (!rel) return null;
  const base = path.resolve(root);
  const file = path.resolve(base, String(rel));
  if (!file.startsWith(base)) throw new Error(`*_md 只允许项目内路径：${rel}`);
  if (!fs.existsSync(file)) throw new Error(`找不到 ${rel}：先用 write 把文本写进项目，再传 *_md`);
  return fs.readFileSync(file, 'utf8');
}

/**
 * 纯文本计划：参数里不再塞 JSON（会被输出预算截断成非法 JSON）。
 * 每行一条，空行与 # 开头忽略：
 *   GOAL: 一句话目标
 *   STEP: 标题 | files=a.mjs,b.mjs | 这一步改什么
 *   CHECK: node test/pf-test.mjs => exit 0
 *   ARCH: 文件 | 分层 | 说明
 *   RISK: low|medium|high
 */
export function parsePlanMd(text) {
  const bad = (line, why) => { throw new Error(`plan_md 第 ${line} 行：${why}`); };
  const spec = { steps: [], checks: [], table: [], arch: { files: [], relations: [] } };
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const at = line.indexOf(':');
    if (at < 0) bad(index + 1, '不是 KEY: value（缺冒号）');
    const key = line.slice(0, at).trim().toUpperCase();
    const rest = line.slice(at + 1).trim();
    if (key === 'GOAL') spec.goal = rest;
    else if (key === 'RISK') spec.risk = rest.toLowerCase();
    else if (key === 'DOMAIN') spec.domain = rest.toLowerCase();
    /* 计划表也允许写在 plan_md 里（TABLE: 步骤 | 文件 | 改动内容 | 验收），
     * 这样长计划只传一个文件路径，不用把表格塞进工具参数。 */
    else if (key === 'TABLE') {
      /* TABLE: 行与 plan_table 用同一套 Markdown 容错（首尾竖线/表头/分隔线）。 */
      for (const row of parsePlanTable(rest)) {
        spec.table.push({ line: index + 1, step: row.step, filesRaw: row.filesRaw, change: row.change, accept: row.accept });
      }
    } else if (key === 'STEP') {
      const [title, ...parts] = rest.split('|').map((bit) => bit.trim());
      if (!title) bad(index + 1, '缺少标题（STEP: 标题 | files=… | 说明）');
      const step = { title };
      for (const part of parts) {
        if (/^files=/i.test(part)) step.files = part.slice(6).split(',').map((f) => f.trim()).filter(Boolean);
        else if (part) step.desc = step.desc ? `${step.desc}；${part}` : part;
      }
      spec.steps.push(step);
    } else if (key === 'CHECK') {
      const [command, expect] = rest.split('=>').map((bit) => bit.trim());
      if (!command) bad(index + 1, '缺少命令');
      spec.checks.push({ id: `C${spec.checks.length + 1}`, command, expect: expect || 'exit 0' });
    } else if (key === 'ARCH') {
      const [file, part, desc] = rest.split('|').map((bit) => bit.trim());
      if (!file) bad(index + 1, '缺少文件');
      spec.arch.files.push({ path: file, part: part || '', desc: desc || '' });
    } else bad(index + 1, `不认识的一行：${key}（可用 GOAL/STEP/CHECK/ARCH/RISK/DOMAIN）`);
  });
  if (!spec.goal) throw new Error('plan_md 缺少 GOAL: 行（不许造出空目标计划）');
  if (!spec.steps.length) throw new Error('plan_md 缺少 STEP: 行');
  return spec;
}

/** 纯文本图谱：每行 `分组 | 功能名 | 白话 | 术语1=解释1;术语2=解释2 | 文件1,文件2 [| id=稳定id]`。 */
export function parseGraphMd(text, existing = []) {
  const capabilities = [];
  const usedIds = new Set();
  const byName = new Map((Array.isArray(existing) ? existing : []).map((cap) => [String(cap.name || ''), cap]));
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const cols = line.split('|').map((bit) => bit.trim());
    if (cols.length < 5) throw new Error(`graph_md 第 ${index + 1} 行缺列（需要 5 列：分组|功能|白话|术语|文件）`);
    if (cols.length > 6) throw new Error(`graph_md 第 ${index + 1} 行多了列（第 6 列可选，只写 id=xxx）`);
    const [group, capName, plain, termsRaw, filesRaw, idRaw] = cols;
    if (!capName) throw new Error(`graph_md 第 ${index + 1} 行缺少功能名`);
    const files = filesRaw.split(',').map((f) => f.trim()).filter(Boolean);
    if (!files.length) throw new Error(`graph_md 第 ${index + 1} 行缺少文件（归属不能空）`);
    const terms = termsRaw.split(';').map((pair) => pair.trim()).filter(Boolean).map((pair) => {
      const eq = pair.indexOf('=');
      return eq > 0 ? { term: pair.slice(0, eq).trim(), means: pair.slice(eq + 1).trim() } : { term: pair, means: '' };
    });
    let explicitId = '';
    if (idRaw !== undefined) {
      const match = /^id\s*=\s*(.+)$/i.exec(idRaw);
      if (!match || !match[1].trim()) throw new Error(`graph_md 第 ${index + 1} 行第 6 列必须写成 id=xxx`);
      explicitId = match[1].trim();
    }
    const previous = byName.get(capName);
    let id = explicitId || (previous && previous.id ? String(previous.id) : '');
    if (!id) {
      let seq = capabilities.length + 1;
      while (usedIds.has(`cap-${seq}`)) seq += 1;
      id = `cap-${seq}`;
    }
    if (usedIds.has(id)) throw new Error(`graph_md 第 ${index + 1} 行 id 重复：${id}`);
    usedIds.add(id);
    capabilities.push({
      id,
      name: capName, plain, group, files, terms: terms.filter((t) => t.term),
    });
  });
  if (!capabilities.length) throw new Error('graph_md 没有任何功能行');
  return { capabilities };
}

function rejectTooLongArg(name, value) {
  const text = value === undefined || value === null ? '' : (typeof value === 'string' ? value : JSON.stringify(value));
  if (text.length > INLINE_ARG_LIMIT) {
    throw new Error(`${name} 内联参数过长（${text.length} 字符 > ${INLINE_ARG_LIMIT}）：先用 write 写成项目内文件（图谱/计划输入可写 .pairforge/ 下，如 .pairforge/graph-input.json、.pairforge/inbox/…；待批准期间这个目录的输入文件也允许写），再传 plan_md / graph_md / *_file（超长内联 JSON 会被截断成无效 JSON，直接打断整轮）`);
  }
}

/** 记住"用户刚做了什么"：AI 下一次 status 立刻能看到（followup 可能排队到轮末）。 */
function recordUserAction(root, action, payload = {}, opts = {}) {
  try {
    const state = loadState(root);
    const entry = {
      action, at: new Date().toISOString(), id: payload.planId || payload.id || payload.taskId || '',
      note: String(payload.note || ''), delivered: opts.delivered === true,
    };
    state.userActions = [...(state.userActions || []), entry].slice(-20);
    saveState(root, state);
  } catch { /* 记录失败不影响动作本身 */ }
}

/** 原生卡上的用户选择也记进 userActions：status 的「用户动作（最近）」必须看得到，并带回备注。 */
function recordNativeUserAction(root, action, payload = {}) {
  recordUserAction(root, action, payload, { delivered: true });
}

/** 未处理的面板动作 → 系统上下文（每步必达、不进对话）：不再依赖 followup 或 AI 主动查状态。 */
function panelActionsBlock(agentId) {
  try {
    const root = sessionRootFor(String(agentId || '')) || '';
    if (!root) return '';
    const state = loadState(root);
    const actions = (state.userActions || []).filter((item) => item && item.delivered !== true);
    if (!actions.length) return '';
    const lines = actions.slice(-6).map((item) => {
      const at = item.at ? ` @${String(item.at).slice(11, 19)}` : '';
      const note = `（${userNoteText(item.note)}）`;
      return `- ${item.action || '动作'}${item.id ? ` ${item.id}` : ''}${note}${at}`;
    });
    return ['【PairForge 面板·必须处理】用户刚在面板做了以下动作，下一步必须据此推进，不许当没看见：', ...lines].join('\n');
  } catch { return ''; }
}

/** 文件变动督促（任意项目通用）：有基线时才比对，10 秒缓存避免每步都扫盘。 */
let driftCache = { at: 0, key: '', text: '' };
function driftBlock(agentId) {
  const root = sessionRootFor(agentId) || '';
  if (!root) return '';
  let state = null;
  try { state = loadState(root); } catch { state = null; }
  const status = state && state.plan ? String(state.plan.status || '') : '';
  const active = !!status && !['accepted', 'rejected', 'discarded', 'abandoned'].includes(status);
  const key = `${root}|${active ? 1 : 0}|${status}`;
  if (Date.now() - driftCache.at < 10000 && driftCache.key === key) return driftCache.text;
  let text = '';
  try {
    const doc = loadExplain(root);
    if (Object.keys(doc.fileIndex || {}).length) {
      const drift = diffFileIndex(doc.fileIndex, buildFileIndex(root));
      if (drift.total > 0) {
        const counts = `${drift.total} 个文件有变动（新增 ${drift.added.length} / 修改 ${drift.changed.length} / 删除 ${drift.removed.length}）`;
        const indexOnly = drift.added.length === 0 && drift.removed.length === 0;
        if (active) {
          /* N8：执行期只提示，不催"必须处理"、不宣称禁止新建计划——验收后才是清零时刻。 */
          text = `【PairForge·提示】图谱标注待刷新（${counts}）：执行期先继续，验收后统一更新（不影响继续执行）。`
            + (indexOnly
              ? '这些文件都已有归属，只是 mtime 变了；可用 pairforge(graph, explain_op="refresh-index") 只刷新索引（不改功能文字）。'
              : '新增文件需要在验收后补归属；已有归属的可用 graph refresh-index 只刷新索引。');
        } else {
          text = `【PairForge·必须处理】有 ${counts}，图谱标注已过期：先 pairforge(graph) 补写说明（长清单写成 .pairforge/ 下的输入文件再用 graph_file 传入；这个目录的输入文件不受待批限制），再继续（未清零时不能开新计划）。`;
          if (indexOnly) text += '如果只是 mtime 变了、功能文字没变，可用 graph refresh-index 只刷新索引。';
        }
      }
    }
  } catch { text = ''; }
  driftCache = { at: Date.now(), key, text };
  return text;
}

/** 计划纪律（每步必传，抗上下文压缩）：提醒 AI 先自检计划再交审，别拿用户当第一次验证。 */
const SELF_CHECK_BLOCK = [
  '【PairForge·计划纪律】交计划前必须先自检并逐项确认：',
  '① 边界（改哪些文件、哪些绝不动）；② 失败模式（最可能怎么坏）；③ 至少一条反例（怎么证明判据能变红）；④ 验收方式（人怎么一眼判断对错）。',
  '四项目任一没想清就先别交审；同一问题反复返工视为失职——先验证再提交。',
].join('\n');

/** DSH 0.3 起 Agent 的唤醒入口是 `agent.steer(...)`；旧版是 `agent.followup(...)`。
 *  两个都探测，插件跨 DSH 0.2/0.3 都能唤醒；都没有才明确失败。 */
function canWakeAgent(agent) {
  return !!agent && (typeof agent.steer === 'function' || typeof agent.followup === 'function');
}

async function wakeAgent(agent, text) {
  const message = panelUserMessage(text);
  if (agent && typeof agent.steer === 'function') {
    try { return await agent.steer(message); }
    catch (error) { if (typeof agent.followup !== 'function') throw error; }
  }
  if (agent && typeof agent.followup === 'function') return agent.followup(message);
  throw new Error('当前 DSH 的 Agent 没有 steer/followup，无法唤醒会话');
}

/** 面板回答 = 一次用户消息：唤醒会话里的 AI 继续，而不是等下一轮。 */
async function notifySessionAgent(session, action, value) {
  const text = panelActionNotice(action, value);
  if (!text || !session || !agentRegistry || typeof agentRegistry.get !== 'function') return false;
  /* 连点 / 重复回执不重复灌用户消息：同一会话同一文案 8 秒内只发一次。 */
  const key = String(session);
  const prev = lastNotice.get(key);
  if (prev && prev.text === text && Date.now() - prev.at < 8000) return true;
  const agent = agentRegistry.get(key);
  if (!canWakeAgent(agent)) return false;
  /* 会话正在跑时不灌消息（轮末会多出一条重复的批准消息）；动作已记入 userActions，
   * AI 下一次 status / 上下文都能看到，不会丢。等待循环里就更不该再灌。 */
  if (typeof agent.status === 'string' && agent.status !== 'idle') return false;
  try {
    await wakeAgent(agent, text);
    lastNotice.set(key, { text, at: Date.now() });
    /* 已通过消息送达：把这批用户动作标记已读，下一次工具结果不再重复带。 */
    const root = sessionRootFor(key) || '';
    if (root) {
      try {
        const state = loadState(root);
        for (const item of state.userActions || []) if (item.delivered !== true) item.delivered = true;
        saveState(root, state);
      } catch { /* 忽略 */ }
    }
    return true;
  } catch { return false; }
}

/** SSE：状态/审计一有变化就推一帧，面板无需轮询。 */
async function panelEventsRoute(request) {
  const root = pickRoot(request);
  if (!root) return jsonResponse({ ok: false, error: '还没有可显示的 PairForge 项目' }, 404);
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let timer = null;
      let attachTimer = null;
      const push = () => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ...panelSnapshot(root), token: panelToken })}\n\n`)); }
        catch { closed = true; }
      };
      const schedule = () => {
        if (closed) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(push, 150);
      };
      push();
      /*
       * 监听状态目录本身：state.json/audit.jsonl 是后来才出现的，盯单个文件会在
       * "先开面板、后 init"时永远收不到推送。目录还不存在时每 2 秒补挂一次。
       */
      const watchers = [];
      const attach = () => {
        if (closed || watchers.length) return;
        try { watchers.push(fs.watch(statePath(root), { persistent: false }, schedule)); }
        catch { /* 目录还没生成：下面重试 */ }
        if (!watchers.length) attachTimer = setTimeout(attach, 2000);
      };
      attach();
      const ping = setInterval(() => {
        if (closed) return;
        /* 帧里带上 token：宿主重启换了凭据时，页面不刷新也能拿到新的。 */
        try { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ heartbeat: true, token: panelToken })}\n\n`)); }
        catch { closed = true; }
      }, 15000);
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) clearTimeout(timer);
        if (attachTimer) clearTimeout(attachTimer);
        clearInterval(ping);
        for (const watcher of watchers) { try { watcher.close(); } catch { /* 忽略 */ } }
        try { controller.close(); } catch { /* 忽略 */ }
      };
      if (request.signal) request.signal.addEventListener('abort', cleanup, { once: true });
    },
  });
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' },
  });
}

/* ---------- 守卫词表 ---------- */

/** 有待批准/待决时，拦住这些会改动文件的工具（PairForge 自己的 run 除外：它会等）。 */
const MUTATING_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'create_file', 'delete_file', 'move_file',
  'pwsh', 'bash', 'shell',
  'repo.write_file', 'repo.apply_patch', 'repo.delete_file', 'git.commit', 'rollback.restore',
]);

/** 只有人能做的动作：AI 调用会被拒绝（面板/CLI 是人的通道，能力不减少）。 */
const HUMAN_ONLY_ACTIONS = new Set(['approve', 'reject', 'accept', 'decide']);

/** 只读动作：不接管本会话、也不解除「释放」（否则 release 会被下一次 status/audit 覆盖）。 */
const READONLY_ACTIONS = new Set(['status', 'audit', 'plans', 'checkpoints', 'tools']);

/**
 * 会写"计划状态"的动作：带 plan_id 时必须落在同一个计划上。
 * 0.1.2 测评 P0：名单原来只有 run/check/done，rework 传了别的计划 id 也不报错，
 * 结果静默改到当前活动计划上。这里改成统一名单 + 入口一次校验。
 */
const PLAN_WRITE_ACTIONS = new Set([
  'run', 'check', 'done', 'reopen', 'rework', 'supersede', 'ask', 'budget', 'sync', 'plan_edit',
]);
/** 只有"改计划内容"类动作允许 plan_id 指向排队计划；执行类动作仍只认当前活动计划。 */
const QUEUED_TARGET_ACTIONS = new Set(['rework', 'reopen', 'supersede', 'plan_edit']);

const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell']);

/** 允许放行的只读"命令头"（非 git；按段检查）。git 子命令另有带参数约束的白名单。 */
const READ_ONLY_HEAD = /^(ls|dir|Get-ChildItem|Get-ChildItemProperty|Get-Content|Get-Item|Get-ItemProperty|Get-Process|Get-Location|Set-Location|Push-Location|Pop-Location|Resolve-Path|Split-Path|Join-Path|Test-Path|Measure-Object|Sort-Object|Group-Object|Format-Table|Format-List|Write-Output|Write-Host|ConvertTo-Json|ConvertFrom-Json|cat|type|head|tail|more|findstr|rg|grep|Select-String|Select-Object|where|which|whoami|pwd|echo|printf|node\s+--version|npm\s+--version|pnpm\s+--version|python(\s+--version)?|tree|wc|stat|file|du|df|jq|tasklist|netstat|ipconfig|ping)\b/i;
/* git 只读子命令：本身只读的放这里；branch/tag/remote/config 能写也能读，单独按参数判。 */
const GIT_READ_ALWAYS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'rev-list', 'merge-base',
  'for-each-ref', 'show-ref', 'check-ignore', 'ls-remote', 'shortlog', 'count-objects',
  'cat-file', 'describe', 'name-rev', 'grep', 'whatchanged', 'diff-tree', 'diff-index', 'diff-files',
  'merge-tree', 'var', 'version',
]);
/* 只列不改的参数（报告 P1-3：git tag 只放 -l/--list，git tag -d 必须仍然拦住）。 */
const GIT_TAG_LIST = /^(?:$|-l\b|--list\b|-n\s*\d*\b|--contains\b|--points-at\b|--merged\b|--no-merged\b|--sort\b|--format\b|--column\b|--no-column\b)/i;
const GIT_BRANCH_LIST = /^(?:$|-a\b|--all\b|-r\b|--remotes\b|-v\b|-vv\b|--verbose\b|-l\b|--list\b|--show-current\b|--merged\b|--no-merged\b|--contains\b|--points-at\b|--format\b|--sort\b|--column\b|--no-column\b)/i;
const GIT_REMOTE_READ = /^(?:$|-v\b|--verbose\b|show\b|get-url\b)/i;
/* 结构关键字：它们自己不写文件，只决定"怎么跑别的命令"。 */
const SCRIPT_STRUCTURE = /^(foreach|for|while|do|if|elseif|else|switch|try|catch|finally|function|param|\{|\}|\))\b/i;
/* 纯变量赋值（$x = ...）：右侧若是只读表达式就安全；含写动词或子表达式一律不算。 */
const SCRIPT_ASSIGN = /^\$[\w:]+\s*=/;
/* 纯字面量/括号片段（如 `"x" }`）：脚本骨架，自己不落盘。 */
const LITERAL_ONLY = /^(?:"[^"]*"|'[^']*'|\d+(?:\.\d+)?|[{}()[\],.;:+\-*/%=<>!&|_$\s])+$/;

/** 一旦出现这些就是写/远程/进程控制，不算只读。 */
const WRITE_HINTS = /(>|>>|\b(Set-Content|Add-Content|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|Out-File|Start-Process|Invoke-|curl|wget|mkdir|md|del|erase|rmdir|rd|rm|mv|cp|copy|move|ren|rename|touch|chmod|chown|kill|taskkill|Stop-Process|shutdown)\b)/i;

function shellCommandOf(execution) {
  const args = (execution && execution.arguments) || {};
  return String(args.command || args.cmd || args.script || args.code || '').trim();
}

/** 找配对括号（跳过引号内的括号）；找不到返回 -1。 */
function matchParen(text, openIndex) {
  let depth = 0;
  let quote = '';
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

/**
 * 剥掉脚本骨架（foreach (...) / if (...) / { } / 尾部 ;），留下真正要执行的命令。
 * 不能"见到 foreach 就直接放行"——`foreach (...) { git commit ... }` 也必须继续查里面的命令。
 */
function stripScriptScaffold(text) {
  let s = String(text || '').trim();
  for (let guard = 0; guard < 24; guard += 1) {
    const before = s;
    s = s.replace(/^[{}()\s;]+/, '').replace(/[{}()\s;]+$/, '');
    const kw = s.match(/^(foreach|for|while|if|elseif|else|switch|try|catch|finally|function|param|do)\b/i);
    if (kw) {
      s = s.slice(kw[0].length).trim();
      if (s.startsWith('(')) {
        const end = matchParen(s, 0);
        if (end > 0) s = s.slice(end + 1).trim();
      }
      continue;
    }
    if (s === before) break;
  }
  return s;
}

/** 按 && / || / ; / 换行 / 管道切段，但**不切引号里的竖线**（否则 --format="%h|%s" 会被拆坏）。 */
function splitSegments(text) {
  const parts = [];
  let buf = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) { buf += ch; if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
    if ((ch === '&' || ch === '|') && text[i + 1] === ch) { parts.push(buf); buf = ''; i += 1; continue; }
    if (ch === '|' || ch === ';' || ch === '\n' || ch === '\r') { parts.push(buf); buf = ''; continue; }
    buf += ch;
  }
  parts.push(buf);
  return parts.map((part) => part.trim()).filter(Boolean);
}

/**
 * 把字符串字面量替换成占位符（0.1.4 测评第 3 条）：
 * `"{0} => {1}"` 里的 `>` 是格式串，不是重定向；先掩掉再看写动词。
 * 必须在 `$()` 递归之后做——否则 `"$(Remove-Item x)"` 会被引号一起掩掉，漏掉子命令。
 */
function maskStringLiterals(text) {
  return String(text || '')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""');
}

/** bash -c "…" / pwsh -Command "…" 这种"字符串里还是一整条命令"的包装：解出内层再递归判。 */
function unwrapShellCommand(text) {
  const hit = String(text || '').match(/^(bash|sh|pwsh|powershell|cmd)(?:\.exe)?\s+(?:\/c|-c|-Command)\s+("([\s\S]*)"|'([\s\S]*)')$/i);
  if (!hit) return '';
  return hit[3] !== undefined ? hit[3] : hit[4];
}

/**
 * 子表达式递归判定（报告 P1-3）：
 * - `$(...)` 与反引号里的内容逐段跑 isReadOnlyCommand，全只读才算只读；
 * - 单引号字面量里的 `$(` 不执行，原样跳过；
 * - 配对不上（截断脚本）按写处理，保守拦住。
 */
function stripSubstitutions(text, depth) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) { out += text.slice(i); break; }
      out += text.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end < 0) return null;
      if (!isReadOnlyCommand(text.slice(i + 1, end), depth + 1)) return null;
      out += '_';
      i = end + 1;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      const end = matchParen(text, i + 1);
      if (end < 0) return null;
      if (!isReadOnlyCommand(text.slice(i + 2, end), depth + 1)) return null;
      out += '_';
      i = end + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 单段只读判定：命令头 / 纯赋值 / 纯字面量 / 脚本骨架后的命令。 */
function readOnlySegment(segment, depth) {
  let s = String(segment || '').trim();
  if (!s) return true;
  s = s.replace(/^(cmd|powershell|pwsh)(\.exe)?\s+(\/c|-c|-Command)\s+/i, '').trim();
  s = stripScriptScaffold(s);
  if (!s) return true;
  if (SCRIPT_ASSIGN.test(s)) {
    const rhs = s.slice(s.indexOf('=') + 1).trim();
    if (!rhs || LITERAL_ONLY.test(rhs)) return true;
    /* 右侧像一条命令才继续查；纯变量运算/表达式（$a + 1）不落盘，放行。 */
    if (/^[A-Za-z]/.test(rhs)) return readOnlySegment(rhs, depth + 1);
    return true;
  }
  if (LITERAL_ONLY.test(s)) return true;
  /* PowerShell 纯格式化表达式：`"{0} => {1}" -f $a, $b` 只输出文本，不落盘（N5 的整条探针）。 */
  if (/^(?:"[^"]*"|'[^']*')\s+-f\b/i.test(s)) return true;
  const git = s.match(/^git\s+([A-Za-z0-9-]+)(?:\s+([\s\S]*))?$/i);
  if (git) {
    const sub = git[1].toLowerCase();
    const rest = String(git[2] || '').trim();
    if (sub === 'config') return /^(?:--get|--get-all|--get-regexp|--list|-l)\b/i.test(rest);
    if (sub === 'tag') return GIT_TAG_LIST.test(rest);
    if (sub === 'branch') return GIT_BRANCH_LIST.test(rest);
    if (sub === 'remote') return GIT_REMOTE_READ.test(rest);
    return GIT_READ_ALWAYS.has(sub);
  }
  return READ_ONLY_HEAD.test(s);
}

/**
 * 只读命令判定（报告 P1-3）：多段命令逐段都只读才算只读。
 * 判不准时的方向仍然是"按写处理"，但已知的只读写法必须认得出来：
 * `$()`/反引号递归判定，git tag -l / rev-list / merge-base / for-each-ref 等列入白名单。
 */
export function isReadOnlyCommand(cmd, depth = 0) {
  const text = String(cmd || '').trim();
  if (!text || depth > 6) return false;
  if (/Invoke-Expression|\biex\b/i.test(text)) return false;
  /* 包装命令（bash -c "…"）先解出内层，避免把内层字符串当"字面量"掩掉。 */
  const wrapped = unwrapShellCommand(text);
  if (wrapped) return isReadOnlyCommand(wrapped, depth + 1);
  const skeleton = stripSubstitutions(text, depth);
  if (skeleton === null) return false;
  /* 先递归判子表达式，再掩字符串字面量，最后才查写动词——顺序不能反。 */
  const masked = maskStringLiterals(skeleton);
  if (WRITE_HINTS.test(masked)) return false;
  const parts = splitSegments(masked);
  if (!parts.length) return false;
  return parts.every((part) => readOnlySegment(part, depth));
}

function normRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * shell 清理命令的暂存豁免（0.1.4 测评第 3 条）：`Remove-Item .pairforge/graph-input.json`
 * 这类命令只动 `.pairforge/` 下非账本文件时，不该被待决闸门拦。
 * 只认删除类命令；路径逐项检查，混入工程文件、`..` 穿越、盘符或账本根一律不豁免。
 */
const STAGING_WRITE_HEADS = new Set(['remove-item', 'del', 'erase', 'rm', 'rmdir', 'rd']);
const STAGING_FLAG_VALUES = new Set(['silentlycontinue', 'stop', 'continue', 'ignore', 'inquire', 'true', 'false', '$true', '$false', '0', '1', '2']);
function isStagingShellCommand(cmd) {
  const text = String(cmd || '').trim();
  if (!text) return false;
  const segments = text.split(/&&|\|\||;|\n|\r/).map((s) => s.trim()).filter(Boolean);
  if (!segments.length) return false;
  let inStageDir = false;
  for (const segment of segments) {
    const tokens = (segment.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((token) => token.replace(/^["']|["']$/g, ''));
    if (!tokens.length) continue;
    const head = tokens[0].toLowerCase();
    if (head === 'cd' || head === 'set-location' || head === 'push-location') {
      const target = String(tokens[1] || '').replace(/\\/g, '/').replace(/\/+$/, '');
      if (target === '.pairforge') { inStageDir = true; continue; }
      return false;
    }
    if (!STAGING_WRITE_HEADS.has(head)) return false;
    const slashFlags = ['del', 'erase', 'rmdir', 'rd'].includes(head);
    let prevWasFlag = false;
    for (const token of tokens.slice(1)) {
      if (!token) continue;
      if (token.startsWith('-') || (slashFlags && /^\/[A-Za-z?]+$/.test(token))) { prevWasFlag = true; continue; }
      const norm = token.replace(/\\/g, '/').replace(/^\.\//, '');
      if (prevWasFlag && STAGING_FLAG_VALUES.has(norm.toLowerCase())) { prevWasFlag = false; continue; }
      prevWasFlag = false;
      if (norm === '.pairforge' || norm === '.pairforge/') return false;
      if (norm.startsWith('.pairforge/')) {
        const rest = norm.slice('.pairforge/'.length);
        /* 不允许通配/`.`/`..`：它们可能一口气删掉账本（.pairforge/* 会把 state.json 也带走）。 */
        if (!rest || rest === '.' || rest.startsWith('./') || rest.includes('..') || /[*?]/.test(rest)) return false;
        continue;
      }
      if (inStageDir) {
        if (norm === '.' || norm === './' || norm.includes('..') || /[*?]/.test(norm) || norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) return false;
        continue;
      }
      return false;
    }
  }
  return true;
}

/** 删除类 shell 命令是否直接指向 `.pairforge` 根 / `.` / `..`（会连账本一起删）。 */
function hasPairforgeRootDelete(cmd) {
  const segments = String(cmd || '').split(/&&|\|\||;|\n|\r/).map((s) => s.trim()).filter(Boolean);
  let inStageDir = false;
  for (const segment of segments) {
    const tokens = (segment.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((token) => token.replace(/^["']|["']$/g, ''));
    if (!tokens.length) continue;
    const head = tokens[0].toLowerCase();
    if (head === 'cd' || head === 'set-location' || head === 'push-location') {
      const target = String(tokens[1] || '').replace(/\\/g, '/').replace(/\/+$/, '');
      inStageDir = target === '.pairforge';
      continue;
    }
    if (!STAGING_WRITE_HEADS.has(head)) continue;
    for (const token of tokens.slice(1)) {
      const norm = token.replace(/\\/g, '/');
      if (['.pairforge', '.pairforge/', '.pairforge/.', '.pairforge/./', '.pairforge/..'].includes(norm)) return true;
      if (inStageDir && ['.', './', '..', '../'].includes(norm)) return true;
    }
  }
  return false;
}

/** 从工具调用参数里挑出目标路径（write/edit/delete/move 的常见字段名）；绝对路径按项目根换成相对。 */
function targetFilesOf(execution, root) {
  const args = (execution && execution.arguments) || {};
  const found = [];
  for (const key of ['file', 'file_path', 'path', 'old_path', 'new_path', 'target', 'dest', 'destination', 'source']) {
    if (typeof args[key] === 'string' && args[key]) found.push(args[key]);
  }
  for (const key of ['files', 'paths']) {
    if (Array.isArray(args[key])) for (const v of args[key]) if (typeof v === 'string' && v) found.push(v);
  }
  const toRel = (p) => {
    const norm = normRel(p);
    if (root && path.isAbsolute(p)) {
      const rel = path.relative(root, p);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return normRel(rel);
    }
    return norm;
  };
  return [...new Set(found.map(toRel))];
}

/**
 * 插件自己的"输入/暂存"写入（0.1.3 死锁修复）：
 * 待批准时图谱补写要先把长清单写成 `.pairforge/` 下的文件，再 `graph update graph_file=…`；
 * 原实现把这个 write 也按工程文件拦了，于是"不清图谱不许建计划 / 清图谱必须先解除待批"互相咬死。
 *
 * 只放开 `.pairforge/` 下**非账本**的输入文件；账本本体绝不放开——否则 AI 能直接改
 * state/audit/plans 绕过人审批。路径一律先 resolve，`../` 与目录外一律不算。
 */
const LEDGER_PROTECTED_TOP = new Set(['state.json', 'audit.jsonl', 'graph.json', 'panel-ui.json', 'roots.json', 'plans', 'checkpoints', 'attachments', 'recover']);
/** 把项目内路径归一成 `.pairforge/` 下的相对路径；不在该目录（或越界）返回空串。 */
function pairforgeRelPath(root, fileRel) {
  const base = path.resolve(root || '.');
  const dir = path.join(base, '.pairforge');
  const abs = path.resolve(base, String(fileRel || ''));
  const rel = path.relative(dir, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  return rel.replace(/\\/g, '/');
}
/** 是不是插件账本本体（状态/审计/归档/图谱/面板 UI/附件/恢复区）。 */
function isLedgerRel(norm) {
  if (!norm) return false;
  const top = norm.split('/')[0];
  if (LEDGER_PROTECTED_TOP.has(top)) return true;
  /* 账本的原子写临时文件（state.json.tmp / graph.json.tmp）也按本体保护。 */
  return /^(state\.json|audit\.jsonl|graph\.json|panel-ui\.json|roots\.json)(\.|$)/.test(norm);
}
function isPluginStagingWrite(root, fileRel) {
  const norm = pairforgeRelPath(root, fileRel);
  return !!norm && !isLedgerRel(norm);
}
function isPluginLedgerWrite(root, fileRel) {
  const norm = pairforgeRelPath(root, fileRel);
  return !!norm && isLedgerRel(norm);
}
/** 非结构化参数（shell 命令文本 / apply_patch 的 patch 正文）里出现账本路径的兜底检查。
 *  只拦"写"路径：shell 只读命令在上游已放行，所以 Get-Content state.json 不会被误拦。 */
const LEDGER_PATH_RE = /\.pairforge[\\/](?:state\.json|audit\.jsonl|graph\.json|panel-ui\.json|roots\.json|plans[\\/]|checkpoints[\\/]|attachments[\\/]|recover[\\/])/i;

/** 判断 shell 的一段写操作目标是不是账本（支持 PowerShell/bash 两种位置参数写法）。 */
function shellWritesLedger(root, command) {
  const text = String(command || '');
  if (!text.trim()) return false;
  if (hasPairforgeRootDelete(text)) return true;
  /* 明确删除/通配 .pairforge 根：这条不依赖目标解析。 */
  if (/(?:remove-item|\bdel\b|\berase\b|\brm\b|\brmdir\b|\brd\b)/i.test(text)
    && /\.pairforge[^\s"'`|;&]*[*?]/i.test(text)) return true;
  const segments = text.split(/\r?\n|;|&&|\|\||\|/).map((s) => s.trim()).filter(Boolean);
  let inPairforge = false;
  const targetIsLedger = (target) => {
    let raw = String(target || '').replace(/^["']|["']$/g, '').replace(/\\/g, '/');
    if (!raw || /[*?]/.test(raw)) return false;
    if (inPairforge && !raw.toLowerCase().startsWith('.pairforge/')) raw = `.pairforge/${raw}`;
    const rel = path.isAbsolute(raw) ? path.relative(root, raw) : raw.replace(/^\.\//, '');
    return isPluginLedgerWrite(root, rel);
  };
  for (const segment of segments) {
    if (/^(?:cd|set-location|push-location)\s+["']?\.pairforge(?:[\\/]|["']|\s|$)/i.test(segment)) { inPairforge = true; continue; }
    if (/^(?:cd|set-location|push-location)\s+/i.test(segment)) { inPairforge = false; continue; }
    if (!hasDestructiveVerb(segment)) continue;
    if (/\.pairforge[\\/][^\s"'`|;&]*\.\.[\\/]/i.test(segment) || /\.\.[\\/][^\s"'`|;&]*\.pairforge/i.test(segment)) return true;
    /* 重定向目标 > file / >> file */
    const redirects = segment.matchAll(/(?:^|\s)>{1,2}\s*("([^"]+)"|'([^']+)'|([^\s|;&]+))/g);
    for (const match of redirects) {
      if (targetIsLedger(match[2] || match[3] || match[4])) return true;
    }
    const tokens = (segment.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((t) => t.replace(/^["']|["']$/g, ''));
    for (let i = 0; i < tokens.length; i += 1) {
      const verb = tokens[i].toLowerCase();
      if (!/^(?:set-content|add-content|out-file|remove-item|rename-item|new-item|move-item|copy-item|move|copy|del|erase|rm|rmdir|rd|mv|cp|tee|xcopy|robocopy|rename|ren)$/.test(verb)) continue;
      const rest = tokens.slice(i + 1);
      const targets = [];
      let destination = '';
      const consumes = new Set(['-path', '-literalpath', '-filepath', '-destination']);
      for (let j = 0; j < rest.length; j += 1) {
        const token = rest[j];
        const lower = token.toLowerCase();
        if (lower === '-destination') { destination = rest[j + 1] || ''; j += 1; continue; }
        if (consumes.has(lower)) { targets.push(rest[j + 1] || ''); j += 1; continue; }
        if (token.startsWith('-')) continue;
        targets.push(token);
      }
      if (destination) targets.push(destination);
      /* Copy 只检查目标（读取账本复制到别处不违规）；Move/Remove/Rename 连源一起算（会把账本移走/删掉）。 */
      const copyOnly = /^(?:copy-item|copy|cp|xcopy|robocopy)$/.test(verb);
      const allTargets = copyOnly ? [targets[targets.length - 1] || destination] : targets;
      if (allTargets.some(targetIsLedger)) return true;
    }
  }
  return false;
}

/* ---------- 重命令放 worker：别卡住宿主主线程 ---------- */

/**
 * run/check/sync 会在里面跑命令（spawnSync，DSH 沙箱下必须文件重定向、不能用管道）。
 * 丢到 worker 线程执行，主线程只等消息；worker 起不来才退回同步（行为不变，只是会卡）。
 */
function runHeavy(op, root, args = {}) {
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker(new URL('./src/pf/worker.mjs', import.meta.url)); }
    catch (error) {
      const denied = new Error(`worker 起不来：${(error && error.message) || error}`);
      denied.workerUnavailable = true;
      reject(denied);
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      try { worker.terminate().catch(() => { /* 已经退出：忽略 */ }); } catch { /* 忽略 */ }
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('worker 超时')), 20 * 60 * 1000);
    worker.once('message', (msg) => {
      clearTimeout(timer);
      if (msg && msg.ok) finish(resolve, msg.out);
      else finish(reject, new Error(String((msg && msg.error) || 'worker 执行失败')));
    });
    worker.once('error', (error) => { clearTimeout(timer); finish(reject, error); });
    /* 结算后 terminate 可能再抛一个 error（父线程已拿到结果）：吞掉，别变成未处理异常。 */
    worker.on('error', () => {});
    worker.postMessage({ op, root, args });
  });
}

/**
 * 先走 worker；只有 worker 根本起不来才退回同步（并在回执里写明降级）。
 * worker 已经跑起来后再报错就直接抛——不能重跑一遍，否则可能把检查/任务执行两次。
 */
async function heavyOrSync(op, root, args, syncFn, warnings) {
  try {
    return await runHeavy(op, root, args);
  } catch (error) {
    if (!error || !error.workerUnavailable) throw error;
    if (warnings) warnings.add(`worker 不可用，已退回同步执行（会短暂占用宿主）：${(error && error.message) || error}`);
    return syncFn();
  }
}

/** 每次工具调用收集"降级/提醒"，统一拼进回执，避免静默变化。 */
function collectWarnings() {
  const list = [];
  list.add = (text) => { if (text && !list.includes(text)) list.push(text); };
  return list;
}
function warningText(list) {
  return list && list.length ? `⚠ ${list.join('；')}` : '';
}

/** 每轮注入的系统提示：AI 必须用 PairForge 管流程，并在阶段边界同步进度。 */
const PAIRFORGE_USAGE_PROMPT = [
  '本会话做工程任务时，用 pairforge 管流程，不要绕过它。',
  '- 只读操作（读文件、git status、查日志）随时可做，不受审批影响；改文件受插件管。',
  '- 先 plan，人批准后 run。**计划建好后不要停在聊天里等用户再发“开始”：立即调用 run 发起 DSH 原生审批卡**；run 只出示申请，用户点批准后才执行。不要指向插件面板按钮。计划里声明的文件用于影响评估与验收，**插件不再按文件范围硬拦**（0.1.5 边界功能删除）；只全方位保护 C:/Windows 系统目录，其余交给 DSH 沙箱。改到计划外要在回执里说明。',
  '- **计划必须可审、可执行**：plan 时同时给 `plan_table`（每行「步骤 | 文件 | 改动内容 | 验收」，四列缺一不许提交）和 `self_check`（边界/失败模式/反例/验收四项，写空话会被逐项拒）。不声明 steps 时，计划表的每一行就是步骤（1:1 进队列）。',
  '- **先想清楚再动手**：plan 前把"改哪些文件、每块改什么、文件之间什么关系、边界在哪、怎么验收"一次想全，自检 1–2 轮再交计划；用 arch 声明文件与关系（进度地图按它长）。想清楚 ≠ 无限空转：两轮内收敛。',
  '- **不明确就问，不要猜**：需求有歧义、范围拿不准、验收标准没说清、有多种合理做法时——先用 ask 升决策卡或在对话里提问，拿到答复再 plan。**执行中需要核实任何事，直接用 ask 走 DSH 原生提问卡；不要暂停/停止计划或停在聊天里等确认**——暂停/停止会触发自动继续，反而浪费一轮对话。猜出来的计划被打回，比晚一步问贵得多。',
  '- **验收不是你的动作**：所有步骤收口后插件会自动跑终检并进入待验收；**AI 必须立即调用 accept 发起 DSH 原生验收审批卡**，不要只在聊天里汇报完成，也不要停在待验收等用户再发消息。必须由用户在卡上点「验收通过/退回修改」，绝不能在聊天里宣布"已完成"。',
  '- **待用户决策必须由插件直接弹原生卡**：终检失败或任何决策点，AI 不准把卡片/选项改写成聊天汇报（例如“三、现在的卡点，A/B/C 你选”）；必须调用 check/run/ask，让 DSH 原生提问/审批卡直接问用户。用户选「修好后重跑检查」后，AI 必须**先查清原因并修复，再调用 check**；插件不会自动重跑，也不得用汇报代替修复和复查。',
  '- **执行中要开新计划直接 plan**：它会自动排队，当前计划收口后自动交棒为待批准。不要对排队计划 approve（approve 只作用于当前活动计划）。用户口述排队顺序时用 plans(plan_op=reorder, plan_order=[...]) 自己排好；排队计划的步骤文字用 rework(plan_id=计划 id, task=Sx) 改，别删除重建。',
  '- **计划待批准 = 准备阶段，不是执行，也不是被锁死**：交计划后先自己对照代码/图谱核对一遍（步骤是否覆盖、文件范围、验收判据），发现偏差用 rework/plan_edit 改；核对完立即 run 发起 DSH 审批卡，不要停在聊天里等开始。这期间可以继续读代码、补项目图谱（长清单写成 `.pairforge/` 下的输入文件再用 graph_file 传入）、改目标/步骤文字；**工程文件在开始前也不限制**（0.1.5 起：计划没开始前不锁权限），但不要抢跑——先完善计划；如果为了验证计划改了工程文件，必须在对话里说明改了哪些、为什么，并让用户批准前看 diff。',
  '- **每次验收后必须更新项目图谱**：验收的唤醒消息会带「请更新项目图谱…」，按它用 pairforge(graph) 补写——先 graph get 看现有内容，再 graph update 整份写回（那是全量替换，别把用户改过的措辞覆盖掉）。每条功能要写白话 + 术语 + 归属文件，归属文件是地图联动唯一的依据，漏了就认不出影响。',
  '- **开工前先读图谱**：graph get 会给出功能→文件夹→文件的三层图，以及静态解析 import 得到的真实依赖。先用它搞清楚这项目有什么、要改的东西属于哪个功能、改了会牵动谁，再 plan；不要靠猜目录结构开工。',
  '- **图谱的真实性是硬要求**：文件名、归属、依赖线都来自真实代码。没证据就别写条目、别编功能名；写不清楚白话就留空并标 needsReview。一条假功能会让后来的人走错路。',
  '- **只做计划内的事**：想"顺手"多改点别的，先用 ask（走 DSH 原生提问卡）问用户，不要停止计划——AI 擅自发挥是这套插件要治的头号病，多做一步可能让整轮返工。',
  '- **计划没走完不许停**：一次批准 = 一次连跑到底。只要还有未完成步骤，就必须继续执行；只有真门禁（待用户批准 / 待决策 / 终检红 / 预算触顶 / 写入失败）才能停，且必须在回执里说清卡在哪一步。**需要核实事实用 ask，不要用暂停/停止计划换取确认**；回执里出现「还剩 N 步未完成」时，那句话就是命令，不是提示。',
  '- 工作区内加文件/改文件：用 rework 把文件挂进步骤（免审、直接生效）；工作区外一律先 ask 申请。',
  '- 做错了用 reopen 标回未完成（默认只连带排在该步之后的同文件步骤与相关检查；前面的已完成步骤保留，需要时可传 cascade_steps 显式指定要一起退回的步骤）；发现设计不合理用 rework 改内容。别硬着头皮往下走。',
  '- 需要用户审批的只有：计划批准、高风险步骤、验收/退回、决策卡（失败/检查/预算/重批）。**阶段进度不需要审批**：工具步骤由 run 自动标，人工步必须由 AI 或用户明确 done；仅凭文件存在不自动收口。',
  '- **批准 / 退回 / 回答决策是用户专属**：AI 只能在 DSH 原生审批/提问卡让用户回答；**所有步骤完成且终检通过后，AI 必须立即调 accept 发起验收审批卡**，用户点击确认才入账。pf approve/pf decide/pf accept 仅作 CLI 备选。',
  '- **所有审批/验收/决策文案一律指向 DSH 原生审批/提问卡或对话确认，不得写「到面板点」「面板待审里处理」**；面板只用于看项目详情/地图/计划状态。',
  '- 每完成一个阶段（一步或一组检查）就调用一次 pairforge status（或 run），让进度与状态实时更新，不要连着做很多步却不更新。',
  '- **进度是硬约束**：每完成一步立刻 done（工具步骤由 run 自动标，人工步、自己动手的步由你立刻标）——用户要能实时看到进度，不能攒到最后一块标。用户也可用 CLI 覆盖。',
  '- 计划被用户退回（rejected）不是终点：立刻按退回意见修改计划、重新 plan，再 run，直到用户验收或明确叫停；不要停在退回状态不动。',
  '- **每完成一步看 status** 里"用户动作（最近）"有没有新决定（批准/退回/暂停/终止/调序）；有就立刻按它继续，不要等用户再发消息。',
  '- 用户在聊天里给出的约束/规则，用 directive 动作记进插件（directive_text），后续步骤会按它卡审批。',
  '- 命中用户约束的步骤会走 DSH 审批/提问卡；想改计划外的东西，先说明/ask，但插件不再按文件范围硬拦。',
].join('\n');

/**
 * 约束要列哪些根：当前会话绑定的根优先，没绑定才退到最近用过的根；其余按路径字典序补位（最多 3 个）。
 * 排序必须稳定——旧写法每次 pairforge 调用都把根移到最前、只 slice(-3)，多项目都有状态时约束列表会跟着抖。
 */
function directiveRoots(agentId) {
  const out = [];
  const root = sessionRootFor(agentId);
  if (root && hasState(root)) out.push(root);
  return out;
}

/**
 * 用户约束文本。注意：这是**动态**内容，不能拼进 systemPrompt.section。
 *
 * 为什么：系统提示是历史里的第 0 条 system 消息。对没有 systemPromptUpdate:"in-history"
 * 的路由（openai-completions / 本地模型），文本一变就原地替换第 0 条，整个请求前缀作废，
 * 本地模型每步都要整段重读。约束改走 systemPrompt.context（runtime context）：
 * 在历史尾部追加一条 system-reminder，前缀不动，只重算新增的几十 token。
 */
function directiveBlock(agentId) {
  const lines = [];
  for (const root of directiveRoots(agentId)) {
    try {
      const ds = loadState(root).directives || [];
      if (ds.length) lines.push(`- ${String(root).split(/[\\/]/).filter(Boolean).pop()}：${ds.map((d) => d.text).join('；')}`);
    } catch { /* 读不到就跳过 */ }
  }
  if (!lines.length) return '';
  return `用户约束（必须遵守，来自 PairForge）：\n${lines.join('\n')}\n违反前必须先在 DSH 原生审批/提问卡向用户申请批准（或由用户用 CLI 确认）。`;
}

/* ---------- 自动续跑：什么时候该闭嘴（计划层 P3「续跑要会停」） ---------- */

/** 会把续跑噎住的运行结局：写入失败、检查红、预算触顶、子任务失败。 */
const BLOCKING_RUN_KINDS = new Set(['run-failed', 'write-failed', 'check-failed', 'failure', 'budget', 'budget-writes']);
/** 故障类结局的静默期：这段时间内不注入"继续执行"，给处理留出时间（自测按这条断言）。 */
const RUN_BLOCK_COOLDOWN_MS = 60000;

/**
 * 阻塞签名：'' = 没卡点（可以催继续）；非空 = 这一轮**不该**催。
 * 门禁在人手里（待批准 / 待决策 / 待验收 / 已停止）、或刚出故障（写入失败 / 检查红 / 预算触顶）时，
 * 插件要停下来把问题摆到面板，而不是反复灌"立刻继续"——出问题还催，是用户点名的毛病。
 */
export function blockSignature(state, nowMs = Date.now()) {
  if (!state || !state.plan) return '';
  const plan = state.plan;
  if (state.halted || state.stopped) return 'halted';
  if (['awaiting-approval', 'awaiting-acceptance', 'rejected', 'paused'].includes(plan.status)) return `plan:${plan.status}`;
  const pending = (state.decisions || []).filter((d) => !d.choice);
  if (pending.length) return `decision:${pending.map((d) => `${d.kind || '?'}:${d.id}`).sort().join('|')}`;
  if (plan.status === 'check-failed' || state.reason === 'check-failed') return 'checks';
  const outcome = state.lastRunOutcome;
  if (outcome && BLOCKING_RUN_KINDS.has(outcome.kind)) {
    const age = nowMs - Date.parse(outcome.at || '');
    if (Number.isFinite(age) && age < RUN_BLOCK_COOLDOWN_MS) return `run:${outcome.kind}`;
  }
  if (String(state.reason || '').startsWith('budget')) return `budget:${state.reason}`;
  if (state.reason === 'failure') return 'failure';
  return '';
}

/** 把这次 run 的结局记进状态：续跑判定与面板"卡住"提示都读它，不依赖 AI 自觉汇报。 */
function recordRunOutcome(root, kind, message) {
  try {
    const st = loadState(root);
    st.lastRunOutcome = { at: new Date().toISOString(), kind: String(kind || 'ok'), message: String(message || '').slice(0, 300) };
    saveState(root, st);
  } catch { /* 记录失败不影响主流程 */ }
}

/**
 * 同一个阻塞连撞三次 → 升一张「卡住」决策卡（面板「待审」可见），之后只等人。
 * 只升一次：escalated 之后不再刷决策卡，避免把待审区刷成噪音。
 */
function clearBlockStreak(root) {
  const fresh = loadState(root);
  if (!fresh.blockStreak) return;
  fresh.blockStreak = null;
  saveState(root, fresh);
}

async function escalateBlock(root, block, planId) {
  /* 不能在调用方那份可能已过期的 st 上直接写：它可能早于本轮 done/directive，
   * 整份 saveState 会把新进度覆盖掉（N15）。每次写前重新读磁盘。 */
  const st = loadState(root);
  const streak = st.blockStreak && st.blockStreak.key === block ? st.blockStreak : { key: block, count: 0, escalated: false };
  streak.count += 1;
  streak.at = new Date().toISOString();
  st.blockStreak = streak;
  saveState(root, st);
  if (streak.count < 3 || streak.escalated) return;
  streak.escalated = true;
  saveState(root, st);
  try {
    raiseDecision(root, {
      message: `计划 ${planId} 连续 ${streak.count} 次停在同一个问题（${block}）：插件已停止催促继续。请在 DSH 原生提问/审批卡处理这一步，或退回计划改方案。`,
      options: ['我来处理，先别催', '退回计划，重新规划'],
    });
  } catch { /* 升卡失败就算了，至少没再骚扰 AI */ }
}

/** 面板路由是否已挂上（status 用它自证面板为什么可能不出现）。 */
let panelRoutesReady = false;

function registerPanelRoutes(scope) {
  const webServer = typeof scope.get === 'function' ? scope.get('webServer') : null;
  if (!webServer || typeof webServer.register !== 'function') return () => {};
  const disposers = [
    webServer.register({ kind: 'exact', path: '/pairforge/panel/data', resource: panelDataRoute }),
    webServer.register({ kind: 'exact', path: '/pairforge/panel/action', handler: panelActionHandler }),
    webServer.register({ kind: 'exact', path: '/pairforge/panel/events', resource: panelEventsRoute }),
  ];
  panelRoutesReady = true;
  return () => { panelRoutesReady = false; for (const dispose of disposers) { try { dispose(); } catch { /* 忽略 */ } } };
}

/* ---------- 接线 ---------- */

export function apply(ctx) {
  hostWorkingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : null;

  /* 活着的 Agent 注册表：面板回答后用它把会话里的 AI 唤醒继续。 */
  const bindAgents = (scope) => {
    agentRegistry = typeof scope.get === 'function' ? (scope.get('agents') || null) : null;
    return () => { agentRegistry = null; };
  };
  /* 会话存储：面板按会话取项目时用它把 sessionId 还原成会话目录（重启后也不丢面板）。 */
  const bindSessions = (scope) => {
    sessionStore = typeof scope.get === 'function' ? (scope.get('sessions') || null) : null;
    return () => { sessionStore = null; };
  };
  /*
   * 用法提示是静态文本，留在 section；用户约束是动态文本，走 runtime context
   * （追加到历史尾部），否则约束一变就重写系统提示、本地模型整段重读。
   */
  const registerUsagePrompt = (scope) => {
    const systemPrompt = typeof scope.get === 'function' ? scope.get('systemPrompt') : null;
    if (!systemPrompt) return () => {};
    const disposers = [];
    const canContext = typeof systemPrompt.context === 'function';
    if (typeof systemPrompt.section === 'function') {
      disposers.push(systemPrompt.section({
        name: 'pairforge/usage',
        order: 40,
        /* 没有 context API 的旧宿主才退回到"把约束拼进 section"的旧行为。 */
        text: canContext ? () => PAIRFORGE_USAGE_PROMPT : (assembly) => {
          const block = directiveBlock(agentIdOf(assembly));
          return block ? `${PAIRFORGE_USAGE_PROMPT}\n\n${block}` : PAIRFORGE_USAGE_PROMPT;
        },
      }));
    }
    if (canContext) {
      /* required：即使用户关掉可选运行时上下文，约束与待办也必须继续送达。 */
      disposers.push(systemPrompt.context({
        name: 'pairforge/directives',
        order: 41,
        required: true,
        text: (assembly) => {
          const id = agentIdOf(assembly);
          return [directiveBlock(id), panelActionsBlock(id), driftBlock(id), SELF_CHECK_BLOCK].filter(Boolean).join('\n\n');
        },
      }));
    }
    return () => { for (const dispose of disposers) { try { dispose(); } catch { /* 忽略 */ } } };
  };
  /* 宿主服务的注入时机不保证：有 ctx.inject 就等它可用再挂，没有就直接 ctx.get。 */
  const useInject = typeof ctx.inject === 'function';
  if (useInject) {
    ctx.inject(['agents'], (scope) => { scope.effect(() => bindAgents(scope)); });
    ctx.inject(['sessions'], (scope) => { scope.effect(() => bindSessions(scope)); });
    ctx.inject(['userQuestions'], (scope) => {
      userQuestionsService = typeof scope.get === 'function' ? (scope.get('userQuestions') || null) : null;
      scope.effect(() => () => { userQuestionsService = null; });
    });
    ctx.inject(['systemPrompt'], (scope) => { scope.effect(() => registerUsagePrompt(scope)); });
    ctx.inject(['webServer'], (scope) => { scope.effect(() => registerPanelRoutes(scope)); });
  } else {
    ctx.effect(() => bindAgents(ctx));
    ctx.effect(() => bindSessions(ctx));
    userQuestionsService = typeof ctx.get === 'function' ? (ctx.get('userQuestions') || null) : null;
    ctx.effect(() => () => { userQuestionsService = null; });
    ctx.effect(() => registerUsagePrompt(ctx));
    ctx.effect(() => registerPanelRoutes(ctx));
  }

  /*
   * 强制执行纪律（agent/turn-stopping）：本轮要收尾时，若计划还没走完，自动注入一条"继续执行"
   * 把回合重新拉起来——不依赖 AI 自觉。同一进度 2 分钟内不重复注入，避免死循环。
   */
  try {
    if (typeof ctx.on === 'function') {
      const lastNudge = new Map();
      const lastRetryNudge = new Map();
      const nativeGateAt = new Map();
      /*
       * 不依赖 AI 自觉：AI 如果对已经存在的门禁“只用文字汇报、不调用 check/run/ask”，
       * 在 turn-stopping 时由插件直接把原生卡弹出来。处理完后再唤醒 AI 继续，
       * 这样不会多一轮“你点一下卡”的往返。
       */
      const presentNativeGate = async (agent, root, st) => {
        if (!userQuestionsService || typeof userQuestionsService.ask !== 'function') return false;
        const plan = st && st.plan;
        if (!plan) return false;
        const pending = (st.decisions || []).find((d) => d && !d.choice);
        const gateKey = pending
          ? `decision:${plan.id}:${pending.id}`
          : (['awaiting-approval', 'awaiting-acceptance'].includes(plan.status) ? `${plan.status}:${plan.id}` : '');
        if (!gateKey) return false;
        const now = Date.now();
        if (now - (nativeGateAt.get(gateKey) || 0) < 15000) return true;
        nativeGateAt.set(gateKey, now);
        const exec = { agent };
        try {
          if (pending) {
            const options = Array.isArray(pending.options) ? pending.options : [];
            if (!options.length) return false;
            const answer = await nativeAsk(exec, {
              id: 'pairforge-pending-decision',
              header: pending.kind === 'checks' ? '终检未通过' : '需要你决定',
              question: pending.kind === 'checks' ? '终检未通过，请选择下一步。' : '需要你决定，请选择下一步。',
              detail: pending.message || pending.reason || undefined,
              options: options.map((option) => option.label),
              multiSelect: pending.multiSelect === true,
            });
            if (!answer) return true;
            const applied = applyNativeDecision(root, pending, answer);
            if (!applied.done) {
              const why = answer.__noAnswer
                ? (answer.reason === 'skipped' ? '用户没有选择任何选项' : '用户关闭或取消了卡片')
                : (applied.note ? `用户只填写了备注：${applied.note}` : '用户没有选择任何选项');
              await wakeAgent(agent, `【PairForge】决策 ${pending.id} 仍未处理（${why}）；请重新用 ask 或 DSH 卡片让用户明确选择。`);
              return true;
            }
            const keys = applied.picked.map((option) => option.key);
            const pickedText = applied.picked.length
              ? applied.picked.map((option) => option.label).join('、')
              : `自定义回答：${applied.note}`;
            const noteText = applied.picked.length ? userNoteText(applied.note) : '已作为回答';
            if (pending.kind === 'checks' && keys.includes('retry')) {
              await wakeAgent(agent, `【PairForge】用户选择「修好后重跑检查」（备注：${noteText}）：先查清原因并修复，修复后再调用 check；不要未修复就直接重跑，也不要只汇报后停手。`);
            } else if (pending.kind === 'checks' && keys.includes('accept-as-is')) {
              await wakeAgent(agent, `【PairForge】用户已选择接受现状（备注：${noteText}），计划进入待验收；立即调用 accept 发起 DSH 原生验收审批卡。`);
            } else if (!keys.includes('stop')) {
              await wakeAgent(agent, `【PairForge】用户已在 DSH 原生卡处理决策 ${pending.id}：${pickedText}（备注：${noteText}）；继续当前计划，需要核实继续用 ask。`);
            }
            return true;
          }
          if (plan.status === 'awaiting-approval') {
            const result = await nativePlanApproval(exec, root, plan);
            if (!result) return true;
            if (result.error) {
              audit(root, { action: 'native.card.failed', plan: plan.id, stage: 'approval', error: result.error });
              await wakeAgent(agent, `【PairForge】审批卡写回失败：${result.error}；计划 ${plan.id} 仍未批准，请重试。`);
              return true;
            }
            if (result.cancelled) {
              audit(root, { action: 'native.card.cancelled', plan: plan.id, stage: 'approval', reason: result.reason || 'cancelled' });
              return true;
            }
            if (result.approved) await wakeAgent(agent, `【PairForge】计划 ${plan.id} 已在 DSH 原生审批卡批准（备注：${userNoteText(result.note)}）；立即继续执行。`);
            else if (result.rejected) await wakeAgent(agent, `【PairForge】计划 ${plan.id} 已在 DSH 原生审批卡退回（备注：${userNoteText(result.note)}）；按意见修改后重新 plan/run。`);
            return true;
          }
          if (plan.status === 'awaiting-acceptance') {
            const result = await nativeAcceptanceGate(exec, root, plan);
            if (!result) return true;
            if (result.error) {
              audit(root, { action: 'native.card.failed', plan: plan.id, stage: 'acceptance', error: result.error });
              await wakeAgent(agent, `【PairForge】验收卡写回失败：${result.error}；计划 ${plan.id} 仍待验收，请重试。`);
              return true;
            }
            if (result.cancelled) {
              audit(root, { action: 'native.card.cancelled', plan: plan.id, stage: 'acceptance', reason: result.reason || 'cancelled' });
              return true;
            }
            if (result.accepted) await wakeAgent(agent, `【PairForge】计划 ${plan.id} 已在 DSH 原生验收审批卡验收（备注：${userNoteText(result.note)}）；按流程更新项目图谱。`);
            else if (result.rejected) await wakeAgent(agent, `【PairForge】计划 ${plan.id} 已在 DSH 原生验收审批卡退回（备注：${userNoteText(result.note)}）；按意见修改后重新 plan/run。`);
            return true;
          }
        } catch (error) {
          /* 原生卡失败不能静默吞掉：记审计并告知 AI，否则用户会看到“没有卡片也没有任何反应”。 */
          try {
            audit(root, { action: 'native.card.failed', plan: plan.id, error: String((error && error.message) || error) });
            await wakeAgent(agent, `【PairForge】原生卡发起失败：${String((error && error.message) || error)}；未生成卡片，请检查后重试或让用户用 CLI 处理。`);
          } catch { /* 通知失败不阻塞收尾 */ }
        }
        return false;
      };
      ctx.on('agent/turn-stopping', async (payload) => {
        try {
          const agent = payload && payload.agent;
          const id = agent && agent.id ? String(agent.id) : '';
          if (!id || !canWakeAgent(agent)) return;
          const root = sessionRootFor(id) || '';
          if (!root) return;
          const st = loadState(root);
          const plan = st.plan;
          if (!plan) return;
          if (await presentNativeGate(agent, root, st)) return;
          if (plan.status === 'approved' && plan.needsCheckRetry) {
            const retryKey = `${id}:${plan.id}`;
            const retryNow = Date.now();
            if (retryNow - (lastRetryNudge.get(retryKey) || 0) < 120000) return;
            lastRetryNudge.set(retryKey, retryNow);
            await wakeAgent(agent, `【PairForge】用户已选择「修好后重跑检查」：请先查清原因并修复，修复后再调用 check；不要未修复就直接重跑，也不要只汇报后停手。`);
            return;
          }
          /*
           * 续跑要会停（计划层 P3）：门禁在人手里、或刚出故障（写入失败 / 检查红 / 预算触顶）时
           * **不催**继续；同一个问题连撞三次就把"卡住"升到面板待审，之后只等人处理。
           */
          const block = blockSignature(st);
          if (block) {
            /* 正常"等人"不是卡住：待批准 / 待验收 / 待决策 / 已暂停 都是用户手里的门禁，
             * 不该每轮收尾都累计一次，最后凭空升一张"卡住"决策卡——那会把项目越锁越死
             * （0.1.3 实机：计划还没开始就多出一张 D-1，待审里一直挂着）。 */
            if (/^(decision:|plan:awaiting-approval$|plan:awaiting-acceptance$|halted$)/.test(block)) {
              clearBlockStreak(root);
              return;
            }
            await escalateBlock(root, block, plan.id);
            return;
          }
          if (st.blockStreak) clearBlockStreak(root);
          if (!['approved', 'check-failed'].includes(plan.status)) return;
          const left = (plan.tasks || []).filter((t) => !t.done && !t.skipped && !t.superseded);
          if (!left.length) return;
          /* 停滞检测：计划已批准但状态长时间没变——在提醒里点出"停滞 N 分钟"，不让进度无声卡住。 */
          let stallText = '';
          const stamp = plan.approvedAt || st.updatedAt || '';
          const idleMs = stamp ? Date.now() - Date.parse(stamp) : 0;
          if (idleMs > 10 * 60 * 1000) stallText = `（已停滞 ${Math.round(idleMs / 60000)} 分钟）`;
          const doneCount = (plan.tasks || []).filter((t) => t.done || t.skipped).length;
          const key = `${id}:${doneCount}:${left.length}`;
          const now = Date.now();
          if (now - (lastNudge.get(key) || 0) < 120000) return;
          lastNudge.set(key, now);
          await wakeAgent(agent, `【PairForge】计划 ${plan.id} 未收口${stallText}：还有 ${left.length} 步（${left.slice(0, 3).map((t) => t.id).join('、')}）。立刻继续执行，不要汇报后停手；只有真门禁（待批准 / 待决策 / 终检红 / 预算触顶 / 写入失败）才能停。`);
        } catch { /* 续跑失败不允许影响宿主收尾 */ }
      });
    }
  } catch { /* 宿主没有 agent/turn-stopping 就跳过 */ }

  /*
   * 硬上限 = 卡住"关键决定"，不卡正常干活：
   *  - 只读命令（git status/ls/Get-Content…）永远放行；
   *  - **计划还没开始（待批准）时，工程文件不拦**（0.1.5 用户定稿：准备阶段不锁权限）；
   *  - **不再按计划文件范围硬拦**（0.1.5 用户定稿：删掉边界功能；计划声明只用于影响评估/验收）；
   *  - 已批准/执行中且还有未决决策时，改文件停住等人（这是关键决定）；
   *  - **插件自己的输入/暂存文件**（`.pairforge/` 下非账本文件）在待决窗口内放行；
   *    账本本体（state/audit/plans/checkpoints/graph.json）任何时候都不放开；
   *  - 系统关键路径由 `systemRisk` 保护；其余文件安全由 DSH 沙箱兜底；
   *  - 用户暂停/终止后停写；工具步骤的产物仍要求走 `run`（进度要进面板）。
   */

  if (ctx.tools && typeof ctx.tools.guard === 'function') {
    ctx.effect(() => ctx.tools.guard((execution) => {
      const name = String(execution.name || '');
      if (!MUTATING_TOOLS.has(name)) return undefined;
      const id = agentIdOf(execution);
      if (!id) return undefined;
      /* 系统层（无条件，不依赖会话与计划）：破坏性动作打系统关键路径就拦；项目/临时目录照常放行。 */
      const sysCwd = process.cwd();
      const sys = systemRisk(name, execution.arguments || {}, { cwd: sysCwd, files: targetFilesOf(execution, sysCwd) });
      if (sys) return { reason: sys.reason, info: { name: 'pairforge-system', code: sys.code } };
      /* 只读命令放行：AI 查日志、看 diff、读文件不受待审影响。 */
      if (SHELL_TOOLS.has(name) && isReadOnlyCommand(shellCommandOf(execution))) return undefined;
      const root = sessionRoots.get(id) || '';
      if (!root) return undefined;
      let state;
      try { state = loadState(root); } catch { return undefined; }
      const pending = state.decisions.filter((decision) => !decision.choice);
      const approval = state.plan && state.plan.status === 'awaiting-approval';
      /* 本次要改哪些文件（结构化参数直接给）。0.1.5 用户定稿：**计划还没开始（待批准）时，
       * 不对工程文件做任何限制**——AI 可以继续核对、准备、改文件，也可以改计划；
       * 批准后 run 与待决/停止闸门才接管。待批期间仍保留两条底线：
       * 1) 账本本体（state/audit/plans/graph.json…）绝不直接写（见下）；
       * 2) 已批准/执行中且还有未决决策时，仍然停写（关键决定在人手里）。 */
      const files = targetFilesOf(execution, root);
      const ledgerHits = files.filter((file) => isPluginLedgerWrite(root, file));
      if (ledgerHits.length) {
        return {
          reason: `拒绝直接写 PairForge 账本：${ledgerHits.join('、')}。状态/审计/归档/图谱只能由插件动作写（approve/decide/rework/graph…），AI 不能绕过审批改账本。`,
          info: { name: 'pairforge-ledger', code: 'LEDGER_WRITE' },
        };
      }
      /* 非结构化参数兜底：shell 写命令 / apply_patch 正文里点名账本，同样拒绝。
       * 只读 shell 命令在上游已放行，所以读账本不会被误拦。 */
      const ledgerText = SHELL_TOOLS.has(name)
        ? shellCommandOf(execution)
        : (String(name).includes('patch') ? JSON.stringify(execution.arguments || {}) : '');
      /* N6：账本保护只对"有写动作"的命令生效。`git check-ignore/status/log -- .pairforge/graph.json`
       * 这类只读查询只是文本里出现账本路径，不能被当成改账本。
       * N-2：shell 必须按实际写入目标判断——`ReadAllText(.pairforge/graph.json) …; Set-Content other` 是
       * 读账本写别处，不能再整条拒掉。 */
      const ledgerWriteish = !!ledgerText && (!SHELL_TOOLS.has(name)
        || shellWritesLedger(root, shellCommandOf(execution)));
      if (ledgerWriteish) {
        /* 账本路径、`cd .pairforge && Remove-Item state.json` 这种相对写法、通配/根目录/`..` 穿越都要拦。 */
        const normalizedLedger = String(ledgerText).replace(/\\/g, '/').replace(/\/\.\//g, '/');
        const destructive = /(remove-item|\bdel\b|\berase\b|\brm\b|\brmdir\b|\brd\b)/i.test(normalizedLedger);
        const traversesPairforge = /\.pairforge[\\/][^\s"'`|;&]*\.\.[\\/]/i.test(normalizedLedger)
          || /\.\.[\\/][^\s"'`|;&]*\.pairforge/i.test(normalizedLedger);
        const wildPairforge = destructive && /\.pairforge/i.test(normalizedLedger) && /[*?]/.test(normalizedLedger);
        const rootPairforge = SHELL_TOOLS.has(name) && hasPairforgeRootDelete(shellCommandOf(execution));
        const ledgerName = /(?:^|[\s"'`=;&|(/,])(?:state\.json|audit\.jsonl|graph\.json|panel-ui\.json|roots\.json|plans|checkpoints|attachments|recover)(?:$|[\s"'`|;&)/\\])/i.test(normalizedLedger);
        if (traversesPairforge || wildPairforge || rootPairforge || (ledgerName && /\.pairforge/i.test(normalizedLedger)) || LEDGER_PATH_RE.test(normalizedLedger)) {
          return {
            reason: '拒绝通过命令/补丁直接改 PairForge 账本（state/audit/plans/graph…）：状态/审计/归档只能由插件动作写，AI 不能绕过审批改账本。'
              + ' 补写图谱请走：read 读 graph.json → write 写 .pairforge/inbox/*.md → pairforge(graph, explain_op=update, graph_md=…)；不要用 shell 改账本。',
            info: { name: 'pairforge-ledger', code: 'LEDGER_WRITE' },
          };
        }
      }
      /* 写命令里带 `..` 目录穿越：可能改到工作区外，直接拒绝（与账本无关的通用保护）。 */
      const shellCmd = SHELL_TOOLS.has(name) ? shellCommandOf(execution) : '';
      const shellEscapes = !!shellCmd && hasDestructiveVerb(shellCmd) && (
        /(^|[\s"'`=;&|(])\.\.([\\/]|$)/.test(shellCmd)
        || /(?:^|[;&|]\s*)cd\s+\.\.(?:\s|$)/i.test(shellCmd)
      );
      if (shellEscapes) {
        return {
          reason: '写命令里含 `..` 目录穿越，可能改到工作区外：请改用工作区内完整相对路径。',
          info: { name: 'pairforge-path-escape', code: 'PATH_ESCAPE' },
        };
      }
      /* shell 清理命令只动 .pairforge/ 下非账本文件时享受暂存豁免（0.1.4 测评第 3 条）。 */
      const shellStaging = SHELL_TOOLS.has(name) && isStagingShellCommand(shellCommandOf(execution));
      const stagingWrites = files.length > 0 && files.every((file) => isPluginStagingWrite(root, file));
      /* 待批准 = 不拦工程文件；只有"已批准/执行中 + 待决"才停写。 */
      if (!approval && pending.length && !stagingWrites && !shellStaging) {
        return {
          reason: `PairForge 有 ${pending.length} 项待决：先在 DSH 原生提问/审批卡处理再改文件；只读操作与 .pairforge/ 下的输入文件不受影响。`,
          info: { name: 'pairforge-approval', code: 'PENDING_APPROVAL' },
        };
      }
      const plan = state.plan;
      /* 用户点了"停止"：令行禁止——改文件立刻停，只读不受影响。 */
      if (state.halted || (plan && plan.status === 'paused')) {
        return {
          reason: '计划已被停止（用户通过 DSH/CLI 停止）：改文件被拒。要重新开工先重新 plan，或让用户用 CLI 释放/重新接管。只读操作不受影响。',
          info: { name: 'pairforge-halted', code: 'HALTED' },
        };
      }
      const live = plan && ['approved', 'check-failed', 'awaiting-acceptance', 'accepted'].includes(plan.status);
      if (!live) return undefined;
      /* 0.1.5 用户定稿：**边界功能删除**——不再按计划声明的文件范围硬拦。
       * 计划里的文件只用于影响评估/验收；系统关键路径由 systemRisk 保护，其余交给 DSH 沙箱。
       * 只保留：账本不可写、用户暂停/终止停写、待决停写、工具步骤产物走 run。 */
      /* shell 只删 `.pairforge/` 下非账本暂存：不是计划产物，不适用"工具产物必须走 run"。 */
      if (shellStaging) return undefined;
      /* 已批准计划的工具任务：那些步的产物必须由 run 做，别绕过进度。 */
      if (['approved', 'check-failed'].includes(plan.status)) {
        const pendingTasks = (plan.tasks || []).filter((task) => !task.done && !task.skipped && !task.superseded);
        const toolTasks = pendingTasks.filter((task) => {
          if (!task.tool) return false;
          if (!files.length) return true;
          return (task.intendedFiles || []).map(normRel).some((f) => files.includes(f));
        });
        if (toolTasks.length) {
          return {
            reason: `这一步的产物属于 ${toolTasks[0].id}「${toolTasks[0].title}」：用 pairforge run 执行（进度要实时进面板），不要绕过插件直接改文件。`,
            info: { name: 'pairforge-run', code: 'USE_RUN' },
          };
        }
      }
      return undefined;
    }));
  }

  ctx.effect(() => ctx.tools.register({
    name: 'pairforge',
    description: '有边界的 AI 软件工程助手：计划后用 run 申请批准、完成后立即 accept 申请验收、执行中核实用 ask 且不暂停计划；计划需用户批准，执行有预算与观测，验收检查全绿且用户验收后才算完成。AI 可用动作：init/status/plan/plan_edit/run/check/done/reopen/rework/rollback/checkpoints/plans/audit/budget/supersede/sync/ask/directive/graph/tools/takeover；approve/reject/decide 是用户专属（AI 调用会被拒）；accept 可由 AI 发起，但必须由用户在 DSH 原生验收审批卡点击确认。plan 时用 arch 声明文件与关系（先想清改哪些文件、每块改什么、彼此什么关系）；做错了用 reopen 标回未完成，设计不合理用 rework 改内容。done 是 AI 的进度义务：每完成一步立即标（用户也可用 CLI 覆盖）。空目录/无 git 项目先用 init 初始化。plan 的 steps 原样 1:1 进执行队列；**带 tool 的写类步骤一步只能写一个文件，人工/AI 步骤可挂多个文件**；没声明 files 的步骤会在卡上提示"无法自动对账"；run 的预检不作为门禁，终检才是门禁；预算触顶回执带进度，可用 budget 一次性设定；audit/checkpoints 带 export 可把过程证据导出成仓库内普通文件；插件外干完的活可用 sync 对表仓库写回进度；需要人拍板/核实事实用 ask 走 DSH 原生提问卡；不要暂停或停止计划；终检失败或任何决策点必须由插件直接弹原生卡，不准改写成聊天汇报或 A/B/C 选项；选“修好后重跑检查”后必须先查原因修复，再调用 check，不能自动重跑；用户聊天里给的约束用 directive 记录；待决期间工程文件会被停住（只读不受影响；`.pairforge/` 下的输入/暂存文件仍可写——图谱/计划的长清单先写那里再用 *_file 传入）；计划声明的文件只用于影响评估/验收，**插件不再按文件范围硬拦**（0.1.5 边界功能删除；只全方位保护 C:/Windows 系统目录，其余交给 DSH 沙箱）。**计划待批准是准备阶段**：可以先自己核对/完善计划、补图谱、改目标与步骤；**工程文件在开始前也不限制**（0.1.5 定稿；改了要说明、让用户批准前看 diff）。**带 plan_id 的动作必须命中目标计划**：执行类只认当前活动计划，rework/reopen/supersede/plan_edit 可指向排队计划；用户口述排队顺序时用 plans(plan_op=reorder, plan_order=[...]) 自己排好，不要删除重建。改计划目标用 plan_edit（会保留待批准态，随后立即 run 发起 DSH 审批卡，不要停在聊天里等开始）。长内容不要内联：写成项目内文件后用 plan_md / plan_file / graph_md / graph_file 传路径。未传 root 时按「本会话已绑 → 宿主会话目录 → 最近根」回退，找不到再报错要 root。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['init', 'status', 'plan', 'plan_edit', 'run', 'check', 'done', 'reopen', 'rework', 'rollback', 'checkpoints', 'plans', 'audit', 'budget', 'supersede', 'sync', 'ask', 'directive', 'graph', 'explain', 'tools', 'takeover', 'accept'],
          description: '动作（AI 可用）',
        },
        goal: { type: 'string', description: 'plan：要达成的目标（内容长就传 plan_file）；plan_edit：计划的新目标' },
        plan_md: { type: 'string', description: 'plan：整份计划的纯文本（GOAL:/STEP:/CHECK:/ARCH:），项目内相对路径。长计划首选。' },
        plan_file: { type: 'string', description: 'plan：把整份计划写成项目内 JSON（goal/steps/arch/checks/budget），这里只传相对路径。长计划必须走这条，避免超长内联 JSON 被截断。' },
        steps: {
          type: 'array',
          items: { description: '字符串=步骤标题；对象={title, files?: string[], tool?: string, args?: object, id?: string}' },
          description: 'plan：分步拆解，原样 1:1 进执行队列。**不传时计划表的每一行就是步骤**（同样 1:1）；传了则 plan_table 行数必须与步数一致。',
        },
        plan_table: {
          type: 'string',
          description: 'plan：计划表（**必填，缺一不许提交**）。内联文本或项目内文件路径；每行「步骤 | 文件 | 改动内容 | 验收」，四列都不能空，缺哪列就报第几行。也可以写在 plan_md 的 TABLE: 行里。',
        },
        self_check: {
          oneOf: [
            {
              type: 'object',
              properties: {
                boundary: { type: 'string', description: '边界：改哪些文件、哪些绝不动' },
                failure: { type: 'string', description: '失败模式：最可能怎么坏' },
                counter: { type: 'string', description: '反例：怎么证明判据能变红' },
                acceptance: { type: 'string', description: '验收方式：人怎么一眼判断对错' },
              },
              additionalProperties: true,
            },
            { type: 'string', description: '四项自检的合法 JSON 字符串（正文里的 ASCII 双引号要转义，或用「」等全角引号）' },
          ],
          description: 'plan：提交前四项自检（**必填**）。优先直接传对象；若传字符串必须是合法 JSON（正文里的 ASCII 双引号要转义成 \\"，或改用「」等全角引号），否则会明确报“不是合法 JSON”。每项至少 8 个字并写清具体对象；"已自检/无/正常"这类空话会被逐项拒绝。',
        },
        checks: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'plan：验收检查（command + expect / file 断言；命令可带 env / cwd；临时目录受限会标"未判定"，不算失败也不阻断验收）。',
        },
        arch: {
          type: 'object', additionalProperties: true,
          description: 'plan：架构声明 { files:[{path,part,desc,rank,group}], relations:[{from,to,label}] }——计划前先想清改哪些文件、每块改什么、彼此什么关系。',
        },
        file: { type: 'string', description: 'plan：要写的项目内相对路径（可选）' },
        content: { type: 'string', description: 'plan：写入内容' },
        budget_steps: { type: 'number', description: 'plan/budget：步数预算（plan 默认 20；budget 一次性设定）' },
        budget_writes: { type: 'number', description: 'plan/budget：写入预算（plan 默认 60）' },
        budget_retries: { type: 'number', description: 'plan/budget：重试预算（plan 默认 3）' },
        budget: {
          type: 'object', additionalProperties: true,
          description: 'plan/budget：可选预算对象 {steps,writes,retries}，与 budget_steps/budget_writes/budget_retries 同义；显式 budget_* 参数优先。',
        },
        preflight: { type: 'boolean', description: 'run/check：只跑预检（预期为红、不作为门禁、不改状态、不产生决策卡）' },
        export: { type: 'boolean', description: 'audit/checkpoints：把过程证据导出成仓库内普通文件（默认 evidence/pairforge）' },
        export_path: { type: 'string', description: 'audit/checkpoints：导出目录（项目根内相对路径）' },
        from_git: { type: 'boolean', description: 'sync：从 git 未提交变更里挑候选（只给候选 + 决策卡，不自动入账；人确认后才记账）' },
        domain: { type: 'string', enum: ['general', 'web', 'game'], description: '领域' },
        mode: { type: 'string', enum: ['ask', 'plan', 'restricted', 'batch'], description: '主动性模式' },
        risk: { type: 'string', enum: ['low', 'medium', 'high'], description: 'plan：手动指定写入任务风险' },
        replace: { type: 'boolean', description: 'plan：覆盖未收口计划（需同时 discard）' },
        discard: { type: 'boolean', description: 'plan：显式丢弃旧计划并归档（awaiting-acceptance 仍拒绝覆盖）' },
        task: { type: 'string', description: 'done/reopen/rework/supersede：子任务 id' },
        title: { type: 'string', description: 'rework：步骤新标题' },
        desc: { type: 'string', description: 'rework / steps.desc：这一步到底改什么（文件里哪一块；上限 2000 字，超限报错、不静默截断）' },
        plan_row: {
          type: ['object', 'string'], additionalProperties: true,
          properties: {
            step: { type: 'string', description: '计划表「步骤」列（同时改步骤标题）' },
            files: { type: 'array', items: { type: 'string' }, description: '计划表「文件」列（同时改步骤文件）' },
            change: { type: 'string', description: '计划表「改动内容」列（同时改步骤说明）' },
            accept: { type: 'string', description: '计划表「验收」列' },
          },
          description: 'rework：按 task 覆盖计划表该行四列（步骤/文件/改动内容/验收）；字符串 "步骤 | 文件 | 改动内容 | 验收" 也接受。改标题/说明/文件时插件会自动同步该行。',
        },
        add_files: { type: 'array', items: { type: 'string' }, description: 'rework：往这一步追加文件（工作区内免审；工作区外先 ask）' },
        cascade: { type: 'boolean', description: 'reopen：是否连带排在该步之后的同文件步骤一起回退（默认 true；排在前面的已完成步骤保留）' },
        cascade_steps: { type: 'array', items: { type: 'string' }, description: 'reopen：显式指定还要一起退回的步骤 id（可选）。给了它就不再自动按同文件连带，只退回 task + 这些步骤。' },
        directive_text: { type: 'string', description: 'directive：用户约束原文（用户在聊天里说的规则，由 AI 记录进来）' },
        directive_scope: { type: 'array', items: { type: 'string' }, description: 'directive：可选，约束适用的文件/动作范围（如 app/package.json）；只在这些文件上命中，减少一步一卡' },
        directive_op: { type: 'string', description: 'directive：add（默认）/ remove' },
        directive_id: { type: 'string', description: 'directive：remove 时的约束 id' },
        plan_op: { type: 'string', description: 'plans：activate（激活排队计划）/ delete（删除排队计划）/ reorder（按 plan_order 重排排队顺序）' },
        plan_order: { type: 'array', items: { type: 'string' }, description: 'plans(reorder)：排队计划 id 的目标顺序（必须把现有排队 id 全部列出，不漏不重）' },
        plan_id: { type: 'string', description: '目标计划 id：run/check/done/reopen/rework/supersede/ask/budget/sync/plan_edit 必须命中活动计划；rework/reopen/supersede/plan_edit 也可以指向排队计划（改计划内容）。plans 用它指定 activate/delete 的对象。' },
        archive_plan: { description: 'plans：归档清理。传计划 id 字符串，或 true=归档当前在办计划（不要传 false/数字，会被拒绝并提示用法）' },
        explain_op: { type: 'string', description: 'graph：get（默认，读图谱 + 本次计划影响）/ update（整份写回 .pairforge/graph.json）/ refresh-index（只刷新文件 mtime 基线，不改功能文字；mtime 型漂移用它清零）' },
        graph_md: { type: 'string', description: 'graph update：整份图谱写成项目内纯文本（每行 分组|功能|白话|术语|文件，可选第 6 列 id=xxx；不写 id 时同名功能沿用原 id），这里只传路径。功能多时首选；可写 .pairforge/ 下（待批期间也允许）。' },
        graph_file: { type: 'string', description: 'graph update：把整份图谱写成项目内 JSON（{capabilities,dirNotes,fileKinds}），这里只传相对路径。可写 .pairforge/ 下（如 .pairforge/graph-input.json，待批期间也允许）。' },
        graph_file_kinds: { type: 'object', additionalProperties: true, description: 'graph update 可选：按文件路径覆写属性，值只能是 code/doc/config/test/asset/script。' },
        graph_file_notes: { type: 'object', additionalProperties: true, description: 'graph update 可选：按文件路径补一句话作用（覆盖自动从文件头注释抽取的说明），AI 用来清掉“文件未标注”。' },
        graph_dir_notes: { type: 'object', additionalProperties: true, description: 'graph update 可选：按目录写解释（dirNotes）。' },
        explain_capabilities: {
          type: 'array',
          description: 'graph update 用：整份功能清单（不是增量）。长清单请改用 graph_file（项目内 JSON 路径；可写 .pairforge/ 下，待批期间也允许）。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string', description: '用户能懂的功能名，不要代码术语' },
              plain: { type: 'string', description: '白话解释：这功能干什么、用户会看到什么' },
              terms: { type: 'array', items: { type: 'object', properties: { term: { type: 'string' }, means: { type: 'string' } } } },
              files: { type: 'array', items: { type: 'string' }, description: '归属文件，用于地图联动；可以是 src/pf/ 这种目录前缀' },
              parent: { type: 'string', description: '父功能 id（做功能层级；留空是顶层功能）' },
              group: { type: 'string', description: '面板里的分组/分层名' },
            },
          },
        },
        message: { type: 'string', description: 'ask：要人拍板的问题正文' },
        files: { type: 'array', items: { type: 'string' }, description: 'ask/rework：ask 传 files 只作为问题附注（0.1.5 起不再作为范围硬门）；rework 用它替换步骤文件清单' },
        options: { type: 'array', items: { type: 'string' }, description: 'ask：选项（字符串数组；至少一个）。人在 DSH 原生提问卡回答；卡片另有“补充说明”问题，可保留所选并写备注。' },
        multi_select: { type: 'boolean', description: 'ask：是否多选（默认 false）。需要同时选多个选项时开；卡片会显示复选框，仍可在“补充说明”题写备注。' },
        note: { type: 'string', description: 'done/reopen/rework/supersede/archive：说明（supersede 时是作废原因，必填）' },
        max_steps: { type: 'number', description: 'run：本次最多执行多少子任务' },
        stop_before: { type: 'array', items: { type: 'string' }, description: 'run：在这些子任务 id 之前暂停（如 ["S3"]，可逐个确认后再执行）' },
        stop_before_write: { type: 'boolean', description: 'run：在下一个写入任务开始前暂停' },
        checkpoint: { type: 'string', description: 'rollback：检查点（缺省为最新）' },
        force: { type: 'boolean', description: 'init：已有状态时强制重置（会先留一份 .bak）' },
        root: { type: 'string', description: '项目根（缺省按宿主会话目录推断；显式根也会按项目标记上溯）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output,
    /* run 会在人工闸门处等待，给足等待时间（默认等 5 分钟，上限 9 分钟）。 */
    timeoutMs: 600000,
    presentCall(args) {
      const action = args && args.action ? String(args.action) : 'status';
      return { card: 'generic', title: `PairForge · ${action}` };
    },
    async execute(args, exec) {
      const action = String((args && args.action) || 'status');
      const warnings = collectWarnings();
      if (action === 'tools') return result(toolHelp(), { version: getVersionInfo().version });
      /*
       * 用户专属动作：批准 / 退回 / 验收 / 回答决策。
       * AI 与面板走的是同一批函数，但"谁做的"必须可分辨——否则审计里会凭空多出"用户批准"。
       * 这里直接拒绝并指回面板；不降低插件功能（这些动作在面板/CLI 里原样存在）。
       */
      if (HUMAN_ONLY_ACTIONS.has(action) && action !== 'accept') {
        throw new Error(`「${action}」是用户专属动作：请让用户在 DSH 原生审批/提问卡或 CLI 里处理（${action === 'decide' ? 'pf decide' : `pf ${action}`}）。AI 不能替用户批准/退回/回答决策，也不能替用户标记人工步骤完成。`);
      }
      /*
       * 一用就接管：但只读动作（status/audit/plans/checkpoints/tools）不接管、也不解除「释放」——
       * 否则用户点完释放，AI 查一次状态就把接管装回去了（release 等于白点）。
       */
      const readonlyAction = READONLY_ACTIONS.has(action);
      if (!readonlyAction) touchSession(exec);
      /* init 必须先于 root 解析：空目录/无 git 项目还没有 .pairforge、.git 或 package.json 标记。 */
      if (action === 'init') {
        const target = await resolveInitRoot(args.root, exec);
        if (isDshProfilePath(target)) {
          throw new Error(`拒绝在 DSH profile 内初始化：${target}（PairForge 不会往 profile 写计划）`);
        }
        const stateFile = statePath(target, 'state.json');
        if (fs.existsSync(stateFile) && !args.force) {
          throw new Error(`已有 PairForge 状态：${stateFile}\n为防误清空，init 不会覆盖；确认重置请传 force=true`);
        }
        if (fs.existsSync(stateFile)) {
          /* force 重置前留一份，别让上一份计划指针无声消失。 */
          try { fs.copyFileSync(stateFile, `${stateFile}.bak`); } catch { /* 备份失败不阻塞重置 */ }
        }
        fs.mkdirSync(statePath(target), { recursive: true });
        fs.writeFileSync(path.join(target, '.pairforge.json'), JSON.stringify({ tool: 'pairforge', version: 3 }, null, 2));
        const fresh = emptyState();
        fresh.root = target;
        saveState(target, fresh);
        const ignored = ensureGitignore(target);
        noteRoot(target);
        rememberSession(exec, target);
        /* 第一次在这个项目用插件，就先把目录里的功能图建出来：AI 之后要反复拿它当参考，
         * 所以只允许"有据生成"，白话一律留空，等读完代码再写。 */
        const seeded = ensureSkeleton(target);
        const seedLines = seeded.corrupt
          ? ['⚠ 图谱已存在但读不出来：先修 .pairforge/graph.json，别当成"项目没功能"。']
          : (seeded.added.length
            ? [`已按目录生成图谱骨架：新增 ${seeded.added.length} 条（共 ${seeded.total} 条，其中 ${seeded.missingPlain} 条白话待填）：${seeded.added.slice(0, 6).join('、')}${seeded.added.length > 6 ? '…' : ''}`,
              '每条都带 evidence（凭什么说有这条功能）；名字是扫目录来的，可能不准——请 graph get 看依据，再 graph update 校成用户能懂的说法并补白话。']
            : [`图谱已在（${seeded.total} 条），本次未改动。`]);
        return result([
          `✔ PairForge v${getVersionInfo().version} 已初始化：${statePath(target)}`,
          `项目根：${target}`,
          ignored ? '.pairforge/ 已写入 .gitignore（状态目录不会进提交）' : '建议把 .pairforge/ 与 .pairforge.json 加进 .gitignore',
          ...seedLines,
          '下一步：plan',
        ].join('\n'), { version: getVersionInfo().version, root: target, explainCount: seeded.total || 0 });
      }
      const root = await resolveRootWithSession(args.root, exec);
      noteRoot(root);
      /* 把人刚做的动作随这次工具结果带给 AI，并标记已送达（避免轮末重复投递）。 */
      pendingNotice = flushUserActions(root);
      /* 切计划瞬间的旧调用不能写到新的计划上：带 plan_id 的动作必须命中目标计划。
       * 名单覆盖所有会写计划状态的动作；只有改计划内容的动作可指向排队计划。 */
      if (args.plan_id && PLAN_WRITE_ACTIONS.has(action)) {
        const targetState = loadState(root);
        const active = targetState.plan;
        const want = String(args.plan_id).trim().toLowerCase();
        const activeHit = !!active && String(active.id || '').toLowerCase() === want;
        const queuedHit = ((((targetState.plans || {}).queued) || []))
          .some((p) => String((p && p.id) || '').toLowerCase() === want);
        const allowedQueued = QUEUED_TARGET_ACTIONS.has(action) && queuedHit;
        if (!activeHit && !allowedQueued) {
          throw new Error(`planId 不匹配：当前执行的是 ${active ? active.id : '（无计划）'}，收到 ${args.plan_id}。`
            + `带 plan_id 的动作必须落在同一个计划上（改排队计划请用 rework / reopen / supersede / plan_edit）。面板可能刚切换了计划，刷新后重试。`);
        }
      }
      /* 会话→根：显式 root 也绑定（否则只带 root 参数干活时守卫会失效，待审期间拦不住写）。
       * 只读动作同样重绑（重启后 sessionRoots 是空的，面板要靠它找对项目），
       * 但只读不接管会话、也不解除已释放的会话。 */
      const selfId = agentIdOf(exec);
      if (!selfId || !sessionReleased.has(selfId)) rememberSession(exec, root);
      if (!readonlyAction) touchSession(exec);
      const evidenceResult = () => {
        const exported = exportEvidence(root, { out: args.export_path });
        return result(`✔ 证据已导出：${exported.dir}/（审计 ${exported.counts.audit} 条 · 检查点 ${exported.counts.checkpoints} 条 · 计划 ${exported.counts.plans} 个）\n${exported.files.join('\n')}`, { evidence: exported, root });
      };
      switch (action) {
        case 'plan': {
          /* plan_md / plan_file：参数里只传路径，避免超长内联 JSON 被截断。 */
          const mdText = readTextFileArg(root, args.plan_md);
          const fromFile = mdText ? parsePlanMd(mdText) : readJsonFileArg(root, args.plan_file);
          const spec = fromFile || args;
          if (!fromFile) { rejectTooLongArg('steps', args.steps); rejectTooLongArg('arch', args.arch); rejectTooLongArg('goal', args.goal); }
          if (!spec.goal) throw new Error('plan 需要 goal（或 plan_file 指定 JSON 里的 goal）');
          /* 显式声明的步骤；没声明就是 null —— 这时计划表的每一行本身就是步骤（1:1 进队列）。 */
          const declaredSteps = spec.steps === undefined || spec.steps === null
            ? null
            : (Array.isArray(spec.steps) ? spec.steps : [spec.steps]);
          /*
           * 计划表（P1 计划层硬要求）：**缺一不许提交**。
           * 来源优先级：plan_table（内联文本或项目内文件路径）> plan_md 的 TABLE: 行 > plan_file 的 table 数组。
           * 校验由 validatePlanTable 做：四列（步骤/文件/改动内容/验收）任意为空就报错并指出行号；
           * 显式声明 steps 时行数必须与步数一致，否则人和 AI 看的不是同一份计划。
           */
          let tableInput = args.plan_table ?? ((Array.isArray(spec.table) && spec.table.length) ? spec.table : null);
          if (typeof tableInput === 'string' && tableInput.trim()) {
            const asFile = path.resolve(root, tableInput.trim());
            if (fs.existsSync(asFile) && fs.statSync(asFile).isFile()) tableInput = fs.readFileSync(asFile, 'utf8');
            else rejectTooLongArg('plan_table', tableInput);
          }
          const detailTable = validatePlanTable(tableInput, declaredSteps ? declaredSteps.length : null);
          /* 四项自检同样必填、且不能敷衍（缺项/太短/空话逐项报错）。 */
          /* plan_file 里的 self_check 也必须生效，不能只认内联 args（否则文件里写了仍报四项全缺）。 */
          const selfCheck = validateSelfCheck(spec.self_check !== undefined ? spec.self_check : args.self_check);
          const stepsForPlan = declaredSteps || detailTable.map((row) => ({ title: row.step, files: row.files, desc: row.change }));
          const budgetObj = spec.budget && typeof spec.budget === 'object' ? spec.budget : {};
          const budgetValue = (key) => (spec[`budget_${key}`] !== undefined ? spec[`budget_${key}`] : budgetObj[key]);
          let plan = createPlan(root, spec.goal, {
            file: spec.file,
            content: spec.content ?? '',
            domain: spec.domain,
            mode: spec.mode,
            risk: spec.risk,
            steps: stepsForPlan,
            arch: spec.arch,
            budgetSteps: budgetValue('steps'),
            budgetWrites: budgetValue('writes'),
            budgetRetries: budgetValue('retries'),
            checks: spec.checks === undefined ? [] : (Array.isArray(spec.checks) ? spec.checks : [spec.checks]),
            detailTable,
            selfCheck,
            replace: !!spec.replace,
            discard: !!spec.discard,
          });
          /* 计划先撞一下图谱：骨架没校对、白话没写，地图联动就会骗人。 */
          const explainDoc = loadExplain(root);
          const todo = explainTodo(explainDoc);
          const noPlain = (explainDoc.capabilities || []).filter((cap) => !cap.plain).length;
          const nag = explainDoc.corrupt
            ? '⚠ 项目图谱读不出来：先修 .pairforge/graph.json，别让地图联动骗人。'
            : (!explainDoc.capabilities.length
              ? '⚠ 这个项目还没有项目图谱：用 graph update 按目录把功能图建出来，否则地图说不出这次改动影响哪些功能。'
              : (noPlain
                ? `⚠ 图谱 ${explainDoc.capabilities.length} 条里有 ${noPlain} 条还没写白话（${todo.join('、')}${noPlain > todo.length ? '…' : ''}）——多半是扫目录生成的骨架，名字可能不准：graph get 看依据，再 graph update 校措辞并补白话。`
                : ''));
          /* PF-02：plan 本身绝不自动转 Act，也不自动通过。
           * 计划保持待批准；下一步由 AI 立即 run 发起 DSH 原生审批卡（用户点批准才进入 approved）。 */
          const queuedNow = ((loadState(root).plans || {}).queued || []);
          const queuePos = plan.status === 'queued' ? queuedNow.findIndex((item) => item && item.id === plan.id) + 1 : 0;
          const statusLine = plan.status === 'queued'
            ? `计划 ${plan.id} 已排队（第 ${queuePos || queuedNow.length} 位）；当前计划收口后自动交棒为待批准。`
            : `计划 ${plan.id} 已建，仍待批准。**下一步：立即调用 run 发起 DSH 原生审批卡**，不要停在聊天里等用户再发“开始”；用户点批准后才进入 Act。`;
          return result([planCard(plan), nag, statusLine].filter(Boolean).join('\n'), { plan, root, version: getVersionInfo().version, question: questionForState(root) });
        }
        case 'run': {
          const runNotes = [];
          const runNotesLine = () => (runNotes.length ? `用户备注：${runNotes.join('；')}` : '');
          const retryState = loadState(root);
          if (retryState.plan && retryState.plan.needsCheckRetry) {
            return result('用户已选择「修好后重跑检查」：先查清原因并修复，修复后再调用 check；run 不会在未修复时直接重跑终检。', {
              paused: true, phase: retryState.phase, reason: 'check-retry', plan: retryState.plan, root,
            });
          }
          /* 约束预检（主线程）：命中约束的步骤先升卡，不派发 worker（worker 内部状态不可靠）。 */
          const gateDecision = directiveGate(root);
          if (gateDecision) {
            const gateAnswer = await nativeAsk(exec, {
              id: 'pairforge-directive',
              header: '约束确认',
              question: gateDecision.message || '命中用户约束，是否继续？',
              detail: gateDecision.reason || undefined,
              options: (gateDecision.options || []).map((option) => option.label),
            });
            const appliedGate = gateAnswer ? applyNativeDecision(root, gateDecision, gateAnswer) : null;
            if (!appliedGate || !appliedGate.done) {
              const gateWhy = appliedGate && appliedGate.note
                ? `；已收到备注：${appliedGate.note}（未选择选项，尚未生效）`
                : (gateAnswer && gateAnswer.__noAnswer ? `；用户${gateAnswer.reason === 'skipped' ? '跳过' : '取消/关闭'}了卡片` : '');
              return result(`暂停：命中用户约束，待用户决定（决策 ${gateDecision.id}）${gateWhy}。请在 DSH 原生提问卡或 CLI 决定后再 run。`, {
                decision: gateDecision, paused: true, reason: 'directive', root,
              });
            }
            if (appliedGate.note) runNotes.push(`约束决策 ${gateDecision.id}：${userNoteText(appliedGate.note)}`);
          }
          const stopBefore = args.stop_before === undefined
            ? []
            : (Array.isArray(args.stop_before) ? args.stop_before : [args.stop_before]);
          /* 显式 preflight：只回预检读数，不执行、不推进状态（命令在 worker 里跑，不卡宿主）。 */
          if (args.preflight === true) {
            const preflightArgs = { stopBefore, stopBeforeWrite: false, preflight: true };
            const out = await heavyOrSync('run', root, preflightArgs, () => runPlan(root, preflightArgs), warnings);
            const pre = out.preflight || { total: 0, passed: 0, results: [] };
            const lines = [`预检（pre-flight，不作为门禁）：${checkCountLabel(pre.passed, pre.total, pre.inconclusive)}`];
            for (const c of pre.results || []) lines.push(`${c.inconclusive ? '⚠' : c.passed ? '✔' : '✗'} ${c.id} ${c.title} — ${c.observed}`);
            lines.push('只预检：未执行计划、未改计划状态；要执行请再 run（不带 preflight）。');
            if ((pre.results || []).length) lines.push(commandRunnerNote());
            const fresh = loadState(root);
            return result(lines.join('\n'), { preflight: pre, plan: fresh.plan, phase: fresh.phase, root });
          }

          /*
           * 硬闸门：需要人拍板时，run 在这里等（轮询状态），而不是回一句问题就返回。
           * 面板/CLI 回答后状态更新，run 继续；等不到就超时回执（问题仍在，AI 不能绕过）。
           */
          const settings = loadState(root).settings || {};
          const requestedWait = Number(settings['wait.ms']);
          /* 留出工具总超时（600000）的余量：别让宿主先把工具杀掉，留下"还在等"的假象。 */
          const waitMs = Math.min(Math.max(Number.isFinite(requestedWait) ? requestedWait : 300000, 5000), 540000);
          const waitUntil = Date.now() + waitMs;
          /* 只有真实会话（带 agent）才在工具里等待；无 agent 的调用保持"返回暂停"语义。 */
          const canWait = !!(exec && exec.agent);
          let waitedMs = 0;
          const waitText = (ms) => (ms > 0 ? `（等你在 DSH 审批/提问卡处理 ${Math.round(ms / 1000)} 秒）` : '');

          const firstState = loadState(root);
          if (canWait && firstState.plan && firstState.plan.status === 'awaiting-approval') {
            const nativeApproval = await nativePlanApproval(exec, root, firstState.plan);
            if (nativeApproval && nativeApproval.approved) {
              /* 原生审批已通过，继续往下执行。 */
              if (nativeApproval.note) runNotes.push(`计划批准：${userNoteText(nativeApproval.note)}`);
            } else if (nativeApproval && nativeApproval.rejected) {
              return result(`计划已被你在 DSH 审批卡退回，未执行（备注：${userNoteText(nativeApproval.note)}）。请按退回意见修改后重新 plan，再 run；不要停在这里。`, { paused: true, phase: loadState(root).phase, reason: 'rejected', plan: loadState(root).plan, root });
            } else if (nativeApproval && nativeApproval.error) {
              return result(`审批卡已选择，但写回失败：${nativeApproval.error}；计划仍未批准。请检查后重试或让用户用 CLI 处理。`, { paused: true, phase: loadState(root).phase, reason: 'approval-wait', plan: loadState(root).plan, root });
            } else if (nativeApproval && nativeApproval.cancelled) {
              const why = nativeApproval.reason === 'skipped' ? '用户跳过了卡片' : '用户关闭或取消了卡片';
              return result(`计划 ${firstState.plan.id} 仍未批准：${why}。请在 DSH 审批卡或 CLI 处理后重新 run，不要停在这里。`, { paused: true, phase: loadState(root).phase, reason: 'approval-wait', plan: loadState(root).plan, root });
            } else {
              const waitSession = agentIdOf(exec);
              if (waitSession) waitingSessions.add(waitSession);
              const waited = await waitForSettled(root, {
                timeoutMs: Math.max(1000, waitUntil - Date.now()), signal: exec && exec.signal, acceptAcceptance: false,
              });
              if (waitSession) waitingSessions.delete(waitSession);
              waitedMs += waited.waitedMs;
              if (waited.timeout) {
                return result([`计划 ${firstState.plan.id} 仍待批准：请在 DSH 审批卡批准；${Math.round(waited.waitedMs / 1000)} 秒未果。`, questionText(questionForState(root))].filter(Boolean).join('\n'), {
                  paused: true, phase: waited.phase, reason: 'approval-wait', plan: loadState(root).plan, root,
                });
              }
              if (waited.rejected) {
                return result('计划已被退回，未执行。请按退回意见修改后重新 plan，再 run；不要停在这里。', { paused: true, phase: waited.phase, reason: 'rejected', plan: loadState(root).plan, root });
              }
              if (waited.halted) {
                return result('计划已被停止，未执行。', { paused: true, phase: waited.phase, reason: 'halted', plan: loadState(root).plan, root });
              }
            }
          }

          let out;
          for (;;) {
            const before = loadState(root);
            if (before.plan && before.plan.status === 'awaiting-acceptance') {
              const q = questionForState(root);
              const acceptLabel = '验收通过';
              const returnLabel = '退回修改';
              const nativeAnswer = await nativeAsk(exec, {
                id: 'pairforge-acceptance',
                header: '计划验收',
                question: `计划 ${before.plan.id} 已完成，是否验收通过？`,
                detail: '详情见 PairForge 面板的「计划」和「地图」页。',
                options: [acceptLabel, returnLabel],
              });
              if (nativeAnswer && nativeAnswer.__noAnswer) {
                recordRunOutcome(root, 'ok', '');
                const why = nativeAnswer.reason === 'skipped' ? '跳过' : '关闭/取消';
                return result([`用户${why}了验收卡，未给出选择；计划 ${before.plan.id} 仍待验收。`, runNotesLine()].filter(Boolean).join('\n'), {
                  paused: true, phase: before.phase, reason: 'approval-wait', question: q, plan: loadState(root).plan, root,
                });
              }
              const acceptCustom = String(nativeAnswer && nativeAnswer.custom || '').trim();
              const acceptChoice = answerHasLabel(nativeAnswer, acceptLabel) ? 'accept'
                : (answerHasLabel(nativeAnswer, returnLabel) ? 'reject'
                  : (acceptCustom ? (approvalIntentFromText(acceptCustom) ? 'accept' : 'reject') : ''));
              if (acceptChoice === 'accept') {
                const note = acceptCustom || '（无备注）';
                try {
                  const accepted = acceptPlan(root, note, { actor: 'human' });
                  recordNativeUserAction(root, 'accept', { planId: before.plan.id, note: acceptCustom });
                  recordRunOutcome(root, 'ok', '');
                  return result([`✔ 计划 ${accepted.id} 已在 DSH 审批卡验收通过（备注：${userNoteText(acceptCustom)}）。`, runNotesLine()].filter(Boolean).join('\n'), { plan: accepted, root, question: questionForState(root) });
                } catch (error) {
                  return result(`验收卡已通过，但写回失败：${(error && error.message) || error}`, { plan: loadState(root).plan, root, paused: true });
                }
              }
              if (acceptChoice === 'reject') {
                const note = acceptCustom || '（无备注）';
                try {
                  rejectPlan(root, note, { actor: 'human' });
                  recordNativeUserAction(root, 'reject', { planId: before.plan.id, note: acceptCustom });
                  recordRunOutcome(root, 'ok', '');
                  return result([`计划 ${before.plan.id} 已在 DSH 审批卡退回修改（备注：${userNoteText(acceptCustom)}）。`, runNotesLine()].filter(Boolean).join('\n'), { plan: loadState(root).plan, root, question: questionForState(root) });
                } catch (error) {
                  return result(`退回卡已选择，但写回失败：${(error && error.message) || error}`, { plan: loadState(root).plan, root, paused: true });
                }
              }
              recordRunOutcome(root, 'ok', '');
              return result([questionText(q), `计划 ${before.plan.id} 已进入待验收`, runNotesLine()].filter(Boolean).join('\n'), {
                paused: false, phase: before.phase, reason: '', question: q, plan: before.plan, root,
              });
            }
            try {
              const runArgs = {
                maxSteps: args.max_steps,
                stopBefore,
                stopBeforeWrite: !!args.stop_before_write,
                preflight: false,
              };
              out = await heavyOrSync('run', root, runArgs, () => runPlan(root, runArgs), warnings);
            } catch (error) {
              /* 等待后计划可能被停止/退回/验收：这些是正常结局；其它错误（没计划、未批准）照旧抛。 */
              const now = loadState(root);
              const terminal = now.halted
                || (now.plan && ['awaiting-acceptance', 'accepted', 'rejected', 'discarded', 'abandoned', 'paused'].includes(now.plan.status));
              if (!terminal) {
                /* 故障（含 EPERM 写入失败）：记下来，续跑判定读到它就闭嘴，并升"卡住"提示。 */
                recordRunOutcome(root, /EPERM|EACCES|EBUSY|ENOENT|write|写/i.test(String((error && error.message) || '')) ? 'write-failed' : 'run-failed', (error && error.message) || error);
                throw error;
              }
              return result(`✔ ${error && error.message ? error.message : error}`, { paused: true, phase: now.phase, plan: now.plan, root });
            }
            if (!out.paused) break;
            const pending = out.pending || [];
            if (!canWait || !pending.length || Date.now() >= waitUntil) break;
            const nativeDecision = pending.find((item) => item && !item.choice);
            if (nativeDecision && Array.isArray(nativeDecision.options) && nativeDecision.options.length) {
              const answer = await nativeAsk(exec, {
                id: 'pairforge-run-decision',
                header: '需要你决定',
                question: nativeDecision.message || '请选择下一步',
                detail: nativeDecision.reason || undefined,
                options: nativeDecision.options.map((option) => option.label),
                multiSelect: nativeDecision.multiSelect === true,
              });
              const appliedRun = answer ? applyNativeDecision(root, nativeDecision, answer) : null;
              const pickedKeys = appliedRun ? appliedRun.picked.map((option) => option.key) : [];
              if (appliedRun && appliedRun.done) {
                if (nativeDecision.kind === 'checks' && pickedKeys.includes('retry')) {
                  const now = loadState(root);
                  return result([`用户选择「修好后重跑检查」（备注：${userNoteText(appliedRun.note)}）：先查清原因并修复，修复后再调用 check；不要未修复就直接重跑，也不要只汇报后停手。`, runNotesLine()].filter(Boolean).join('\n'), {
                    paused: true, phase: now.phase, reason: 'check-retry', plan: now.plan, root,
                  });
                }
                if (appliedRun.note) runNotes.push(`决策 ${nativeDecision.id}：${userNoteText(appliedRun.note)}`);
                continue;
              }
              if (answer) {
                const now = loadState(root);
                const why = appliedRun && appliedRun.note
                  ? `只填写了备注：${appliedRun.note}（未选择选项）`
                  : (answer.__noAnswer
                    ? `用户${answer.reason === 'skipped' ? '跳过' : '关闭/取消'}了卡片`
                    : '没有选择选项');
                return result([`决策 ${nativeDecision.id} 仍未选择（${why}）；请重新用 ask 或 DSH 卡片让用户明确选择。`, questionText(questionForState(root)), runNotesLine()].filter(Boolean).join('\n'), {
                  paused: true, phase: now.phase, reason: 'decision', plan: now.plan, root,
                });
              }
            }
            const waitSession = agentIdOf(exec);
            if (waitSession) waitingSessions.add(waitSession);
            const waited = await waitForSettled(root, {
              timeoutMs: Math.max(1000, waitUntil - Date.now()), signal: exec && exec.signal, acceptAcceptance: false,
            });
            if (waitSession) waitingSessions.delete(waitSession);
            waitedMs += waited.waitedMs;
            if (waited.timeout || waited.halted || waited.rejected) break;
          }

          const checks = out.checkResults || [];
          /* 记录这次 run 的结局：暂停原因（manual-work / gate 这类不算故障）供续跑判定与面板读。 */
          recordRunOutcome(root, out.paused ? (out.reason || 'paused') : 'ok', out.reason || '');
          const passedCount = checks.filter((c) => c.passed).length;
          const inconclusiveCount = checks.filter((c) => c.inconclusive).length;
          const preflightText = out.preflightRan && out.preflight && out.preflight.total
            ? `预检（pre-flight，开工前读数，不作为门禁）：${checkCountLabel(out.preflight.passed, out.preflight.total, out.preflight.inconclusive)}`
            : '';
          const checkText = checks.length
            ? `终检 ${checkCountLabel(passedCount, checks.length, inconclusiveCount)}${checks.filter((c) => !c.passed && !c.inconclusive).map((c) => `\n✗ ${c.id} ${c.title} — ${c.observed}`).join('')}${checks.filter((c) => c.inconclusive).map((c) => `\n⚠ ${c.id} ${c.title} — ${c.observed}`).join('')}`
            : (out.checksTotal > 0 ? `终检：未运行（共 ${out.checksTotal} 条，等子任务完成后才跑）` : '机器判据 0 条');
          const reasonText = out.reason ? ` — 原因：${reasonLabel(out.reason)}（${out.reason}）` : '';
          const head = out.paused ? `⏸ 暂停：${out.phase}${reasonText}` : '✔ 子任务完成';
          const supersededText = (out.superseded || []).length
            ? `⊘ 已作废（未执行）：${out.superseded.map((s) => `${s.id}${s.reason ? `（${s.reason}）` : ''}`).join('、')}`
            : '';
          const timingText = checkTimingLine(checks);
          const runnerNote = (checks.length || (out.checksTotal || 0) > 0) ? commandRunnerNote() : '';
          const runNotesText = runNotesLine();
          const waitNote = out.paused && waitedMs > 0 ? waitText(waitedMs) : '';
          /* 执行纪律：计划没走完就自己停是不允许的——回执里把"还剩几步"顶在最前面。 */
          let mustContinue = '';
          let nextCard = '';
          try {
            const st = loadState(root);
            const tasksLeft = ((st.plan && st.plan.tasks) || []).filter((t) => !t.done && !t.skipped && !t.superseded);
            if (!out.paused && tasksLeft.length) {
              mustContinue = `⚠ 还有 ${tasksLeft.length} 步未完成（${tasksLeft.slice(0, 4).map((t) => t.id).join('、')}${tasksLeft.length > 4 ? '…' : ''}）：必须继续执行，不要向用户汇报后停手。`;
            }
            if (st.plan && st.plan.status === 'awaiting-acceptance') {
              nextCard = '**下一步：立即调用 accept 发起 DSH 原生验收审批卡**，不要只在聊天里汇报完成，也不要等用户再发消息。';
            }
          } catch { /* 读不到状态就不加这句，别影响主回执 */ }
          return result([questionText(out.question), mustContinue, nextCard, waitNote, head, preflightText, supersededText, checkText, timingText, runnerNote, runNotesText, warningText(warnings), ...(out.progress || [])].filter(Boolean).join('\n'), {
            paused: !!out.paused, phase: out.phase, reason: out.reason || '',
            question: out.question,
            pending: out.pending, results: out.results, checks, decisions: out.decisions,
            preflight: out.preflight, progress: out.progress, passedCount, inconclusiveCount,
            superseded: out.superseded, plan: loadState(root).plan, root,
          });
        }
        case 'check': {
          const checkArgs = { preflight: args.preflight === true };
          let out = await heavyOrSync('check', root, checkArgs, () => checkPlan(root, checkArgs), warnings);
          /* 终检失败必须由这里直接弹 DSH 原生决策卡；AI 不能把失败和选项改写成聊天汇报。
           * 选“修好后重跑检查”只代表用户允许修复后复查：先让 AI 找原因并修复，不自动重跑。 */
          if (!out.preflight && !out.passed && exec && exec.agent) {
            for (;;) {
              const stateNow = loadState(root);
              const pendingCheck = (stateNow.decisions || []).find((d) => d && !d.choice && d.kind === 'checks');
              if (!pendingCheck) break;
              const options = Array.isArray(pendingCheck.options) ? pendingCheck.options : [];
              const answer = await nativeAsk(exec, {
                id: 'pairforge-check-decision',
                header: '终检未通过',
                question: '终检未通过，请选择下一步。',
                detail: pendingCheck.message,
                options: options.map((option) => option.label),
              });
              if (!answer) break;
              const appliedCheck = applyNativeDecision(root, pendingCheck, answer);
              const picked = appliedCheck.picked[0];
              if (!picked) {
                const st = loadState(root);
                const why = answer.__noAnswer
                  ? `用户${answer.reason === 'skipped' ? '跳过' : '关闭/取消'}了卡片`
                  : (appliedCheck.note ? `只填写了备注：${appliedCheck.note}（未选择选项）` : '没有选择选项');
                return result([`决策 ${pendingCheck.id} 仍未选择（${why}）；请重新用 ask 或 DSH 卡片让用户明确选择。`, questionText(questionForState(root))].filter(Boolean).join('\n'), {
                  passed: false, phase: st.phase, reason: 'decision', plan: st.plan, checks: out.results, root,
                });
              }
              const checkNote = userNoteText(appliedCheck.note);
              if (picked.key === 'retry') {
                const st = loadState(root);
                return result(`用户选择「修好后重跑检查」（备注：${checkNote}）：先查清原因并修复，修复后再调用 check；不要未修复就直接重跑，也不要只汇报后停手。`, {
                  passed: false, phase: st.phase, reason: 'check-retry', plan: st.plan, checks: out.results, root,
                });
              }
              if (picked.key === 'accept-as-is') {
                const st = loadState(root);
                return result(`✔ 已接受现状并进入待验收（备注：${checkNote}）：**下一步立即调用 accept 发起 DSH 原生验收审批卡**。`, {
                  passed: true, overridden: true, checks: out.results, plan: st.plan, phase: st.phase, root,
                });
              }
              const st = loadState(root);
              return result(`计划已停止（备注：${checkNote}）。`, { passed: false, plan: st.plan, phase: st.phase, stopped: st.stopped, root });
            }
          }
          const passedCount = out.results.filter((c) => c.passed).length;
          const inconclusiveCount = out.results.filter((c) => c.inconclusive).length;
          if (out.preflight) {
            const lines = [`预检（pre-flight，不作为门禁）：${checkCountLabel(passedCount, out.results.length, inconclusiveCount)}`];
            for (const c of out.results) lines.push(`${c.inconclusive ? '⚠' : c.passed ? '✔' : '✗'} ${c.id} ${c.title} — ${c.observed}`);
            lines.push('预检不改计划状态、不产生决策卡；要做门禁请用 check（不带 preflight）。');
            if (out.results.length) lines.push(commandRunnerNote());
            if (warnings.length) lines.push(warningText(warnings));
            return result(lines.join('\n'), {
              checks: out.results, plan: out.plan, phase: loadState(root).phase,
              preflight: out.plan.preflight, passedCount, inconclusiveCount, root,
            });
          }
          if (!out.total) {
            /* 零判据也要把人工验收问题带回来，且不能冒充"passed=true"。 */
            return result('（本计划没有验收检查：accept 只代表人工判断；重新规划时可加 checks）', {
              checks: [], plan: out.plan, phase: loadState(root).phase, question: out.question, root,
            });
          }
          const lines = out.results.map((c) => `${c.inconclusive ? '⚠' : c.passed ? '✔' : '✗'} ${c.id} ${c.title} — ${c.observed}${Number.isFinite(c.durationMs) ? `（${formatDuration(c.durationMs)}）` : ''}`);
          const timing = checkTimingLine(out.results);
          if (timing) lines.push(timing);
          lines.push(commandRunnerNote());
          lines.push(out.passed
            ? (out.ready ? `✔ 验收检查通过${inconclusiveCount ? `（${inconclusiveCount} 条环境受限未判定，交由 CI）` : ''}` : '✔ 验收检查通过，但子任务未全部完成或计划未批准')
            : `⚠ 终检未通过：${checkCountLabel(passedCount, out.results.length, inconclusiveCount)}；未进入验收`);
          if (warnings.length) lines.push(warningText(warnings));
          return result([questionText(out.question), lines.join('\n')].filter(Boolean).join('\n'), {
            passed: !!out.passed, passedCount, inconclusiveCount, checks: out.results, plan: out.plan,
            phase: loadState(root).phase, question: out.question, root,
          });
        }
        case 'takeover': {
          /* N13：释放后明确重新接管。只做绑定，不改计划/预算/文件；status/plans 仍保持只读。 */
          touchSession(exec);
          rememberSession(exec, root);
          const st = loadState(root);
          const plan = st.plan;
          return result([
            `✔ 已重新接管本会话（面板项目：${root}；接管：是）`,
            plan ? `当前计划：${plan.id} · ${plan.status}` : '当前没有计划；可以直接 plan。',
          ].join('\n'), { root, takeover: true });
        }
        case 'accept': {
          /* PF-06：AI 可在用户说“验收通过”后发起 accept，但必须由用户在 DSH 原生审批卡再确认；
           * 没有原生服务时仍拒绝（AI 不能静默代验收）。 */
          const before = loadState(root);
          if (!before.plan) throw new Error('没有可验收的计划');
          if (before.plan.status !== 'awaiting-acceptance') {
            throw new Error(`计划 ${before.plan.id} 当前状态是 ${before.plan.status}，只有待验收计划可以由这条路径验收`);
          }
          const acceptLabel = '验收通过';
          const returnLabel = '退回修改';
          const answer = await nativeAsk(exec, {
            id: 'pairforge-accept',
            header: '计划验收',
            question: `计划 ${before.plan.id} 已完成，是否验收通过？`,
            detail: '详情见 PairForge 面板的「计划」和「地图」页。',
            options: [acceptLabel, returnLabel],
          });
          if (!answer || answer.__noAnswer) {
            throw new Error('「accept」是用户专属动作：验收需要用户在 DSH 原生审批卡确认（或由用户自己用 pf accept）。AI 不能静默代验收；本次卡片没有给出明确选择。');
          }
          const note = String(answer.custom || '').trim();
          const choice = answerHasLabel(answer, acceptLabel) ? 'accept'
            : (answerHasLabel(answer, returnLabel) ? 'reject'
              : (note ? (approvalIntentFromText(note) ? 'accept' : 'reject') : ''));
          if (choice === 'accept') {
            const accepted = acceptPlan(root, note || '（无备注）', { actor: 'human', planId: before.plan.id });
            recordNativeUserAction(root, 'accept', { planId: before.plan.id, note });
            return result(`✔ 计划 ${accepted.id} 已在 DSH 审批卡验收通过（备注：${userNoteText(note)}）。`, { plan: accepted, root, question: questionForState(root) });
          }
          if (choice === 'reject') {
            rejectPlan(root, note || '（无备注）', { actor: 'human', planId: before.plan.id });
            recordNativeUserAction(root, 'reject', { planId: before.plan.id, note });
            return result(`计划 ${before.plan.id} 已在 DSH 审批卡退回修改（备注：${userNoteText(note)}）。`, { plan: loadState(root).plan, root, question: questionForState(root) });
          }
          throw new Error('验收卡未给出明确选择：请用户选择“验收通过”或“退回修改”。');
        }
        case 'status': {
          /* 先按仓库证据收口"做完了但没标"的人工步骤：进度必须一步步活，不能最后块块标。 */
          try { reconcileEvidence(root); } catch { /* 对账失败不影响看状态 */ }
          const card = statusCard(root);
          const id = agentIdOf(exec);
          const bound = id ? (sessionRoots.get(id) || '') : '';
          const panelLine = `面板：路由${panelRoutesReady ? '已注册' : '未注册'} · 面板项目：${id ? (sessionRoots.get(id) || '（未绑定）') : '未知'} · 本会话：${id ? `${id}（${bound ? '已绑项目' : '未绑项目'}）` : '未知（没有 agent id）'} · 接管：${id && sessionTouched.has(id) ? '是' : '否'}`;
          return result([questionText(card.question), card.text, panelLine].filter(Boolean).join('\n'), {
            state: card.state, version: getVersionInfo().version, root, question: card.question,
          });
        }
        case 'ask': {
          /* 0.1.5：边界功能删除——ask 的 files 只作为问题附注，不再生成"范围扩展"决策/不再拦范围。 */
          const fileNote = Array.isArray(args.files) && args.files.length
            ? `\n（附：${args.files.join('、')}——仅记录，不再作为范围硬门）`
            : '';
          const decision = raiseDecision(root, {
            message: `${args.message || ''}${fileNote}`, options: args.options, taskId: args.task || '',
            multiSelect: args.multi_select === true,
          });
          /* 新升起的这条就是当前的问题：直接按它生成问题块，不依赖"最新待决"的歧义。 */
          const q = {
            kind: 'decision', decisionId: decision.id, question: decision.message,
            options: (decision.options || []).map((o, i) => ({
              key: o.key, label: o.label, letter: String.fromCharCode(65 + i),
              command: `DSH 提问卡选择（CLI 备选：pf decide ${decision.id} ${String.fromCharCode(65 + i)}）`,
            })),
          };
          /* 有 DSH 原生提问：直接在对话里问，回答写回同一条 decision，不再让用户去面板。 */
          const nativeOptions = (decision.options || []).map((o) => o.label);
          if (nativeOptions.length) {
            const answer = await nativeAsk(exec, {
              id: 'pairforge-decision',
              header: '需要你决定',
              question: decision.message,
              detail: fileNote.trim() || undefined,
              options: nativeOptions,
              multiSelect: decision.multiSelect === true,
            });
            if (answer) {
              const applied = applyNativeDecision(root, decision, answer);
              if (applied.done) {
                const pickedText = applied.picked.length
                  ? applied.picked.map((option) => option.label).join('、')
                  : `自定义回答：${applied.note}`;
                const noteText = applied.picked.length ? `（备注：${userNoteText(applied.note)}）` : '（已作为回答）';
                return result(`✔ 决策 ${decision.id} 已在 DSH 原生提问中回答：${pickedText}${noteText}`, { decision: applied.done, question: questionForState(root), root });
              }
              if (answer.__noAnswer) {
                const why = answer.reason === 'skipped' ? '跳过' : '关闭/取消';
                return result([`用户${why}了提问卡，未作答；决策 ${decision.id} 仍待处理，请重新用 ask 或在 DSH 卡片回答。`, questionText(q)].filter(Boolean).join('\n'), {
                  decision, question: q, root,
                });
              }
            }
          }
          return result([questionText(q), `（待决条目已升起：在 DSH 原生提问卡回答；CLI 备选 pf decide ${decision.id} A/B/C。）`].filter(Boolean).join('\n'), {
            decision, question: q, root,
          });
        }
        case 'done': {
          /* 进度实时落地的硬约束：AI 每完成一步必须立刻 done；用户也可在面板覆盖。 */
          const task = markTaskDone(root, args.task || args.taskId, args.note || '', { actor: 'agent' });
          const q = questionForState(root);
          const st = loadState(root);
          const tasks = (st.plan && st.plan.tasks) || [];
          const doneCount = tasks.filter((t) => t.done || t.skipped).length;
          return result([`✔ 计划 ${planEcho(root, args, st)} · ${task.id} 已完成（进度 ${doneCount}/${tasks.length}）`, questionText(q)].filter(Boolean).join('\n'), {
            task, question: q, root, plan: st.plan,
          });
        }
        case 'reopen': {
          const task = reopenTask(root, args.task || args.taskId, args.note || '', {
            actor: 'agent', cascade: args.cascade !== false, planId: args.plan_id || '',
            cascadeSteps: Array.isArray(args.cascade_steps)
              ? args.cascade_steps
              : (typeof args.cascade_steps === 'string' && args.cascade_steps.trim() ? [args.cascade_steps] : null),
          });
          const last = task.lastReopen || { cascaded: [], checks: [] };
          const lines = [`✔ 计划 ${planEcho(root, args)} · ${task.id} 已标回未完成（灰）：${task.reopenReason || '（未写原因）'}`];
          if (last.cascaded.length) lines.push(`连带退回：${last.cascaded.join('、')}`);
          if (last.checks.length) lines.push(`已清掉检查结果，需要重跑：${last.checks.join('、')}`);
          if (!last.cascaded.length) lines.push('未自动连带其他步骤；需要一起退回时用 cascade_steps 显式指定步骤 id。');
          lines.push('改完后用 done 收口（工具步骤由 run 自动标）；全部绿了再 check/验收。');
          return result(lines.join('\n'), { task, plan: loadState(root).plan, root });
        }
        case 'rework': {
          const task = reworkTask(root, args.task || args.taskId, {
            title: args.title, desc: args.desc, files: args.files,
            addFiles: args.add_files, note: args.note || '', parts: args.parts, plan_row: args.plan_row,
          }, { actor: 'agent', planId: args.plan_id || '' });
          const lines = [`✔ 计划 ${planEcho(root, args)} · ${task.id} 已改进度内容：${task.title}`];
          if (task.desc) lines.push(`改什么：${task.desc}`);
          if (task.reviseCount) lines.push(`已改 ${task.reviseCount} 次（原因：${task.reviseReason || '未写'}）`);
          if ((task.intendedFiles || []).length) lines.push(`文件：${task.intendedFiles.join('、')}`);
          lines.push('工作区内直接生效；工作区外文件必须先 ask 审批。');
          return result(lines.filter(Boolean).join('\n'), { task, plan: loadState(root).plan, root });
        }
        case 'supersede': {
          const task = supersedeTask(root, args.task || args.taskId, args.note || '', { actor: 'ai', planId: args.plan_id || '' });
          const q = questionForState(root);
          return result([
            `✔ 计划 ${planEcho(root, args)} · ${task.id} 已作废：${task.supersedeReason}`,
            'run 不会执行这一步；status 与计划卡会一直标明。',
            questionText(q),
          ].filter(Boolean).join('\n'), { superseded: [{ id: task.id, reason: task.supersedeReason }], question: q, root, plan: loadState(root).plan });
        }
        case 'plan_edit': {
          /* 只改计划目标（报告 P2-8）：步骤文字仍走 rework（可带 plan_id 改排队计划）。 */
          const out = editPlan(root, args.plan_id || '', { goal: args.goal, note: args.note || '' }, { actor: 'agent' });
          const q = questionForState(root);
          return result([
            `✔ 计划 ${out.plan.id} 目标已更新：${out.plan.goal}`,
            out.plan.needsReconfirm ? '这份计划还在待批准：立即 run 发起 DSH 原生审批卡，不要停在聊天里等用户再发“开始”。' : '',
            questionText(q),
          ].filter(Boolean).join('\n'), { plan: out.plan, changed: out.changed, question: q, root });
        }
        case 'budget': {
          const budgetObj = args.budget && typeof args.budget === 'object' ? args.budget : {};
          const budgetValue = (key) => (args[`budget_${key}`] !== undefined ? args[`budget_${key}`] : budgetObj[key]);
          const out = raiseBudget(root, {
            steps: budgetValue('steps'), writes: budgetValue('writes'), retries: budgetValue('retries'), note: args.note || '',
          });
          const nextStep = out.plan.status === 'awaiting-acceptance'
            ? '下一步：立即调用 accept 发起 DSH 原生验收审批卡（用户点验收才生效；CLI 备选 pf accept --note "…"）'
            : '下一步：run 继续（待决问题在 DSH 原生审批/提问卡回答）';
          const lines = [
            `✔ 预算已更新：${out.plan.id} — 步 ${out.budget.steps} / 写 ${out.budget.writes} / 重试 ${out.budget.retries}`,
            `已用：步 ${out.used.steps} · 写 ${out.used.writes} · 重试 ${out.used.retries}`,
            ...out.progress,
            nextStep,
          ];
          return result(lines.join('\n'), { plan: out.plan, budget: out.budget, progress: out.progress, root });
        }
        case 'sync': {
          const syncArgs = { fromGit: args.from_git === true };
          const out = await heavyOrSync('sync', root, syncArgs, () => syncPlan(root, syncArgs), warnings);
          const lines = [`✔ 已对表仓库：${out.plan.id}`];
          lines.push(out.synced.length
            ? `由仓库证据标记完成：${out.synced.join('、')}`
            : '没有新的仓库证据（没有"声明产物已全部在盘上"的未完成步骤）');
          if (out.candidates && out.candidates.length) {
            lines.push(`git 候选 ${out.candidates.length} 步（${out.candidates.map((c) => `${c.taskId}：${c.files.length} 个文件`).join('、')}）：需要人确认才入账（见面板决策卡）`);
          } else if (args.from_git === true) {
            lines.push('git 未提交变更里没有能匹配到步骤的文件：可用 pf done Sx 手工收口，或给步骤加 files');
          }
          for (const dv of out.reality.divergences) lines.push(`⚠ 分叉：${dv.note}`);
          if (out.completion && out.completion.acceptance) lines.push('全部步骤已收口且终检通过：请用户验收');
          if (out.completion && out.completion.checkFailed) lines.push('⚠ 同步后终检未通过：check 看明细');
          if (warnings.length) lines.push(warningText(warnings));
          const q = questionForState(root);
          return result([...lines, questionText(q)].filter(Boolean).join('\n'), {
            sync: {
              synced: out.synced, divergences: out.reality.divergences, completion: out.completion,
              candidates: out.candidates, pendingSync: out.pendingSync,
            },
            superseded: ((out.plan.tasks || []).filter((t) => t.superseded).map((t) => ({ id: t.id, reason: t.supersedeReason || '' }))),
            question: q, root,
          });
        }
        case 'graph':
        /* explain 是旧会话的叫法：留成别名，避免一个功能两个名字。 */
        case 'explain': {
          const current = loadExplain(root);
          const graphOp = String(args.explain_op || 'get');
          if (graphOp === 'refresh-index') {
            /* N8：只刷新 mtime 基线，不动功能文字/白话语义；不改变 contentUpdatedAt，
             * 所以"验收后欠补写"仍然有效，只有执行期的文件漂移提示会被清零。
             * 新增/删除文件涉及归属，不能靠刷索引糊过去。 */
            if (!current.capabilities.length) throw new Error('还没有项目图谱：先用 graph update 写功能清单，再 refresh-index');
            const before = diffFileIndex(current.fileIndex || {}, buildFileIndex(root));
            if (before.added.length || before.removed.length) {
              throw new Error(`有 ${before.added.length} 个新增、${before.removed.length} 个删除文件：refresh-index 只刷 mtime，不能替它们补归属；请用 graph update 补写功能/文件归属`);
            }
            const saved = saveExplain(root, { ...current, fileIndex: buildFileIndex(root) }, { contentTouched: false });
            audit(root, { action: 'explain.refreshIndex', capabilities: saved.capabilities.length });
            return result(`✔ 图谱索引已刷新（${saved.capabilities.length} 条功能的文件基线；功能文字未改）\n图谱写回仍需 graph update；若这次只是 mtime 变了，现在漂移已清零。`, { explainCount: saved.capabilities.length, root });
          }
          if (graphOp === 'update') {
            const mdGraphText = readTextFileArg(root, args.graph_md);
            const graphFromFile = mdGraphText ? parseGraphMd(mdGraphText, current.capabilities || []) : readJsonFileArg(root, args.graph_file);
            if (!graphFromFile) rejectTooLongArg('explain_capabilities', args.explain_capabilities);
            const caps = Array.isArray((graphFromFile || {}).capabilities)
              ? graphFromFile.capabilities
              : (Array.isArray(args.explain_capabilities) ? args.explain_capabilities : (current.capabilities || []));
            const saved = saveExplain(root, {
              capabilities: caps,
              fileKinds: { ...(current.fileKinds || {}), ...((graphFromFile || {}).fileKinds || {}), ...(args.graph_file_kinds || {}) },
              fileNotes: { ...(current.fileNotes || {}), ...((graphFromFile || {}).fileNotes || {}), ...(args.graph_file_notes || {}) },
              dirNotes: { ...(current.dirNotes || {}), ...((graphFromFile || {}).dirNotes || {}), ...(args.graph_dir_notes || {}) },
              /* 每次写图谱都重建文件基线：否则"文件变动"永远算成全部新增，督促与硬门等于空转。 */
              fileIndex: buildFileIndex(root),
              log: current.log || [],
            });
            audit(root, { action: 'explain.save', capabilities: saved.capabilities.length, actor: 'agent' });
            /* 只催**叶子且没写文件**的功能：有子节点的父功能天生可以是纯分组（报告 P2-6），
             * 拿文件数催它只会逼人放弃层级、把分组拆平成假功能。 */
            const parentIds = new Set(saved.capabilities.filter((cap) => cap.parent).map((cap) => cap.parent));
            const missing = saved.capabilities
              .filter((cap) => !cap.files.length && !parentIds.has(cap.id))
              .map((cap) => cap.name);
            return result([
              `✔ 项目图谱已写入 ${saved.capabilities.length} 条功能（.pairforge/graph.json，面板进度页可见）`,
              missing.length ? `⚠ 这些功能没写涉及文件，地图联动会认不出来：${missing.join('、')}` : '',
            ].filter(Boolean).join('\n'), { explainCount: saved.capabilities.length, root });
          }
          const stateNow = loadState(root);
          const impact = stateNow.plan ? explainImpact(current, planTouchedFiles(stateNow.plan, stateNow)) : null;
          const lines = [current.capabilities.length ? `项目图谱 ${current.capabilities.length} 条功能（更新于 ${current.updatedAt || '未知'}）` : explainPrompt(root)];
          /* 图谱：功能→文件夹→文件 + 真实依赖（静态解析 import），AI 拿它起步比读白话快。 */
          const graphView = buildExplainGraphCached(root, current);
          lines.push(`图谱：功能 ${graphView.stats.capabilities} · 文件夹 ${graphView.stats.folders} · 文件 ${graphView.stats.files} · 依赖 ${graphView.stats.imports}${graphView.stats.unresolvedImports ? `（${graphView.stats.unresolvedImports} 处相对 import 解析不到，未画）` : ''}`);
          const tree = graphView.tree || { roots: [] };
          const walkTree = (node, indent) => {
            const pad = '  '.repeat(indent);
            lines.push(`${pad}${indent ? '└ ' : ''}${node.name}${node.subtreeFiles ? `（${node.subtreeFiles} 个文件）` : ''}`);
            for (const f of node.files) lines.push(`${pad}  - ${f.name}${f.kindLabel ? `【${f.kindLabel}】` : ''}${f.summary ? ` ${f.summary}` : ''}`);
            node.children.forEach((child) => walkTree(child, indent + 1));
          };
          (tree.roots || []).forEach((node) => walkTree(node, 0));
          const importLines = graphView.edges.filter((edge) => edge.kind === 'import').slice(0, 40)
            .map((edge) => `${edge.from.replace(/^file:/, '')} ← ${edge.to.replace(/^file:/, '')}`);
          if (importLines.length) {
            lines.push(`真实依赖（${graphView.edges.filter((edge) => edge.kind === 'import').length} 条，列 40）：`);
            for (const line of importLines) lines.push(`  ${line}`);
          }
          const due = explainStale(current);
          if (due) lines.push(`⚠ 上次验收（${due.plan}）之后图谱没再更新——欠一次补写：${explainPrompt(root)}`);
          if (current.corrupt) lines.push(`⚠ 图谱读不出来：${current.corruptReason}（不要当成"没有功能"）`);
          if (impact && impact.changedFiles.length) {
            lines.push(`本次计划影响的功能：${impact.touched.map((c) => c.name).join('、') || '（无——图谱还没覆盖这些文件，请补写）'}`);
            lines.push(`邻近没波及：${impact.neighbours.map((c) => c.name).join('、') || '（无）'}；其余 ${impact.unrelatedCount} 项未波及`);
          }
          return result(lines.join('\n'), { explainCount: current.capabilities.length, root });
        }
        case 'directive': {
          if (String(args.directive_op || 'add') === 'remove') {
            const removed = removeDirective(root, args.directive_id);
            return result(`✔ 已删除约束：${args.directive_id}`, { directive: removed, root });
          }
          const directive = addDirective(root, args.directive_text || args.message || '', { scope: args.directive_scope });
          return result(`✔ 已记录约束：${directive.text}${directive.scope ? `\n范围：${directive.scope.join('、')}` : ''}`, { directive, root });
        }
        case 'rollback': {
          const state = loadState(root);
          const r = rollback(root, args.checkpoint, { planId: state.plan ? state.plan.id : null, trigger: 'tool' });
          return result(`✔ 回滚 ${r.checkpoint}：恢复 ${r.restored} 个文件，删除 ${r.removed} 个新建文件`, { rollback: r, root });
        }
        case 'checkpoints': {
          if (args.export) return evidenceResult();
          const list = listCheckpoints(root);
          return result(list.length ? list.join('\n') : '（没有检查点）', { checkpoints: list, root });
        }
        case 'plans': {
          if (args.plan_op === 'activate') { activatePlan(root, args.plan_id || ''); return result(plansCard(root), { plans: listPlanRecords(root), root }); }
          if (args.plan_op === 'delete') { deletePlan(root, args.plan_id || ''); return result(plansCard(root), { plans: listPlanRecords(root), root }); }
          if (args.plan_op === 'reorder') {
            /* 用户口述顺序、AI 自己排（报告 P1-5 的"重排"诉求）：按给的全量 id 顺序重排排队计划。 */
            const order = Array.isArray(args.plan_order) ? args.plan_order : [];
            if (!order.length) throw new Error('plans 重排需要 plan_order：把排队计划 id 按目标顺序全部列出（pf plans 看清单）');
            const next = reorderQueued(root, order);
            return result([`✔ 排队顺序已更新：${next.map((p) => p.id).join(' → ')}`, '之后按这个顺序交棒；当前执行计划不受影响。'].join('\n'), { plans: listPlanRecords(root), order: next.map((p) => p.id), root });
          }
          if (args.archive_plan !== undefined && args.archive_plan !== false) {
            /*
             * archive_plan 只收 id 字符串，或 true（归档当前在办计划）。
             * 传输层可能把布尔 true 送成字符串 "True"/"true"，这里一并认（计划 id 恒为 PLAN-xxx，
             * 不可能与 "true" 冲突）；"false" 字符串按 CLI 口径拒绝并给用法，不静默当 id。
             */
            const rawArchive = args.archive_plan;
            const wantActive = rawArchive === true
              || (typeof rawArchive === 'string' && /^(true|1|yes)$/i.test(rawArchive.trim()));
            let target;
            if (wantActive) {
              const st = loadState(root);
              if (!st.plan) throw new Error('archive_plan=true 需要一个在办计划：当前没有计划，先 plan（goal 参数）开一个');
              target = st.plan.id;
            } else if (typeof rawArchive === 'string' && /^(false|0|no)$/i.test(rawArchive.trim())) {
              throw new Error('archive_plan 不接受 false：不想归档就不要带这个参数；用法：archive_plan="PLAN-xxx"（归档指定计划）或 archive_plan=true（归档当前在办）');
            } else if (typeof rawArchive === 'string' && rawArchive.trim()) {
              target = rawArchive.trim();
            } else {
              throw new Error(`archive_plan 只接受计划 id 字符串或 true（归档当前在办计划）；收到 ${JSON.stringify(rawArchive)}。正确用法：archive_plan="PLAN-xxx" 或 archive_plan=true`);
            }
            const archived = archivePlanById(root, target, args.note || '');
            return result(`✔ 已归档清理 ${archived.id}（${archived.status}，来源：${archived.source}）${archived.unchanged ? '（原本已归档，无需再动）' : ''}\n只清理计划记录，不回滚已写文件\n项目根：${root}`, { root });
          }
          if (args.plan_id) return result(planDetailCard(root, args.plan_id), { root });
          return result(plansCard(root), { plans: listPlanRecords(root), root });
        }
        case 'audit': {
          if (args.export) return evidenceResult();
          const list = listAudit(root).slice(-20);
          return result(`项目根：${root}\n${list.map(formatAuditLine).join('\n') || '（空）'}`, { audit: list, root });
        }
        default:
          throw new Error(`未知 action：${action}`);
      }
    },
  }));
}

export default { name, inject, apply };
