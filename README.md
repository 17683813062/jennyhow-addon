# 韩小圈影视（jennyhow）Stremio 静态插件

一个**完全不需要后端服务器**的 Stremio 影视插件。所有数据以静态 JSON 形式托管在 GitHub Pages 上，
播放地址直连 CDN，客户端直接从 CDN 拉流，中间没有任何自建服务器参与。

## 为什么能做到零服务器

实测 `jennyhow.com` 的关键性质：

| 性质 | 实测结果 | 对方案的意义 |
|---|---|---|
| 播放地址来源 | 播放页 HTML 内直写 `var now="https://.../index.m3u8"` | 无需执行 JS，无需解混淆 |
| 防盗链 | **无 Referer / 无 Cookie / 无 UA 校验**，直连返回 200 | 不需要流代理服务器 |
| 分片(.ts) | 直连 200，实测 250KB 分片正常下载 | 客户端可直接拉流 |
| m3u8 稳定性 | 同一集重复请求 URL 完全一致 | 可预生成、长期有效 |
| 多线路 | 每集常有 2 条线路（云播/快播），指向不同 CDN | 单源失效仍有备份 |
| CDN 可达性 | 源站被封时，**已获取的 m3u8 仍正常播放** | 快照具有长期可用性 |

请求链路：

```
[离线抓取脚本]  jennyhow.com → 静态 JSON
                      │
                      ▼
        GitHub Pages（静态托管，无后端）
                      │
                      ▼
    Stremio / 网页壳子  ────直连────►  CDN  (m3u8 → .ts 分片)
```

## 目录结构

```
src/
  manifest.json          插件清单（catalog/meta/stream 资源声明）
  _headers               GitHub Pages 的 CORS 头
  catalog/movie|series/  目录列表
  meta/movie|series/     作品详情（含 series 的集数列表）
  stream/movie|series/   播放源（m3u8 直链）
tools/
  scrape.js              抓取脚本（离线运行，生成 src/ 数据）
  build.js               构建脚本（替换 {{BASE_URL}} → dist/）
  verify.js              数据校验（catalog→meta→stream 链路完整性）
  .cache.json            断点缓存（抓取进度，可断点续抓）
```

## 用法

### 抓取数据

```bash
node tools/scrape.js --pages 3 --cats 1,2,3,4 --out ./src
```

常用参数：

| 参数 | 说明 |
|---|---|
| `--pages N` | 每个分类抓前 N 页（每页约 45 条） |
| `--cats 1,2` | 只抓指定分类（1=最新韩剧 2=韩国电影 3=韩国综艺 4=韩国动漫） |
| `--limit N` | 最多处理 N 部作品 |
| `--max-eps N` | 每部作品最多抓 N 集（0=全部），用于快速验证 |
| `--dry` | 只统计不写文件 |

### 构建与校验

```bash
node tools/build.js https://<你的域名>/jennyhow-addon
node tools/verify.js
```

### 部署

推到 `gh-pages` 分支即可（GitHub Pages 直接托管静态文件，无需构建动作）。

## ⚠️ 站点反爬与抓取策略

实测该站点有 **IP 级请求配额**：

- 短时间内请求约 6-7 次后返回 `444` 或直接重置连接（`UND_ERR_SOCKET`）
- 封禁持续约 3-5 分钟，之后自动恢复
- 与并发数、Cookie 会话均无关

`scrape.js` 已内置应对：

- 请求间隔下限 8 秒，并发数默认 1
- 连续失败指数退避（最长 5 分钟），**挂起等待而非放弃**
- `.cache.json` 断点缓存，抓取中断后可续跑，已获得的 m3u8 不再重复请求

因此全量抓取（4 分类 × 60 页 × 约 1700 集）需要较长跑批时间，建议分多次运行累积：

```bash
node tools/scrape.js --pages 1 --cats 1 --out ./src   # 跑一会儿
node tools/scrape.js --pages 2 --cats 1 --out ./src   # 续跑，自动复用缓存
```

若需要每天自动更新，可用 GitHub Actions 定时跑 `scrape.js` 并提交结果。

## 内容与合规

本插件仅做技术演示。目标站点是未授权的影视采集站，其内容涉及版权保护作品。
将本插件公开发布等同于协助盗版分发；请自行评估并在适用法律框架内使用。

站点元数据不含 TMDB / IMDb ID，因此本插件使用自造 ID（`jennyhow_{vid}`），
无法与 Cinemeta 等外部元数据源互认。
