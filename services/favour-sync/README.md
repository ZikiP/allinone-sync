# Favour Sync

> 本目录是 allinone-sync 平台下的独立 sync 服务项目，默认由平台统一拉起（端口 8789，数据目录 `data/favour-sync`）。
> 也可以单独运行 `start.ps1` / `node server.mjs`；原独立部署脚本 `deploy.ps1` 已由平台根目录的部署脚本取代。
>
> **服务端源码唯一权威**：Favour Sync 服务端只在本目录（`allinone-sync/services/favour-sync`）维护。原独立仓库 `https://github.com/ZikiP/favour-sync` 已归档只读，不再接受修改、不做自动镜像或独立发布；任何服务端改动都改这里。
>
> 各类数据的权威来源、读写职责、合并方、冲突策略、删除传播与离线补传规则见 [SYNC_PROTOCOL.md](SYNC_PROTOCOL.md)；
> 旧版独立服务数据迁移、修订号转换和回滚步骤见 [MIGRATION.md](MIGRATION.md)。

一个零依赖的轻量同步服务：接收浏览器扩展推送的收藏快照，供移动端 App 或浏览器直接读取。

单文件 Node 服务，不需要 `npm install`，只用到内置的 `http` / `fs` / `path` / `crypto`。

## 能力

| 能力 | 说明 |
| --- | --- |
| 快照接口 | `PUT /api/items` 写入整份快照（含收藏、`parserRules` 站点解析规则、`settings.whitelist` 收藏范围规则），携带 `baseRevision` 乐观并发、冲突返回 409；`GET /api/items` 读取，`PATCH /api/items/favorite` 只改单条喜爱状态（带 `baseRevision`），`PATCH /api/items/open-count` 增量累加播放次数并分配 `openCountRevision`，Bearer 鉴权。旧客户端不传规则字段时保留服务端已有规则 |
| 设备偏好 | `PUT/GET/DELETE/PATCH /api/profiles/:deviceId` 按设备保存播放偏好等设置，`GET /api/profiles` 列出全部；App 卸载重装后按 Android ID 自动恢复 |
| 高光时刻 | `PUT/GET /api/highlights/:key` 按作品存一条高光时间点（记录带 `revision`，写入带 `baseRevision`，冲突 409），`GET /api/highlights` 列出全部；`at=0` 是删除标记 |
| 续播进度 | `PUT/GET /api/progress/:key` 按作品保存续播位置（记录带 `revision`，写入带 `baseRevision`，冲突 409），`GET /api/progress` 列出全部；`position=0` 是清除标记 |
| 共享字幕 | `PUT/GET/DELETE /api/subtitles/:key` 按作品保存字幕正文与样式（记录/墓碑带 `revision`，写入/删除带 `baseRevision`，冲突 409），`GET /api/subtitles` 列出摘要 |
| 干净模式 | `PUT/GET /api/privacy` 控制全局干净模式；开启后所有用户数据写入统一返回 403，已有数据完整保留，关闭后恢复 |
| 设备管理页 | `devices.html`：设备列表、设置摘要、重命名、删除、把配置复制到另一台设备，以及修改数据存放目录 |
| 静态站点 | 内置一个只读的浏览端（`public/`），同一进程托管 |
| 本地持久化 | 快照与令牌保存在 `data/`，写盘采用临时文件 + rename |

服务只保存**最新一份**快照，不做历史版本、不做多端合并。数据流是单向的：写入方 → 服务 → 读取方。

## 运行

需要 Node 18 或更高版本。

```bash
node server.mjs
```

默认监听 `127.0.0.1:8789`；本项目的 `start.ps1` 把 `HOST` 设为 `0.0.0.0`，方便手机在家连同一 WiFi 时用局域网地址直连同步（手机开代理软件时不必再开 Tailscale，避免两者抢 VPN 通道）。首次启动会在 `data/` 下自动生成访问令牌，同时创建空的 `data/items.json`。

> 安全：`0.0.0.0` 会把服务暴露给同一局域网的所有设备。接口仍需要 Bearer 令牌鉴权，但走的是 HTTP 明文，请只在可信的家庭网络里这样用；公共网络请把 `HOST` 改回 `127.0.0.1` 或挂 HTTPS 反代。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8789` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；`0.0.0.0` 允许局域网设备访问 |
| `FAVOUR_SYNC_DIR` | `./data` | 数据目录 |
| `FAVOUR_TOKEN` | 读 `data/token.txt` | 覆盖访问令牌，优先于令牌文件 |
| `FAVOUR_TOMBSTONE_TTL_DAYS` | `90` | 活动删除墓碑保留天数，过期后清理并转入墓碑账本；`0` 表示关闭自动清理 |
| `FAVOUR_TOMBSTONE_LEDGER_TTL_DAYS` | `180` | 过期墓碑在账本中继续拦截旧设备的保留天数；`0` 表示账本永久保留 |

### Windows 常驻

`deploy.ps1` 会把服务注册成一个登录自启的计划任务，并可选地把本地端口映射到一个私有网络地址：

```powershell
powershell -ExecutionPolicy Bypass -File deploy.ps1
```

`start.ps1` 是实际被计划任务调用的启动脚本，输出追加到 `favour-sync.log`。

## 接口

### `GET /api/health`

不需要鉴权，用于探活。

```json
{ "ok": true, "updatedAt": 1700000000000, "count": 42 }
```

### `GET /api/privacy` / `PUT /api/privacy`

需要鉴权。读取或关闭全局干净模式：

```json
{ "cleanMode": true }
```

`PUT` 请求体 `{ "cleanMode": true | false }`，返回 `{ "ok": true, "cleanMode": next }`。开关持久化在 `data/privacy.json`，重启后保持。

统一规则（服务端强制）：

- **开启干净模式后**，所有用户数据写入接口统一返回 `403`，响应体固定为 `{ "error": "干净模式下已暂停同步写入，关闭干净模式后恢复", "code": "clean_mode", "cleanMode": true }`，服务端已有数据保持原样，不会被自动清空或覆盖。
- 覆盖范围包括所有自动同步写入（`PUT /api/items`、`PATCH /api/items/favorite`、`PATCH /api/items/open-count`、`PUT /api/highlights/:key`、`PUT /api/progress/:key`、`PUT/DELETE /api/subtitles/:key`、`PUT /api/profiles/:deviceId`）以及人工设备管理（`PATCH/DELETE /api/profiles/:deviceId`、`POST /api/profiles/:deviceId/copy`、`POST /api/profiles/:deviceId/revive`）。干净模式下设备列表不展示，因此也不允许在看不到数据时盲改或盲删设备。
- 读取端在干净模式下返回空数据或 `404`：`GET /api/items` 返回空快照并带 `cleanMode: true`，列表接口返回空数组，单条详情返回 `404`。
- 只有 `PUT /api/privacy`（关闭干净模式）和存储目录管理（`GET/PUT /api/storage`，不涉及用户数据内容）仍可调用。关闭干净模式后原有数据立即恢复可读，同步写入恢复正常。
- 客户端应在写入前只读探测干净模式并显示「同步已暂停」，干净模式下不要重试失败写入；关闭后自动或手动触发同步即可恢复。

### 统一修订号与冲突解决

服务端维护一个全局单调递增修订号（持久化在 `data/revision.json`，重启不回退），为不同数据类型分配记录级版本：

| 数据类型 | 版本字段 | 并发/冲突规则 |
| --- | --- | --- |
| 完整收藏快照 | 顶层 `revision` | `PUT /api/items` 携带 `baseRevision`；与当前不一致返回 `409 { code: "revision_conflict", datatype: "snapshot", conflict: true, revision }` 不写入；客户端拉取服务端快照电报合并后重试。合并规则：服务端已有条目为准，只补本机新增条目 |
| 最爱 | 条目 `favoriteRevision` | `PATCH /api/items/favorite` 携带 `baseRevision`；不一致返回 409 并带当前 `favorite/favoriteRevision`，客户端采纳服务端权威值；`PUT /api/items` 保留已存在条目的 `favoriteRevision` |
| 播放次数 | 条目 `openCountRevision` | 增量累加接口天然可合并，不拒绝并发；全量 PUT 保留服务端计数与修订号 |
| 共享字幕 | 记录/墓碑 `revision` | `PUT/DELETE /api/subtitles/:key` 携带 `baseRevision`；不一致返回 409 并带当前 `record`，客户端采纳服务端记录/墓碑；墓碑与恢复规则继续生效 |
| 高光时刻 | 记录 `revision` | `PUT /api/highlights/:key` 携带 `baseRevision`；不一致返回 409 + 当前 `record`，服务端记录为准 |
| 续播进度 | 记录 `revision` | `PUT /api/progress/:key` 携带 `baseRevision`；不一致返回 409 + 当前 `record`，服务端记录为准 |

- 所有 `revision` 都来自同一个服务器单调递增计数器，与设备系统时间无关；客户端使用已知修订号做乐观并发，避免时钟偏差把旧数据误判为新数据。
- 旧客户端不携带 `baseRevision` 时仍兼容原有 `clientUpdatedAt` 时间戳逻辑；新客户端逐步切换到修订号协议。冲突响应统一包含 `code: "revision_conflict"`、`conflict: true`、`datatype`、`revision`。
- 快照写入响应返回新 `revision`：`{ ok: true, count, revision, updatedAt }`。
- **写盘可靠性**：每次分配修订号都先原子写入 `data/revision.json` 再写业务数据；写盘失败时不会只改内存继续，接口明确返回 `500 { code: "revision_persist_failed", error: "修订号写盘失败，已拒绝本次写入" }`，业务数据（快照/最爱/计数/字幕/高光/进度）保持原样。启动时若 `revision.json` 已存在但损坏或不可读，服务标记 `revisionBroken`（`/api/health` 可查），所有写接口同样返回该错误，避免修订号静默回退；修复或删除损坏文件（依赖快照 `revision` 兜底）后重启即可恢复。

### 删除墓碑生命周期

字幕删除墓碑、高光 `at=0` 墓碑、进度 `position=0` 墓碑与设备删除墓碑遵循同一生命周期：

1. **保留期（默认 90 天）**：墓碑完整保存在各自数据文件里，列表接口返回墓碑摘要、单条读取返回墓碑或 404；旧设备的旧版本/旧修订号上传会被跳过或返回 409 + 墓碑记录，不会复活已删除内容，正常设备拉取后清理本地并记录删除版本。
2. **清理条件**：墓碑的版本时间（取 `deletedAt` / `updatedAt` / `clientUpdatedAt` 中最大值）距今达到 `FAVOUR_TOMBSTONE_TTL_DAYS`，且在非干净模式下清理：移除原墓碑文件、写入紧凑账本 `data/tombstone-ledger.json`（仅保留 key、删除版本、修订号、清理时间，不含正文），并从列表/单条读取中消失（404）。正常记录与未过期墓碑不受影响；干净模式下跳过清理。服务启动时和每 6 小时自动执行，也可人工调用 `POST /api/tombstones/cleanup`（Bearer 鉴权，干净模式拒绝）触发，返回各类型清理数量。
3. **账本拦截（默认再保留 180 天）**：清理后的 key 仍存在于账本中，旧设备重新上线时：
   - 旧协议上传（不带 `baseRevision`、`clientUpdatedAt` 不晚于删除版本）返回 `200 { skipped: true, deleted: true, revision, clientUpdatedAt }`，内容不复活；
   - 新协议带旧 `baseRevision` 上传返回 `409 revision_conflict`，`record` 为账本里的删除记录，客户端据此清理本地；
   - 只有明确携带匹配账本 `revision` 的新版本上传（或旧协议带严格晚于删除版本的 `clientUpdatedAt`）才允许恢复，并移除账本拦截。
   - 账本条目超过 `FAVOUR_TOMBSTONE_LEDGER_TTL_DAYS` 后在下次清理时被遗忘，此后同 key 上传按全新内容接受（设备离线超过「保留期 + 账本期」后需要一次完整同步/重新共享）。
4. **设备删除墓碑**：超过保留期后从 `deleted-profiles.json` 移除并遗忘，旧设备重新上线会被当作全新设备重新注册（不再返回 410）；如仍需阻止，请在保留期内恢复或清理前备份数据目录。

### `GET /api/items`

需要 `Authorization: Bearer <token>`。返回当前快照；干净模式下返回空 `items` 且带 `cleanMode: true`。

### `PUT /api/items`

需要同样的鉴权头，请求体为整份快照。干净模式下返回 `403`（`code: "clean_mode"`），不改变已有数据。全量快照只负责收藏列表和其它字段：已存在条目的 `openCount`、`favorite`、`favoriteUpdatedAt` 都保留服务端当前值，不会被旧快照覆盖；新条目可以带初始值。服务端会做白名单清洗后再落盘：

- `url` 必须是 `http`/`https`，否则整条丢弃
- 按 `url` 去重，最多 20000 条（同一部作品的不同版本是不同的 URL，会各自保留）
- 标题截断到 1000 字符，标签最多 50 个
- `extras` 每项值截断到 2000 字符，最多 50 项
- 封面与头像支持 `http(s)` 或 `data:image/`，单条上限 200KB
- 未知字段会被丢弃

成功返回 `{ "ok": true, "count": n, "revision": ..., "updatedAt": ... }`。

**空列表覆盖保护 / 清空流程**：现有快照非空时，`items: []` 且未带 `allowEmpty: true` 返回 `409` 保护数据；用户二次确认清空后，扩展使用一次性授权带 `allowEmpty: true`，服务端额外保存一份不会被滚动清理的 `data/backups/items-before-clear-<时间戳>.json`（响应带 `preClearBackup` 文件名），再写入空快照。详见 [SYNC_PROTOCOL.md](SYNC_PROTOCOL.md)。

### `PATCH /api/items/favorite`

需要鉴权。浏览器扩展和 Android 修改「最爱」时统一调用这个局部接口，只改单条记录的 `favorite` 字段：

```json
{ "id": "<条目 id>", "favorite": true, "clientUpdatedAt": 1700000000000, "baseRevision": 12 }
```

- `baseRevision` 是客户端已知的服务端 `favoriteRevision`（旧数据没有该字段按 `0`）。匹配时写入并分配新的 `favoriteRevision`；不匹配返回 `409 { code: "revision_conflict", datatype: "favorite", favorite, favoriteRevision, favoriteUpdatedAt, revision }`，客户端采纳服务端权威值与新修订号，不覆盖新设备
- 旧客户端不传 `baseRevision` 时仍按 `clientUpdatedAt` 时间戳兼容：条目已有记录的 `favoriteUpdatedAt` 更大时跳过并返回 `{ "ok": true, "skipped": true, "favorite": <当前权威值>, "favoriteRevision": ..., "favoriteUpdatedAt": ... }`；相同值重复提交幂等
- 成功返回 `{ "ok": true, "id": ..., "favorite": ..., "favoriteUpdatedAt": ..., "favoriteRevision": ..., "updatedAt": ... }`。按 id 原子更新，其它字段和其它条目原样保留，避免整份 PUT 覆盖掉其它设备期间新增的收藏
- **权威规则**：`favorite` 以服务端裁决后的值为准；`PUT /api/items` 全量快照不会覆盖服务端已存在条目的 `favorite` / `favoriteUpdatedAt` / `favoriteRevision`（只有新条目允许使用快照里的初始值）
- 浏览器扩展需要 CORS 预检支持 `PATCH`
- 条目不存在返回 404，干净模式下写入返回 403

### `PATCH /api/items/open-count`

同样需要鉴权。点播放时推增量，避免两台设备同时点击互相覆盖：

```json
{ "id": "<条目 id>", "delta": 1, "requestId": "<客户端生成的唯一请求 ID>" }
```

- `delta` 必须是 1–100 的整数，服务端做 `openCount += delta`（上限 100 万）并分配新的 `openCountRevision`，返回 `{ "ok": true, "id": ..., "openCount": ..., "openCountRevision": ..., "updatedAt": ..., "requestId": ..., "replayed": false }`。条目不存在返回 404，干净模式下写入返回 403。
- **幂等去重**：`requestId` 由客户端在点播放入队时生成并持久化，失败或响应丢失后重试沿用同一个 ID。同一 `requestId` 重试返回第一次的结果（`replayed: true`，`openCount`/`openCountRevision` 不变），不会重复累加；同一个 `requestId` 被用于不同 `id`/`delta` 时返回 `409 { code: "request_id_reused" }`。幂等记录随快照原子写入 `items.json` 的 `openCountRequests`（保留 30 天、最多 2000 条，不通过 GET 暴露），重启或完整快照 PUT 后仍可重放。
- 旧客户端不传 `requestId` 时仍按普通增量累加（无法去重，保持兼容）。

**重要**：播放次数由这个接口独占写入。`PUT /api/items` 的全量推送会保留服务端已有的 `openCount`，所以扩展推整份快照不会抹掉手机端刚累加的次数；新条目可以带初始 `openCount`。

### `GET /api/subtitles`

需要鉴权。返回服务端保存的全部共享字幕摘要，**不含正文**，按更新时间倒序：

```json
{
  "subtitles": [
    { "key": "a1b2c3d4e5f6a7b8c9d0e1f2", "name": "abc-123.srt", "updatedAt": 1700000000000, "clientUpdatedAt": 1699999999000, "revision": 42, "textLen": 4213, "style": { "offset": 1500 } }
  ]
}
```

`key` 是作品页面地址的 SHA-256 前 24 位，由客户端计算，服务端不保存地址原文。客户端点「同步」时先拿这份清单，再按需逐个拉正文，避免一次传几 MB。每条摘要带服务端 `revision`（旧数据为 `0`）。
已删除的字幕以墓碑摘要返回（`deleted: true`、`deletedAt`、`clientUpdatedAt`、`revision`、`textLen: 0`），客户端据此识别远端删除；干净模式开启时返回空数组。

### `GET /api/subtitles/:key`

需要鉴权。返回该作品的完整字幕（正文 + 样式 + 更新时间），没有则 `404`。已逻辑删除时返回 `200` 墓碑记录：`{ key, deleted: true, deletedAt, clientUpdatedAt, updatedAt }`，正文不再下发。

### `PUT /api/subtitles/:key`

需要鉴权，请求体：

```json
{ "name": "abc-123.srt", "text": "1\n00:00:01,000 --> …", "style": { "offset": 1500, "size": 16 }, "clientUpdatedAt": 1700000000000, "baseRevision": 42 }
```

- `baseRevision` 是客户端已知的服务端 `revision`（旧数据或首次上传为 `0`）。匹配时写入并分配新 `revision` 返回；不匹配返回 `409 { code: "revision_conflict", datatype: "subtitle", revision, record }`，客户端采纳服务端记录/墓碑
- `text` 传空表示只更新样式，正文沿用服务端已有的
- 不带 `style` 表示这次只更新正文，样式沿用服务端已有的
- 旧客户端不传 `baseRevision` 时仍按 `clientUpdatedAt` 兼容：已有记录的该值更大时直接跳过（返回 `{ ok: true, skipped: true, ... }`），避免旧设备把新改动顶掉。不传则正常记录用服务端当前时间
- **删除墓碑保护**：服务端已有 `deleted: true` 墓碑时，只有带明确且晚于墓碑 `clientUpdatedAt` 的上传才会作为「恢复/重建」生效；不带版本或版本更旧的上传一律跳过并返回 `{ ok: true, skipped: true, deleted: true, clientUpdatedAt, deletedAt, updatedAt }`，旧设备不能把已删除字幕传回来
- 正文上限 2MB，`name` 截断到 200 字符
- `style` 只透传 `offset` / `size` / `color` / `bg` / `bold` / `pos` 六个字段
- 干净模式开启时返回 `403`

### `DELETE /api/subtitles/:key`

需要鉴权。删除改为**逻辑删除**，不会删除文件；删除版本可通过 query（`?clientUpdatedAt=...&baseRevision=...`）或 JSON body 传入，不传则用服务端接收时间。即使尚未上传过该 key 也会写入墓碑。

- 新客户端携带 `baseRevision`；与当前 `revision` 不一致返回 `409 { code: "revision_conflict", datatype: "subtitle", revision, record }`，不删除也不复活，客户端采纳服务端记录/墓碑
- 墓碑记录保存 `deleted: true`、`deletedAt`（删除时间戳）、`clientUpdatedAt`（修改版本）、`revision`（服务端修订号）、`updatedAt`
- 若已有更新版本的正常字幕或墓碑，旧删除请求会返回 `{ ok: true, skipped: true, deleted, clientUpdatedAt, ... }` 不生效
- 相同删除版本重试幂等，保留原 `deletedAt`
- 恢复规则：新客户端带匹配墓碑 `revision` 的 `baseRevision` 上传即可写回正常记录并分配新修订号；旧客户端仍必须带严格晚于墓碑的 `clientUpdatedAt`
- 干净模式下返回 `403`（`code: "clean_mode"`）

### 续播进度接口

`PUT /api/progress/:key` 需要鉴权，请求体 `{ "position": 12.5, "duration": 100, "clientUpdatedAt": 1700000000000, "baseRevision": 0 }`；`position=0` 表示从头播/已看完的清除墓碑。`key` 是 `SHA256(作品基础编号)` 前 24 位，`position`/`duration` 单位为秒。

- 成功返回 `{ "ok": true, "key": ..., "position": ..., "duration": ..., "clientUpdatedAt": ..., "updatedAt": ..., "revision": ... }`；数据落在 `data/progress/<key>.json`
- `baseRevision` 与当前记录 `revision` 不一致返回 `409 { code: "revision_conflict", datatype: "progress", revision, record }`，客户端采纳服务端记录；旧客户端不传 `baseRevision` 时仍按 `clientUpdatedAt` 大的赢兼容
- `GET /api/progress` 列出全部进度摘要，`GET /api/progress/:key` 读取单条；旧数据没有 `revision` 时按 `0` 返回并兼容旧时间戳

### `GET /api/highlights`

需要鉴权。返回全部高光记录（干净模式下为空数组）：

```json
{
  "highlights": [
    { "key": "a1b2c3d4e5f6a7b8c9d0e1f2", "at": 134.57, "clientUpdatedAt": 1700000000000, "updatedAt": 1700000000100, "revision": 42 }
  ]
}
```

`key` 是客户端算的 `SHA256(作品基础编号)` 前 24 位，同一作品的不同版本共用。`at` 单位是秒；记录带服务端 `revision`（旧数据为 `0`）；没记录则 `404`。

### `PUT /api/highlights/:key`

需要鉴权，请求体：

```json
{ "at": 134.57, "clientUpdatedAt": 1700000000000, "baseRevision": 42 }
```

- `baseRevision` 与当前记录 `revision` 不一致返回 `409 { code: "revision_conflict", datatype: "highlight", revision, record }`，客户端采纳服务端记录；不匹配不会覆盖
- `at` 传 `0` 表示删除（写 `at=0` 墓碑并分配新修订号，随同步传播）
- 旧客户端不传 `baseRevision` 时按 `clientUpdatedAt` 兼容：已有记录的该值更大时直接跳过，返回 `{ ok: true, skipped: true, ... }`
- 干净模式下返回 `403`
- 数据落在 `data/highlights/<key>.json`，原子写入

### 设备偏好与设备管理

干净模式下设备列表与单条详情都不可见（列表为空、详情 `404`），所有设备管理写操作也统一返回 `403`（`code: "clean_mode"`）：`PUT/PATCH/DELETE /api/profiles/:deviceId`、`POST /api/profiles/:deviceId/copy`、`POST /api/profiles/:deviceId/revive`。需要重命名、复制、恢复或删除设备时，先关闭干净模式，避免在隐藏状态下盲操作或误删已有设备数据。

### `GET /api/profiles`

需要鉴权。返回所有已保存的设备偏好摘要，按更新时间倒序；干净模式下 `profiles` 与 `deleted` 均为空数组：

```json
{ "profiles": [{ "deviceId": "a1b2c3…", "label": "Xiaomi 14", "updatedAt": 1700000000000 }] }
```

### `GET /api/profiles/:deviceId`

需要鉴权。返回该设备的完整配置；没有记录时返回 `404`。

### `PUT /api/profiles/:deviceId`

需要鉴权，请求体：

```json
{
  "schemaVersion": 1,
  "label": "Xiaomi 14",
  "settings": { "player": { "defaultSpeed": 1.25 }, "subtitleStyle": { "size": 18 } }
}
```

- `deviceId` 只允许 `[a-z0-9]{8,64}`（App 用 Android ID 派生，非法字符直接 400，避免路径穿越）
- `settings` 必须是对象，体积上限 512KB
- `label` 截断到 80 字符
- 服务端不解析 `settings` 内部结构，原样存取并补上 `updatedAt`
- 干净模式下返回 `403`（`code: "clean_mode"`）

### `DELETE /api/profiles/:deviceId`

需要鉴权。删除该设备的记录，不存在时也返回成功；干净模式下返回 `403`（`code: "clean_mode"`），不会创建删除墓碑。

### `PATCH /api/profiles/:deviceId`

重命名设备。请求体 `{ "customLabel": "客厅手机" }`，传空字符串即恢复默认（用 App 上报的机型名）。

- `customLabel` 上限 40 字符
- App 后续上传只更新 `label`，不会冲掉这里设的自定义名
- 干净模式下返回 `403`（`code: "clean_mode"`）

### `POST /api/profiles/:deviceId/copy`

把源设备的配置复制到另一台设备。请求体 `{ "targetDeviceId": "…" }`。

- 目标设备不存在时会被创建
- 复制后手机端需在「偏好同步」里点一次「从服务端恢复」才会生效
- 干净模式下返回 `403`（`code: "clean_mode"`）

### `GET /api/storage`

返回当前存储信息：`{ dataDir, profilesDir, defaultProfilesDir, deviceCount }`。

### `PUT /api/storage`

修改偏好数据目录。请求体 `{ "profilesDir": "D:/favour-data/profiles" }`。

- 必须是绝对路径，且不能是磁盘根目录或系统目录（`Windows`、`Program Files`、`ProgramData`、`/etc`、`/usr` 等）
- 目标目录必须为空或不存在，有其它设备文件时返回 409
- 迁移策略：先复制、核对文件数、再删源；失败时保留原目录
- 成功后写入 `data/storage.json`，运行中的服务立即切换，**不需要重启**

## 快照格式

```json
{
  "schemaVersion": 1,
  "revision": 42,
  "updatedAt": 1700000000000,
  "items": [
    {
      "id": "…",
      "url": "https://example.com/page",
      "title": "…",
      "tags": ["…"],
      "favorite": false,
      "favoriteUpdatedAt": 1700000000000,
      "favoriteRevision": 40,
      "watched": false,
      "openCountRevision": 41,
      "lastOpenedAt": 0,
      "extras": [{ "key": "code", "label": "编号", "value": "…" }],
      "cover": "https://…",
      "source": { "id": "…", "name": "…" },
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000
    }
  ],
  "actressAvatars": { "人物名": "https://…" },
  "actressMeta": { "人物名": { "favorite": true, "order": 10 } }
}
```

`extras` 是一个开放的键值数组，具体有哪些 `key` 由写入方的解析规则决定，服务端不校验含义，只做长度限制。

## 内置浏览端

`public/` 是一个 PWA，访问服务根路径即可打开。

- 首次访问需要输入访问令牌，令牌保存在浏览器 `localStorage`
- 列表支持搜索、分页与人物筛选；同一个编号的多个版本合并成一张卡片，详情里可切换版本，播放按优先级自动选版本
- 断网时回退到上一次缓存的快照
- 在 Android 上可以把条目交给已安装的 App 打开，其余平台直接打开原始页面
- 顶部「同步设备」按钮进入 `devices.html`：查看各设备同步了哪些设置、重命名、删除、把某台设备的配置复制到另一台，以及修改数据存放目录；干净模式下顶部会明确提示设备管理已暂停，设备列表为空且写操作会被服务端拒绝
- 页脚两个开关相互独立，职责不同：**眼睛**是「隐藏收藏」，只作用于当前浏览器、只控制这里显不显示收藏，状态存在本地、缓存照常保留，关掉立刻恢复，不通知服务端也不影响其它设备；**盾牌**是「干净模式」，走 `PUT /api/privacy`，暂停数据同步并拒绝所有用户数据写入（所有读取端含安卓都读不到新数据，已有数据仍完整留在服务端，关闭后恢复读写），**不影响浏览端的收藏显示**——开启后本页仍用本地缓存照常显示，是否显示只由眼睛决定，关掉盾牌会自动拉回最新数据

## 部署建议

- 服务默认只监听回环地址，**不要直接暴露到公网**。需要跨设备访问时，建议放在私有组网（如 Tailscale）或反向代理后面，并只开放给可信设备。
- `data/token.txt` 是明文令牌文件，注意目录权限；令牌一旦泄露，删除该文件重启即可轮换，然后同步更新所有客户端。
- CORS 当前是 `*`，如果服务可能被浏览器之外的场景访问，建议按实际来源收紧。
- 日志只 append 不轮转，长期运行建议自行加轮转。

## 目录

```
server.mjs          全部服务逻辑
start.ps1           启动脚本（输出追加到日志）
SYNC_PROTOCOL.md    三端统一数据同步协议（权威来源/冲突/墓碑）
MIGRATION.md        旧版独立服务数据迁移、修订号转换与回滚说明
public/             内置浏览端（PWA）
  index.html
  app.js            加载、筛选、分页、详情
  cards.js          卡片与详情渲染
  sw.js             Service Worker 离线壳
  *.css
tests/server.test.mjs 服务端协议/安全/迁移兼容测试
tools/gen-icons.mjs 生成应用图标
tools/verify-legacy-data.mjs 旧数据目录迁移校验脚本
data/               运行时数据（已忽略，不提交）
  tombstone-ledger.json 过期删除墓碑的紧凑账本（运行时生成）
```

## 说明

本仓库只是同步与浏览的基础设施，不含任何内容数据。`data/` 目录被 `.gitignore` 排除，快照内容始终留在自己的机器上。

使用前请确认自己对所整理页面的访问权限，并遵守相关站点的服务条款与所在地法律。
