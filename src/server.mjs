/**
 * server.mjs —— 零依赖本地控制台
 * ============================================================================
 * 只用 node 内置 http / fs，不装 express、不装前端框架：
 *   GET  /                demo 控制台（demo/index.html）
 *   GET  /api/state       当前任务状态（可直接 curl）
 *   POST /api/start       开始 / 继续（自动跳过已完成步骤）
 *   POST /api/stop        请求停止
 *   POST /api/reset       清空进度
 *   GET  /api/events      SSE，实时推送步骤状态
 *
 * 这里的 4 个演示步骤故意设计成：
 *   - 第 2 步有 30% 概率失败 → 演示退避重试
 *   - 第 3 步慢 2.5 秒 → 演示前端实时进度
 *   - 中断后重新 start → 演示断点续跑（已完成的不重跑）
 *
 * 跑：node src/server.mjs      然后打开 http://127.0.0.1:7788
 */

import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { TaskRunner } from './runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 7788);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (a, b) => a + Math.random() * (b - a);

// ---------------- 演示任务 ----------------
const runner = new TaskRunner({
  name: 'demo',
  stateFile: path.join(ROOT, 'data', 'state.json'),
  retries: 2,
  backoff: [800, 2000],
  steps: [
    {
      id: 'open',
      title: '① 打开页面并注入环境',
      run: async ({ log }) => {
        await sleep(jitter(300, 700));
        log('[step] 页面就绪');
      },
    },
    {
      id: 'collect',
      title: '② 抓取列表（含 30% 随机失败，演示重试）',
      run: async ({ log }) => {
        await sleep(jitter(400, 900));
        if (Math.random() < 0.3) throw new Error('网络抖动：列表接口 5xx（演示用，非真实）');
        log('[step] 抓到 12 条');
      },
    },
    {
      id: 'process',
      title: '③ 逐条处理（每轮 500ms × 5）',
      run: async ({ log }) => {
        for (let i = 1; i <= 5; i++) {
          await sleep(500);
          log(`[step] 处理 ${i}/5`);
        }
      },
    },
    {
      id: 'report',
      title: '④ 汇总并落盘',
      run: async ({ log }) => {
        await sleep(jitter(200, 500));
        log('[step] 已写入 data/result.json');
      },
    },
  ],
}).load();

// ---------------- SSE 客户端 ----------------
const clients = new Set();
runner.on((ev) => {
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) {
    try {
      res.write(line);
    } catch {
      clients.delete(res);
    }
  }
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'demo/index.html' : urlPath.replace(/^\/+/, '');
  const file = path.resolve(ROOT, rel);
  if (!file.startsWith(ROOT)) return json(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) return json(res, 404, { error: 'not found', path: rel });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (url.pathname === '/api/state') return json(res, 200, runner.state);

  if (url.pathname === '/api/start' && req.method === 'POST') {
    if (runner.running) return json(res, 409, { error: '已在运行中' });
    runner.run({ resume: true }).catch((e) => console.error('[run] 异常', e));
    return json(res, 202, { ok: true });
  }

  if (url.pathname === '/api/stop' && req.method === 'POST') {
    runner.stop();
    return json(res, 202, { ok: true });
  }

  if (url.pathname === '/api/reset' && req.method === 'POST') {
    if (runner.running) return json(res, 409, { error: '运行中不能重置' });
    runner.reset();
    return json(res, 200, { ok: true });
  }

  if (url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ type: 'hello', state: runner.state })}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  return serveStatic(res, url.pathname);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`控制台已启动： http://127.0.0.1:${PORT}`);
  console.log(`状态文件： ${path.relative(ROOT, runner.stateFile)}`);
});
