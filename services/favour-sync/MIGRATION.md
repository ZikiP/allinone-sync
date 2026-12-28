# Favour Sync 旧数据迁移与回滚（NEW-002）

本文档说明原独立 `favour-sync` 服务的数据如何迁移到 allinone-sync 平台的 `data/favour-sync`，以及修订号转换、回滚步骤和双实例规避方式。服务端唯一权威源码就是本目录（见 [README.md](README.md) 顶部说明），原独立仓库已归档。

## 1. 数据目录映射

| 旧独立服务（默认 `favour-sync/data/`） | 新平台（`allinone-sync/data/favour-sync/`） | 迁移方式 | 说明 |
| --- | --- | --- | --- |
| `items.json` | `items.json` | 原样复制 | 收藏、`parserRules`、`settings.whitelist`、`actressMeta`、`actressAvatars` 全在同一个快照里 |
| `profiles/*.json` | `profiles/*.json` | 目录原样复制 | 每台设备一个文件，文件名即 deviceId |
| `subtitles/*.json` | `subtitles/*.json` | 目录原样复制 | 含正文、样式、修改版本；逻辑删除墓碑也保留 |
| `highlights/*.json` | `highlights/*.json` | 目录原样复制 | 含 `at`、`clientUpdatedAt`、`updatedAt` |
| `progress/*.json` | `progress/*.json` | 目录原样复制 | 含 `position`、`duration`、`clientUpdatedAt`、`updatedAt` |
| `token.txt` | `token.txt` | 原样复制 | 令牌保持字符串一致，扩展与 Android 端无需改令牌 |
| `privacy.json` | `privacy.json` | 原样复制 | 保留干净模式开关；本次迁移时为 `cleanMode:false` |
| `storage.json` | `storage.json` | 原样复制（若存在） | 保留偏好外部目录设置；若指向旧绝对路径需人工确认 |
| `sync-state.json` | `sync-state.json` | 原样复制 | 保留最近同步时间 |
| `backups/` | `backups/` | 可选复制 | 旧快照备份仅作历史参考，不参与运行；平台统一备份也会单独保存数据目录 |
| （旧版没有） | `revision.json` | 服务端首次写入自动创建 | 全局单调递增修订号计数器，见第 2 节 |

本次实际迁移把旧目录完整留档在 `D:\workspace\_archive\20261226-migration\favour-sync-data`，迁移前的所有文件都可用于核对与回滚。

## 2. 旧数据如何转换成新修订号

旧版数据没有 `revision` / `favoriteRevision` / `openCountRevision` 字段，也没有 `revision.json`。新协议不重写历史数据，采用**按 0 兼容 + 首次写入懒分配**：

1. 服务启动时修订号计数器从 `max(items.json 的 revision, revision.json 的 revision)` 开始；旧快照没有 `revision` 时从 `0` 开始，首次写入时分配 `1` 并落盘 `revision.json`，之后只增不减、重启不回退。
2. 旧条目缺少 `favoriteRevision` / `openCountRevision` 时一律按 `0` 读取。该条第一次通过 `PATCH /api/items/favorite` 或 `PATCH /api/items/open-count` 修改时，服务端校验 `baseRevision=0`（旧数据的真实基线）通过并分配新的修订号写回。
3. 旧字幕/高光/进度记录缺少 `revision` 时同样按 `0` 返回；客户端带 `baseRevision=0` 的第一次写入会通过并分配新修订号。服务端返回的 `revision` 从此成为该记录唯一权威版本。
4. 未升级的旧客户端不携带 `baseRevision`，继续走原来的 `clientUpdatedAt` 时间戳兼容路径；已升级客户端全部优先使用服务端修订号做乐观并发，旧修订号一律返回 `409 revision_conflict`，不静默覆盖。
5. 以上规则由 `tests/server.test.mjs` 的「旧数据迁移：无修订号的旧数据与旧客户端可以平滑升级」用例覆盖。

因此迁移不需要批量改写旧记录；`data` 里仍可能看到少量 `revision` 为 0 的旧记录（本次核对时进度有 1 条、部分条目 `favoriteRevision`/`openCountRevision` 为 0），这是预期状态，下一次写入后自动升级。

## 3. 迁移步骤（可复现流程）

1. **停止写入并确认只有一个实例**：
   - 停止旧独立服务（若还在运行），确认计划任务里没有旧的 Favour 自启任务，只保留 `AllInOneSync`（可选 `AllInOneSyncBackup`）。
   - 通过平台停止 `favour-sync` 服务，或确认没有其它进程占用 `8789`。
   ```powershell
   Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -eq 8789 }
   Get-ScheduledTask | Where-Object { $_.TaskName -match 'favour|AllInOneSync' }
   ```
2. **备份旧数据目录**：把旧服务数据目录完整复制到独立归档目录（本次归档位置 `_archive/20261226-migration/favour-sync-data`），确保包含 `items.json`、`token.txt`、`privacy.json`、各数据子目录。
3. **复制到平台数据目录**：将旧目录内容复制到 `allinone-sync/data/favour-sync/`；保留已有 `token.txt` 字节一致，不要改令牌。平台启动 `favour-sync` 时通过环境变量 `FAVOUR_SYNC_DIR=${ROOT}/data/favour-sync` 指向这里。
4. **启动并校验**：由平台拉起 `favour-sync`（或 `node services/favour-sync/server.mjs`），确认健康检查正常，然后执行第 4 节的校验脚本和接口核对。
5. **客户端无需改地址时**：平台仍监听原端口 `8789`，令牌未变，扩展与 Android 端地址与令牌保持不变即可继续同步。

## 4. 本次迁移核对结果（2026-12-28 复核）

校验命令：

```powershell
node services/favour-sync/tools/verify-legacy-data.mjs `
  --old D:\workspace\_archive\20261226-migration\favour-sync-data `
  --new D:\workspace\allinone-sync\data\favour-sync
```

结果：`校验通过：0 项失败，0 项提示`

| 数据 | 迁移前（归档旧目录） | 当前新目录 | 核对结果 |
| --- | --- | --- | --- |
| 令牌 `token.txt` | 有 | 有 | 内容完全一致 |
| 收藏 `items.json` | 166 条 | 207 条 | 166 条旧 id 全部存在，无缺失；数量增长为迁移后正常使用新增 |
| 设备配置 `profiles/` | 2 台 | 2 台 | 两台都在；`deviceId`、自定义名与 `settings` 完全一致 |
| 共享字幕 `subtitles/` | 1 条 | 1 条 | 名称、正文、样式、`clientUpdatedAt` 完全一致 |
| 高光时刻 `highlights/` | 3 条 | 3 条 | `key`、`at`、`clientUpdatedAt` 全部一致 |
| 续播进度 `progress/` | 6 条 | 16 条 | 旧 6 条键与 `position`/`duration`/`clientUpdatedAt` 全部一致；新增 10 条为迁移后正常写入 |
| 修订号 | 旧数据无 `revision`/`revision.json` | 快照 `revision=150`，`revision.json=221` | 计数器单调推进，重启从 `revision.json` 恢复；剩余 `revision` 为 0 的旧记录按协议懒分配 |

补充核对：
- 1 条旧收藏的标题/URL 已因站点规则变化在迁移后被正常更新（`missav.live/<id>` → `missav.live/cn/<id>`），`createdAt` 与 id 未变，不算迁移丢失。
- 端口 `8789` 只有平台拉起的单个 `favour-sync` 进程监听；计划任务只有 `AllInOneSync` / `AllInOneSyncBackup`，没有旧独立服务计划任务，不存在新旧服务同时写入。
- 自动备份（`scripts/backup.mjs`）已包含 `items.json`、`profiles/`、`subtitles/`、`highlights/`、`progress/`、`revision.json`、`privacy.json`、`storage.json`（排除令牌与 `backups/`），后续可从平台统一备份恢复。

## 5. 迁移失败如何回滚

迁移只涉及停服务后的目录复制，旧归档目录始终不动，回滚步骤：

1. 通过平台停止 `favour-sync` 服务：
   ```powershell
   curl.exe -X POST -H "Authorization: Bearer <平台令牌>" `
     -H "Content-Type: application/json" -d '{\"action\":\"stop\"}' `
     http://127.0.0.1:8790/api/services/favour-sync/action
   ```
2. 把当前 `allinone-sync/data/favour-sync` 改名或复制到旁路目录留证（如 `data/favour-sync.failed-<时间>`）。
3. 从旧数据归档（或迁移前备份）恢复：
   ```powershell
   Copy-Item -Recurse -Force `
     D:\workspace\_archive\20261226-migration\favour-sync-data `
     D:\workspace\allinone-sync\data\favour-sync
   ```
4. 重新启动服务并再次运行第 4 节校验脚本确认与旧归档一致。
5. 若必须回到旧版独立服务代码：旧仓库 `https://github.com/ZikiP/favour-sync` 已归档只读，检出归档提交（最后提交 `3a023de`）即可启动；旧版会忽略新数据里的 `revision` 类额外字段，但旧版与新版不能同时运行，必须保证只保留一个服务占用 `8789` 和数据目录。

**禁止**新旧服务同时运行并指向不同数据目录各自写入；也禁止把同一数据目录同时交给两个服务进程。

## 6. 自动化验证

```powershell
# 服务端协议与迁移兼容测试（含旧数据/旧客户端用例）
node --test services/favour-sync/tests/server.test.mjs

# 旧归档数据与当前数据逐项核对（可多次执行）
node services/favour-sync/tools/verify-legacy-data.mjs `
  --old D:\workspace\_archive\20261226-migration\favour-sync-data `
  --new D:\workspace\allinone-sync\data\favour-sync
```
