/* 浏览器自适配层
 * ----------------------------------------------------------------------------
 * 目标：在任何一台 Windows 机器上自动找到 Edge/Chrome，用「junction 别名」绕过
 *      Chromium 136+ 对默认 user-data-dir 的远程调试封锁，并复用用户已登录的 profile。
 *
 * 原理：Chromium 135 起禁止在默认用户数据目录上开 --remote-debugging-port。
 *      检测的是路径字符串，所以把真实 profile 通过 mklink /J 挂到另一个路径下，
 *      再用那个别名路径启动，就能既带调试端口、又保留全部登录态与 cookie。
 */
import { chromium } from 'playwright-core';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

const PORT = 9222;
const ALIAS = path.join(os.tmpdir(), 'pw-profile-alias');

/** 抹掉自动化指纹（tcaptcha 会检测 navigator.webdriver，命中就永远过不了） */
const STEALTH = () => {
  try {
    Object.defineProperty(Object.getPrototypeOf(navigator), 'webdriver', {
      get: () => undefined,
      configurable: true,
    });
  } catch (_) {}
  // 常见附带项：补上 plugins / languages，避免明显空值特征
  try {
    if (navigator.plugins && navigator.plugins.length === 0) {
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    }
    if (!navigator.languages || navigator.languages.length === 0) {
      Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'] });
    }
  } catch (_) {}
};

/** 给 context 注入反检测脚本（对之后 newPage 的页面生效） */
export async function applyStealth(ctx, log = () => {}) {
  try {
    await ctx.addInitScript(STEALTH);
    // 已存在的页面也补一次
    for (const p of ctx.pages()) {
      p.evaluate(STEALTH).catch(() => {});
    }
    log('[stealth] 已抹除 navigator.webdriver');
  } catch (e) {
    log('[stealth] 注入失败（不影响任务）: %s', e.message.slice(0, 40));
  }
}


/**
 * 候选浏览器（按优先级）
 * 覆盖 4 种常见安装形态：系统级 x86 / 系统级 x64 / 用户级（%LOCALAPPDATA%）
 */
const LOCAL = process.env.LOCALAPPDATA || '';
const BROWSERS = [
  { name: 'Edge', exe: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', data: path.join(LOCAL, 'Microsoft', 'Edge', 'User Data') },
  { name: 'Edge', exe: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe', data: path.join(LOCAL, 'Microsoft', 'Edge', 'User Data') },
  { name: 'Edge', exe: path.join(LOCAL, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), data: path.join(LOCAL, 'Microsoft', 'Edge', 'User Data') },
  { name: 'Chrome', exe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', data: path.join(LOCAL, 'Google', 'Chrome', 'User Data') },
  { name: 'Chrome', exe: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', data: path.join(LOCAL, 'Google', 'Chrome', 'User Data') },
  { name: 'Chrome', exe: path.join(LOCAL, 'Google', 'Chrome', 'Application', 'chrome.exe'), data: path.join(LOCAL, 'Google', 'Chrome', 'User Data') },
];

export function findBrowser() {
  for (const b of BROWSERS) {
    if (fs.existsSync(b.exe) && fs.existsSync(b.data)) {
      return { name: b.name, exe: b.exe, dataDir: b.data };
    }
  }
  throw new Error('没找到 Edge 或 Chrome，请先安装其中一个浏览器');
}

async function cdpAlive() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch { return false; }
}

/** 建 junction 别名（幂等） */
function ensureAlias(realDir) {
  try {
    if (fs.existsSync(ALIAS)) {
      const st = fs.lstatSync(ALIAS);
      if (st.isSymbolicLink() || st.isDirectory()) {
        // 已存在，直接用（不判断指向，避免误删用户目录）
        return ALIAS;
      }
    }
  } catch (_) {}
  try {
    execFileSync('cmd', ['/c', 'mklink', '/J', ALIAS, realDir], { stdio: 'ignore' });
  } catch (e) {
    // 已存在或权限不足，退回真实目录（可能被 CDP 封锁，调用方需处理）
  }
  return ALIAS;
}

/** 确保有一个带调试端口的浏览器在跑，返回 Playwright 连接 */
export async function ensureBrowser({ relaunch = false, log = console.log, isolated = true } = {}) {
  const info = findBrowser();
  log(`[browser] ${info.name}  profile=${info.dataDir}`);

  // ── 优先：独立 profile ──
  // 优点（实测对比旧方案）：
  //   1. 完全不动用户正在用的浏览器（不会把它关掉）
  //   2. 不会恢复用户上次的标签页（不会自动打开扣子空间之类）
  //   3. 不会导致 DSH / 其他站点的登录态失效
  //   4. Playwright 走 pipe 通信，不需要调试端口，也不需要 junction 别名
  // 代价：第一次要扫码登录一次（之后凭 profile 免登录）
  if (isolated) {
    // 注意：必须用 fileURLToPath，不能用 new URL(...).pathname
    // 后者会把空格编码成 %20，导致建出 "Construct%20Future" 这种错目录
    const here = path.dirname(fileURLToPath(import.meta.url));
    const profDir = path.join(path.dirname(here), 'data', 'browser-profile');
    try {
      fs.mkdirSync(profDir, { recursive: true });
      log(`[browser] 使用独立 profile：${profDir}`);
      log('[browser] （不会碰你的日常浏览器；首次需要扫码登录一次）');
      const ctx = await chromium.launchPersistentContext(profDir, {
        channel: info.name === 'Chrome' ? 'chrome' : 'msedge',
        headless: false,
        viewport: null,
        args: [
          '--remote-allow-origins=*', '--no-first-run', '--no-default-browser-check',
          // v4.1 加工：防止窗口缩小/被遮挡时 Edge 把标签页当后台节流，
          // 导致视频暂停或心跳变慢（实测缺这几个参数会卡进度）
          '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding',
          '--disable-backgrounding-occluded-windows',
          '--disable-features=CalculateNativeWinOcclusion',
          '--autoplay-policy=no-user-gesture-required',
        ],
      });
      const browser = ctx.browser();
      log('[browser] 独立浏览器已启动');
      return { browser, context: ctx, info, isolated: true };
    } catch (e) {
      log('[browser] 独立 profile 启动失败（%s），回退到接管模式', (e.message || '').split('\n')[0].slice(0, 70));
    }
  }

  if (await cdpAlive()) {
    log('[browser] 复用已存在的调试端口 9222');
    return { browser: await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`), info, isolated: false };
  }

  const alias = ensureAlias(info.dataDir);
  const useDir = fs.existsSync(alias) ? alias : info.dataDir;
  log(`[browser] 启动：--user-data-dir=${useDir}`);

  spawn(info.exe, [
    `--user-data-dir=${useDir}`,
    `--remote-debugging-port=${PORT}`,
    '--remote-allow-origins=*',
    // v4.1：删掉 --restore-last-session（会恢复用户上次全部标签页，实测造成困扰）
    '--no-first-run',
    '--no-default-browser-check',
    // v4.1：防节流 —— 窗口缩小/被遮挡时视频不被暂停、心跳不停
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    '--autoplay-policy=no-user-gesture-required',
  ], { detached: true, stdio: 'ignore' }).unref();

  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 1000));
    if (await cdpAlive()) {
      log('[browser] 调试端口就绪');
      return { browser: await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`), info };
    }
  }
  throw new Error(
    '浏览器调试端口没能启动。\n' +
    '请先手动关闭所有浏览器窗口，再重新运行本程序；\n' +
    '若仍失败，说明你的浏览器版本禁止在默认 profile 上开调试端口，请联系维护者。'
  );
}

/** 找一个可用页面（或新建） */
export async function getPage(ctx, matcher = () => true) {
  const pages = ctx.pages().filter(p => matcher(p.url()));
  return pages[0] || await ctx.newPage();
}

export { PORT };
