/* 版本号唯一来源：每次调用都重新读 package.json，避免宿主热更新时模块缓存导致横幅说谎。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_URL = new URL('../../package.json', import.meta.url);
const PKG_FILE = fileURLToPath(PKG_URL);

export const PLUGIN_ROOT = path.dirname(PKG_FILE);

/** 插件目录里最新的源码/配置 mtime：版本号不变时也能看出“当前盘上构建是哪一版”。 */
function latestBuildSource() {
  let best = { mtimeMs: 0, mtime: '', file: '' };
  const candidates = ['index.js', 'client.js', 'package.json'];
  try {
    for (const name of fs.readdirSync(path.join(PLUGIN_ROOT, 'src/pf'))) {
      if (name.endsWith('.mjs')) candidates.push(`src/pf/${name}`);
    }
  } catch { /* 源码目录缺失：只报已知文件 */ }
  for (const file of candidates) {
    try {
      const stat = fs.statSync(path.join(PLUGIN_ROOT, file));
      if (stat.mtimeMs > best.mtimeMs) {
        best = { mtimeMs: stat.mtimeMs, mtime: stat.mtime.toISOString(), file };
      }
    } catch { /* 缺文件跳过 */ }
  }
  return best;
}

/** 当前加载的 package.json 版本、文件路径与 mtime；供 status/plans/--version 自证。 */
export function getVersionInfo() {
  /* package.json 坏掉/缺失不许把整个插件带崩：那会表现为"工具 unknown"，极难查。
   * 这里降级自证（version 0.0.0 + pkgError），status 仍能告诉你出了什么事。 */
  let stat = null;
  let pkg = null;
  let pkgError = '';
  try { stat = fs.statSync(PKG_FILE); } catch (error) { pkgError = String((error && error.message) || error); }
  try { pkg = JSON.parse(fs.readFileSync(PKG_FILE, 'utf8')); } catch (error) { pkgError = String((error && error.message) || error); }
  const source = latestBuildSource();
  return {
    name: String((pkg && pkg.name) || 'dsh-pairforge'),
    version: String((pkg && pkg.version) || '0.0.0'),
    file: PKG_FILE,
    root: PLUGIN_ROOT,
    mtime: stat ? stat.mtime.toISOString() : '',
    mtimeMs: stat ? stat.mtimeMs : 0,
    sourceMtime: source.mtime,
    sourceMtimeMs: source.mtimeMs,
    sourceFile: source.file,
    pkgError,
  };
}

const initial = getVersionInfo();
const loadedAt = (() => {
  try {
    const stat = fs.statSync(PKG_FILE);
    return { version: initial.version, mtimeMs: stat.mtimeMs, mtime: stat.mtime.toISOString() };
  } catch {
    return { version: initial.version, mtimeMs: 0, mtime: '' };
  }
})();
/** 兼容旧导入；横幅/回执请用 getVersionInfo()，它会读到最新 package.json。 */
export const VERSION = initial.version;
/**
 * 进程里实际加载的代码版本。由宿主入口在模块求值时 `markLoaded(CODE_VERSION)` 写入。
 * 关键是它必须可更新：DSH 重载可能只重新求值入口、复用 version.mjs 的模块缓存；
 * 若这里仍是 import 时的旧常量，重载后还会一直报"旧代码未重载"（用户实机复现）。
 */
let loadedVersion = initial.version;
export function markLoaded(version) {
  const value = String(version || '').trim();
  if (value) loadedVersion = value;
  return loadedVersion;
}
export function getLoadedVersion() {
  return loadedVersion;
}

/**
 * 版本自证行（status/plans/help 共用一份）。只陈述能证明的事实：
 * - 权威版本 = package.json 当前内容；
 * - 本模块导入那一刻读到的版本与 mtime 记在 loadedAt；
 * - 两者不一致时说明「加载后 package.json 又被改过，进程里跑的还是加载那一刻的代码」，
 *   并给出重载出口——AI 重启不了宿主，必须写明人要做什么。
 * 不再断言"只有部分模块被重载/行为新旧混合"：那是猜的，插件没有可靠办法知道进程里每个模块的版本。
 * 纯函数：测试可以直接喂版本与 mtime，验证措辞与是否告警。
 */
export function versionLines(info = getVersionInfo(), moduleVersion = loadedVersion, at = loadedAt) {
  const lines = [`PairForge v${info.version}（权威版本=package.json）`];
  if (moduleVersion === info.version) return lines;
  const changedAfterLoad = Number(info.mtimeMs || 0) > Number(at.mtimeMs || 0) + 1;
  if (changedAfterLoad) {
    lines.push(`ℹ 加载后 package.json 又被改过：加载时 v${moduleVersion}（${at.mtime}）→ 现在 v${info.version}（${info.mtime}）。`);
  } else {
    lines.push(`ℹ 版本对不上：加载时读到 v${moduleVersion}，现在 package.json 是 v${info.version}（mtime 没变，可能改完就加载过）。`);
  }
  lines.push('  进程里跑的是加载那一刻的代码；要让改动生效，请在 DSH 插件面板重载 pairforge，或重启 DSH（AI 无法自行重启宿主，需要人操作）。');
  return lines;
}

/**
 * N9：任意工具回执都能看到"代码没重载"的一句话。
 * 正式 status/plans 已有详细 versionLines；这里只给普通动作补一行短提示，避免 AI 在旧代码上白验。
 */
export function staleVersionWarning(info = getVersionInfo(), moduleVersion = loadedVersion) {
  if (moduleVersion === info.version) return '';
  return `⚠ 插件代码未重载（加载 v${moduleVersion} / 磁盘 v${info.version}）：请在 DSH 插件面板重载 pairforge；当前回执可能来自旧代码。`;
}
