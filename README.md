# 韩小圈影视（jennyhow）Stremio 静态插件

一个**完全不需要后端服务器**的 Stremio 影视插件。所有数据以静态 JSON 形式托管在 GitHub Pages 上，
播放地址直连 CDN，客户端直接从 CDN 拉流，中间没有任何自建服务器参与。

---

## 📍 在线地址（全部）

### 所有插件统一地址（推荐）

全部影视插件已合并进同一仓库 `movie-hub`，完整汇总见 `movie-hub/README.md`：

| 插件 | manifest.json 地址 |
|---|---|
| 橘子TV · 实时影视 ⭐ | `https://17683813062.github.io/movie-hub/juzitv87/manifest.json` |
| 韩小圈影视（本插件） | `https://17683813062.github.io/movie-hub/jennyhow/manifest.json` |
| 静态插件示例 | `https://17683813062.github.io/movie-hub/demo/manifest.json` |

### 本插件地址（旧仓库，仍可用）

| 用途 | 地址 |
|---|---|
| **插件安装地址（Stremio / 网页壳子都用这个）** | `https://17683813062.github.io/jennyhow-addon/manifest.json` |
| 插件站点根目录 | `https://17683813062.github.io/jennyhow-addon/` |
| 插件仓库 | `https://github.com/17683813062/jennyhow-addon` |

在 Stremio 客户端里：**设置 → 附加组件 → 添加 → 粘贴上面的 manifest.json 地址**。

在网页壳子里：**右上角齿轮 → 插件管理 → 粘贴上面的 manifest.json 地址 → 添加**。

### 网页壳子（用来播放）

| 用途 | 地址 |
|---|---|
| GitHub Pages 版 | `https://17683813062.github.io/stremio-web-player/` |
| WorkBuddy 托管版 | `https://stremio-web-player.app.workbuddy.host/?sharecode=DOORFB77YV` |
| 壳子仓库 | `https://github.com/17683813062/stremio-web-player` |

### 示例插件（教学用，与本插件无关）

| 用途 | 地址 |
|---|---|
| 静态插件示例 | `https://17683813062.github.io/stremio-addon/manifest.json` |

### 插件协议各资源路径

```
GET {BASE}/manifest.json
GET {BASE}/catalog/{type}/{id}.json
GET {BASE}/meta/{type}/{id}.json
GET {BASE}/stream/{type}/{id}.json
```

其中 `{BASE}` = `https://17683813062.github.io/jennyhow-addon`

- **type**：`movie` | `series`
- **catalog id**：站点 4 个分类 × 2 种类型，共 8 个
  `cat1-movie` `cat1-series` `cat2-movie` `cat2-series`
  `cat3-movie` `cat3-series` `cat4-movie` `cat4-series`
  对应分类：1=最新韩剧　2=韩国电影　3=韩国综艺　4=韩国动漫
- **meta / stream id**：`jennyhow_{vid}`（作品）、`jennyhow_{vid}_e{集号}`（剧集某一集）

---

## 为什么能做到零服务器

实测 `jennyhow.com` 的关键性质：

| 性质 | 实测结果 | 对方案的意义 |
|---|---|---|
| 播放地址来源 | 播放页 HTML 内直写 `var now="https://.../index.m3u8"` | 无需执行 JS，无需解混淆 |
| 防盗链 | **无 Referer / 无 Cookie / 无 UA 校验**，直连返回 200 | 不需要流代理服务器 |
| CDN 跨域 | m3u8 与子清单均返回 `Access-Control-Allow-Origin: *` | 浏览器可直连拉流 |
| 分片(.ts) | 直连 200，实测下载到 MPEG-TS 同步字节 | 客户端可直接拉流播放 |
| m3u8 稳定性 | 2022 年的地址至今仍可播，URL 长期不变 | 可预生成、长期有效 |
| 多线路 | 每集常有 2 条线路（云播/快播），指向不同 CDN | 单源失效仍有备份 |

请求链路：

```
[增量抓取脚本]  jennyhow.com → 静态 JSON
                      │
                      ▼
        GitHub Pages（静态托管，无后端）
                      │
                      ▼
    Stremio / 网页壳子  ────直连────►  CDN  (m3u8 → .ts 分片)
```

### 一个必须说明的技术边界

「**零服务器**」和「**完全按需实时解析**」在 Stremio 协议下是互斥的：

- Stremio 插件协议是**请求→响应**式的。要做到「用户点哪一集，才去解析哪一集」，
  就必须有一个能在运行时替用户去请求站点的进程 —— 那就是服务器。
- 而 `jennyhow.com` 的所有页面**都没有返回 CORS 头**，浏览器无法跨域读取它的 HTML
  （已实测：`/api.php/provide/vod` 返回 404、无 JSON 接口、robots/sitemap 均 404），
  所以「让网页壳子在浏览器里直接解析」这条路走不通。

因此本项目走的是**第三条路**：把「解析」这一步放在离线/定时环节完成，
把「播放」这一步交给浏览器直连 CDN —— 播放阶段确实零服务器、零代理、零转发。

---

## 抓取策略：串行 + 限速 + 增量

### 限流真相（重要更正）

早期文档写「站点有 IP 级请求配额、短时间请求 6-7 次就会被封」，**这个结论是错的**——
封禁由**并发**触发，与请求次数无关。实测：

- 并发 6 路 → 立刻出现 `444` / 连接重置
- **串行 + 1.2 秒间隔 → 连续数十次请求全部 200**

`tools/sync.js` 因此采用串行抓取，默认间隔 1.4 秒。

### 只抓需要的，不做全量拉取

| 策略 | 参数 | 效果 |
|---|---|---|
| 每类限量 | `--per-cat 20` | 每类只取前 20 部（与壳子每类显示条数一致） |
| 只取首集 + 最新集 | `--head-eps 1 --tail-eps 5` | 每部作品只解析 6 集，不碰上百集的完整综艺合集 |
| 只取一条线路 | `--lines main` | 云播/快播二选一（集数多的那条） |
| 半量取流 | 内置 | 播放页同时给出本集与下一集，隔集抓一次覆盖两集，请求量再减半 |

一次完整同步（4 分类 × 每类 20 部）约 **330 次请求 / 7 分钟**，
产出 80+ 部作品、300 个播放文件，体积不到 1 MB。

### 增量更新

`src/.state.json` 记录每个作品已解析的集数与 m3u8：

- 新作品 → 抓详情 + 解析集数
- 新增集数 → **只补抓新增的那几集**
- 已有集 → 直接复用 m3u8，不重复请求

---

## 目录结构

```
src/
  manifest.json           插件清单（catalog/meta/stream 资源声明）
  _headers                CORS 头
  assets/                 logo.png / background.png（零依赖手写 PNG 编码器生成）
  catalog/movie|series/   目录列表
  meta/movie|series/      作品详情（含 series 的集数列表）
  stream/movie|series/    播放源（m3u8 直链）
  .state.json             增量同步状态（作品 → 集数 → m3u8）
tools/
  sync.js                 ★ 增量同步器（串行抓取 + 增量复用 + 半量取流）
  make-assets.js          生成 logo / 背景图（手写 PNG 编码器，无外部依赖）
  verify.js               协议校验（catalog → meta → stream 链路完整性）
  e2e.js                  端到端联调（manifest→catalog→meta→stream→m3u8→.ts 分片）
  publish.js              走 GitHub REST API 发布到 gh-pages / main 分支
  workflows/sync.yml      定时同步工作流（副本，启用方式见下）
```

---

## 用法

### 本地同步（增量）

```bash
npm run sync          # 增量同步到 src/
npm run check         # 体检：检查已有 m3u8 是否还活着，失效的自动剔除
npm run verify        # 协议校验
npm run assets        # 重新生成图标
```

常用参数（直接调 `tools/sync.js`）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--cats 1,2,3,4` | 全部 | 要同步的分类 |
| `--pages N` | 1 | 每个分类取前 N 页 |
| `--per-cat N` | 20 | 每个分类最多保留多少部作品 |
| `--head-eps N` | 1 | 每条线路解析开头多少集 |
| `--tail-eps N` | 11 | 每条线路解析结尾（最新）多少集，`0` = 不限 |
| `--lines main\|all` | main | 解析一条还是全部线路 |
| `--interval MS` | 1500 | 请求间隔 |
| `--refresh-hours N` | 12 | 详情页多久重抓一次（用于发现新集） |
| `--max-works N` | 0 | 本次最多处理多少部新作品 |
| `--dry` | | 只统计不写文件 |

### 发布

```bash
node tools/publish.js --repo 17683813062/jennyhow-addon            # 发到 gh-pages
node tools/publish.js --repo 17683813062/jennyhow-addon \
     --branch main --dir . --dist ./.tmp-push --render false \
     --include-state --skip-pages                                  # 发源码到 main
```

> 说明：本机 `git push` 走 HTTPS 会被中间网络拦截，所以发布统一走 GitHub REST API。

### 端到端联调

```bash
node tools/e2e.js
```

会按网页壳子的真实请求顺序跑一遍：manifest → catalog → meta → stream → m3u8 → 视频分片，
并检查每一步的 CORS 头。

---

## 自动更新（GitHub Actions）

工作流文件：`tools/workflows/sync.yml`（与 `.github/workflows/sync.yml` 内容一致）。

> **启用它需要额外一步**：GitHub 禁止通过 API 写入 `.github/workflows/` 路径
> （要求令牌带 `workflow` scope），所以这个文件目前只在仓库里以副本形式保存。
>
> 启用方式二选一：
> 1. 给一个带 `workflow` scope 的令牌，我直接推上去；
> 2. 在仓库网页端新建 `.github/workflows/sync.yml`，内容复制 `tools/workflows/sync.yml` 即可。
>
> 启用后每 3 小时自动增量同步一次并发布，**你不需要任何服务器**。

不启用也能用：随时让我「刷新一下」，一条命令跑完增量同步并发布。

---

## 内容与合规

本插件仅做技术演示。目标站点是未授权的影视采集站，其内容涉及版权保护作品。
将本插件公开发布等同于协助盗版分发；请自行评估并在适用法律框架内使用。

站点元数据不含 TMDB / IMDb ID，因此本插件使用自造 ID（`jennyhow_{vid}`），
无法与 Cinemeta 等外部元数据源互认。
