/*
 * 人工闸门的等待原语：run 在遇到待决/待批准时停在这里等，而不是把问题一扔继续干。
 * 面板/CLI 更新 .pairforge/state.json 后，这里轮询看到结果就返回，run 继续。
 */
import { loadState } from './state.mjs';

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(signal.reason || new Error('已取消')); return; }
    const timer = setTimeout(done, ms);
    function done() {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason || new Error('已取消'));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 一次状态快照（只读）。 */
export function gateSnapshot(root) {
  const state = loadState(root);
  return {
    pending: state.decisions.filter((d) => !d.choice),
    halted: !!state.halted,
    phase: state.phase,
    reason: state.reason || '',
    planStatus: (state.plan && state.plan.status) || '',
    planId: (state.plan && state.plan.id) || '',
  };
}

/**
 * 等到"没有待决、计划不在待批准"；返回结局（不是抛错）：
 * - ready：可以继续；
 * - rejected：计划被退回；
 * - halted：计划被停止；
 * - timeout：等了 timeoutMs 还没结果（run 会把问题回执出来）。
 * acceptAcceptance=false：run 不等"待验收"（那是 run 的正常出口）。
 */
export async function waitForSettled(root, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 300000;
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : 1000;
  const signal = options.signal;
  const acceptApproval = options.acceptApproval !== false;
  const acceptAcceptance = options.acceptAcceptance === true;
  const startedAt = Date.now();
  for (;;) {
    const snap = gateSnapshot(root);
    const approval = acceptApproval && snap.planStatus === 'awaiting-approval';
    const acceptance = acceptAcceptance && snap.planStatus === 'awaiting-acceptance';
    if (!snap.pending.length && !approval && !acceptance) {
      return { ...snap, ok: true, waitedMs: Date.now() - startedAt };
    }
    if (snap.halted) return { ...snap, ok: true, halted: true, waitedMs: Date.now() - startedAt };
    if (snap.planStatus === 'rejected') return { ...snap, ok: true, rejected: true, waitedMs: Date.now() - startedAt };
    if (Date.now() - startedAt >= timeoutMs) {
      return { ...snap, ok: false, timeout: true, waitedMs: Date.now() - startedAt };
    }
    await sleep(Math.min(intervalMs, 500), signal);
  }
}
