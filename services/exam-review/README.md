# 事业编复习系统

广东事业编统考知识点复习站点 + 跨设备复习进度同步 + 每日复习清单。

## 运行

```bash
node server.mjs
# 或
powershell -NoProfile -File start.ps1
```

默认监听 `127.0.0.1:8793`，访问前缀 `/exam`（直连时访问 `http://127.0.0.1:8793/exam/`）。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8793` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址 |
| `BASE_PATH` | `/exam` | 页面与接口挂载前缀 |
| `EXAM_DATA_DIR` | `./data` | 运行数据目录（`progress.json`、`daily.json`） |

## 接口

- `GET /api/health`：探活
- `GET /api/progress`：读取复习进度
- `POST /api/progress`：写入复习进度 `{ state, updatedAt }`
- `GET /api/daily?refresh=1`：今日复习清单；当天已有缓存则直接返回，否则按当前进度即时生成

页面资源只暴露 `index.html`、`css/`、`js/`、`assets/`，`src/`、`tools/`、`data/` 不对外。

## 每日清单脚本

```bash
node tools/daily_review.mjs
```

生成结果写入 `data/daily.json`（遵循 `EXAM_DATA_DIR`）。

## 测试

```bash
node --test tests/exam.test.mjs
```
