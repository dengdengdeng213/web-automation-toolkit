/**
 * runner.mjs —— 可断点续跑的任务执行器
 * ============================================================================
 * 解决的问题：浏览器自动化任务（登录 → 遍历列表 → 逐项处理）单次跑几十分钟，
 * 中途断网、关机、进程被杀都很常见。跑到一半全丢、下次从头再来，是最浪费时间的坑。
 *
 * 做法：
 *   1. 把每个步骤的结果落盘（data/state.json），成功就落，失败也落（带 attempts / error）
 *   2. 每次启动先读回状态，status === 'done' 的步骤直接 skip
 *   3. 失败步骤按退避重试（默认 1s / 3s），重试用尽标记 failed，可选择继续还是中止
 *   4. 状态变化通过事件广播出去，本地控制台（server.mjs）用 SSE 实时显示
 *
 * 用法：
 *   const runner = new TaskRunner({
 *     name: 'demo',
 *     stateFile: 'data/state.json',
 *     steps: [
 *       { id: 'login',  run: async (ctx) => { ... } },
 *       { id: 'collect', run: async (ctx) => { ... } },
 *     ],
 *   });
 *   await runner.run({ resume: true });
 */

import fs from 'fs';
import path from 'path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TaskRunner {
  /**
   * @param {object} opts
   * @param {string} opts.name       任务名，写进状态文件便于区分
   * @param {string} opts.stateFile  状态文件路径
   * @param {Array<{id:string,title?:string,run:(ctx:any)=>Promise<any>}>} opts.steps
   * @param {number} [opts.retries=2]      失败重试次数
   * @param {number[]} [opts.backoff=[1000,3000]] 每次重试前等待毫秒
   * @param {boolean} [opts.stopOnError=true] 重试用尽后是否中止整个任务
   * @param {(m:string)=>void} [opts.log]
   */
  constructor({ name, stateFile, steps, retries = 2, backoff = [1000, 3000], stopOnError = true, log = console.log }) {
    if (!steps || !steps.length) throw new Error('steps 不能为空');
    this.name = name;
    this.stateFile = stateFile;
    this.steps = steps;
    this.retries = retries;
    this.backoff = backoff;
    this.stopOnError = stopOnError;
    this.log = log;
    this.stopped = false;
    this.running = false;
    this.listeners = new Set();
    this.state = this.#blank();
  }

  #blank() {
    return {
      version: 1,
      name: this.name,
      status: 'idle', // idle | running | done | failed | stopped
      startedAt: null,
      updatedAt: null,
      steps: Object.fromEntries(
        this.steps.map((s) => [s.id, { title: s.title || s.id, status: 'pending', attempts: 0, ms: 0, error: '', finishedAt: null }])
      ),
    };
  }

  /** 读回上次进度；文件不存在或版本不符就当新任务 */
  load() {
    try {
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      const prev = JSON.parse(raw);
      if (prev.version === 1 && prev.name === this.name && prev.steps) {
        for (const s of this.steps) {
          if (prev.steps[s.id]) Object.assign(this.state.steps[s.id], prev.steps[s.id]);
        }
        this.state.status = 'idle';
        this.log(`[resume] 读回进度：${this.#doneCount()}/${this.steps.length} 步已完成`);
      }
    } catch {
      /* 没有历史状态，正常首次运行 */
    }
    return this;
  }

  #save() {
    this.state.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
  }

  #doneCount() {
    return Object.values(this.state.steps).filter((s) => s.status === 'done').length;
  }

  /** 订阅事件：{type, stepId?, title?, status?, error?, ms?} */
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  #emit(ev) {
    const payload = { ...ev, at: new Date().toISOString() };
    for (const fn of this.listeners) {
      try {
        fn(payload);
      } catch {
        /* 监听器出错不影响任务 */
      }
    }
  }

  stop() {
    this.stopped = true;
    this.log('[stop] 收到停止信号，当前步骤结束后退出');
  }

  reset() {
    this.state = this.#blank();
    this.#save();
    this.#emit({ type: 'reset' });
  }

  /**
   * 跑一遍。resume=true 时跳过已完成步骤。
   */
  async run({ resume = true } = {}) {
    if (this.running) throw new Error('任务正在运行');
    this.running = true;
    this.stopped = false;
    this.state.status = 'running';
    this.state.startedAt = this.state.startedAt || new Date().toISOString();
    this.#save();
    this.#emit({ type: 'run:start', status: 'running' });

    const ctx = { name: this.name, log: this.log };
    let failed = false;

    for (const step of this.steps) {
      const st = this.state.steps[step.id];

      if (resume && st.status === 'done') {
        this.#emit({ type: 'step:skip', stepId: step.id, title: st.title });
        continue;
      }
      if (this.stopped) break;

      st.status = 'running';
      st.attempts = 0;
      this.#save();
      this.#emit({ type: 'step:start', stepId: step.id, title: st.title });

      let ok = false;
      const t0 = Date.now();
      while (st.attempts <= this.retries) {
        st.attempts += 1;
        try {
          await step.run(ctx);
          ok = true;
          break;
        } catch (e) {
          st.error = String((e && e.message) || e).slice(0, 300);
          this.#emit({ type: 'step:retry', stepId: step.id, title: st.title, error: st.error, attempt: st.attempts });
          if (st.attempts <= this.retries) {
            const wait = this.backoff[Math.min(st.attempts - 1, this.backoff.length - 1)];
            this.log(`[retry] ${step.id} 第 ${st.attempts} 次失败：${st.error}；${wait}ms 后重试`);
            await sleep(wait);
          }
        }
      }

      st.ms = Date.now() - t0;
      st.finishedAt = new Date().toISOString();
      if (ok) {
        st.status = 'done';
        st.error = '';
        this.#save();
        this.#emit({ type: 'step:done', stepId: step.id, title: st.title, ms: st.ms });
      } else {
        st.status = 'failed';
        this.#save();
        failed = true;
        this.#emit({ type: 'step:failed', stepId: step.id, title: st.title, error: st.error });
        if (this.stopOnError) break;
      }
    }

    this.running = false;
    const allDone = this.#doneCount() === this.steps.length;
    this.state.status = failed ? 'failed' : this.stopped ? 'stopped' : allDone ? 'done' : 'idle';
    this.#save();
    this.#emit({ type: 'run:end', status: this.state.status, done: this.#doneCount(), total: this.steps.length });
    return this.state;
  }
}

export default TaskRunner;
