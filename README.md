# 浏览器任务执行器（web-automation-toolkit）

![check](https://github.com/dengdengdeng213/web-automation-toolkit/actions/workflows/check.yml/badge.svg)

把「浏览器自动化脚本」做成能长期跑的东西，而不是一次性脚本。四个模块，加起来约 1,100 行、零前端框架、零后端框架。

| 模块 | 文件 | 行数 | 解决什么 |
|---|---|---|---|
| 浏览器自适配 | `src/browser.mjs` | 173 | 自动找到本机 Edge / Chrome，处理 profile 占用与路径问题，注入反检测补丁 |
| 任务执行器 | `src/runner.mjs` | 190 | 任务状态机 + 进度落盘 + 退避重试 + **断点续跑** |
| 验证码交互 | `src/captcha/slider.mjs`<br>`src/captcha/yidun.mjs` | 335<br>231 | canvas 像素匹配定位缺口 + 人类化轨迹（先快后慢、过冲回拉）；易盾拼图滑块 |
| 本地控制台 | `src/server.mjs`<br>`demo/index.html` | 175<br>150 | node 内置 http + SSE 实时推送，不装 express / 不用框架 |

## 快速开始

```bash
npm install          # 只装 playwright-core（用本机已装的浏览器，不下载 Chromium）
node src/server.mjs  # 打开 http://127.0.0.1:7788
```

控制台里点「开始/继续」，就能看到四个步骤依次跑：

1. 打开页面并注入环境
2. 抓取列表 —— **故意 30% 概率失败**，用来演示退避重试（800ms / 2000ms）
3. 逐条处理 —— 500ms × 5，演示实时进度
4. 汇总并落盘

**看断点续跑**：跑到第 3 步时点「停止」，等它退出，再点「开始/继续」——第 1、2 步会显示 `skip`，直接从第 3 步接着跑。`data/state.json` 就是进度文件，可以直接打开看。

```bash
curl http://127.0.0.1:7788/api/state        # 命令行看状态
curl -X POST http://127.0.0.1:7788/api/reset
```

## 设计要点

**1. 为什么进度要落盘，而不是只在内存里**
浏览器任务动辄几十分钟，中途断网/关机是常态。每一步成功就写一次 `state.json`，重启后 `status==='done'` 直接跳过。代价是一次磁盘写，收益是不用重跑。

**2. 为什么失败不能直接放弃**
网络抖动和页面未加载完是两回事。统一走「重试 N 次 + 指数退避」，重试用尽才标 `failed`。真失败时保留 `error` 字段，下次启动能看出是哪一步、什么原因。

**3. 为什么验证码要「找不准就不拖」**
滑块点歪、拖过头的代价不是浪费一次，而是**风控等级提升**（下次直接要求短信验证）。所以 `solveSlideCaptcha()` 在定位不到缺口时返回 `{ ok:false, reason }`，绝不盲拖；轨迹也是按人类特征生成（起步慢、中段快、末端过冲回拉 + 微抖动），而不是匀速直线。

**4. 为什么控制台不用框架**
这类工具的使用者就是开发者本人，装 express + React 只会让部署更麻烦。node 内置 `http` 120 行能搞定静态托管 + REST + SSE，`npm install` 之后直接 `node src/server.mjs` 就能用。

## 目录

```
web-automation-toolkit/
├── src/
│   ├── browser.mjs           浏览器自适配（playwright-core + 本机浏览器）
│   ├── runner.mjs            任务执行器：状态机 / 重试 / 断点续跑
│   ├── server.mjs            零依赖控制台服务（REST + SSE）
│   └── captcha/
│       ├── slider.mjs        滑块验证码：缺口定位 + 人类化轨迹
│       └── yidun.mjs         易盾拼图滑块：图分析 + 拖拽
├── demo/index.html           控制台前端（原生 JS）
├── data/                     运行产物（git 忽略）
└── package.json
```

## 适用边界

- 验证码模块只用于**自研练习页**与**获得授权的测试环境**；不带任何第三方站点的地址、账号或接口。
- 浏览器层用 `playwright-core` + 本机浏览器，不下载 Chromium，装完体积只有几 MB。
- Windows 优先（浏览器探测按 Edge/Chrome 的默认安装路径找），Linux/macOS 需要改 `findBrowser()` 的候选路径。

## License

MIT
