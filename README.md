# gemini-watch

面向 Gemini Web 的模块化本地伴生工具（Tampermonkey 用户脚本 + 本机 Node Relay 服务），采用**核心基座 + 目录自动发现模块**架构，支持 **Linux、macOS 与 Windows**。

## 架构概览

```text
gemini-watch/
├── scripts/
│   ├── build-userscript.mjs      # esbuild 扫描 src/userscript/modules/*/index.mjs 内存虚拟入口打包
│   ├── install.mjs               # 跨平台后台服务安装器（Linux systemd / macOS launchd / Windows Task Scheduler）
│   └── lint.mjs                  # 跨平台 JS 语法检查 + 可选 bash -n / oxlint
├── dist/gemini-watch.user.js     # 构建产物（不入库，由 Relay 托管）
├── src/
│   ├── relay/
│   │   ├── index.mjs             # 服务入口 + 扫描 src/relay/modules/*/index.mjs 自动注册
│   │   ├── core/                 # HTTP 路由、Token 鉴权、/health 聚合、/api/diag、
│   │   │                         # /api/replies 归档 + onReplySaved 总线、repo-registry、跨平台 Shell 执行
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
├── install.sh                    # 兼容入口（转发至 scripts/install.mjs）
└── test/
```

## 快速开始

前置：Node.js 18.17+、`pnpm`（或 `npm` / `bun`）、Git、Chrome / Edge / Firefox 已安装 Tampermonkey。

### Linux / macOS / Windows 通用命令

```sh
pnpm install              # 安装构建依赖（esbuild）
pnpm run all              # lint + 构建 dist/gemini-watch.user.js + 全量单测
pnpm run install-service  # 安装并启动本机后台服务（按平台自动选择 systemd / launchd / Task Scheduler）
```

> - **Linux**：也支持 `make all`、`./install.sh`（若旧 `chatgpt-watch-relay.service` 占着 8710，改用 `./install.sh --migrate` 或 `node scripts/install.mjs --migrate`）。
> - **macOS**：自动写入 `~/Library/LaunchAgents/local.gemini-watch.relay.plist` 并通过 `launchctl` 加载，自动注入 Homebrew / Node `PATH`。
> - **Windows**：自动在状态目录生成无黑框监控脚本 `relay-supervisor.mjs`，并注册当前用户登录自启计划任务 `gemini-watch-relay`（电池模式不中断、无 72h 限制、异常自动退避重启）；如需前台调试可直接运行 `pnpm start`。

然后在浏览器打开以下地址安装或更新用户脚本：

```text
http://127.0.0.1:8710/gemini-watch.user.js
```

验证服务健康状态：

```sh
curl -fsS http://127.0.0.1:8710/health
```

## 平台差异与环境变量

### `# run` 默认 Shell（支持 `EXEC_SHELL` 覆盖）

- **Linux**：默认 `/bin/bash -lc`
- **macOS**：默认登录 Shell（`$SHELL` 为 `zsh`/`bash` 时沿用，否则 `/bin/zsh -lc` 回退 `/bin/bash -lc`）
- **Windows**：默认 PowerShell 优先（`pwsh` 回退 `powershell.exe`，使用 `-EncodedCommand` 与 UTF-8 输出）；如需切换为 Git Bash，可设置 `EXEC_SHELL="C:\Program Files\Git\bin\bash.exe"` 后重新运行 `pnpm run install-service`。

### 多路径环境变量与 Windows 默认适配

- **Linux / macOS**：`EXEC_ALLOWED_ROOTS`、`PACK_ALLOWED_ROOTS`、`PACK_SCAN_ROOTS`、`PATCH_SCAN_DIRS` 支持 `:` 或 `,` 分隔。
- **Windows**：支持 `;` 或 `,` 分隔（避免与 `C:\` 盘符冒号冲突），路径同时支持 `~/...` 与 `~\...`。
- **Windows 非系统盘仓库路径**：未显式配置 `PACK_ALLOWED_ROOTS` / `EXEC_ALLOWED_ROOTS` 时，除用户主目录外默认放行非系统盘（如 `D:\`、`E:\repo\...`），同时保留对系统盘根目录（如 `C:\Windows`）的边界保护。
- **Windows 补丁下载目录**：未显式配置 `PATCH_SCAN_DIRS` 时，自动读取 Chrome / Edge / Brave / Chromium / Vivaldi / Firefox 默认下载目录与 Windows `Downloads` 已知文件夹，再回退至 `~/Downloads`。

## 状态目录与迁移

默认状态目录按平台原生习惯存放（均可通过 `GEMINI_WATCH_STATE_DIR` 覆盖；POSIX 环境下 `XDG_STATE_HOME` 也生效）：

- **Linux**：`~/.local/state/gemini-watch`
- **macOS**：`~/Library/Application Support/gemini-watch`（若升级前已存在 `~/.local/state/gemini-watch` 且新目录不存在，则自动继续沿用旧目录避免配置割裂）
- **Windows**：`%LOCALAPPDATA%\gemini-watch`

目录内文件：

- `token`：本机接口鉴权密钥（请求头 `X-Gemini-Watch-Token`）
- `replies.jsonl`：每轮完成回复的完整 Markdown 归档
- `exec.jsonl`：`# run` 命令执行审计日志
- `diag.jsonl`：前端诊断日志
- `repo-packs.json`：自定义仓库路径与最近打包记录
- `patch-applied.jsonl`：已应用补丁历史记录
- `relay.pid` / `relay.log`：后台服务 PID 与运行日志（macOS / Windows）

如从旧版 `~/.local/state/chatgpt-watch` 迁移并希望保留自定义仓库列表，可手动复制 `repo-packs.json` 至上述状态目录。

## 扩展新模块（零改动主干）

- **Relay 模块**：在 `src/relay/modules/<name>/index.mjs` 导出 `default = { name, order?, register(ctx) }`，启动时自动发现并注册（支持 `ctx.addRoute`、`ctx.onReplySaved`、`ctx.registerHealth`、`ctx.registerService`、`ctx.repos.registerPreset`）。
- **Userscript 模块**：在 `src/userscript/modules/<name>/index.mjs` 导出 `default = { name, order?, descriptionFragment?, register(ctx) }`，执行 `pnpm run build` 自动打包进 `dist/gemini-watch.user.js`（支持 `ctx.hud.registerDockItem`、`ctx.observer.onBeforeReplySend`、`ctx.observer.onReplyComplete`、`ctx.observer.onDomMutation`、`ctx.storage.onStorage`）。
- **本机私有扩展（不入库、不影响共用 `main`）**：
  - 默认自动扫描状态目录下的 `modules/relay/<name>/index.mjs` 与 `modules/userscript/<name>/index.mjs`（支持真实目录或软链接，内部模块请保持自包含、不依赖仓库相对路径）。
  - 也可通过环境变量 `GEMINI_WATCH_EXTRA_RELAY_MODULES` 与 `GEMINI_WATCH_EXTRA_USERSCRIPT_MODULES` 追加更多目录（支持多路径分隔符与 `~`）；安装服务时会自动透传 `GEMINI_WATCH_EXTRA_RELAY_MODULES`。
  - 如需临时禁用外部扩展，设置 `GEMINI_WATCH_NO_EXTERNAL_MODULES=1`。

## 常用命令

```sh
pnpm run build              # 仅打包 Userscript
pnpm run lint               # 跨平台检查全部 JS 语法 + 可选 bash -n / oxlint
pnpm test                   # 执行全量 Node 单测
pnpm run all                # lint + build + test
pnpm run install-service    # 安装/重启后台服务（支持 --dry-run / --migrate / --no-build）
pnpm run uninstall-service  # 卸载后台服务（保留状态数据）
```
