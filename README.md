# gemini-watch

面向 Gemini Web 的模块化本地伴生工具（Tampermonkey 用户脚本 + 本机 Node Relay 服务），采用**核心基座 + 目录自动发现模块**架构，支持 **Linux、macOS 与 Windows**。

## 核心功能

### 1. `# run` 本机命令闭环执行

点击底部浮窗 `+ #run 协议` 注入协议提示后，Gemini 输出带 `# run` 标记的代码块（支持 Linux / macOS Shell 与 Windows PowerShell / Git Bash）时，Relay 会自动在本机执行并将退出码、耗时、工作目录与输出回传给 Gemini（超长输出自动转为附件上传），形成完整的「诊断 → 执行 → 反馈」闭环。

![# run 本机命令闭环执行](docs/images/exec-run.webp)

### 2. 本地仓库一键打包上传

内置「打包仓库」面板，自动记录最近使用与自定义添加的本地仓库路径，支持关键词筛选与多仓库打包上传；默认过滤无关文件以最小体积打包，并可勾选**上传时附带 Patch 交付格式指令**，方便后续自动匹配回填。

![打包本地仓库上传](docs/images/repo-pack.webp)

### 3. Git Patch 自动匹配与安全应用

「应用 Patch」面板自动扫描本地下载目录中的 `*.patch` 文件（也支持直接拖拽 `.patch` 文件到面板），根据补丁头部注释（如 `# repo: <name>`）与文件路径自动匹配目标仓库；内置 `git apply --check` 预检、冲突拦截与本机应用日志去重（自动阻止重复应用），应用完成后支持一键触发 `make all` 验证及自动清理已应用的补丁文件。

![应用 Git Patch 到本地仓库](docs/images/patch-apply.webp)

### 4. 底部浮窗 HUD 与效率增强

- **Task 模式自动允许**（`自动允许 开/关`）：自动确认 Gemini Task 模式下的操作授权提示。
- **实时额度监控**：在状态栏展示 5 小时窗口与周额度消耗百分比及重置时间，点击可展开详情。
- **会话交接（`交接`）**：提取当前会话摘要并自动新开会话注入，便于长任务无缝续接。
- **推理等级快捷键**：支持 `Alt+,` / `Alt+.` 快速切换推理等级。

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

前置：Node.js 18.17+、`pnpm`（或 `npm` / `bun`）、Git，以及 Chrome / Edge / Firefox 浏览器已安装 **Tampermonkey** 扩展（安装链接见下方「浏览器端安装」）。

### 1. 安装依赖并构建验证（全平台通用）

```sh
pnpm install              # 安装构建依赖（esbuild）
pnpm run all              # lint + 构建 dist/gemini-watch.user.js + 全量单测
```

### 2. 启动本机 Relay 服务

#### Windows（默认不开机自启，按需选择）

Windows 下**默认不部署开机自启服务**，可按使用习惯二选一：

- **方式 A：不开机自启（默认推荐）**
  - **前台运行**：直接执行 `pnpm start`（不写入系统计划任务，关闭终端即停止，适合临时使用或调试）。
  - **无黑框后台按需运行**：执行 `pnpm run install-service`（等价于 `node scripts/install.mjs`），在状态目录生成监控脚本 `relay-supervisor.mjs` 并注册按需计划任务 `gemini-watch-relay` 立即启动，**不添加登录自启触发器**（重启电脑后不会自动运行，下次需要时再次运行该命令即可）。
- **方式 B：部署为开机自启服务（可选）**
  - 执行 `node scripts/install.mjs --autostart`（或 `pnpm run install-service -- --autostart`），注册当前用户登录自启计划任务 `gemini-watch-relay`（电池模式不中断、无 72h 限制、异常自动退避重启）。
  - 如需取消开机自启，重新运行 `pnpm run install-service`（降级为按需后台任务）或 `pnpm run uninstall-service`（卸载计划任务，保留状态数据）。

#### Linux / macOS

```sh
pnpm run install-service  # 安装并启动本机后台服务（按平台自动选择 systemd / launchd）
```

> - **Linux**：也支持 `make all`、`./install.sh`（若旧 `chatgpt-watch-relay.service` 占着 8710，改用 `./install.sh --migrate` 或 `node scripts/install.mjs --migrate`）。
> - **macOS**：自动写入 `~/Library/LaunchAgents/local.gemini-watch.relay.plist` 并通过 `launchctl` 加载，自动注入 Homebrew / Node `PATH`。

### 3. 浏览器端安装（Tampermonkey + 本机用户脚本）

1. **安装 Tampermonkey 扩展**（若浏览器尚未安装）：
   - 官网（多浏览器通用）：<https://www.tampermonkey.net/>
   - Chrome：<https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo>
   - Microsoft Edge：<https://microsoftedge.microsoft.com/addons/detail/tampermonkey/iikmkjmpaadaobahmlepeloendndfphd>
   - Firefox：<https://addons.mozilla.org/firefox/addon/tampermonkey/>
2. **安装 / 更新本机服务托管的用户脚本**（确保本机 Relay 已启动后在浏览器打开，Tampermonkey 会自动拦截并弹出安装确认页）：
   - <http://127.0.0.1:8710/gemini-watch.user.js>（如自定义了 `PORT`，请替换为对应端口）
3. **验证服务健康状态**：

```sh
curl -fsS http://127.0.0.1:8710/health
```

### 给 AI Agent 的安装指引

若由 AI Coding Agent（如 Claude Code、Codex、Cursor、Gemini CLI 等）代用户安装本仓库，请按以下约定执行：

1. **先完成构建与校验**：执行 `pnpm install` 与 `pnpm run all`。
2. **Windows 上必须先询问用户是否部署为开机自启服务（默认不开机自启）**：
   - 不要在未询问用户的情况下直接注册 Windows 登录自启任务。
   - 向用户提供明确选择并标明默认项：
     - **不开机自启（默认）**：运行 `pnpm start`（前台运行）或 `pnpm run install-service`（无黑框后台运行，不开启开机自启）。
     - **开机自启（可选）**：运行 `node scripts/install.mjs --autostart`（注册 Windows Task Scheduler 登录自启服务 `gemini-watch-relay`）。
3. **启动并确认 `http://127.0.0.1:8710/health` 返回 `ok: true` 后，一并向用户输出以下两个安装链接**：
   - **Tampermonkey 扩展安装链接**：<https://www.tampermonkey.net/>（Chrome：<https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo> / Edge：<https://microsoftedge.microsoft.com/addons/detail/tampermonkey/iikmkjmpaadaobahmlepeloendndfphd> / Firefox：<https://addons.mozilla.org/firefox/addon/tampermonkey/>）
   - **本机服务用户脚本安装链接**：<http://127.0.0.1:8710/gemini-watch.user.js>（若修改了 `PORT`，替换为实际端口）

## 远程使用技巧（SSH 端口转发）

`gemini-watch` 采用**前后端分离架构**：前端（Tampermonkey 用户脚本）运行在本地浏览器中，固定请求 `http://127.0.0.1:8710`；后端（Node Relay）仅监听本机回环地址 `127.0.0.1:8710`，无需暴露公网端口。

借助这一架构，可以将 Relay 服务部署在远程服务器（如 Linux 开发机、GPU 宿主机或云主机）上，在本地通过 `ssh -L` 端口转发让本地浏览器脚本直接连接远程后端：

```sh
# 将本地 8710 端口转发至远程服务器的 127.0.0.1:8710
ssh -N -L 8710:127.0.0.1:8710 <user>@<remote-host>
```

> 若远程 Relay 通过环境变量自定义了 `PORT`（例如 `18710`），只需调整右侧目标端口：`ssh -N -L 8710:127.0.0.1:18710 <user>@<remote-host>`。

使用建议：

- **避免本地端口冲突**：建立隧道前请确保本机未运行占用 `8710` 的本地 Relay；若本地浏览器尚未安装用户脚本，隧道打通后可直接访问 <http://127.0.0.1:8710/gemini-watch.user.js> 完成安装或更新。
- **全功能远程生效**：隧道连通后，`# run` 命令执行、`打包仓库` 与 `应用 Patch` 均直接作用于远程服务器上的环境与代码仓库。
- **远程应用本地下载的 Patch**：远程模式下，自动扫描读取的是远程服务器上的 `PATCH_SCAN_DIRS`；若 `.patch` 文件下载在本地浏览器目录，直接将其**拖拽到「应用 Patch」面板**即可上传并应用到远程仓库。
- **切换后端后刷新页面**：用户脚本会在当前页面会话内缓存 Relay Token，从本机 Relay 切换到远程 Relay（或更换远程服务器）后，刷新 Gemini 页面即可自动重新拉取对应后端的 Token。

## 平台差异与环境变量

### `# run` 默认 Shell（支持 `EXEC_SHELL` 覆盖）

- **Linux**：默认 `/bin/bash -lc`
- **macOS**：默认登录 Shell（`$SHELL` 为 `zsh`/`bash` 时沿用，否则 `/bin/zsh -lc` 回退 `/bin/bash -lc`）
- **Windows**：默认 PowerShell 优先（`pwsh` 回退 `powershell.exe`，使用 `-EncodedCommand` 与 UTF-8 输出）；如需切换为 Git Bash，可设置 `EXEC_SHELL="C:\Program Files\Git\bin\bash.exe"` 后重新启动服务（`pnpm start`、`pnpm run install-service` 或附加 `--autostart`）。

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
pnpm run install-service    # 安装/重启后台服务（支持 --dry-run / --migrate / --no-build / --autostart / --no-autostart；Windows 默认不开机自启）
pnpm run uninstall-service  # 卸载后台服务（保留状态数据）
```

## 开源协议

本项目采用 [CC BY-NC-SA 4.0（署名-非商业性使用-相同方式共享 4.0 国际）](LICENSE) 开源协议。
