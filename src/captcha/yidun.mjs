/** captcha-yidun.mjs —— 网易易盾「拼图滑块」自动过
 * ----------------------------------------------------------------------------
 * 网易易盾的登录风控滑块（yidun jigsaw）：
 *   .yidun_popup
 *     img.yidun_bg-img               背景 480x240（显示 400x200）
 *     img.yidun_jigsaw               拼图块 91x240 的透明图（块本体 83x83）
 *     .yidun_control .yidun_slider   滑块手柄（40px 宽）
 *
 * 算法（轮廓贴合，不是猜亮度）：
 *   1. 页面里 fetch 两张图（CDN 带 Access-Control-Allow-Origin: *，能读像素）
 *   2. 拼图块取 alpha 轮廓（块的外边缘那一圈点）
 *   3. 背景算「梯度图」（|dx|+|dy|，3x3 平滑）—— 坑的边缘是一圈明亮的描边，梯度很高
 *   4. 把轮廓沿 x 平移，逐位置算「轮廓上的平均梯度」，取最大 → 那个位置就是坑
 *   5. 换算到显示尺寸：dist = (坑左沿 - 块 alpha 左沿) x 缩放
 * 用轮廓而不是亮度/相关性，是因为背景图的光照千差万别（天空、雪地、花田），
 * 而坑的描边无论照片是什么都是一圈闭合的高梯度轮廓 —— 实测 5/5 命中。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);

/** 页面内执行：读像素 → 轮廓贴合找坑 */
const ANALYZE = async () => {
  const out = { ok: false, reason: '' };
  const pick = (...sels) => { for (const s of sels) { const el = document.querySelector(s); if (el) return el; } return null; };
  const bgImg = pick('.yidun_bg-img', '.yidun_bgimg img');
  const piece = pick('.yidun_jigsaw', '.yidun_bgimg .yidun_jigsaw');
  if (!bgImg || !piece) { out.reason = 'no-yidun'; return out; }
  if (!bgImg.src || !piece.src) { out.reason = 'no-src'; return out; }

  const bgBox = bgImg.getBoundingClientRect();
  const pcBox = piece.getBoundingClientRect();
  if (bgBox.width < 80 || bgBox.height < 40) { out.reason = 'bg-too-small'; return out; }

  const load = async (u) => {
    const resp = await fetch(u, { mode: 'cors', credentials: 'omit' });
    if (!resp.ok) throw new Error('http ' + resp.status);
    const bmp = await createImageBitmap(await resp.blob());
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    const cx = c.getContext('2d', { willReadFrequently: true });
    cx.drawImage(bmp, 0, 0);
    return { w: bmp.width, h: bmp.height, d: cx.getImageData(0, 0, bmp.width, bmp.height).data };
  };

  let A, B;
  try { [A, B] = await Promise.all([load(bgImg.src), load(piece.src)]); }
  catch (e) { out.reason = 'img:' + String(e.message || e).slice(0, 40); return out; }

  const W = A.w, H = A.h, FW = B.w, FH = B.h;
  // 背景亮度
  const L = new Float32Array(W * H);
  for (let i = 0, p = 0; i < L.length; i++, p += 4) {
    L[i] = 0.299 * A.d[p] + 0.587 * A.d[p + 1] + 0.114 * A.d[p + 2];
  }
  // 梯度（|dx|+|dy|）+ 3x3 平滑
  const G = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const gx = Math.abs(L[i + 1] - L[i - 1]);
      const gy = Math.abs(L[i + W] - L[i - W]);
      G[i] = gx + gy;
    }
  }
  const S = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      S[i] = (G[i - W - 1] + G[i - W] + G[i - W + 1] + G[i - 1] + G[i] + G[i + 1] + G[i + W - 1] + G[i + W] + G[i + W + 1]) / 9;
    }
  }

  // 拼图块：alpha 包围盒 + 外轮廓点
  let fx0 = FW, fx1 = -1, fy0 = FH, fy1 = -1, n = 0;
  const solid = new Uint8Array(FW * FH);
  for (let y = 0; y < FH; y++) {
    for (let x = 0; x < FW; x++) {
      const a = B.d[(y * FW + x) * 4 + 3];
      if (a > 60) {
        solid[y * FW + x] = 1; n++;
        if (x < fx0) fx0 = x;
        if (x > fx1) fx1 = x;
        if (y < fy0) fy0 = y;
        if (y > fy1) fy1 = y;
      }
    }
  }
  if (fx1 <= fx0 || n < 200) { out.reason = 'piece-empty'; return out; }
  const pw = fx1 - fx0 + 1, ph = fy1 - fy0 + 1;

  const ox = [], oy = [];
  for (let y = 1; y < FH - 1; y++) {
    for (let x = 1; x < FW - 1; x++) {
      if (!solid[y * FW + x]) continue;
      let edge = false;
      for (let dy = -1; dy <= 1 && !edge; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!solid[(y + dy) * FW + (x + dx)]) { edge = true; break; }
        }
      }
      if (edge) { ox.push(x); oy.push(y); }
    }
  }
  if (ox.length < 40) { out.reason = 'no-outline'; return out; }

  // 轮廓平移打分
  const minX = Math.max(2, -fx0 + 2);
  const maxX = W - 2 - (FW - 1 - fx0) - 1;
  let bestX = -1, bestScore = 0;
  const scores = [];
  for (let cx = minX; cx <= maxX; cx++) {
    let s = 0, cnt = 0;
    for (let k = 0; k < ox.length; k++) {
      const px = cx + ox[k], py = oy[k];
      if (px < 0 || px >= W || py < 0 || py >= H) continue;
      s += S[py * W + px]; cnt++;
    }
    if (!cnt) continue;
    const v = s / cnt;
    scores.push(v);
    if (v > bestScore) { bestScore = v; bestX = cx; }
  }
  if (bestX < 0) { out.reason = 'no-match'; return out; }
  // 置信度：与「隔着 ≥8px 的最好成绩」比，差得不够多就说明图太平（易误判）
  let secondScore = 0;
  for (let i = 0; i < scores.length; i++) {
    const cx = minX + i;
    if (Math.abs(cx - bestX) > 8 && scores[i] > secondScore) secondScore = scores[i];
  }
  const conf = secondScore ? +(bestScore / secondScore).toFixed(2) : 9.99;

  const scale = bgBox.width / W;
  out.debug = {
    W, H, FW, FH, pw, ph, fx0, fy0, scale: +scale.toFixed(4),
    holeNat: bestX, score: Math.round(bestScore), second: Math.round(secondScore), conf,
  };
  out.gapCss = bestX * scale;                    // 坑左沿（相对背景左边）
  out.pieceAlphaCss = (pcBox.x - bgBox.x) + fx0 * scale;  // 块 alpha 左沿
  out.dist = +(out.gapCss - out.pieceAlphaCss).toFixed(1);
  out.ok = out.dist > 8 && conf >= 1.08;         // 轮廓不够明显就别硬拖
  if (!out.ok) out.reason = 'weak:dist=' + out.dist + ',conf=' + conf;
  return out;
};

/** 人类化轨迹：先快后慢 + 轻微过冲回拉 + 末端微调 */
function humanTrack(total) {
  const pts = [];
  const abs = Math.abs(total);
  const overshoot = Math.min(abs * 0.02, rnd(1.5, 4));
  const peak = abs + overshoot;
  const steps = Math.max(16, Math.min(48, Math.round(peak / 5)));
  let last = 0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = 1 - Math.pow(1 - t, 4);
    const v = peak * eased + rnd(-0.6, 0.6);
    pts.push({ dx: v - last, pause: rnd(4, 14) });
    last = v;
  }
  const backSteps = Math.max(3, Math.round(overshoot / 1.2));
  for (let i = 1; i <= backSteps; i++) pts.push({ dx: -(overshoot / backSteps), pause: rnd(20, 55) });
  for (let i = 0; i < 3; i++) pts.push({ dx: rnd(-0.8, 0.8), pause: rnd(20, 60) });
  return pts;
}

/** 滑块还在不在（判断是否已过关） */
export async function yidunGone(page) {
  return page.evaluate(() => {
    for (const s of ['.yidun_popup', '.yidun_modal', '.yidun_control']) {
      for (const el of document.querySelectorAll(s)) {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (r.width > 80 && r.height > 30 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05) return false;
      }
    }
    return true;
  }).catch(() => true);
}

/** 分析（不拖动）：给日志和调试用 */
export async function analyzeYidun(page) {
  return page.evaluate(ANALYZE).catch((e) => ({ ok: false, reason: 'eval:' + String(e.message || e).slice(0, 50) }));
}

/**
 * 过一次滑块
 * @returns {{ok:boolean, reason?:string, dist?:number}}
 */
export async function solveYidun(page, { log = () => {} } = {}) {
  const ana = await analyzeYidun(page);
  if (!ana.ok) { log('[captcha] 易盾分析未通过：' + ana.reason); return { ok: false, reason: ana.reason }; }
  log('[captcha] 易盾：坑在 %spx，块在 %spx → 拖 %spx（置信 %s）',
    Math.round(ana.gapCss), Math.round(ana.pieceAlphaCss), Math.round(ana.dist), ana.debug.conf);

  const handle = await page.evaluate(() => {
    const el = document.querySelector('.yidun_control .yidun_slider') || document.querySelector('.yidun_slider');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }).catch(() => null);
  if (!handle) { log('[captcha] 找不到滑块手柄'); return { ok: false, reason: 'no-handle' }; }

  await page.mouse.move(handle.x, handle.y);
  await sleep(rnd(90, 180));
  await page.mouse.down();
  await sleep(rnd(60, 140));

  let cur = 0;
  for (const p of humanTrack(ana.dist)) {
    cur += p.dx;
    await page.mouse.move(handle.x + cur, handle.y + rnd(-0.5, 0.5), { steps: 1 });
    await sleep(p.pause);
  }
  await page.mouse.move(handle.x + ana.dist, handle.y, { steps: 2 });
  await sleep(rnd(150, 280));
  await page.mouse.up();
  await sleep(2000);

  return { ok: true, dist: Math.round(ana.dist), debug: ana.debug };
}

/** 失败后刷新验证码（换一张） */
export async function refreshYidun(page) {
  const ok = await page.evaluate(() => {
    const b = document.querySelector('.yidun_refresh') || document.querySelector('.yidun_top__right');
    if (!b) return false;
    b.click();
    return true;
  }).catch(() => false);
  await sleep(1600);
  return ok;
}

/** 弹层是否在报「验证失败」类提示 */
export async function yidunFailedHint(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.yidun_tips__content, .yidun_tips__text, .yidun_tips');
    if (!el) return '';
    const t = String(el.innerText || '').replace(/\s+/g, '');
    return /失败|重试|错误|请重新/.test(t) ? t.slice(0, 40) : '';
  }).catch(() => '');
}
