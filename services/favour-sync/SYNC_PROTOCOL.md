# Favour 数据同步协议（FAV-007）

本文档定义 Favour 三个项目（`favour-sync` 同步服务、`favour-plugin` Chrome 扩展、`favour-player` Android 播放器）之间每类数据的**权威来源、读写职责、合并位置、冲突策略、删除传播和离线补传规则**。接口实现与字段以 `allinone-sync/services/favour-sync/server.mjs` 为准（该目录是服务端唯一权威源码，原独立仓库 `ZikiP/favour-sync` 已归档只读），新增同步数据时必须先更新本协议再实施。旧版数据迁移、修订号懒分配与回滚见 [MIGRATION.md](MIGRATION.md)。

## 1. 基本约定

- 所有写接口使用 `Authorization: Bearer <token>` 鉴权；扩展与 Android 共用中间服务令牌。
- 服务端维护**全局单调递增修订号**（`data/revision.json`，重启不回退）。快照、最爱、字幕、高光、进度写入都从该计数器分配版本。
- 新客户端写入时携带 `baseRevision`（自己已知的服务端修订号）。不匹配时服务端返回明确冲突：
  ```json
  {
    "error": "数据版本冲突：服务器已有更新版本，请先拉取合并后再重试",
    "code": "revision_conflict",
    "conflict": true,
    "datatype": "snapshot | favorite | subtitle | highlight | progress",
    "revision": 42
  }
  ```
- 旧客户端不携带 `baseRevision` 时，服务端保留原有 `clientUpdatedAt` 时间戳兼容路径；新客户端以服务器修订号为准，逐步减少对设备系统时间的依赖。
- 修订号必须先原子写盘（`revision.json`）再写业务数据；写盘失败不能静默继续，必须返回 `500 code:"revision_persist_failed"` 且不落业务数据；启动时 `revision.json` 损坏/不可读同样拒绝写入，避免修订号回退。
- 干净模式开启时，所有用户数据写接口返回 `403 code:"clean_mode"`，读取端返回空/404；已有数据不变，只有 `PUT /api/privacy` 可关闭。

## 2. 数据权威矩阵

| 数据 | 建议权威来源（正式定义） | 同步方式 | 修改方 | 读取方 | 合并方 | 冲突策略 | 删除传播 | 离线补传 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 收藏基本信息（URL/标题/标签/extras/封面/已看等） | 浏览器扩展 | 完整快照 `PUT /api/items` | 扩展（管理页、收藏动作、刮削、备份导入） | 扩展本地为主；Android 拉取只读 | 扩展（快照冲突时按服务端优先合并） | 快照顶层 `revision` + `baseRevision` 乐观并发；冲突 `409 snapshot`，扩展拉取服务端快照：**已有条目以服务端为准**，只追加本机新增条目，再带新修订号重试 | 收藏从扩展本地删除后由下一次完整快照移除；空列表必须二次确认并带 `allowEmpty:true` 才可清空，否则 409 保护 | 扩展本地存储；变化后 1.2 秒防抖推送；失败按退避闹钟重试；离线期间本地保留 |
| 最爱状态 `favorite` | **同步服务器** | 局部 `PATCH /api/items/favorite` | 扩展（爱心按钮/批量操作）、Android（爱心按钮） | 扩展本地 overlay + 管理页拉取；Android 拉取快照 + 本地待推覆盖层 | 服务端按记录修订号裁决；客户端冲突时采纳服务端 | 条目 `favoriteRevision` + `baseRevision`；冲突 `409 favorite` 返回当前 `favorite/favoriteRevision`，客户端清除待推并采纳服务端值；旧客户端走 `clientUpdatedAt` 较大者赢 | 条目从快照删除即不再有最爱；局部接口无单独删除 | 扩展 `favoriteQueue`、Android `FavoriteStore` 待推队列保存 `baseRevision` 与时间戳，失败重试；仅精确匹配的已发送项出队，请求期间新点击保留 |
| 播放次数 `openCount` | **同步服务器** | 增量 `PATCH /api/items/open-count`（带 `requestId`） | 扩展（播放页点击）、Android（点击播放） | 扩展、Android 拉取显示 | 服务端累加；客户端取 max/合并 | 增量天然可合并，使用 `openCountRevision` 标记每次服务端累加；`requestId` 幂等重放防止响应丢失重试重复计数；**完整快照 PUT 永不覆盖服务端已有计数与修订号** | 随条目删除失效 | 扩展 `playCountQueue`（每次点击生成持久化 requestId）、Android `OpenCountStore`（待推请求列表含 requestId）；所有目标确认才出队；干净模式保留队列；旧 `id -> number` 队列自动迁移为稳定的 `legacy:<id>` 请求 |
| 播放进度 | **最新有效版本**（服务器记录修订号裁决） | 双向 `PUT/GET /api/progress/:key` | Android、扩展播放页 | Android、扩展 | 客户端拉取合并；服务端记录权威 | 记录 `revision` + `baseRevision`；冲突 `409 progress` 返回服务端 `record`，客户端采纳；旧服务端回退 `clientUpdatedAt`；`position=0` 是清除墓碑 | 清除以 `position=0` 记录写入并随修订号传播；收到更新修订号墓碑时清本地续播 | Android `PlaybackStore` 保存 `revision/pending`（含 position=0 墓碑）；扩展本地记录保留 `revision`，推送失败保留待推；同步时先推待推再拉更新 |
| 高光时刻 | **最新有效版本**（服务器记录修订号裁决） | 双向 `PUT/GET /api/highlights/:key` | Android、扩展播放页 | Android、扩展 | 客户端拉取合并；服务端记录权威 | 记录 `revision` + `baseRevision`；冲突 `409 highlight` 返回服务端 `record`；旧服务端回退时间戳；`at=0` 为删除墓碑 | 删除写 `at=0` 墓碑并分配新修订号，随同步传播；客户端收到更新墓碑清除本地高光 | Android `HighlightStore` 保存 `revision/pending`；扩展本地记录保留 `revision`；同步时先推待推再拉更新；请求期间的新本地操作不被旧响应覆盖 |
| 共享字幕 | **最新有效版本**（服务器记录修订号裁决） | 双向 `PUT/GET/DELETE /api/subtitles/:key` + 清单 | Android 同步（扩展不参与共享字幕） | Android | Android 拉取清单/正文合并；服务端记录权威 | 记录/墓碑 `revision` + `baseRevision`；冲突 `409 subtitle` 返回服务端 `record`（正文或墓碑），客户端采纳；旧服务端回退墓碑/时间戳规则 | **逻辑墓碑**：`DELETE` 不删文件，保存 `deleted:true`、`deletedAt`、`clientUpdatedAt`、`revision` 并进入清单；旧设备旧版本/无版本上传被跳过；恢复必须带匹配墓碑的 `baseRevision` 或更新版本重新上传 | Android `SubtitleStore` 保存 `sharedRevision`、本地删除待推队列 `pendingDeletes`（删除版本+基线修订号）；`syncAll` 顺序：补推删除 → 拉清单清远端墓碑 → 推有效本地字幕 → 拉更新正常字幕 |
| 播放器偏好（播放设置、字幕样式默认值、缓存上限、解析规则等） | **每台设备独立** | 按设备 `PUT/GET/DELETE/PATCH /api/profiles/:deviceId` | 对应设备 Android 自己；网页设备管理页可重命名/复制/恢复/删除 | 同设备 Android；网页管理页 | 不跨设备合并；复制由用户显式操作 | 单设备覆盖，不做跨设备修订号裁决；设备 id 为 Android ID；删除写入设备删除墓碑（`deletedProfiles`），阻止旧设备下次同步自动重建，需显式 `revive` 恢复；干净模式禁止设备管理与写入 | 设备删除记录在 `/api/profiles` 的 `deleted` 列表；App 端识别已删除不再自动上传；网页可手动恢复 | Android 离开/上传时推送；干净模式暂停；首次恢复失败不覆盖服务端；重试沿用最后错误状态 |
| 演员偏好（演员收藏 `favorite`、排序 `order`、头像 `actressAvatars`） | **浏览器扩展**（当前唯一写入方） | 随完整收藏快照 `PUT /api/items` 的 `actressMeta` / `actressAvatars` 字段同步 | 仅扩展（演员页切换收藏/排序、补全头像、备份恢复） | 扩展本地；Android 拉取快照只读展示/排序 | 扩展在快照冲突合并时执行；服务端只做白名单清洗与存储 | 随快照 `revision` 与 `baseRevision` 裁决；冲突合并时服务端已有键优先，只补本机新增键；Android 当前无写接口，不参与修改 | 随快照整体更新；暂不提供单键删除墓碑，删除需通过扩展下次完整快照体现 | 扩展本地即权威副本；失败走快照推送重试；Android 离线展示最近缓存 |

> 演员偏好当前明确为「扩展权威、Android 只读」。若未来允许 Android 修改演员收藏/排序，必须先新增局部接口（建议 `PATCH /api/actress-preferences`）并升级为服务器修订号权威，不能直接让 Android 覆盖完整快照里的演员数据。

## 3. 完整快照与清空收藏流程（FAV-006）

1. 普通自动同步：`buildSyncBody` **不带** `allowEmpty`。即使扩展本地 `items` 意外为空，服务端 `PUT /api/items` 在现有快照非空时仍返回 `409`（"拒绝用空列表覆盖"），不会误清空。
2. 用户显式清空入口：管理页「更多… → 清空全部收藏」，弹窗需**两次确认**（第 1 步「我已了解，继续」→ 第 2 步「确认清空」）。
3. 第 2 步确认后：
   - 先下载一份本机清空前备份 `Favour/favour-before-clear-<时间>.json`；
   - 写入一次性、带过期时间的 `emptySyncAuthorization` 到 `chrome.storage.local`；
   - 清空本地 `items`（并清空 `favoriteQueue` / `playCountQueue`）；
   - 立即触发同步；后台仅在「当前快照为空 + 授权有效」时在完整 PUT 中携带 `allowEmpty:true`；
   - 所有活跃目标确认成功后消费/删除该一次性授权；若同步失败或处于干净模式则保留授权供后续重试；本地重新出现收藏或授权过期会自动失效。
4. 服务端 `PUT /api/items` 在 `items.length === 0 && snapshot.items.length > 0 && allowEmpty === true` 时：
   - 额外写一份不会被滚动清理的 `data/backups/items-before-clear-<时间戳>.json`；
   - 正常写入空快照并推进 `revision`，响应返回 `preClearBackup` 文件名。

## 4. 修订号与冲突响应约定

- 快照：`PUT /api/items` body 带 `baseRevision`；响应返回新 `revision`；`GET /api/items` / `/api/health` 返回当前快照 `revision`。
- 局部记录：字幕/墓碑、高光、进度记录带 `revision`；条目带 `favoriteRevision`、`openCountRevision`。
- 所有 409 冲突响应必须包含 `code:"revision_conflict"`、`conflict:true`、`datatype`、`revision`，局部记录冲突还带 `record` 或当前权威字段，使客户端能直接采纳服务端状态。
- 旧数据无修订号按 `0` 处理；第一次新写入后分配新修订号，保证平滑升级。

## 5. 离线、重试与并发

- 扩展：同步失败进入指数退避重试（`favour-sync-retry` alarm）；干净模式暂停不计失败并定时只读探测恢复；收藏/播放次数各自队列持久化；完整快照冲突自动拉取合并后重试一次。
- Android：偏好/最爱/字幕/高光/进度都有本地持久化状态与待推标记；请求失败保留待推，下次同步/进入播放器时补传；推送期间用户产生的新修改不被旧响应覆盖（精确匹配已发送记录后才清 pending）。
- 删除传播：字幕/高光/进度使用墓碑记录（版本号/修订号递增），客户端拉取到更新墓碑时清理本地；设备偏好删除用 `deletedProfiles` 墓碑；完整快照删除由扩展权威列表体现。
- 干净模式优先级高于所有同步：客户端先探测/服务端强制 403，任何自动或人工写入都不能改变服务端数据。

## 6. 播放次数幂等（NEW-004）

- 请求：`PATCH /api/items/open-count` body `{ id, delta, requestId }`；`requestId` 由客户端在点播放入队时生成并持久化（扩展 `playCountQueue` 的 key、Android `OpenCountStore` 的 pending 请求），重试沿用同一个值，请求期间的新点击生成新 `requestId`。
- 服务端：同一 `requestId` 的第一次成功请求记录 `{ id, delta, openCount, openCountRevision, updatedAt }`，该记录随快照原子写入 `items.json` 的 `openCountRequests`（保留 30 天、最多 2000 条，`GET /api/items` 不暴露）。重复请求 payload 一致时返回 `200`、`replayed: true` 与首次结果，不再累加；payload 不一致返回 `409 code:"request_id_reused"`；完整快照 PUT 和重启都必须保留该记录。旧客户端不带 `requestId` 仍按原有增量逻辑兼容。

## 7. 修订号持久化可靠性（NEW-005）

- `allocateRevision()` 先写 `revision.json`（临时文件 + rename）成功后才更新内存计数；写盘失败抛出错误，所有写接口通过统一错误响应返回 `500 { code: "revision_persist_failed", error: "修订号写盘失败，已拒绝本次写入" }`，且不写入快照/局部记录/墓碑。
- 启动时 `revision.json` 存在但无法读取或解析非法时设置 `revisionBroken`（`/api/health` 返回 `ok:false`、`revisionBroken:true`），所有写接口同样明确报错而不是从更小修订号重新开始；修复该文件后重启恢复。
- 失败的写入不登记幂等记录，修复后同一 `requestId` 重试会真正执行一次。

## 8. 删除墓碑生命周期（NEW-009）

| 阶段 | 期限（可通过环境变量调整） | 行为 |
| --- | --- | --- |
| 活动墓碑 | `FAVOUR_TOMBSTONE_TTL_DAYS` 默认 90 天 | 字幕/高光/进度的删除墓碑保存在原数据目录并出现在列表/单条读取；设备删除墓碑在 `deleted-profiles.json`。旧设备旧版本或旧修订号上传被跳过/409 + 墓碑记录，不能复活；正常设备拉取后清理本地 |
| 清理 | 墓碑版本时间（`deletedAt`/`updatedAt`/`clientUpdatedAt` 取最大）距今达到保留期，且非干净模式 | 启动时与每 6 小时自动执行（`FAVOUR_TOMBSTONE_TTL_DAYS=0` 关闭），也可 `POST /api/tombstones/cleanup`（Bearer，干净模式拒绝）手动触发；移除墓碑文件/设备墓碑，并把 key、删除版本、修订号、清理时间写入紧凑账本 `tombstone-ledger.json`；列表/单条读取不再返回该墓碑（404） |
| 账本拦截 | 账本条目在 `FAVOUR_TOMBSTONE_LEDGER_TTL_DAYS` 默认 180 天内 | 旧设备重新上线：旧协议（无 `baseRevision`、`clientUpdatedAt` 不晚于删除版本）上传返回 `200 skipped deleted:true`；新协议旧 `baseRevision` 上传返回 `409 revision_conflict` 且 `record` 为账本删除记录；只有携带匹配账本 `revision` 的上传（或旧协议严格更新 `clientUpdatedAt`）才恢复并移除账本拦截 |
| 遗忘 | 超过保留期 + 账本期 | 账本条目在下次清理时删除，同 key 之后上传按全新内容接受；离线超期的设备需先完整同步或重新共享。设备删除墓碑过期后遗忘，旧设备重新注册按全新设备处理 |

## 9. 已知限制

- 未升级且不携带 `baseRevision` 的旧客户端仍走 `clientUpdatedAt` 时间戳兼容路径；完全消除对系统时间依赖需要客户端升级完成。
- 离线时间超过「墓碑保留期 + 账本期」的旧设备重新上线时，服务端已遗忘该删除记录，同一 key 上传会被当成新内容（无法区分极旧设备与全新上传）；需要完整同步窗口的部署可调大两个 TTL 环境变量。
- 多同步目标且各目标服务端内容分叉时，完整快照冲突按目标逐个收敛；同一数据建议只指向一个主同步服务。
