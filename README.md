# omp_see

一个给 [oh-my-pi (omp)](https://github.com/can1357/oh-my-pi) 使用的本地用量面板：通过透明置顶浮窗和完整面板，汇总多个 omp 会话的 token、费用、任务和模型信息。

多个会话共享一个 Electron 浮窗和本地聚合服务，默认只监听 `127.0.0.1`。浮窗提供简洁模式、标准模式和会话明细；Windows 上支持桌面玻璃效果。

## 架构

- **一个聚合服务**：`src/standalone.ts`，默认 `127.0.0.1:7317`，由第一个 omp 会话/`/dashboard` 以独立进程拉起，omp 退出后仍保留。
- **一个 HUD 窗口**：Electron 单实例（按端口固定 userData），其他 omp 会话再次启动时只会聚焦已有窗口，不会多开。
- **多会话来源**：定期通过 `omp stats --summary` 同步 `stats.db`，再按消息 ID 合并最近更新的会话记录；今日统计使用本地自然日。
- 扩展本身只负责“确保聚合服务 + HUD 存在”，不再为每个会话单独起服务。

## 安装 / 运行

需要已安装 Git、[Bun](https://bun.sh/) 和可在命令行运行的 omp。Windows 是主要验证平台；其他平台的透明和玻璃效果取决于系统合成器。

```bash
git clone https://github.com/kindness314/omp_see.git
cd omp_see
bun install            # 首次安装会下载 Electron 二进制
omp plugin link .      # 将当前目录链接为用户级 omp 插件
```

在已打开的 omp 会话中执行 `/reload-plugins`，或重新启动 omp，使插件生效。

在 omp 里：

- 默认不自动打开浮窗；会话加载插件后会连接共享服务，以接收模型目录刷新。
- 任意会话执行 `/dashboard` 手动打开/聚焦浮窗。
- 关闭浮窗只关窗口；聚合服务保留，下次 `/dashboard` 立即恢复。omp 会话退出不会关闭共享窗口。

完整面板：`http://127.0.0.1:7317/`（点击浮窗右上角“完整面板”在浏览器中打开）。

## 浮窗内容

**紧凑态（宽约 412）**

- 右上角可打开完整面板；服务地址位于展开后的“链路”中
- **今日全部会话**汇总：tokens、费用、会话数、请求数与任务调用次数；有可用数据时显示速度与子智能体数
- 标准模式也展示与简洁模式相同的打开会话状态统计，并保留费用、模型和会话明细。
- 会话入口显示最近 30 分钟和最近 5 分钟有更新的会话数，点击查看会话明细；更新不等同于进程仍在运行
- Windows 优先使用 `electron-liquid-glass` 的原生 DirectX 实时桌面折射；模块不可用时使用 WebGL 桌面采集。画面只在本机处理。截图和录屏对玻璃层的可见性取决于捕获方式，跨显示器边界时背景取浮窗主要所在的显示器。
- 当前模型下拉在中央汇总模式只读；“刷新目录”会通知已连接的会话重新加载目录，不改变当前选择的模型。
- 顶部图标提供简洁模式、完整面板、置顶、收起到屏幕边缘和关闭；标题栏可拖动，拖动期间原生玻璃暂时隐藏。
- 默认打开简洁模式，约 300 × 118，显示已打开会话的最近一轮状态（已完成、待处理、进行中、有问题）及全部会话今日 tokens；可用左上方模式按钮切换到标准模式。状态根据会话记录推测，进行中不代表实时进程状态；尚未写入会话文件的新会话无法识别，记录不足时显示未知。
- 收起后在所在显示器左右边缘显示 OMP 标签，点击恢复；当前模式保持不变。

**展开态（宽约 432，超出屏幕会裁剪为工作区高度）**

- **会话**：近期会话列表显示累计用量、费用、请求数及最近更新时间。点击任意会话查看：
  - 按“今日”和“累计”分组的用量、请求和费用，以及累计工具、任务与错误数
  - 可展开的模型用量与工具调用明细
  - 会话文件路径（可复制）
- **子智能体**：本进程实时名单（状态、当前工具）、并发 / 递归深度 / structured / prewalk 设置（写 `config.yml`）
- **模型**：`modelRoles` 角色映射编辑（写 `config.yml`）
- **供应商**：供应商目录概览（含 baseUrl）、`omp models refresh`、按 provider/model 写 `modelOverrides`（保留注释 + 自动备份）
- **链路**：服务地址、完整面板地址、会话/模式/PID、SSE 状态、运行时长，以及 `models.yml` / `config.yml` / `stats.db` 路径，均可一键复制

完整面板还提供：今日 SQL 聚合、模型目录搜索/类型过滤、agent 定义（user/project/bundled）的模型覆盖与禁用、provider 新增/更新、模型条目新增。

## 数据来源

| 数据 | 来源 | 刷新 |
| --- | --- | --- |
| 今日用量与费用估算 | `stats.db` 与最近 30 分钟更新的会话 JSONL，按会话路径及消息 ID 去重 | 启动时及每 60 秒同步数据库；实时记录约 3 秒缓存 |
| tokens 口径 | 输入、输出、缓存读取、缓存写入之和 | 与 omp 的输入加输出统计口径不同 |
| 费用口径 | 会话记录中的模型价格估算；有 token 但零费用的请求可能免费或未报价 | 不是供应商实际账单；`*` 表示估算不完整 |
| 会话标题/cwd | 会话 JSONL 头部（`type:"session"` / `type:"title"`） | 按文件 mtime 缓存 |
| 子智能体实时名单 | 当前进程事件；独立汇总模式无法获取其他进程的实时名单 | 汇总模式显示 `—` |
| 今日入库统计、60 分钟曲线 | `~/.omp/stats.db` | 1.2s 缓存 |
| 模型目录 / 可用模型 | 独立执行 `omp models --json --no-extensions`，读取共享目录及 `models.yml` | 60s / 手动刷新；不含会话扩展注册的模型 |
| `modelRoles`、`task.*` | `omp config list --json`（回退读 `config.yml`） | 60s |
| 供应商与自定义模型 | `~/.omp/agent/models.yml` | 1.5s 缓存 |
| Agent 定义 | `.omp/agents/*.md`、`~/.omp/agent/agents/*.md`、内置列表 | 随完整快照 |

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `OMP_HUD=0` | 不启动浮窗（仍可用 `/dashboard` 起服务） |
| `OMP_DASHBOARD_AUTOSTART=1` | 显式开启 session_start 自动启动；默认关闭 |
| `OMP_DASHBOARD_PORT=7317` | 共享服务监听端口；被占用时不会自动切换端口 |
| `OMP_HUD_DEBUG_PORT=9333` | 给 Electron 开 CDP 调试端口（仅调试） |
| `OMP_HUD_DEBUG=1` | 继承 Electron 的 stdout/stderr（会污染 TUI，仅调试） |
| `OMP_DASHBOARD_MODELS_FILE` / `_CONFIG_FILE` / `_STATS_DB` | 覆盖路径（测试用） |

## 写入与安全

- 所有设置写入走 `omp config set`；模型角色/子智能体覆盖对后续 spawn 生效，运行中的子代理不变。
- `models.yml` 使用 `yaml` AST 修改并自动备份；对已有模型补充字段时保留未提交的覆盖字段。避免同时从多个界面或其他程序修改该文件。
- 服务只绑定 `127.0.0.1` 并校验 `Host`；带 `Origin` 的 POST 必须来自面板自身。本机其他用户或程序仍可在不发送 `Origin` 的情况下访问服务，不应将其作为权限隔离。
- 浮窗内不会显示明文 API key，只显示 key 类型/环境变量名；供应商表单中的 apiKey 留空表示不修改。

## 已知边界

- 数据库同步期间或同步失败时，今日数字可能不完整，浮窗会提示同步状态。实时补充仅扫描最近 30 分钟更新的最多 12 个记录，其他记录依赖下一次数据库同步。
- 当前“会话数”和近期列表按记录文件统计，子智能体记录也可能被计作独立会话；用量汇总仍包含这些记录。
- 子智能体实时名单覆盖本进程主线程；worker thread 或其他 omp 进程中的子代理只体现在 `stats.db` 的“近 10 分钟”计数。
- 面板刷新共享模型目录后会通知同一配置目录下已连接的运行中会话，并反馈同步结果。更新插件前已打开的会话需要先执行 `/reload-plugins` 或重启；关闭的会话下次打开时加载目录。刷新不会切换当前模型。
- 汇总模式的模型下拉是**只读**的；角色映射、供应商模型覆盖仍可写。多个 profile 使用同一端口时，共享服务使用首次启动它的 profile。
- 其他进程的会话必须至少有一条消息/工具事件写入 JSONL 后才会出现在实时行；更早历史完全来自 `stats.db`。
- 透明/圆角效果在 Windows 11 最好；Windows 10 为普通半透明窗口（无桌面模糊）。
- 需要 Electron；若 `node_modules/electron/dist` 缺失，`/dashboard` 会提示先在插件目录运行 `bun install`。国内网络可用：
  ```bash
  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js
  ```

## 开发

```bash
bun run src/standalone.ts        # 只起服务（无 omp 会话），预览 HUD/完整面板
bun run src/standalone.ts --port 7400
bun test                         # 运行测试
```

结构：

```
src/extension.ts   注册 /dashboard 和会话目录刷新
src/central.ts     启动或连接共享聚合服务
src/collector.ts   stats.db / config / models.yml / agents 读取
src/server.ts      loopback HTTP + SSE + 操作 API
src/actions.ts     config 写入与模型目录刷新
src/models-config.ts  models.yml 注释保留编辑
src/hud.ts         启动共享 Electron 窗口
desktop/main.cjs   透明置顶窗口
web/hud.*          浮窗 UI
web/index.html     完整面板（可选）
```
