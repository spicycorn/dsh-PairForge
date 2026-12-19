/*
 * PairForge 逐项联测矩阵（T1，2026-12-12）。
 *
 * 与 pf-test.mjs 的分工：pf-test 是"每条能力的断言"，这份是"每个功能真跑一遍"——
 * 用真实工具调用 + 真实面板路由 + 真实 CLI，逐格打印 `功能 × 操作 × 预期 × 实际`。
 * 任一格 实际 ≠ 预期 就是红，退出码 1（联测没收口就别谈交付）。
 *
 *   node test/live-matrix.mjs          跑全量
 *   node test/live-matrix.mjs --keep   跑完不删临时项目（留给人去面板里看现场）
 *
 * 需要人点的格子（真机面板操作）不会被自动判红：它们标 `需人`，最后一并列出清单，
 * 由用户在 GUI 里点、AI 读 state/audit/面板路由核对是否真落盘。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { loadState, saveState, statePath } from '../src/pf/state.mjs';
import { createPlan, approvePlan, decide, directiveGate, pausePlan, resumePlan } from '../src/pf/orchestrator.mjs';
import { addDirective, panelData, readFolded } from '../src/pf/panel.mjs';
import { evaluateCheck } from '../src/pf/tools.mjs';
import { staleVersionWarning } from '../src/pf/version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEEP = process.argv.includes('--keep');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-matrix-'));
const rows = [];
const humanCells = [];

function cell(feature, action, expect, actual, pass) {
  rows.push({ feature, action, expect, actual, pass });
  return pass;
}
/** 需要人在真机面板上点的格子：不判红，只登记待办。 */
function needHuman(feature, action, how) {
  humanCells.push({ feature, action, how });
  rows.push({ feature, action, expect: '人实机操作', actual: `待用户执行：${how}`, pass: null });
}
const okFile = (p) => fs.existsSync(p);
const tmpProject = (name) => {
  const dir = fs.mkdtempSync(path.join(TMP, `${name}-`));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pf-matrix', private: true }));
  return dir;
};
/**
 * CLI 用**文件描述符**收输出（不走管道，DSH 沙箱里管道 spawn 会 EPERM；也不靠 shell 引号转义）。
 * args 传数组，路径里有空格也不怕。
 */
function cli(args, cwd) {
  const log = path.join(TMP, `cli-${Math.random().toString(36).slice(2)}.log`);
  const fd = fs.openSync(log, 'w');
  const r = spawnSync('node', [path.join(ROOT, 'bin', 'pf.mjs'), ...args], { cwd, stdio: ['ignore', fd, fd], windowsHide: true });
  try { fs.closeSync(fd); } catch { /* 已关 */ }
  const text = okFile(log) ? fs.readFileSync(log, 'utf8') : '';
  return { status: r.status, text, spawnError: r.error && r.error.message };
}

/* ---------- 起一个真实的宿主壳：工具 + 守卫 + 面板路由 + 会话唤醒 ---------- */

const proj = tmpProject('live');
const woke = [];
let tool = null;
let guard = null;
const routes = new Map();
const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
mod.apply({
  tools: {
    register: (definition) => { tool = definition; return () => {}; },
    guard: (fn) => { guard = fn; return () => {}; },
  },
  effect: (fn) => fn(),
  get: (name) => {
    if (name === 'webServer') return { register: (route) => { routes.set(route.path, route); return () => {}; } };
    if (name === 'systemPrompt') return { section: () => () => {}, context: () => () => {} };
    if (name === 'agents') return { get: (id) => ({ id, status: 'idle', followup: async (msg) => { woke.push(msg); } }) };
    return undefined;
  },
  on: () => () => {},
});

const who = { agent: { id: 'session-live' } };
const GATE = {
  plan_table: '建 hello.txt | hello.txt | 新建文件写入 hello | 打开 hello.txt 看到 hello 即通过\n改 README | README.md | 追加一行功能说明 | README 末尾有这一行',
  self_check: {
    boundary: '只动 hello.txt 与 README.md，src/ 与 test/ 一律不碰',
    failure: '写入被 EPERM 拒绝，或中文被 PowerShell 写成乱码',
    counter: '故意不写 hello.txt，验收检查必须变红',
    acceptance: '人打开 hello.txt 与 README.md 各看一眼即可判断',
  },
};

/* ---------- 1) 主链路 ---------- */

const initOut = await tool.execute({ action: 'init', root: proj, force: true }, who);
cell('init', '初始化空目录', '已初始化 + 项目根回显', initOut.text.split('\n')[0], /已初始化/.test(initOut.text) && initOut.root === proj);

const planOut = await tool.execute({
  action: 'plan', root: proj, goal: '联测矩阵：写 hello.txt',
  /* 显式声明两个写步骤（真跑会落盘、产生检查点），计划表两行与之一一对应。 */
  steps: [
    { title: '建 hello.txt', files: ['hello.txt'], tool: 'repo.write_file', args: { file: 'hello.txt', content: 'hello\n' } },
    { title: '写 README.md', files: ['README.md'], tool: 'repo.write_file', args: { file: 'README.md', content: '# 联测\n' } },
  ],
  checks: [{ file: 'hello.txt', contains: 'hello' }],
  ...GATE,
}, who);
const planId = planOut.plan && planOut.plan.id;
cell('plan', '带计划表与四项自检提交', '计划已建 + 卡上有计划表', planOut.text.split('\n').find((l) => /计划表/.test(l)) || '(无)',
  !!planId && /计划表（步骤/.test(planOut.text) && /提交前自检（四项/.test(planOut.text));

let rejected = '';
try { await tool.execute({ action: 'approve', root: proj }, who); } catch (e) { rejected = e.message; }
cell('approve', 'AI 调用被拒（用户专属）', '提示用户专属 + 指回面板', rejected.split('\n')[0], /用户专属/.test(rejected));

const guardBefore = guard({ name: 'write', arguments: { file: 'hello.txt' }, agent: { id: 'session-live' } });
cell('守卫', '待批准时写文件放行', 'undefined（0.1.5 准备期不锁）', guardBefore && guardBefore.info && guardBefore.info.code, guardBefore === undefined);
const guardRead = guard({ name: 'pwsh', arguments: { command: 'git status --short' }, agent: { id: 'session-live' } });
cell('守卫', '待批准时只读命令放行', 'undefined', String(guardRead), guardRead === undefined);

approvePlan(proj, { actor: 'human', note: '联测批准' });
const runOut = await tool.execute({ action: 'run', root: proj, max_steps: 12 }, who);
const runState = loadState(proj);
cell('run', '批准后连跑（worker 线程）', '跑到人工/待验收，不回"worker 不可用"', String(runOut.text).split('\n')[0],
  !/worker 不可用/.test(runOut.text) && runOut.phase !== undefined);

/* 步骤生命周期放到一个"刚批准、还没跑"的项目里：done/reopen/rework/supersede 都得作用在没收口的步上。 */
const proj2 = tmpProject('lifecycle');
await tool.execute({ action: 'init', root: proj2, force: true }, who);
await tool.execute({
  action: 'plan', root: proj2, goal: '联测：步骤生命周期',
  steps: [{ title: '一步', files: ['s1.txt'] }, { title: '二步', files: ['s2.txt'] }],
  plan_table: '一步 | s1.txt | 建 s1.txt 写入 one | 文件 s1.txt 存在且内容为 one\n二步 | s2.txt | 建 s2.txt 写入 two | 文件 s2.txt 存在且内容为 two',
  self_check: GATE.self_check,
}, who);
approvePlan(proj2, { actor: 'human' });
const firstStep = (loadState(proj2).plan.tasks[0] || {}).id;

const doneOut = await tool.execute({ action: 'done', root: proj2, task: firstStep, note: '联测手工收口' }, who);
cell('done', 'AI 标记一步完成', '已标记 + 进度回显', String(doneOut.text).split('\n')[0], /已完成|已收口|标记/.test(doneOut.text));

const reopenOut = await tool.execute({ action: 'reopen', root: proj2, task: firstStep, note: '联测回退' }, who);
cell('reopen', '把一步标回未完成', '已标回 + 说明连带', String(reopenOut.text).split('\n')[0], /标回未完成|未完成/.test(reopenOut.text));
const reworkOut = await tool.execute({ action: 'rework', root: proj2, task: firstStep, desc: '改成只写一行', add_files: ['s3.txt'], note: '联测改内容' }, who);
cell('rework', '改进度内容/文件', '已改 + 文件清单', String(reworkOut.text).split('\n')[0], /已改|范围|更新/.test(reworkOut.text));
const supOut = await tool.execute({ action: 'supersede', root: proj2, task: (loadState(proj2).plan.tasks[1] || {}).id, note: '联测作废一步' }, who);
cell('supersede', '作废一步（写原因）', '已作废', String(supOut.text).split('\n')[0], /已作废|作废/.test(supOut.text));

/* 令行禁止：暂停后写操作必须真被拦住（在 proj 上验，先把会话指回 proj）。 */
await tool.execute({ action: 'status', root: proj }, who);
await tool.execute({ action: 'ask', root: proj, message: '联测提问：要不要留 extra.txt？', options: ['留着', '删掉'] }, who);
const askOut = { decision: (loadState(proj).decisions.filter((x) => !x.choice).slice(-1)[0] || null) };
const askId = askOut.decision && askOut.decision.id;
cell('ask', '升"待你决策"', '决策 id + 问题块', `${askId} / ${String(askOut.text).split('\n')[0]}`, !!askId);
decide(proj, askId, 'A', { actor: 'human', note: '联测选择留着' });
cell('decide', '人回答（面板/CLI 口径）', '已落定（choice 带选项文本）', `choice=${loadState(proj).decisions.find((x) => x.id === askId).choice}`,
  /^A/.test(loadState(proj).decisions.find((x) => x.id === askId).choice || ''));

pausePlan(proj, '联测暂停');
const guardPaused = guard({ name: 'write', arguments: { file: 'hello.txt' }, agent: { id: 'session-live' } });
cell('pause', '暂停期间写文件被拦（令行禁止）', 'HALTED', guardPaused && guardPaused.info && guardPaused.info.code, guardPaused && guardPaused.info && guardPaused.info.code === 'HALTED');
resumePlan(proj);
cell('resume', '恢复后可继续', '状态不再是 paused', `status=${loadState(proj).plan.status}`, loadState(proj).plan.status !== 'paused');

const checkOut = await tool.execute({ action: 'check', root: proj }, who);
cell('check', '复跑验收检查', '给出红/绿与 passed', String(checkOut.text).split('\n').slice(0, 2).join(' | '),
  'passed' in checkOut && Array.isArray(checkOut.checks));

const cps = await tool.execute({ action: 'checkpoints', root: proj }, who);
cell('checkpoints', '列出检查点', '至少一个检查点', `数量=${(cps.checkpoints || []).length}`, (cps.checkpoints || []).length >= 1);
let rb = { text: '(没有检查点可回滚)' };
try {
  rb = await tool.execute({ action: 'rollback', root: proj, checkpoint: (cps.checkpoints || [])[0] }, who);
} catch (e) { rb = { text: String(e.message || e) }; }
cell('rollback', '回滚到某个检查点', '恢复/删除计数', String(rb.text).split('\n')[0], /回滚|恢复/.test(rb.text));

fs.writeFileSync(path.join(proj, 'hello.txt'), 'hello\n', 'utf8');
const exportOut = await tool.execute({ action: 'audit', root: proj, export: true, export_path: 'docs/live-ev' }, who);
cell('audit export', '导出过程证据到指定目录', 'docs/live-ev/audit.jsonl 落盘', exportOut.text.split('\n')[0],
  okFile(path.join(proj, 'docs', 'live-ev', 'audit.jsonl')));
const cliCheck = cli(['status'], proj);
cell('CLI', 'pf status 可读', '退出码 0 且有阶段行', `status=${cliCheck.status}${cliCheck.spawnError ? ' spawn=' + cliCheck.spawnError : ''} ${String(cliCheck.text).replace(/\r?\n/g, ' · ').slice(0, 100)}`, cliCheck.status === 0 && /阶段/.test(cliCheck.text));

/* ---------- 2) 项目图谱 ---------- */

const graphGet = await tool.execute({ action: 'graph', root: proj }, who);
cell('graph get', '读图谱与依赖', '给出功能/文件夹/文件统计', String(graphGet.text).split('\n')[0], /图谱|还没有/.test(graphGet.text));
const caps = [
  { id: 'cap-live', name: '联测样例功能', plain: '矩阵跑出来的样例条目，表明显写入生效', terms: [{ term: 'live-matrix', means: '逐项联测矩阵' }], files: ['hello.txt'], group: '联测' },
];
const graphWrite = await tool.execute({ action: 'graph', root: proj, explain_op: 'update', explain_capabilities: caps }, who);
cell('graph update', '整份写回功能清单', '写入 1 条', String(graphWrite.text).split('\n')[0], /已写入 1 条/.test(graphWrite.text));
cell('graph update', '写盘同时重建文件基线', 'graph.json 里有 fileIndex', `键数=${Object.keys(panelData(proj).explain?.fileIndex || {}).length}`,
  Object.keys(JSON.parse(fs.readFileSync(statePath(proj, 'graph.json'), 'utf8')).fileIndex || {}).length >= 1);

/* ---------- 3) 计划队列 / 归档 ---------- */

const second = await tool.execute({ action: 'plan', root: proj, goal: '联测：排队的第二个计划', ...GATE }, who);
cell('plan 排队', '上一个未收口时允许再建', '第二个计划已排队', `queued=${(loadState(proj).plans || {}).queued?.length || 0}`,
  !!second.plan && ['queued', 'awaiting-approval'].includes(second.plan.status));
const plansCard = await tool.execute({ action: 'plans', root: proj }, who);
cell('plans', '列活动 + 归档', '计划列表含两个 id', String(plansCard.text).split('\n')[0],
  plansCard.text.includes(planId) && plansCard.text.includes(second.plan.id));
const activateOut = await tool.execute({ action: 'plans', root: proj, plan_op: 'activate', plan_id: second.plan.id }, who);
cell('plans activate', '激活排队计划', '活动计划换人', `active=${loadState(proj).plan.id}`, loadState(proj).plan.id === second.plan.id);
const archOut = await tool.execute({ action: 'plans', root: proj, archive_plan: second.plan.id, note: '联测清理' }, who);
cell('archive', '按计划 id 归档清理', '已归档清理', String(archOut.text).split('\n')[0], /已归档清理/.test(archOut.text));
let badArchive = '';
try { await tool.execute({ action: 'plans', root: proj, archive_plan: 'false' }, who); } catch (e) { badArchive = e.message; }
cell('archive', 'archive_plan="false" 给用法不当 id', '不接受 false', badArchive.split('\n')[0], /不接受 false/.test(badArchive));

/* ---------- 4) 面板路由 ---------- */

const dataRoute = routes.get('/pairforge/panel/data');
const actionRoute = routes.get('/pairforge/panel/action');
const eventsRoute = routes.get('/pairforge/panel/events');
const readData = async (session = 'session-live') => {
  const res = await dataRoute.resource(new Request(`http://x/pairforge/panel/data?session=${session}`));
  return { status: res.status, body: await res.json() };
};
const post = async (payload, session = 'session-live') => {
  const first = await readData(session);
  const req = Readable.from([Buffer.from(JSON.stringify({ session, ...payload }), 'utf8')]);
  req.method = 'POST';
  req.url = 'http://x/pairforge/panel/action';
  req.headers = { 'content-type': 'application/json', 'x-pairforge-token': first.body.data.token };
  let sent = null;
  await actionRoute.handler(req, { writeHead: () => {}, end: (text) => { try { sent = JSON.parse(text); } catch { sent = { raw: text }; } } });
  return sent;
};

const data1 = await readData();
cell('面板 data', '按会话端上项目与凭据', '200 + data.token + 步骤', `status=${data1.status} 步骤=${(data1.body.data.steps || []).length}`,
  data1.status === 200 && !!data1.body.data.token && Array.isArray(data1.body.data.steps));
const other = await readData('session-别的会话');
cell('面板 data', '别的会话不串项目', '404', `status=${other.status}`, other.status === 404);

const noToken = await new Promise((resolve) => {
  const req = Readable.from([Buffer.from(JSON.stringify({ session: 'session-live', action: 'refreshData' }), 'utf8')]);
  req.method = 'POST';
  req.url = 'http://x/pairforge/panel/action';
  req.headers = { 'content-type': 'application/json' };
  actionRoute.handler(req, { writeHead: (code) => resolve(code), end: () => {} });
});
cell('面板 action', '缺凭据的 POST 被拒', '403', String(noToken), noToken === 403);

const wrongType = await new Promise((resolve) => {
  const req = Readable.from([Buffer.from('{"action":"refreshData"}', 'utf8')]);
  req.method = 'POST';
  req.url = 'http://x/pairforge/panel/action';
  req.headers = { 'content-type': 'text/plain', 'x-pairforge-token': data1.body.data.token };
  actionRoute.handler(req, { writeHead: (code) => resolve(code), end: () => {} });
});
cell('面板 action', '非 JSON 的 POST 被拒', '415', String(wrongType), wrongType === 415);

const paused = await post({ action: 'pause', payload: { note: '联测面板暂停' } });
cell('面板 action', '暂停（人点）', 'ok + 状态 paused', `ok=${paused && paused.ok}`, paused && paused.ok && loadState(proj).plan.status === 'paused');
await post({ action: 'resume' });
cell('面板 action', '恢复（人点）', '状态不再 paused', `status=${loadState(proj).plan.status}`, loadState(proj).plan.status !== 'paused');

const foldBefore = (await readData()).body.data.explain.mind.nodes.length;
await post({ action: 'mindFold', payload: { folded: ['capgroup:联测'] } });
const foldMid = (await readData()).body.data.explain.mind;
await post({ action: 'mindFold', payload: { folded: [] } });
const foldBack = (await readData()).body.data.explain.mind;
cell('折叠展开', '折叠后再展开回到原状', `节点数 ${foldBefore} → 少一些 → ${foldBack.nodes.length}`,
  `${foldBefore}/${foldMid.nodes.length}/${foldBack.nodes.length}`,
  foldMid.nodes.length < foldBefore && foldBack.nodes.length === foldBefore && readFolded(proj).length === 0);

const page = await post({ action: 'historyPage', payload: { history: 'plans', offset: 0, limit: 1 } });
cell('历史翻页', '计划历史第一页 + 总数（服务端分页）', 'result.items 一条 + total 数字', `条数=${Array.isArray(page && page.result && page.result.items) ? page.result.items.length : '(非数组)'} total=${page && page.result && page.result.total}`,
  Array.isArray(page && page.result && page.result.items) && page.result.items.length === 1 && typeof page.result.total === 'number');

const noteImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const withImage = await post({ action: 'decide', payload: { id: (loadState(proj).decisions.find((x) => !x.choice) || {}).id, choice: 'A', note: '带贴图', image: noteImg } });
const attached = fs.existsSync(statePath(proj, 'attachments')) && fs.readdirSync(statePath(proj, 'attachments')).length >= 1;
cell('备注贴图', '贴图落成项目文件', 'attachments 里有图', `ok=${withImage && withImage.ok} 文件=${attached}`, attached);

const switchA = tmpProject('switch-a');
await tool.execute({ action: 'init', root: switchA, force: true }, who);
const listEntry = await post({ action: 'switchRoot', payload: { root: switchA } });
cell('项目切换', 'switchRoot 换本会话看的项目', '回执 switchedRoot + 再读是该项目', `switched=${listEntry && listEntry.result && listEntry.result.switchedRoot === switchA}`,
  !!listEntry && listEntry.ok === true && (await readData()).body.data.root === switchA);
const badSwitch = await post({ action: 'switchRoot', payload: { root: path.join(switchA, '不存在') } });
cell('项目切换', '没有状态的目标被拒', 'ok=false + 说清原因', String(badSwitch && badSwitch.error), badSwitch && !badSwitch.ok && /没有 PairForge 状态/.test(badSwitch.error || ''));

const released = await post({ action: 'release' });
const afterRelease = await readData();
cell('释放与接管', '释放后面板不再接管该会话', 'ok + 数据 404', `released=${released && released.ok} data=${afterRelease.status}`,
  !!released && released.ok === true && afterRelease.status === 404);
await tool.execute({ action: 'status', root: proj }, who);
const afterRead = await readData();
cell('释放与接管', '释放后只读 status 不重新接管', '仍然 404', `status=${afterRead.status}`, afterRead.status === 404);
await tool.execute({ action: 'plan', root: proj, goal: '释放后重新接管', ...GATE }, who);
const afterWrite = await readData();
cell('释放与接管', 'AI 再写一次就重新接管', '回到 200', `status=${afterWrite.status}`, afterWrite.status === 200);

const firstFrame = await new Promise(async (resolve) => {
  const ctrl = new AbortController();
  const res = await eventsRoute.resource(new Request('http://x/pairforge/panel/events?session=session-live', { signal: ctrl.signal }));
  const reader = res.body.getReader();
  const chunk = await reader.read();
  ctrl.abort();
  resolve({ status: res.status, text: new TextDecoder().decode(chunk.value || new Uint8Array()) });
});
cell('面板 events', 'SSE 首帧带快照与凭据', '200 + data: {…token}', `status=${firstFrame.status} 带token=${/token/.test(firstFrame.text)}`,
  firstFrame.status === 200 && /token/.test(firstFrame.text));

/* ---------- 5) 进度实时（数据侧；界面呼吸动画需人看） ---------- */

/* 计划此时已批准并跑到待验收（上一节刚批准唤醒）；这里只验数据侧：字段齐、currentFile 不是编的。 */
fs.writeFileSync(path.join(proj, 'hello.txt'), 'hello\nagain\n', 'utf8');
const liveSnap = panelData(proj);
const hasEditing = (liveSnap.steps || []).some((s) => 'currentFile' in s && 'fileState' in s);
cell('进度实时', '面板步骤带 currentFile/fileState', '字段齐全', `步数=${(liveSnap.steps || []).length}`, hasEditing);
cell('进度实时', '当前文件按 mtime 判定', '正在改的文件不是编的', `currentFile=${JSON.stringify((liveSnap.steps || []).map((s) => s.currentFile).filter(Boolean))}`,
  (liveSnap.steps || []).every((s) => !s.currentFile || okFile(path.join(proj, s.currentFile))));

/* ---------- 6) 唤醒链路 ---------- */

const wokeBefore = woke.length;
await tool.execute({ action: 'ask', root: proj, message: '联测唤醒检查：现在可以收口吗？', options: ['可以', '等等'] }, who);
const wakeId = (loadState(proj).decisions.filter((x) => !x.choice).slice(-1)[0] || {}).id;
await post({ action: 'decide', payload: { id: wakeId, choice: 'A', note: '面板回答唤醒' } });
cell('唤醒', '面板答完问题会给会话送一条用户消息', 'followup 收到完整 UserMessage', `新增=${woke.length - wokeBefore}`,
  woke.length > wokeBefore && woke[woke.length - 1].role === 'user' && Array.isArray(woke[woke.length - 1].content));

/* ---------- 6.6) 验收 / 退回 / 约束 / 排队排序（计划 §T1 点名要覆盖的四项） ---------- */

/* 前面导出过证据、写过文件，图谱基线会漂；先刷新基线，后面的 plan 才开得动（这也是插件自己的规矩）。 */
const refresh = await tool.execute({ action: 'graph', root: proj, explain_op: 'update', explain_capabilities: caps }, who);
cell('graph update', '再次更新可刷新文件基线（清 drift）', '写入 1 条 + 基线重建', String(refresh.text).split('\n')[0], /已写入 1 条/.test(refresh.text));

/* 验收/退回/排序这三格要在**独立项目**里跑：主项目的活动计划在前面几节已经被换来换去，
 * 拿它当fixture会得到"看起来 ok 其实动的是别的计划"这种假信号。 */
const p3 = tmpProject('accept-reject');
await tool.execute({ action: 'init', root: p3, force: true }, who);
await tool.execute({ action: 'plan', root: p3, goal: '联测：验收与退回', ...GATE }, who);
approvePlan(p3, { actor: 'human', note: '联测批准' });
await tool.execute({ action: 'done', root: p3, task: 'S1', note: '联测收口' }, who);
await tool.execute({ action: 'done', root: p3, task: 'S2', note: '联测收口' }, who);
await tool.execute({ action: 'run', root: p3, max_steps: 8 }, who);
const readyForAccept = loadState(p3).plan && loadState(p3).plan.status;
cell('accept', '先跑到待验收（fixture 就位）', 'awaiting-acceptance', `status=${readyForAccept}`, readyForAccept === 'awaiting-acceptance');

let aiAccept = '';
try { await tool.execute({ action: 'accept', root: p3, note: 'AI 不许自己验收' }, who); } catch (e) { aiAccept = e.message; }
cell('accept', 'AI 调用被拒（用户专属）', '提示用户专属', aiAccept.split('\n')[0], /用户专属/.test(aiAccept));
/* 面板动作只作用于"本会话当前项目"，所以先把会话切到 p3 再点（这也是真机用法）。 */
await post({ action: 'switchRoot', payload: { root: p3 } });
const acceptOut = await post({ action: 'accept', payload: { note: '联测验收：看过了' } });
const afterAccept = loadState(p3);
cell('accept', '人点验收放行', 'ok + 计划 accepted 或让位给排队计划', `ok=${acceptOut && acceptOut.ok} status=${afterAccept.plan ? afterAccept.plan.status : '(已出活动位)'}`,
  !!acceptOut && acceptOut.ok === true && (!afterAccept.plan || afterAccept.plan.status !== 'awaiting-acceptance'));
/* 验收把这一笔记进了项目图谱的流水 → 图谱"过期"，要先补写才允许开新计划（同一道硬门，两处都该拦）。 */
let staleGate = '';
try { await tool.execute({ action: 'plan', root: p3, goal: '验收后直接开新计划', ...GATE }, who); } catch (e) { staleGate = e.message; }
cell('图谱硬门', '验收后没补写图谱就开新计划', '拒绝并指路 graph update', String(staleGate).split('\n')[0],
  /图谱过期/.test(staleGate) && /graph/.test(staleGate));
await tool.execute({ action: 'graph', root: p3, explain_op: 'update', explain_capabilities: caps }, who);

let aiReject = '';
try { await tool.execute({ action: 'reject', root: p3, note: 'AI 不许自己退回' }, who); } catch (e) { aiReject = e.message; }
cell('reject', 'AI 调用被拒（用户专属）', '提示用户专属', aiReject.split('\n')[0], /用户专属/.test(aiReject));
const toReject = await tool.execute({ action: 'plan', root: p3, goal: '联测：退回路径', ...GATE }, who);
const rejectOut = await post({ action: 'reject', payload: { note: '联测退回：范围太大' } });
cell('reject', '人点退回（待批准的计划）', 'ok + 计划 rejected', `ok=${rejectOut && rejectOut.ok} status=${loadState(p3).plan ? loadState(p3).plan.status : '无'}`,
  !!rejectOut && rejectOut.ok === true && !!toReject.plan && loadState(p3).plan.status === 'rejected');

/* 排队排序：reject 之后活动位空了，第一份占活动位，后两份进排队 */
for (const label of ['甲', '乙', '丙']) {
  await tool.execute({ action: 'plan', root: p3, goal: `联测：排序${label}`, ...GATE }, who);
}
const queuedBefore = (((loadState(p3).plans || {}).queued) || []).map((p) => p.id);
const reorder = await post({ action: 'reorderPlans', payload: { order: [...queuedBefore].reverse() } });
const queuedAfter = (((loadState(p3).plans || {}).queued) || []).map((p) => p.id);
cell('plans 排序', '人调整排队顺序', '按新顺序回写', `排队=${queuedBefore.length} 条 → ${queuedAfter.join(',')}`,
  queuedBefore.length >= 2 && !!reorder && reorder.ok === true && queuedAfter.join() === [...queuedBefore].reverse().join());

/* 0.1.3：排队计划编辑（面板与工具同一实现）；改目标/步骤文字，不碰活动计划与文件范围。 */
const editTarget = queuedAfter[0];
const activeBeforeEdit = loadState(p3).plan.id;
await post({ action: 'editPlan', payload: { planId: editTarget, goal: '联测：排队目标（面板改）', steps: [{ id: 'S1', title: '联测：排队步骤（面板改）', desc: '只改文字' }], note: '联测编辑' } });
const qPanel = loadState(p3).plans.queued.find((p) => p.id === editTarget) || {};
cell('0.1.3 面板编辑计划', '改排队计划目标 + 步骤文字', '目标与标题落盘，活动计划不动',
  `${qPanel.goal} / ${(qPanel.tasks || [])[0] && (qPanel.tasks || [])[0].title} / active=${loadState(p3).plan.id}`,
  qPanel.goal === '联测：排队目标（面板改）' && (qPanel.tasks || [])[0] && (qPanel.tasks || [])[0].title === '联测：排队步骤（面板改）' && loadState(p3).plan.id === activeBeforeEdit);
const editToolOut = await tool.execute({ action: 'plan_edit', root: p3, plan_id: editTarget, goal: '联测：排队目标（工具改）', note: '联测' }, who);
const qTool = loadState(p3).plans.queued.find((p) => p.id === editTarget) || {};
cell('0.1.3 工具 plan_edit', 'AI 改排队计划目标', '目标已更新 + 回执回显', String(editToolOut.text).split('\n')[0],
  qTool.goal === '联测：排队目标（工具改）' && /目标已更新/.test(String(editToolOut.text)));
/* 0.1.4：准备阶段的显式入口——用户点「让 AI 核对计划」，不改状态、把 AI 叫醒。 */
const review = await post({ action: 'reviewPlan', payload: { planId: editTarget } });
cell('0.1.4 让 AI 核对计划', '面板点「让 AI 核对计划」', 'ok + 唤醒 AI（不改状态）', `ok=${review && review.ok}`,
  !!review && review.ok === true && loadState(p3).plan.status === 'awaiting-approval');
/* 0.1.5 用户定稿：计划没开始前不拦工程文件；账本仍不可写。 */
const preApproveWrite = guard({ name: 'write', arguments: { file: 'prep.txt' }, agent: { id: 'session-live' } });
cell('0.1.5 准备期不锁文件', '待批准时写工程文件', '放行（不再 PENDING_APPROVAL）', String(preApproveWrite && preApproveWrite.info && preApproveWrite.info.code), preApproveWrite === undefined);
const ledgerWrite = guard({ name: 'write', arguments: { file: '.pairforge/state.json' }, agent: { id: 'session-live' } });
cell('0.1.5 账本仍不可写', '待批准时直接写 state.json', 'LEDGER_WRITE', ledgerWrite && ledgerWrite.info && ledgerWrite.info.code, !!ledgerWrite && ledgerWrite.info && ledgerWrite.info.code === 'LEDGER_WRITE');
/* 0.1.4 三条：排队详情、长说明不截断、字符串里的 > 不误判。 */
const cliQueued = cli(['plans', editTarget], p3);
cell('0.1.4 排队详情', 'pf plans <排队id>', '能查到详情（不再找不到）', `status=${cliQueued.status}`, cliQueued.status === 0 && cliQueued.text.includes(editTarget) && /排队/.test(cliQueued.text));
const fmtRead = guard({ name: 'pwsh', arguments: { command: 'Write-Output "{0} => {1}"' }, agent: { id: 'session-live' } });
cell('0.1.4 格式串', '只读命令含字符串 >', '放行（不是重定向）', String(fmtRead && fmtRead.info && fmtRead.info.code), fmtRead === undefined);
const longDesc = 'x'.repeat(800);
await tool.execute({ action: 'rework', root: p3, task: 'S1', desc: longDesc, note: '长说明联测', plan_id: editTarget }, who);
const qLong = loadState(p3).plans.queued.find((p) => p.id === editTarget) || { tasks: [] };
cell('0.1.4 长说明', 'rework 800 字 desc', '原样保存（不截断）', `${String((qLong.tasks[0] || {}).desc || '').length} 字`, (qLong.tasks[0] || {}).desc === longDesc);
let longDescErr = '';
try { await tool.execute({ action: 'rework', root: p3, task: 'S1', desc: 'y'.repeat(2001), note: '超长联测', plan_id: editTarget }, who); } catch (error) { longDescErr = error.message; }
cell('0.1.4 超长说明', '2001 字 desc', '报错不截断', String(longDescErr).slice(0, 40), /太长/.test(longDescErr));

await post({ action: 'switchRoot', payload: { root: proj } });

const dirAdd = await tool.execute({ action: 'directive', root: proj, directive_text: '联测约束：不许碰 src/pf/**' }, who);
const dirId = dirAdd.directive && dirAdd.directive.id;
const dirVisible = JSON.stringify((await readData()).body.data.directives || {}).includes('不许碰');
cell('directive', '用户约束记录并送达面板', '有 id + 面板数据里看得见', `${dirId} / 面板可见=${dirVisible}`, !!dirId && dirVisible);
const dirRm = await tool.execute({ action: 'directive', root: proj, directive_op: 'remove', directive_id: dirId }, who);
cell('directive', '删除约束', '已删除', String(dirRm.text).split('\n')[0], /已删除约束/.test(String(dirRm.text)));

/* ---------- 7) 只能由人在真机 GUI 里点的格子（不自动判红，交付时列给用户） ---------- */

needHuman('U1 历史行字号', '计划页「历史」展开逐行看', '历史行与"当前执行"行同样大小，只有时间是次要灰（U1 由渲染树查到 row() 同源，观感待人）');
needHuman('U2 已处理翻页', '待审「已处理 N 项」▼', '一页 10 条 + 加载更多展开到 12 已由渲染断言 R2/R3 自动验；这里只看真机顺不顺眼');
needHuman('U3 导图列方向', '进度页右侧思维导图', '列序与"不穿线"已有 F79 机器判据；疏密与标签截断的观感待人');
needHuman('U4 折叠可逆', '点目录 ▸ 折上，再点 ▾ 展开', '整份回传与落盘由 F80 + 渲染断言 R5 验过；嵌套折叠观感待人');
needHuman('U5 正在改', '批准后让 AI 改文件，盯进度页步骤区', '「正在改：文件」与呼吸样式由渲染断言 R4 验过；浏览器里的动画观感待人');
needHuman('P2 计划表上卡', '计划页「当前执行」批准核对展开详情', '展开后的四列与四项自检由渲染断言 R8 验过；只待人确认读得顺');
needHuman('P2 卡住提示', '制造一次写入失败（只读目录）后等三轮', '判据与升卡由 T8/T9 自动验；真机确认这张卡看得见、看得懂');
needHuman('0.1.3 计划页三按钮', '待批准计划：依次点 开始 / 暂停 / 继续 / 终止', '开始=批准并执行；暂停后中间变「继续」；终止后显示「已终止」不可再点（按钮顺序与接线由 R8 渲染断言验过）');
needHuman('0.1.3 开始审批位置', '查待批准计划：批准核对在哪一页', '在「计划」→「当前执行」下方（计划表/自检/备注/退回）；「待审」不再出现"开始计划"的批准块');
needHuman('0.1.3 排队编辑', '排队项点「编辑」改目标 + 步骤标题/说明后保存', '行内文字与详情同步更新；文件清单仍走 rework（0.1.5 起不再有范围硬门）');
needHuman('0.1.3 改目标', '当前执行点「改目标」保存', '目标即时更新；待批准时出现"需重新确认"，点「开始」后提示消失');
needHuman('0.1.4 准备阶段提醒', '计划待批准时看「计划」→「当前执行」，并点「让 AI 核对计划」', '显示"还没开始：现在可以继续核对和完善计划"；按钮把 AI 叫醒继续核对（reviewPlan）；0.1.5 起工程文件在开始前也不拦');
needHuman('0.1.5 批准前改动提示', '待批准时让 AI 改一个计划文件，再看「当前执行」', '面板列出"计划创建后有 N 个计划文件被改动"（只提示，不拦）；批准前看 git diff 确认是你要的');

/* ---------- 0.1.5 测评 N1/N2/N9：真实执行 ---------- */
{
  const chkRoot = tmpProject('n1-env');
  fs.mkdirSync(path.join(chkRoot, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(chkRoot, 'sub', 'probe.mjs'), 'console.log(process.env.TEMP);console.log(process.cwd());');
  const envChk = evaluateCheck(chkRoot, {
    id: 'C-env', title: 'env', kind: 'command', command: 'node probe.mjs', cwd: 'sub',
    expect: { exitCode: 0, stdoutContains: '', stdoutNotContains: '' },
  });
  cell('0.1.5 N1 检查环境', '检查命令 TEMP/cwd', '指向 .pairforge/tmp + 子目录', envChk.output.replace(/\s+/g, ' ').slice(0, 60),
    envChk.passed && /\.pairforge[\\/]tmp/i.test(envChk.output) && /[\\/]sub\b/.test(envChk.output));
  fs.writeFileSync(path.join(chkRoot, 'fail.mjs'), "console.error('remove C:\\\\Users\\\\x\\\\AppData\\\\Local\\\\Temp\\\\esbuild-x: Access is denied.');process.exit(1);");
  const incChk = evaluateCheck(chkRoot, {
    id: 'C-inc', title: 'inc', kind: 'command', command: 'node fail.mjs',
    expect: { exitCode: 0, stdoutContains: '', stdoutNotContains: '' },
  });
  cell('0.1.5 N1 环境受限', '临时目录 Access denied', 'inconclusive（不判红）', String(incChk.inconclusive), incChk.inconclusive === true);

  const n2 = tmpProject('n2-directive');
  createPlan(n2, '约束收窄', { steps: [{ title: '改 README', files: ['README.md'] }] });
  addDirective(n2, '版本号一律固定 1.0.0（README / 使用说明）');
  approvePlan(n2);
  const n2Gate = directiveGate(n2);
  cell('0.1.5 N2 约束收窄', '版本固定类约束', '不升卡', String(n2Gate), n2Gate === null);

  const warn = staleVersionWarning({ version: '0.1.5' }, '0.1.4');
  cell('0.1.5 N9 版本提示', '加载 v0.1.4 / 磁盘 v0.1.5', '带未重载提示', warn.slice(0, 32), /未重载/.test(warn));
}

/* ---------- 输出 ---------- */

const pad = (s, n) => String(s).padEnd(n).slice(0, n);
console.log('\n=== PairForge 逐项联测矩阵 ===\n');
console.log(`${pad('功能', 14)}${pad('操作', 30)}${pad('预期', 34)}${pad('实际', 46)}结果`);
for (const r of rows) {
  const mark = r.pass === null ? '需人' : r.pass ? '✔' : '✖';
  console.log(`${pad(r.feature, 14)}${pad(r.action, 30)}${pad(r.expect, 34)}${pad(r.actual, 46)}${mark}`);
}
const red = rows.filter((r) => r.pass === false);
const green = rows.filter((r) => r.pass === true).length;
console.log(`\n自动判定：${green} 绿 / ${red.length} 红 / ${humanCells.length} 待人点`);
for (const r of red) console.log(`  ✖ ${r.feature} · ${r.action} → ${r.actual}`);
if (humanCells.length) {
  console.log('\n需要用户在真机面板点的格子：');
  for (const h of humanCells) console.log(`  · ${h.feature} · ${h.action} —— ${h.how}`);
}
if (KEEP) console.log(`\n临时项目留着看现场：${proj}`);
else { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ } }
process.exit(red.length ? 1 : 0);
