# gemini-watch

面向 Gemini Web 的模块化本地伴生工具（Tampermonkey 用户脚本 + 本机 Node Relay 服务），采用**核心基座 + 目录自动发现模块**架构。

## 架构概览

```text
gemini-watch/
├── scripts/
│   ├── build-userscript.mjs      # esbuild 扫描 src/userscript/modules/*/index.mjs 内存虚拟入口打包
│   └── lint.mjs                  # glob 语法检查 + 可选 oxlint
├── dist/gemini-watch.user.js     # 构建产物（不入库，由 Relay 托管）
├── src/
│   ├── relay/
│   │   ├── index.mjs             # 服务入口 + 扫描 src/relay/modules/*/index.mjs 自动注册
│   │   ├── core/                 # HTTP 路由、Token 鉴权、/health 聚合、/api/diag、
│   │   │                         # /api/replies 归档 + onReplySaved 总线、repo-registry
│   │   └── modules/
│   │       ├── exec/             # POST /api/exec（# run 本机命令执行）
│   │       ├── handoff/          # GET /api/handoff（会话交接摘要）
│   │       ├── repo-pack/        # /api/repos*（本地仓库最小体积打包上传）
│   │       └── patch-apply/      # /api/patches/*（Git Patch 自动匹配、冲突拦截、应用、make all）
│   └── userscript/
│       ├── core/                 # DOM 监听 + onReplyComplete / beforeReplySend、Composer/附件/光标、
│       │                         # Relay 客户端、HUD 外壳（通用 Dock、单活面板、忙锁、Toast）
│       └── modules/
│           ├── auto-approve/     # Task 模式自动允许
│           ├── exec/             # # run 解析、执行、超长转附件与 + #run 协议注入
│           ├── repo-pack/        # 打包仓库面板与自动切换任务模式
│           ├── patch-apply/      # 应用 Patch 面板、拖拽校验与清理
│           ├── handoff/          # 会话交接卡片与自动新开会话注入
│           ├── thinking-level/   # Alt+, / Alt+. 推理等级快捷键
│           └── quota/            # 5h/周额度监控（jSf9Qc RPC）与详情面板
├── systemd/gemini-watch-relay.service
├── install.sh
└── test/
```

## 快速开始

前置：Node.js 18+、`pnpm`（或 `bun`）、Chrome / Firefox 已安装 Tampermonkey。

```sh
pnpm install            # 安装构建依赖（esbuild）
make all                # 构建 dist/gemini-watch.user.js + lint + 全量单测
./install.sh            # 安装/重启 systemd user unit（若旧 chatgpt-watch-relay 占着 8710，改用 ./install.sh --migrate）
```

然后在浏览器打开以下地址安装或更新用户脚本：

```text
http://127.0.0.1:8710/gemini-watch.user.js
```

验证服务健康状态：

```sh
curl -fsS http://127.0.0.1:8710/health | jq
```

## 状态目录与迁移

默认状态目录为 `~/.local/state/gemini-watch`（可通过 `GEMINI_WATCH_STATE_DIR` 或 `XDG_STATE_HOME` 覆盖）：

- `token`：本机接口鉴权密钥（`0600`，请求头 `X-Gemini-Watch-Token`）
- `replies.jsonl`：每轮完成回复的完整 Markdown 归档
- `exec.jsonl`：`# run` 命令执行审计日志
- `diag.jsonl`：前端诊断日志
- `repo-packs.json`：自定义仓库路径与最近打包记录
- `patch-applied.jsonl`：已应用补丁历史记录

如从旧版 `~/.local/state/chatgpt-watch` 迁移并希望保留自定义仓库列表，可手动复制：

```sh
mkdir -p ~/.local/state/gemini-watch
cp ~/.local/state/chatgpt-watch/repo-packs.json ~/.local/state/gemini-watch/repo-packs.json
```

## 扩展新模块（零改动主干）

- **Relay 模块**：在 `src/relay/modules/<name>/index.mjs` 导出 `default = { name, order?, register(ctx) }`，启动时自动发现并注册（支持 `ctx.addRoute`、`ctx.onReplySaved`、`ctx.registerHealth`、`ctx.registerService`、`ctx.repos.registerPreset`）。
- **Userscript 模块**：在 `src/userscript/modules/<name>/index.mjs` 导出 `default = { name, order?, descriptionFragment?, register(ctx) }`，执行 `make build` 自动打包进 `dist/gemini-watch.user.js`（支持 `ctx.hud.registerDockItem`、`ctx.observer.onBeforeReplySend`、`ctx.observer.onReplyComplete`、`ctx.observer.onDomMutation`、`ctx.storage.onStorage`）。

## 常用命令

```sh
make build              # 仅打包 Userscript
make lint               # 检查全部 JS 语法 + install.sh + oxlint（若已安装）
make test               # 构建并执行 node --test test/*.test.mjs
make deploy             # 构建、部署 systemd 服务并检查 /health
./install.sh --uninstall
```
