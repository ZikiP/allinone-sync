# AllInOne Sync

> 多设备同步服务整合平台：把零散的 sync 服务收进同一个仓库、同一个控制面，统一启停、探活、统计与日志。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![Node.js](https://img.shields.io/badge/node-%E2%89%A522-339933)

## 它是什么

`allinone-sync` 是一个零 npm 依赖的 Node.js 控制面，专门管理多设备同步任务。每个 sync 服务都是 `services/` 下**独立的文件夹项目**，可以单独运行，也可以由平台统一拉起和管理：

| 服务文件夹 | 服务 id | 默认端口 | 同步内容 |
| --- | --- | --- | --- |
| `services/favour-sync` | `favour-sync` | 8789 | 收藏快照、播放次数、最爱、续播进度、共享字幕、高光时刻、设备偏好 |
| `services/zeno-sync` | `zeno-sync` | 8794 | 漫画书架、阅读进度、书签、插件、偏好、删除墓碑（从 Zeno 抽出的独立同步服务） |
| `services/exam-review` | `exam-review` | 8793 | 事业编复习进度同步、每日复习清单、复习站点 |
| `services/relay` | `relay` | 8795 | 跨设备文本、密钥与文件中转（定时过期，可随时删除） |

平台自身监听 **8790**，提供：

- **进程管理**：拉起、停止、重启每个 sync 服务；异常退出自动退避重启；启动前自动清理占用目标端口的残留孤儿进程
- **统一探活**：定时检查每个服务的健康接口，状态变化写入日志
- **同步统计**：把各服务不同结构的健康数据归一成统一字段展示
- **日志**：平台日志 + 每个服务独立日志（捕获子进程 stdout/stderr），按大小轮转
- **管理面板**：网页面板查看状态、统计、启停服务与实时日志
- **Ops 接入**：平台本身作为一个普通服务登记到 Ops 面板，由 Ops 启停和查看日志

```
                        ┌──────────────────────────────────────┐
   Ops 面板 ──────────▶ │          allinone-sync :8790         │
   (启停 / 看日志)       │     控制面 · 探活 · 日志 · 面板       │
                        └────┬──────┬──────┬──────────┬───────┘
                             │      │      │          │  子进程 + 日志捕获
                 ┌───────────┘      │      │          └──────────┐
                 ▼                  ▼      ▼                     ▼
       services/favour-sync  services/zeno-sync  services/exam-review  services/relay
            :8789                :8794               :8793              :8795
       收藏/进度/字幕/高光     书架/进度/书签/插件     复习进度/每日清单   文本/密钥/文件中转
```

## 快速开始

要求 **Node.js 22+**（`zeno-sync` 使用内置 `node:sqlite`，无需 `npm install`）。

```bash
git clone https://github.com/ZikiP/allinone-sync.git
cd allinone-sync
node server.mjs
```

首次启动会：

1. 在 `data/token.txt` 生成平台访问令牌；
2. 读取 `services.json`，按配置拉起所有 sync 服务；
3. 日志写入 `logs/allinone-sync.log` 与 `logs/<服务id>.log`。

打开 `http://127.0.0.1:8790/sync/`，输入 `data/token.txt` 里的令牌即可进入面板。

## 目录结构

```
allinone-sync/
├── server.mjs                 # 平台 HTTP 服务 + 管理 API + 静态面板
├── lib/
│   ├── config.mjs             # services.json + services.local.json 合并与路径解析
│   ├── logger.mjs             # 按大小轮转的日志器
│   ├── stats.mjs              # 各服务同步统计适配器
│   ├── backup.mjs             # 统一备份/恢复核心（快照、manifest、保留策略、恢复）
│   └── supervisor.mjs         # 子进程管理、健康轮询、自动重启、日志采集
├── public/                    # 平台网页面板（零构建）
├── scripts/
│   ├── backup.mjs             # 手动/计划任务备份入口
│   ├── backup.ps1             # Windows 计划任务包装
│   └── restore.mjs            # 恢复入口（校验 manifest 后还原）
├── services/
│   ├── favour-sync/           # 独立项目：收藏与播放数据同步
│   ├── zeno-sync/             # 独立项目：Zeno 多端同步（独立版）
│   ├── exam-review/           # 独立项目：事业编复习站点 + 进度同步
│   └── relay/                 # 独立项目：跨设备文本、密钥与文件中转站
├── tests/platform.test.mjs    # 平台集成测试
├── services.json              # 服务编排配置（入库）
├── services.local.json        # 本机覆盖配置（可选，不入库）
├── start.ps1 / deploy.ps1     # Windows 启动与部署脚本
├── backups/                   # 本地备份快照（不入库）
├── data/                      # 运行时数据（不入库）
└── logs/                      # 日志（不入库）
```

## 配置

`services.json` 是通用默认配置，可直接提交到仓库；`services.local.json` 是可选的**本机覆盖文件**（已加入 `.gitignore`），用于填写本机绝对路径、Tailscale 地址等，不用改默认配置。

```json
{
  "platform": {
    "id": "allinone-sync",
    "name": "AllInOne Sync",
    "port": 8790,
    "host": "127.0.0.1",
    "basePath": "/sync",
    "tokenFile": "data/token.txt",
    "logFile": "logs/allinone-sync.log",
    "logMaxBytes": 5242880,
    "logKeep": 5,
    "healthIntervalMs": 5000,
    "autoStart": true,
    "autoRestart": true
  },
  "services": [
    {
      "id": "favour-sync",
      "name": "Favour Sync",
      "description": "收藏快照、播放次数、最爱、续播进度、字幕、高光与设备偏好同步",
      "kind": "favour",
      "dir": "services/favour-sync",
      "entry": "server.mjs",
      "host": "0.0.0.0",
      "port": 8789,
      "healthPath": "/api/health",
      "url": "",
      "logFile": "logs/favour-sync.log",
      "env": {
        "FAVOUR_SYNC_DIR": "${ROOT}/data/favour-sync"
      }
    }
  ]
}
```

字段说明：

| 字段 | 说明 |
| --- | --- |
| `platform.port` / `host` | 平台监听端口与地址 |
| `platform.basePath` | 可选访问前缀（如 `/sync`）；留空则根路径直连。直连与带前缀两种方式都支持 |
| `platform.tokenFile` | 平台管理 API 与面板令牌；`ALLINONE_TOKEN` 环境变量可覆盖 |
| `platform.logFile` / `logMaxBytes` / `logKeep` | 平台日志与轮转策略 |
| `platform.healthIntervalMs` | 健康检查间隔（毫秒） |
| `platform.autoStart` / `autoRestart` | 启动时是否自动拉起服务 / 子进程异常退出是否自动重启 |
| `services[].kind` | 统计适配器类型：`favour` / `zeno` / `exam` / `relay` / `generic` |
| `services[].dir` / `entry` | 独立服务项目目录与入口文件 |
| `services[].host` / `port` | 传给子进程的 `HOST` / `PORT` |
| `services[].healthPath` | 健康检查路径，默认 `/api/health` |
| `services[].env` | 传给子进程的额外环境变量，支持 `${ROOT}` 占位符 |
| `services[].logFile` | 该服务的日志文件（捕获 stdout/stderr） |
| `services[].autoRestart` / `maxRestarts` | 单服务自动重启开关与连续重试上限 |
| `services[].url` | 面板上「打开」按钮跳转地址（可为空） |

本机覆盖示例（`services.local.json`）：

```json
{
  "services": [
    { "id": "favour-sync", "url": "https://your-machine.tailxxxx.ts.net/favour/" },
    {
      "id": "zeno-sync",
      "url": "https://your-machine.tailxxxx.ts.net/zeno-sync/",
      "env": { "DB_PATH": "D:/workspace/Zeno/data/zeno.db" }
    },
    { "id": "exam-review", "url": "https://your-machine.tailxxxx.ts.net/exam/" }
  ]
}
```

> `zeno-sync` 默认使用自己的 `data/zeno-sync/zeno.db`；本机部署时把 `DB_PATH` 指向现有 Zeno 数据库，并在 Zeno 启动脚本中设置 `ZENO_SYNC_PROXY_URL=http://127.0.0.1:8794` 与 `ZENO_SYNC_PROXY_TOKEN`（取自 `data/zeno-sync/token.txt`），让 Zeno 的 `/api/sync/*` 统一代理给 `zeno-sync`。这样 SQLite 只由 `zeno-sync` 单进程写入，Zeno 本体只读数据库，避免双写耦合。

## 平台 API

除 `GET /api/health` 外，所有 `/api/*` 都需要 `Authorization: Bearer <token>`。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 公开探活，供 Ops 与部署脚本使用 |
| `GET /api/overview`（别名 `/api/state`） | 平台信息、汇总统计、全部服务状态与同步统计 |
| `GET /api/services/:id` | 单个服务详情 |
| `POST /api/services/:id/action` | 操作服务：`{ "action": "start" \| "stop" \| "restart" }` |
| `GET /api/services/:id/logs?lines=200` | 单个服务日志尾部 |
| `GET /api/logs?service=platform\|all\|:id&lines=200` | 平台日志、全部服务日志或指定服务日志 |
| `GET /api/backup` | 备份配置、上次备份状态、是否正在备份 |
| `POST /api/backup` | 立即执行一次备份（本地 + OneDrive） |

示例：

```bash
TOKEN=$(cat data/token.txt)

curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8790/api/overview

curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"action":"restart"}' \
  http://127.0.0.1:8790/api/services/favour-sync/action

curl -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:8790/api/logs?service=favour-sync&lines=100"
```

`/api/overview` 返回摘要：

```json
{
  "ok": true,
  "platform": { "id": "allinone-sync", "version": "1.0.0", "uptimeSeconds": 120 },
  "summary": { "total": 3, "online": 3, "running": 3, "stopped": 0, "unhealthy": 0, "crashed": 0 },
  "services": [
    {
      "id": "favour-sync",
      "kind": "favour",
      "status": "running",
      "running": true,
      "pid": 11676,
      "port": 8789,
      "uptimeSeconds": 120,
      "health": { "ok": true, "status": 200, "ms": 22, "at": 1798161557000 },
      "stats": { "type": "favour", "items": 166, "revision": 0, "serverRevision": 0, "updatedAt": 1797863412480 },
      "log": { "file": "D:\\workspace\\allinone-sync\\logs\\favour-sync.log", "exists": true, "size": 581, "mtime": 1798161557000 }
    }
  ]
}
```

## 日志

平台提供三类日志，全部按大小轮转（默认 5MB × 5 份）：

| 日志 | 文件 | 内容 |
| --- | --- | --- |
| 平台日志 | `logs/allinone-sync.log` | 平台启动、配置加载、服务启停/重启、健康状态变化、自动重启、API 操作 |
| 服务日志 | `logs/<服务id>.log` | 平台记录的服务启动/退出/健康检查事件 + 子进程 stdout/stderr（带时间戳） |
| 服务自身日志 | 各服务项目内部（可选） | 例如 `zeno-sync` 设置 `ZENO_LOG_FILE` 时启用内置轮转日志 |

日志接口支持 `lines` 参数（1–2000），`service=all` 返回按来源分组的全部尾部日志：

```bash
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8790/api/logs?service=all&lines=100"
```

面板右上角可查看平台日志，每个服务卡片上的「日志」按钮可切换查看该服务日志，弹窗打开时每 4 秒自动刷新。

## 云备份与恢复

平台内置统一备份：**活跃数据留在本地，生成一致性快照后复制到 OneDrive 备份目录**，不直接把活跃数据目录交给 OneDrive 同步。

### 备份内容

| 来源 | 导出方式 | 说明 |
| --- | --- | --- |
| `favour-sync` | JSON 目录复制 | 复制 `items.json`（含收藏、站点解析规则 `parserRules`、范围规则 `settings.whitelist`）、`profiles/`、`subtitles/`、`highlights/`、`progress/`、`revision.json`、`privacy.json`、`storage.json` 等；排除 `backups/` 与令牌 |
| `zeno-sync` / Zeno | `VACUUM INTO` | 生成一致性 SQLite 快照，不复制 `.db-wal` / `.db-shm`，并做 `PRAGMA integrity_check` |
| `exam-review` | 文件复制 | 只备份 `progress.json`；`daily.json` 是可重建缓存，不备份 |
| `relay` | 跳过 | 临时中转数据可能包含密钥，**不纳入云备份**，到期自动清理 |
| 平台 | 文件复制 | `services.json`、`services.local.json`；令牌默认排除（`includeTokens` 可开） |
| 日志 | 可选 | `includeLogs: true` 时复制当前 `*.log` |

每份快照包含 `manifest.json`（文件列表、大小、SHA-256、服务摘要、时间），复制到 `<backup.dir>/<YYYYMMDD-HHMMSS>/` 和 OneDrive 对应目录。

### 配置

```json
"backup": {
  "dir": "backups",
  "oneDriveDir": "C:/Users/20195/OneDrive/Backups/allinone-sync",
  "keepLocal": 7,
  "keepDaily": 14,
  "keepWeekly": 8,
  "keepMonthly": 6,
  "includeTokens": false,
  "includeLogs": false,
  "stateFile": "data/backup-state.json",
  "logFile": "logs/backup.log",
  "scheduleTime": "03:30"
}
```

`oneDriveDir` 建议放在 `services.local.json` 中（本机路径，不入库）。保留策略：本地按 `keepLocal` 保留最近份数；OneDrive 按「日 14 / 周 8 / 月 6」保留各周期最新一份。未配置 `oneDriveDir` 时只保留本地快照。

### 手动执行

```bash
node scripts/backup.mjs                  # 本地 + OneDrive
node scripts/backup.mjs --no-onedrive    # 只生成本地快照
node scripts/restore.mjs --list          # 列出本地与 OneDrive 可用快照
node scripts/restore.mjs <快照目录>       # 恢复全部服务
node scripts/restore.mjs <快照目录> --only favour-sync,exam-review
```

恢复前会先校验 manifest 的 SHA-256，并把当前现场保存到 `backups/pre-restore-<时间>/`；如果目标服务健康检查仍可达会拒绝恢复（确认要强制可加 `--force`）。恢复 SQLite 时会清理旧 WAL/SHM 并校验完整性；恢复 favour 会保留未备份的令牌并把 `storage.json` 的 `profilesDir` 改回当前数据目录；恢复 exam 会删除 `daily.json` 让服务按恢复后的进度重新生成。

恢复流程建议：

1. 在平台面板停止相关服务（恢复 `zeno-sync` 时同时停止 Zeno 8788，因为两者共用同一个 SQLite 文件）
2. 执行 `node scripts/restore.mjs <快照目录>`
3. 在平台面板重新启动服务，确认健康检查通过

### 定时任务与面板

- `deploy.ps1` 会注册每日计划任务 `AllInOneSyncBackup`（默认 `03:30`，来自 `backup.scheduleTime`），执行 `scripts/backup.ps1`；可用 `-SkipBackupTask` 跳过
- 平台面板顶部有「云备份」条，显示上次备份时间、大小、文件数、快照与 OneDrive 状态，并可点「立即备份」
- 平台 API：`GET /api/backup` 查看状态，`POST /api/backup` 立即执行备份
- 备份日志：`logs/backup.log`

### 安全提示

- 默认不备份 `token.txt`（平台、favour、zeno-sync 令牌均排除）；恢复时保留现有令牌，令牌丢失请重新生成
- OneDrive 个人版云端不是端到端加密；如开启 `includeTokens` 或介意收藏/复习数据上云，请把备份目录放入 OneDrive Personal Vault 或先加密再上传
- 面板会检查上次成功备份时间，超过 36 小时或上次失败时「云备份」条会高亮提醒；备份日志在 `logs/backup.log`
- `AllInOneSyncBackup` 计划任务默认以当前用户登录会话运行，关机/未登录错过时会在下次登录补跑；如需无需保持登录的 S4U 无人值守任务，用管理员 PowerShell 执行一次 `scripts\install-backup-task.ps1`（可加 `-RunNow` 立即验证）
- 不要把 `data/`、`Zeno/data/` 等活跃目录直接加入 OneDrive 同步；OneDrive 只接收带时间戳的只增不改快照
- 建议定期做一次恢复演练，不要等真出事才验证备份可用

## 接入 Ops

在 Ops 的 `services.json` 中把 `allinone-sync` 当作普通服务登记即可（与原有服务字段一致）：

```json
{
  "id": "allinone-sync",
  "name": "AllInOne Sync",
  "description": "多设备同步服务整合平台（favour / zeno-sync / 事业编复习）",
  "port": 8790,
  "health": "http://127.0.0.1:8790/api/health",
  "url": "https://your-machine.tailxxxx.ts.net/sync/",
  "log": "D:\\workspace\\allinone-sync\\logs\\allinone-sync.log",
  "cwd": "D:\\workspace\\allinone-sync",
  "task": "AllInOneSync",
  "startScript": "D:\\workspace\\allinone-sync\\start.ps1"
}
```

接入后：

- Ops 通过 `http://127.0.0.1:8790/api/health` 探活
- Ops 通过计划任务 `AllInOneSync` 启停/重启平台（结束平台进程树时子服务一并退出）
- Ops 日志弹窗直接读取 `logs/allinone-sync.log`
- 平台内各 sync 服务由平台自己的面板与 API 管理，不再单独注册到 Ops；需要快捷入口时可在 Ops 配置中转站只读卡片：`"managedBy": "allinone-sync"`，Ops 只负责探活、看日志和打开页面，启停仍由平台托管

从旧的分散部署迁移时，记得停用旧的 `FavourSync` / `ExamReview` 计划任务，避免和平台拉起的服务抢占同一端口。

## Windows 部署

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy.ps1
```

`deploy.ps1` 会：

1. 创建 `data/`、`logs/` 并生成平台令牌；
2. 注册登录自启计划任务 `AllInOneSync` 并启动平台；
3. 做本机健康检查；
4. 配置 Tailscale Serve：`/sync` → 8790，`/zeno-sync` → 8794，`/relay` → 8795；
5. 输出平台地址与令牌。

可用参数：`-Port 8790`、`-SkipTask`、`-SkipBackupTask`、`-SkipTailscale`。以管理员身份运行时平台任务与备份任务都会注册为 S4U（开机/定时无人值守）；普通权限运行时回退为登录会话任务。

已有部署想单独改成 S4U 无人值守时，用管理员 PowerShell 分别执行一次：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-platform-task.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-backup-task.ps1 -RunNow
```

各服务也可以脱离平台单独运行，各自目录下的 `start.ps1` 已改为相对路径启动：

```powershell
powershell -NoProfile -File services\favour-sync\start.ps1
powershell -NoProfile -File services\zeno-sync\start.ps1
powershell -NoProfile -File services\exam-review\start.ps1
powershell -NoProfile -File services\relay\start.ps1
```

## 各 sync 服务

### services/favour-sync

零依赖的收藏数据同步服务，协议与字段见 [`services/favour-sync/SYNC_PROTOCOL.md`](./services/favour-sync/SYNC_PROTOCOL.md) 与 [`services/favour-sync/README.md`](./services/favour-sync/README.md)。默认端口 8789，数据目录由 `FAVOUR_SYNC_DIR` 指定（本平台默认 `data/favour-sync`）。

> **源码唯一权威**：`services/favour-sync` 是 Favour Sync 服务端的唯一维护源；原独立仓库 `https://github.com/ZikiP/favour-sync` 已归档只读，不再接受修改、不做自动镜像或独立发布。
> 旧版独立服务数据迁移、修订号转换、校验与回滚流程见 [`services/favour-sync/MIGRATION.md`](./services/favour-sync/MIGRATION.md)。

### services/zeno-sync

从 Zeno 的多端同步模块抽出的独立同步服务，只保留同步相关端点，不包含阅读器静态资源、抓取代理与渲染：

- `GET /api/health`、`GET /api/metrics`
- `GET /api/sync/clients`
- `GET /api/sync/pull?since=<seq>&deviceId=<id>`
- `POST /api/sync/push`
- `POST /api/sync/forget-plugin`

默认端口 8794，数据库默认 `data/zeno-sync/zeno.db`，可用 `DB_PATH` 指向已有 Zeno 数据库。访问令牌优先取 `SYNC_TOKEN`，否则读取数据目录下 `token.txt`（首次启动自动生成）。Zeno 前端可在「设置 → 同步」里把同步服务地址指向本服务（例如 `https://<host>/zeno-sync`）。

本机部署让 Zeno 本体（8788）只监听 `127.0.0.1`，并通过 `ZENO_SYNC_PROXY_URL` 把 `/api/sync/*` 代理到 `zeno-sync`；`zeno-sync` 是数据库唯一写入者，Zeno 只读数据库用于代理白名单/插件信息，避免两个进程同时写 SQLite。

### services/exam-review

事业编复习站点与进度同步服务：

- `GET /api/health`
- `GET/POST /api/progress`（跨设备复习进度同步，条目级 LWW 合并）
- `GET /api/daily?refresh=1`（今日复习清单，缺失或过期时按当前进度即时生成）

进度同步按条目/字段合并，而不是整份状态覆盖：考点掌握状态、时政已读、重点例题星标、每日任务打卡都带独立版本号，删除以墓碑保留；多设备同时修改不同条目会合并保留，修改同一条目时版本号大者胜。浏览器与服务端共用 [`services/exam-review/js/merge.js`](./services/exam-review/js/merge.js) 的同一套合并实现。

默认端口 8793，默认挂载前缀 `/exam`（`BASE_PATH` 可改），数据目录由 `EXAM_DATA_DIR` 指定（本平台默认 `services/exam-review/data`）。

### services/relay

跨设备文本、密钥与文件中转站，手机和桌面浏览器通用：

- 默认端口 8795，默认挂载前缀 `/relay`（`BASE_PATH` 可改），数据目录由 `RELAY_DATA_DIR` 指定（本平台默认 `data/relay`）
- 文本 / 密钥：粘贴发送、保留原文格式，可隐藏或一键复制
- 文件：支持拖拽、多选、直接粘贴截图或文件，上传进度显示，完成后直接下载
- 鉴权：默认关闭令牌（`RELAY_AUTH=off`），仅依赖 Tailscale / 私有网络隔离；需要额外保护时设置 `RELAY_AUTH=on`，令牌位于 `data/relay/token.txt`（`RELAY_TOKEN` 可覆盖），页面输入一次后通过 HttpOnly Cookie 记住，API 也可用 `Authorization: Bearer <token>`
- 临时保留：默认 72 小时（`RELAY_TTL_HOURS`），单文件上限 200 MB（`RELAY_MAX_FILE_MB`），文本上限 512 KB；到期自动清理并删除磁盘文件，页面可单条删除或一键清空
- 实时更新：SSE `/api/events` 在内容变化时通知其它设备立即刷新
- 备份：中转内容可能包含密钥，不纳入统一云备份
- 接口：`GET /api/health`、`POST /api/auth`、`POST /api/auth/logout`、`GET/DELETE /api/items`、`POST /api/texts`、`DELETE /api/texts/:id`、`POST /api/files?name=...`、`GET /api/files/:id/download`、`DELETE /api/files/:id`、`GET /api/events`

## 测试

```bash
node --test tests/platform.test.mjs tests/backup.test.mjs services/zeno-sync/tests/sync.test.mjs services/exam-review/tests/exam.test.mjs services/favour-sync/tests/server.test.mjs services/relay/tests/relay.test.mjs
# 或
npm test
```

测试覆盖：平台鉴权/概览/启停重启/日志/自动重启、统一备份与恢复、zeno-sync 推送拉取/幂等/LWW 冲突/删除墓碑/插件删除、exam-review 进度与每日清单、favour-sync 的完整数据安全用例、relay 的鉴权/文本/文件/过期清理/实时事件。

## 安全说明

- 平台管理 API 与面板使用 Bearer 令牌鉴权，令牌保存在 `data/token.txt`，不要提交到仓库。
- `favour-sync` 默认监听 `0.0.0.0` 以支持家庭局域网直连，接口仍需要 Bearer 令牌；不需要局域网直连时在 `services.local.json` 里把该服务 `"host"` 设为 `"127.0.0.1"`，或挂 HTTPS 反代。
- Zeno（8788）、`zeno-sync`（8794）、exam（8793）、relay（8795）、平台（8790）、Ops（8791）都只监听 `127.0.0.1`，统一经 Tailscale Serve 访问。
- 中转站默认不启用访问令牌（`RELAY_AUTH=off`），同一 Tailscale 网络内的设备可直接访问，适合个人内部使用；不要把 8795 端口或 `/relay` 暴露到公网。如需额外保护可设 `RELAY_AUTH=on`，令牌位于 `data/relay/token.txt`，页面输入后写入 HttpOnly Cookie。中转内容默认 72 小时自动过期，且不会进入 OneDrive 云备份；但服务端磁盘上的临时内容仍是明文，敏感内容取走后建议手动删除。
- 建议只通过 Tailscale 等私有网络暴露平台与各服务。
- `data/`、`logs/`、`services.local.json`、`*.db` 已加入 `.gitignore`，不会包含运行时数据与令牌。

## License

[MIT](./LICENSE)。`services/zeno-sync` 源自 [Zeno](https://github.com/ZikiP/Zeno)（MIT），详见 [`services/zeno-sync/LICENSE`](./services/zeno-sync/LICENSE)。
