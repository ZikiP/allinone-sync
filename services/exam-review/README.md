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
- `GET /api/progress`：读取复习进度，返回 `{ state, versions, updatedAt }`
- `POST /api/progress`：写入复习进度 `{ state, versions, updatedAt }`，服务端按条目/字段合并后返回合并结果
- `GET /api/daily?refresh=1`：今日复习清单；当天已有缓存则直接返回，否则按当前进度即时生成

## 多设备合并规则

同步状态分为 `pointState`（考点掌握）、`newsRead`（时政已读）、`stars`（重点例题）、`dailyDone`（每日任务打卡）四类，每个条目带独立 `updatedAt` 版本号，删除通过墓碑版本传播：

- 多台设备修改不同条目：合并保留全部修改，不再整份覆盖
- 多台设备修改同一条目：版本号大者胜；版本号相同则「有值优先于删除」，都有不同值时按字符串序取较大者，保证合并交换律与幂等
- 旧格式客户端（不带 `versions`）仍可写入：只合并有值条目，不会删除其它设备的条目
- `dailyDone` 只保留最近 14 天

合并实现位于 [`js/merge.js`](./js/merge.js)，浏览器（`window.ExamMerge`）与服务端共用同一份代码。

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
