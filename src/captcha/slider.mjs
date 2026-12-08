/**
 * 滑块验证码自动过（腾讯 tcaptcha drag_ele 为主，兼容常见滑块）
 *
 * 三段式：
 *   1. 找缺口 x  —— 在浏览器内用 canvas 做像素匹配，不依赖 node 图像库
 *   2. 生成轨迹  —— 人类化：先快后慢、过冲回拉、抖动、随机停顿
 *   3. 拖拽      —— 分步 mouse.move，中间夹微停顿
 *
 * 设计原则：找不到就返回 {ok:false, reason}，绝不瞎拖（瞎拖会让风控升级）。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);

/** 在页面上下文里执行的图像分析：返回缺口相对左边缘的偏移 */
const ANALYZE_FN = () => {
  const out = { ok: false, reason: '', gapX: 0, boxW: 0, boxH: 0, debug: {} };

  // ---- 1) 定位验证码容器（多套选择器，按优先级） ----
  const Q = [
    { box: '.tc-body', bg: '.tc-bg-img', fg: '.tc-fg-item' },       // tcaptcha v1
    { box: '#tcBody', bg: '#tcBgImg', fg: '#tcFgItem' },
    { box: '.verify-box', bg: '.verify-img-panel', fg: '.verify-img-panel .verify-sub-block' },
    { box: 'canvas', bg: null, fg: null },                            // canvas 渲染型
  ];

  let box = null, bgEl = null, fgEl = null, mode = '';
  for (const q of Q) {
    const b = document.querySelector(q.box);
    if (!b) continue;
    box = b;
    if (q.bg) bgEl = document.querySelector(q.bg);
    if (q.fg) fgEl = document.querySelector(q.fg);
    if (box.tagName === 'CANVAS') { mode = 'canvas'; break; }
    if (bgEl && fgEl) { mode = 'css'; break; }
  }
  if (!box) { out.reason = 'no-box'; return out; }

  const br = box.getBoundingClientRect();
  out.boxW = Math.round(br.width);
  out.boxH = Math.round(br.height);
  out.debug.mode = mode;
  if (br.width < 50 || br.height < 30) { out.reason = 'box-too-small'; return out; }

  // ---- 2) 取两张图的像素 ----
  const urls = {};
  const bgUrlOf = (el) => {
    if (!el) return null;
    if (el.tagName === 'IMG') return el.src;
    const cs = getComputedStyle(el);
    const m = (cs.backgroundImage || '').match(/url\(["']?(.+?)["']?\)/);
    return m ? m[1] : null;
  };
  urls.bg = bgUrlOf(bgEl);
  urls.fg = bgUrlOf(fgEl);
  out.debug.urls = { bg: (urls.bg || '').slice(0, 60), fg: (urls.fg || '').slice(0, 60) };

  // canvas 型：直接读 canvas 像素，找最暗的列区间作为缺口
  if (mode === 'canvas') {
    try {
      const cv = box;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      const W = cv.width, H = cv.height;
      const d = ctx.getImageData(0, 0, W, H).data;
      // 逐列求「与左右邻居的差异度」，缺口边缘会突变
      const colScore = new Float64Array(W);
      for (let x = 1; x < W - 1; x++) {
        let s = 0;
        for (let y = 0; y < H; y += 4) {
          const i = (y * W + x) * 4;
          const l = (y * W + x - 1) * 4;
          const r = (y * W + x + 1) * 4;
          s += Math.abs(d[i] - d[l]) + Math.abs(d[i + 1] - d[l + 1]) + Math.abs(d[i] - d[r]) + Math.abs(d[i + 1] - d[r + 1]);
        }
        colScore[x] = s;
      }
      // 取分数最高的列（缺口左/右边界里靠左的那个）
      let best = 0, bestX = 0;
      const minX = Math.floor(W * 0.15);
      for (let x = minX; x < W; x++) {
        if (colScore[x] > best) { best = colScore[x]; bestX = x; }
      }
      out.gapX = bestX;
      out.ok = bestX > 0;
      out.reason = out.ok ? '' : 'canvas-no-edge';
      return out;
    } catch (e) {
      out.reason = 'canvas-err:' + e.message.slice(0, 30);
      return out;
    }
  }

  // css 型：把两张图画进 canvas，用 fg 的 alpha 做蒙版在 bg 上滑窗找最小差异
  const load = (url) => new Promise((res, rej) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('img-load-fail'));
    img.src = url;
  });

  return (async () => {
    let bgImg, fgImg;
    try {
      bgImg = await load(urls.bg);
      fgImg = await load(urls.fg);
    } catch (e) {
      out.reason = 'img-load:' + e.message.slice(0, 25);
      return out;
    }
    const W = bgImg.naturalWidth || bgImg.width;
    const H = bgImg.naturalHeight || bgImg.height;
    const FW = fgImg.naturalWidth || fgImg.width;
    const FH = fgImg.naturalHeight || fgImg.height;

    const mk = (w, h, img) => {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0);
      return x.getImageData(0, 0, w, h).data;
    };
    let bgD, fgD;
    try {
      bgD = mk(W, H, bgImg);
      fgD = mk(FW, FH, fgImg);
    } catch (e) {
      out.reason = 'canvas-taint:' + e.message.slice(0, 25);
      return out;
    }

    // fg 里找到不透明区域的包围盒（拼图块本体）
    let fx0 = FW, fx1 = 0, fy0 = FH, fy1 = 0;
    let alphaCount = 0;
    for (let y = 0; y < FH; y++) {
      for (let x = 0; x < FW; x++) {
        const a = fgD[(y * FW + x) * 4 + 3];
        if (a > 60) {
          alphaCount++;
          if (x < fx0) fx0 = x; if (x > fx1) fx1 = x;
          if (y < fy0) fy0 = y; if (y > fy1) fy1 = y;
        }
      }
    }
    out.debug.fgBox = { fx0, fx1, fy0, fy1, alphaCount, FW, FH, W, H };
    if (alphaCount < 50 || fx1 <= fx0) { out.reason = 'fg-empty'; return out; }

    // ── 核心算法：缺口是「半透明暗影」，所以找 bg 上最暗的矩形区域 ──
    // 尺寸取自 fg 的不透明包围盒，垂直位置也以 fy0 为准
    const pw = (fx1 - fx0) + 1;
    const ph = (fy1 - fy0) + 1;
    out.debug.piece = { pw, ph, fy0 };

    // 逐列算「该列在缺口垂直带内的平均亮度」
    const bandY0 = Math.max(0, fy0);
    const bandY1 = Math.min(H - 1, fy0 + ph - 1);
    const colLum = new Float64Array(W).fill(-1);
    for (let x = 0; x < W; x++) {
      let s = 0, n = 0;
      for (let y = bandY0; y <= bandY1; y += 2) {
        const i2 = (y * W + x) * 4;
        s += 0.299 * bgD[i2] + 0.587 * bgD[i2 + 1] + 0.114 * bgD[i2 + 2];
        n++;
      }
      colLum[x] = n ? s / n : -1;
    }

    // 在列亮度上滑一个宽度为 pw 的窗口，找平均亮度最小的位置
    const minX = Math.max(2, Math.floor(W * 0.05));
    const maxX = W - pw - 2;
    let bestAvg = Infinity, bestX = -1;
    for (let cand = minX; cand <= maxX; cand++) {
      let sum = 0, n = 0;
      for (let x = cand; x < cand + pw; x++) {
        if (colLum[x] < 0) continue;
        sum += colLum[x]; n++;
      }
      if (n < pw * 0.6) continue;
      const avg = sum / n;
      if (avg < bestAvg) { bestAvg = avg; bestX = cand; }
    }

    // 交叉验证：缺口区的平均亮度应该明显低于全图均值
    let globalSum = 0, globalN = 0;
    for (let x = 0; x < W; x++) { if (colLum[x] >= 0) { globalSum += colLum[x]; globalN++; } }
    const globalAvg = globalN ? globalSum / globalN : 0;
    out.debug.lum = { bestX, bestAvg: Math.round(bestAvg), globalAvg: Math.round(globalAvg), pw, ph };
    // 太接近说明没找到真实缺口（对比不足 6%）
    if (bestX < 0) { out.reason = 'no-dark-region'; return out; }
    if (bestAvg > globalAvg * 0.94) { out.reason = 'contrast-too-low:' + Math.round(bestAvg) + '/' + Math.round(globalAvg); return out; }

    const bestScore = bestAvg;    if (bestX < 0) { out.reason = 'no-match'; return out; }
    // 关键换算：bestX 是「拼图块在背景上的绝对位置」，
    // 而拖动距离是「块从初始位置 fx0 移到 bestX 的位移」
    out.gapAbs = bestX;
    out.gapX = bestX - fx0;
    out.ok = out.gapX > 0;
    if (!out.ok) out.reason = 'gap-neg:' + bestX + '-' + fx0;
    return out;
  })();
};

/** 在 iframe / 主文档里找验证码所在的 frame 并执行分析 */
async function locateAndAnalyze(page, log) {
  const frames = [page.mainFrame(), ...page.frames()];
  let lastReason = '';
  let boxesFound = 0;
  for (const f of frames) {
    try {
      const r = await f.evaluate(ANALYZE_FN);
      if (r && r.ok) return { ...r, frame: f };
      if (r && r.reason) {
        lastReason = r.reason;
        if (/^(no-box|box-too-small)$/.test(r.reason)) {
          // 这个 frame 里没有验证码容器，正常，继续找
        } else {
          boxesFound++;
          log('[captcha] 分析未通过 %s %j', r.reason, r.debug || {});
        }
      }
    } catch (e) {
      lastReason = 'frame-err:' + (e.message || '').slice(0, 40);
    }
  }
  // 保留最有信息量的原因：找到了容器但没通过，比「整页没找到」有价值得多
  const onlyNoBox = !lastReason || /^(no-box|box-too-small)$/.test(lastReason);
  return {
    ok: false,
    reason: onlyNoBox ? 'no-captcha-found' : lastReason,
    boxesFound,
  };
}

/** 找滑块按钮（拖拽手柄）在哪个 frame 里，返回中心坐标（页面坐标） */
async function locateHandle(frame) {
  const sel = [
    '#tc-slider-btn', '.tc-slider-btn', '.tc-drag-btn',
    '.verify-move-block', '.slider-btn', '[class*=slider-btn]', '[class*=drag][class*=btn]',
  ];
  const box = await frame.evaluate((sels) => {
    for (const s of sels) {
      const el = document.querySelector(s);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) continue;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, cls: String(el.className).slice(0, 40) };
    }
    return null;
  }, sel).catch(() => null);
  return box;
}

/** 人类化轨迹：先加速→过冲→回拉→微调 */
function humanTrack(total) {
  const pts = [];
  const dir = total >= 0 ? 1 : -1;
  const abs = Math.abs(total);
  // 过冲 3~9px，然后回拉
  const overshoot = Math.min(abs * 0.04, rnd(3, 9));
  const peak = abs + overshoot;
  const steps = Math.max(14, Math.min(40, Math.round(peak / 8)));

  // easeOutQuart 让速度先快后慢
  let last = 0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = 1 - Math.pow(1 - t, 4);
    let v = peak * eased;
    // 每步抖动
    v += rnd(-0.8, 0.8);
    const delta = v - last;
    last = v;
    pts.push({ dx: delta * dir, pause: 0 });
  }
  // 回拉
  const backSteps = Math.max(3, Math.round(overshoot / 2));
  for (let i = 1; i <= backSteps; i++) {
    pts.push({ dx: -(overshoot / backSteps) * dir, pause: 0 });
  }
  // 末端微调（左右晃 1-2px）
  const fine = Math.round(rnd(2, 4));
  for (let i = 0; i < fine; i++) {
    pts.push({ dx: rnd(-1.2, 1.2), pause: rnd(30, 90) });
  }
  return pts;
}

/**
 * 主入口：尝试自动过滑块
 * @returns {{ok:boolean, reason?:string, gapX?:number, handle?:object}}
 */
export async function solveSlideCaptcha(page, { log = () => {}, maxTries = 1 } = {}) {
  const ana = await locateAndAnalyze(page, log);
  if (!ana.ok) return { ok: false, reason: ana.reason };

  const gapX = ana.gapX;
  const handle = await locateHandle(ana.frame);
  if (!handle) return { ok: false, reason: 'no-handle', gapX };

  // 缺口坐标 → 需要拖动的像素（缺口 x 通常就是拖动距离，但可能要按容器缩放换算）
  const dist = gapX;
  if (dist < 5) return { ok: false, reason: 'gap-too-small:' + dist, gapX };

  log('[captcha] 缺口 x=%d 手柄(%d,%d) 需拖 %dpx', gapX, Math.round(handle.x), Math.round(handle.y), Math.round(dist));

  // 页面坐标：iframe 内的坐标是相对的，需要换算到主页面
  let startX = handle.x, startY = handle.y;
  try {
    const el = await ana.frame.frameElement();
    if (el) {
      const fb = await el.boundingBox();
      if (fb) { startX += fb.x; startY += fb.y; }
    }
  } catch (_) { /* 主文档时 frameElement 为 null */ }

  await page.mouse.move(startX, startY);
  await sleep(rnd(80, 180));
  await page.mouse.down();
  await sleep(rnd(60, 140));

  const track = humanTrack(dist);
  let cur = 0;
  for (const p of track) {
    cur += p.dx;
    await page.mouse.move(startX + cur, startY + rnd(-0.6, 0.6), { steps: 1 });
    await sleep(p.pause || rnd(6, 22));
  }
  // 定位到目标后停一下再松手（人类会这样）
  await page.mouse.move(startX + dist, startY, { steps: 2 });
  await sleep(rnd(120, 260));
  await page.mouse.up();

  return { ok: true, gapX, dist: Math.round(dist), handle };
}

/** 判断验证码是否已经消失（过关成功） */
export async function captchaGone(page) {
  const frames = [page.mainFrame(), ...page.frames()];
  for (const f of frames) {
    try {
      const alive = await f.evaluate(() => {
        const sels = ['.tc-captcha', '.tc-body', '.verify-box', '#tcWrap'];
        for (const s of sels) {
          const el = document.querySelector(s);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          if (r.width > 100 && r.height > 50 && cs.display !== 'none' && cs.visibility !== 'hidden') return true;
        }
        return false;
      });
      if (alive) return false;
    } catch (_) {}
  }
  return true;
}
