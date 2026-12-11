# gemini-watch

主要面向 **Linux** 桌面用户的 Gemini Web 模块化本地伴生工具（Tampermonkey 用户脚本 + 本机 Node Relay 服务），采用**核心基座 + 目录自动发现模块**架构，支持同时连接多个不同端口的本地/远程 Relay 后端。

> **适用平台建议**
> - **Linux（主要支持平台）**：面向 Linux 桌面开发工作流设计，推荐直接部署本机 Relay + 浏览器用户脚本。
> - **Windows / macOS**：**仅在需要「本地浏览器网页作前端 + 云主机 / 另一台机器作后端」**（通过 SSH 端口转发连接远端开发机或云主机）时推荐使用；如无此跨机协作场景，**优先推荐使用官方桌面端 [Gemini Desktop](https://gemini.google/desktop/)**。

## 核心功能

### 1. `# run` 本机命令闭环执行

点击底部浮窗 `+ #run 协议` 注入协议提示后，Gemini 输出带 `# run` 标记的代码块时，Relay 会自动在目标机器执行并将退出码、耗时、工作目录与输出回传给 Gemini（超长输出自动转为附件上传），形成完整的「诊断 → 执行 → 反馈」闭环。

![# run 本机命令闭环执行](docs/images/exec-run.webp)

### 2. 本地仓库一键打包上传

内置「打包仓库」面板，自动记录最近使用与自定义添加的仓库路径，支持关键词筛选与多仓库打包上传；默认过滤无关文件以最小体积打包，并可勾选**上传时附带 Patch 交付格式指令**，方便后续自动匹配回填。

![打包本地仓库上传](docs/images/repo-pack.webp)

### 3. Git Patch 自动匹配与安全应用

「应用 Patch」面板自动扫描目标机器下载目录中的 `*.patch` 文件（也支持从本地浏览器直接拖拽 `.patch` 文件到面板），根据补丁头部注释（如 `# repo: <name>`）与文件路径自动匹配目标仓库；内置 `git apply --check` 预检、冲突拦截与本机应用日志去重（自动阻止重复应用），应用完成后支持一键触发 `make all` 验证及自动清理已应用的补丁文件。

![应用 Git Patch 到本地仓库](docs/images/patch-apply.webp)

### 4. 多端口后端并行与按会话绑定

底部浮窗内置**后端切换与管理面板**，支持同时接入多个运行在 `127.0.0.1:<port>` 的 Relay 实例（例如本机 `:8710` 与多台云主机/开发机的 SSH 转发端口 `:8711`、`:8712`）：

- **按会话独立绑定**：每个 Gemini 会话可独立绑定不同后端，未绑定时自动回退至全局默认后端；多开标签页并行操作不同机器互不干扰，重开历史会话也会自动恢复对应后端。
- **在线探测与机器识别**：打开面板自动并发探测所有已配置端口的 `/health`，展示在线状态与后端上报的 `hostname`、`platform` 与自定义 `label`（环境变量 `GEMINI_WATCH_LABEL`）。
- **按端口 Token 隔离与无缝切换**：各端口 Token 独立缓存，切换后端无需刷新页面，自动同步刷新已打开的仓库/Patch 面板；多后端或非默认端口下，`# run` 执行状态与回退卡片会自动标注目标后端以防误操作。

### 5. 底部浮窗 HUD 与效率增强

- **Task 模式自动允许**（`自动允许 开/关`）：自动确认 Gemini Task 模式下的操作授权提示。
- **实时额度监控**：在状态栏展示 5 小时窗口与周额度消耗百分比及重置时间，点击可展开详情。
- **会话交接（`交接`）**：提取当前会话摘要并自动新开会话注入，便于长任务无缝续接。
- **推理等级快捷键**：支持 `Alt+,` / `Alt+.` 快速切换推理等级。

## 架构概览

```text
gemini-watch/
├── scripts/
│   ├── build-userscript.mjs      # esbuild 扫描 src/userscript/modules/*/index.mjs 内存虚拟入口打包
│   ├── install.mjs               # 后台服务安装器（主推 Linux systemd；兼容 macOS launchd / Windows Task Scheduler）
│   └── lint.mjs                  # 跨平台 JS 语法检查 + 可选 bash -n / oxlint
├── dist/gemini-watch.user.js     # 构建产物（不入库，由 Relay 托管）
├── src/
│   ├── relay/
│   │   ├── index.mjs             # 服务入口 + 扫描 src/relay/modules/*/index.mjs 自动注册
│   │   ├── core/                 # HTTP 路由、Token 鉴权、/health 聚合（含 hostname/platform/label）、
│   │   │                         # /api/diag、/api/replies 归档 + onReplySaved 总线、repo-registry、Shell 执行
│   │   └── modules/
│   │       ├── exec/             # POST /api/exec（# run 命令执行）
│   │       ├── handoff/          # GET /api/handoff（会话交接摘要）
│   │       ├── repo-pack/        # /api/repos*（仓库最小体积打包上传）
│   │       └── patch-apply/      # /api/patches/*（Git Patch 自动匹配、冲突拦截、应用、make all）
│   └── userscript/
│       ├── core/                 # DOM 监听 + onReplyComplete / beforeReplySend、Composer/附件/光标、
│       │                         # 多端口 Relay 客户端（按会话绑定 + 按端口 Token 隔离）、HUD 外壳
│       └── modules/
│           ├── backends/         # 多端口后端切换与健康探测面板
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

### 1. 安装依赖并构建验证

```sh
pnpm install              # 安装构建依赖（esbuild）
pnpm run all              # lint + 构建 dist/gemini-watch.user.js + 全量单测
```

### 2. 启动 Relay 服务

#### Linux（主要目标平台，systemd 用户服务）

```sh
pnpm run install-service  # 安装并启动 systemd 用户服务 gemini-watch-relay.service
```

> 也支持 `make all`、`./install.sh`（若旧 `chatgpt-watch-relay.service` 占着 8710，改用 `./install.sh --migrate` 或 `node scripts/install.mjs --migrate`）。如需在远程 Linux 主机上用不同端口或标识区分多台后端，可配合环境变量 `PORT` 与 `GEMINI_WATCH_LABEL` 启动。

#### Windows / macOS 说明

> **再次提示**：Windows 与 macOS 用户若无「浏览器网页作前端 + 云主机/另一台机器作后端」需求，**请优先使用 [Gemini Desktop](https://gemini.google/desktop/)**。
> 若你是在 Windows / macOS 浏览器中连接远端 Linux 主机，只需在远端 Linux 部署 Relay、本机建立 SSH 端口转发并安装浏览器用户脚本，**无需在 Windows / macOS 本机部署 Relay**。

仅在确需把 Windows / macOS 本机也作为后端节点时，可按需启动：

- **macOS**：执行 `pnpm run install-service`，自动写入 `~/Library/LaunchAgents/local.gemini-watch.relay.plist` 并通过 `launchctl` 加载（自动注入 Homebrew / Node `PATH`）。
- **Windows（默认不开机自启，按需选择）**：
  - **不开机自启（默认推荐）**：前台运行 `pnpm start`，或运行 `pnpm run install-service` 注册按需无黑框后台任务 `gemini-watch-relay`（不添加登录自启触发器）。
  - **开机自启（可选）**：运行 `node scripts/install.mjs --autostart`（或 `pnpm run install-service -- --autostart`）；如需取消，重新运行 `pnpm run install-service` 或 `pnpm run uninstall-service`。

### 3. 浏览器端安装（Tampermonkey + 用户脚本）

1. **安装 Tampermonkey 扩展**（若浏览器尚未安装）：
   - 官网（多浏览器通用）：<https://www.tampermonkey.net/>
   - Chrome：<https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo>
   - Microsoft Edge：<https://microsoftedge.microsoft.com/addons/detail/tampermonkey/iikmkjmpaadaobahmlepeloendndfphd>
   - Firefox：<https://addons.mozilla.org/firefox/addon/tampermonkey/>
2. **安装 / 更新 Relay 托管的用户脚本**（确保本机 Relay 或 SSH 隧道已连通后在浏览器打开，Tampermonkey 会自动拦截并弹出安装确认页）：
   - <http://127.0.0.1:8710/gemini-watch.user.js>（如自定义了 `PORT` 或转发端口，请替换为对应端口）
3. **验证服务健康状态**：

```sh
curl -fsS http://127.0.0.1:8710/health
```

### 给 AI Agent 的安装指引

若由 AI Coding Agent（如 Claude Code、Codex、Cursor、Gemini CLI 等）代用户安装本仓库，请按以下约定执行：

1. **先确认平台与场景**：若用户处于 Windows 或 macOS 且仅需本机使用（无「网页前端 + 云主机/另一台机器后端」需求），先提醒用户优先考虑官方 [Gemini Desktop](https://gemini.google/desktop/)，确认仍需本机安装后再继续。
2. **完成构建与校验**：执行 `pnpm install` 与 `pnpm run all`。
3. **按平台部署服务**：
   - **Linux**：直接运行 `pnpm run install-service`。
   - **Windows 上必须先询问用户是否部署为开机自启服务（默认不开机自启）**：
     - **不开机自启（默认）**：运行 `pnpm start`（前台运行）或 `pnpm run install-service`（无黑框后台运行，不开启开机自启）。
     - **开机自启（可选）**：运行 `node scripts/install.mjs --autostart`（注册 Windows Task Scheduler 登录自启服务 `gemini-watch-relay`）。
4. **启动并确认 `http://127.0.0.1:8710/health` 返回 `ok: true` 后，一并向用户输出以下两个安装链接**：
   - **Tampermonkey 扩展安装链接**：<https://www.tampermonkey.net/>（Chrome：<https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo> / Edge：<https://microsoftedge.microsoft.com/addons/detail/tampermonkey/iikmkjmpaadaobahmlepeloendndfphd> / Firefox：<https://addons.mozilla.org/firefox/addon/tampermonkey/>）
   - **用户脚本安装链接**：<http://127.0.0.1:8710/gemini-watch.user.js>（若修改了 `PORT`，替换为实际端口）

## 远程使用与多后端并行（SSH 端口转发）

`gemini-watch` 采用**前后端分离架构**：前端（Tampermonkey 用户脚本）运行在本地浏览器中，通过回环地址 `127.0.0.1:<port>` 与一个或多个后端通信；每个 Relay 仅监听各自机器的 `127.0.0.1`，无需暴露公网端口。

借助这一架构，你可以让**本机后端与多台远程服务器（Linux 开发机、GPU 宿主机或云主机）同时在线**，分别映射到不同的本地端口：

```sh
# 本机 Relay 保持默认 8710（若本地是 Windows/macOS 且仅连远端，也可直接把远端映射到 8710）
# 将远端云主机 A 的 8710 映射到本地 8711
ssh -N -L 8711:127.0.0.1:8710 <user>@<cloud-host-a>

# 将远端 GPU 开发机 B 的 8710 映射到本地 8712
ssh -N -L 8712:127.0.0.1:8710 <user>@<gpu-host-b>
```

> 若远端 Relay 通过环境变量自定义了 `PORT`（例如 `18710`），调整右侧目标端口即可：`ssh -N -L 8711:127.0.0.1:18710 <user>@<remote-host>`。
> 建议在各台后端设置 `GEMINI_WATCH_LABEL`（如 `GEMINI_WATCH_LABEL=gpu-box`），`/health` 会自动上报 `label`、`hostname` 与 `platform`，方便在前端面板中一目了然地识别目标机器。

使用建议：

- **在 HUD 中管理多后端**：点击底部 Dock 最左侧的后端按钮（默认显示 `8710`），在弹出面板中添加 `8711`、`8712` 及可选别名；打开面板时会自动探测所有端口的健康状态。
- **按会话独立绑定**：在不同 Gemini 标签页/会话中分别切换至不同后端，互不干扰；未手动绑定的会话自动使用「全局默认」后端。切换后 Token 按端口隔离，**无需刷新页面**，已打开的「打包仓库 / 应用 Patch」面板会自动刷新并清空旧选中项。
- **全功能远程生效**：隧道连通后，`# run` 命令执行、`打包仓库` 与 `应用 Patch` 均直接作用于当前会话所绑定后端对应的机器环境与代码仓库。
- **远程应用本地下载的 Patch**：远程模式下，自动扫描读取的是远端服务器上的 `PATCH_SCAN_DIRS`；若 `.patch` 文件下载在本地浏览器目录，直接将其**拖拽到「应用 Patch」面板**即可上传并应用到远程仓库。

## 平台差异与环境变量

### 后端身份与端口环境变量

- `PORT`：Relay 监听端口（默认 `8710`）。
- `GEMINI_WATCH_LABEL`：可选后端显示标签（最长 64 字符），随 `GET /health` 的 `label` 字段返回，与 `hostname`、`platform` 一同用于前端多后端面板识别。

### `# run` 默认 Shell（支持 `EXEC_SHELL` 覆盖）

- **Linux（默认主线）**：默认 `/bin/bash -lc`
- **macOS**：默认登录 Shell（`$SHELL` 为 `zsh`/`bash` 时沿用，否则 `/bin/zsh -lc` 回退 `/bin/bash -lc`）
- **Windows**：默认 PowerShell 优先（`pwsh` 回退 `powershell.exe`，使用 `-EncodedCommand` 与 UTF-8 输出）；如需切换为 Git Bash，可设置 `EXEC_SHELL="C:\Program Files\Git\bin\bash.exe"` 后重新启动服务。

### 多路径环境变量与平台默认适配

- **Linux / macOS**：`EXEC_ALLOWED_ROOTS`、`PACK_ALLOWED_ROOTS`、`PACK_SCAN_ROOTS`、`PATCH_SCAN_DIRS` 支持 `:` 或 `,` 分隔。
- **Windows**：支持 `;` 或 `,` 分隔（避免与 `C:\` 盘符冒号冲突），路径同时支持 `~/...` 与 `~\...`；未显式配置允许根目录时默认放行非系统盘并保留系统盘边界保护，未配置 `PATCH_SCAN_DIRS` 时自动读取主流浏览器下载目录与系统 Downloads 文件夹。

## 状态目录与迁移

默认状态目录按平台原生习惯存放（均可通过 `GEMINI_WATCH_STATE_DIR` 覆盖；POSIX 环境下 `XDG_STATE_HOME` 也生效）：

- **Linux**：`~/.local/state/gemini-watch`
- **macOS**：`~/Library/Application Support/gemini-watch`（若升级前已存在 `~/.local/state/gemini-watch` 且新目录不存在，则自动继续沿用旧目录）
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
- **Userscript 模块**：在 `src/userscript/modules/<name>/index.mjs` 导出 `default = { name, order?, descriptionFragment?, register(ctx) }`，执行 `pnpm run build` 自动打包进 `dist/gemini-watch.user.js`（支持 `ctx.hud.registerDockItem`、`ctx.observer.onBeforeReplySend`、`ctx.observer.onReplyComplete`、`ctx.observer.onDomMutation`、`ctx.storage.onStorage`、`ctx.onBackendChange`）。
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
