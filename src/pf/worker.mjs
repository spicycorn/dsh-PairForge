/*
 * 重命令的隔离执行器：把"会跑命令/检查"的编排放进 worker 线程。
 *
 * 为什么需要：命令类工具用 spawnSync（DSH 沙箱下必须用文件重定向，不能用管道），
 * 同步执行会卡住宿主主线程——一条 8 秒的检查就是整屏卡 8 秒。把 runPlan/checkPlan/syncPlan
 * 丢到 worker 里跑，主线程只等消息，面板/其它会话不受影响。
 *
 * 仍然同步实现的函数在这里被 await：worker 线程自己卡没关系，宿主是另一个线程。
 */
import { parentPort } from 'node:worker_threads';
import { runPlan, checkPlan, syncPlan } from './orchestrator.mjs';

const OPS = {
  run: (root, args) => runPlan(root, args || {}),
  check: (root, args) => checkPlan(root, args || {}),
  sync: (root, args) => syncPlan(root, args || {}),
};

parentPort.on('message', async (job) => {
  const op = OPS[job && job.op];
  const reply = (value) => { try { parentPort.postMessage(value); } catch { /* 父线程已终止：安静退出 */ } };
  try {
    if (!op) throw new Error(`worker: 未知操作 ${job && job.op}`);
    const out = await op(String(job.root || ''), job.args || {});
    reply({ ok: true, out });
  } catch (error) {
    reply({ ok: false, error: String((error && error.message) || error) });
  }
});
