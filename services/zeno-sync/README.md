# Zeno Sync（独立同步服务）

从 [Zeno](https://github.com/ZikiP/Zeno) 的多端同步模块抽出的独立服务，只保留数据收敛相关能力，不包含阅读器静态资源、抓取代理与渲染。基于 Zeno 的 MIT 许可发布，见 [LICENSE](./LICENSE)。

## 运行

需要 Node.js 22+（使用内置 `node:sqlite`，无需 `npm install`）。

```bash
node server.mjs
# 或
powershell -NoProfile -File start.ps1
```

默认监听 `127.0.0.1:8794`，数据库为 `data/zeno.db`，首次启动会在数据目录生成 `token.txt`。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8794` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址 |
| `ZENO_SYNC_DIR` | `./data` | 数据目录 |
| `DB_PATH` | `<数据目录>/zeno.db` | SQLite 数据库路径；可指向已有 Zeno 数据库实现共用 |
| `SYNC_TOKEN` | 读 `token.txt` | 同步接口令牌；不设且无文件时自动生成 |
| `BASE_PATH` | 空 | 可选访问前缀 |
| `ZENO_LOG_FILE` | 空 | 可选：启用内置轮转日志文件（`ZENO_LOG_MAX_BYTES` / `ZENO_LOG_KEEP`） |
| `ALLOWED_HOSTS` | 空 | 额外的抓取白名单域名（仅同步模块用于推导允许来源） |

## 接口

- `GET /api/health`（公开；带令牌时返回 `dbPath` 与 `allowedHosts`）
- `GET /api/metrics`（需令牌）
- `GET /api/sync/clients`（需令牌）
- `GET /api/sync/pull?since=<seq>&deviceId=<id>`（需令牌）
- `POST /api/sync/push`（需令牌）
- `POST /api/sync/forget-plugin`（需令牌）

冲突策略与 Zeno 保持一致：全部按 `updatedAt` 时间戳大者胜，删除通过墓碑参与 LWW，合并幂等且可交换。

## 测试

```bash
node --test tests/sync.test.mjs
```
