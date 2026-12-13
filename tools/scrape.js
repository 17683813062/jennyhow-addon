/**
 * jennyhow.com → Stremio 静态插件数据生成器
 *
 * 纯离线脚本：抓取站点数据，生成标准 Stremio 静态 JSON。
 * 运行后产出零运行时依赖的静态插件（可托管到 GitHub Pages）。
 *
 * 用法：
 *   node tools/scrape.js --pages 3 --out ../src
 *   node tools/scrape.js --pages 3 --type series --out ../src
 *
 * 参数：
 *   --pages N     抓取每个分类的前 N 页（默认 3）
 *   --cats 1,2    只抓指定分类（默认 1,2,3,4）
 *   --out DIR     输出目录（默认 ../src）
 *   --concurrency N 并发数（默认 6）
 *   --dry         只统计不写文件
 */

const fs = require('fs');
const path = require('path');

const BASE = 'https://www.jennyhow.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// 分类定义：id → 中文名（取自站点自身分类标题）
const CATS = {
  1: '最新韩剧',
  2: '韩国电影',
  3: '韩国综艺',
  4: '韩国动漫',
};

/* ---------------- 参数解析 ---------------- */
function parseArgs() {
  const argv = process.argv.slice(2);
  const out = {
    pages: 3, cats: '1,2,3,4', out: path.join(__dirname, '..', 'src'),
    concurrency: 1, dry: false, maxEps: 0, limit: 0, perCat: 20,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pages') out.pages = parseInt(argv[++i], 10);
    else if (a === '--cats') out.cats = argv[++i];
    else if (a === '--out') out.out = path.resolve(argv[++i]);
    else if (a === '--concurrency') out.concurrency = parseInt(argv[++i], 10);
    else if (a === '--dry') out.dry = true;
    // 每部作品最多抓 N 集（0 = 全部）。用于快速验证与规避限流
    else if (a === '--max-eps') out.maxEps = parseInt(argv[++i], 10);
    // 最多处理 N 部作品
    else if (a === '--limit') out.limit = parseInt(argv[++i], 10);
    // 每个分类最多保留 N 条（默认 20，对应"每类只显示 20 条"的需求）
    else if (a === '--per-cat') out.perCat = parseInt(argv[++i], 10);
  }
  return out;
}

/* ---------------- HTTP ---------------- */
let lastRequestAt = 0;
const MIN_INTERVAL = 8000; // ms，请求间隔下限（保守，避开限流）

// 站点反爬特征（实测）：
//  - 短时间内请求约 6-7 次后，返回 444 或直接重置连接(UND_ERR_SOCKET)
//  - 封禁持续约 3-5 分钟，之后自动恢复
//  - 与并发数无关；保持同一会话（Cookie）有助于降低触发概率
// 应对：慢速 + Cookie 会话 + 长退避 + 断点续抓（挂起等待而不是放弃）
let consecutiveFailures = 0;
const BASE_BACKOFF = 30000;
const MAX_BACKOFF = 300000;
const cookieJar = new Map();

async function throttle() {
  const wait = MIN_INTERVAL - (Date.now() - lastRequestAt);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

function cookieHeader() {
  if (!cookieJar.size) return undefined;
  return [...cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function storeCookies(res) {
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const line of sc) {
    const [pair] = line.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) cookieJar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
}

/** 带重试与长退避的请求；444/连接重置视为限流 */
async function get(url, referer, attempt = 0) {
  await throttle();
  const headers = {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Accept': 'text/html,application/xhtml+xml',
  };
  if (referer) headers.Referer = referer;
  const ck = cookieHeader();
  if (ck) headers.Cookie = ck;

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(25000) });
    storeCookies(res);
    if (res.status === 444 || res.status === 429 || res.status === 503) {
      throw new Error(`限流 HTTP ${res.status}`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    consecutiveFailures = 0;
    return await res.text();
  } catch (err) {
    const msg = err.message || String(err);
    const retriable = /限流|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|network|UND_ERR/i.test(msg);
    if (attempt < 8 && retriable) {
      consecutiveFailures++;
      const backoff = Math.min(BASE_BACKOFF * Math.pow(1.5, consecutiveFailures), MAX_BACKOFF)
        + Math.floor(Math.random() * 3000);
      console.log(`  ⏳ 限流(${msg}) → 等待 ${Math.round(backoff / 1000)}s 后重试 (${attempt + 1}/8)`);
      await new Promise((r) => setTimeout(r, backoff));
      return get(url, referer, attempt + 1);
    }
    throw new Error(msg);
  }
}

/** 并发池：限制同时进行的任务数 */
async function pool(items, limit, worker) {
  const results = [];
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      try {
        results[i] = { ok: true, value: await worker(items[i], i) };
      } catch (err) {
        results[i] = { ok: false, error: err.message, item: items[i] };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

/* ---------------- HTML 解析工具 ---------------- */
function decodeEntities(s) {
  if (!s) return '';
  return s
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d));
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/** 从详情页的 video-info-itemtitle 区提取字段 */
function extractField(html, label) {
  const re = new RegExp(
    '<span class="video-info-itemtitle"[^>]*>' + label + '[：:]</span>\\s*<div[^>]*>([\\s\\S]*?)</div>',
    'i'
  );
  const m = html.match(re);
  return m ? stripTags(m[1]) : '';
}

/** 提取导演/主演这类含多个 a 标签的字段 */
function extractPeople(html, label) {
  const re = new RegExp(
    '<span class="video-info-itemtitle"[^>]*>' + label + '[：:]</span>\\s*<div[^>]*>([\\s\\S]*?)</div>',
    'i'
  );
  const m = html.match(re);
  if (!m) return [];
  return [...m[1].matchAll(/<a[^>]*>([\s\S]*?)<\/a>/gi)]
    .map((x) => stripTags(x[1]))
    .filter(Boolean);
}

/* ---------------- 站点抓取 ---------------- */

/** 1. 列表页 → 条目（vid + 标题 + 海报） */
async function scrapeList(catId, page) {
  const url = page === 1
    ? `${BASE}/hxq/${catId}.html`
    : `${BASE}/hxq/${catId}-${page}.html`;
  const html = await get(url);
  const seen = new Set();
  const items = [];

  // 每个卡片：<div class="module-item"> ... <a href="/hanxiaoquan/{vid}.html" ...> ... <img data-src="poster">
  const cardRe = /<div class="module-item"[\s\S]{0,2000}?<\/div>\s*<\/div>/g;
  const cards = html.match(cardRe) || [];
  for (const card of cards) {
    const vm = card.match(/href="\/hanxiaoquan\/(\d+)\.html"/);
    if (!vm) continue;
    const vid = vm[1];
    if (seen.has(vid)) continue;
    seen.add(vid);
    const title = stripTags((card.match(/class="module-item-title"[^>]*title="([^"]*)"/) || [])[1] || '');
    const poster = (card.match(/data-src="(https?:[^"]+)"/) || [])[1] || '';
    const note = stripTags((card.match(/class="module-item-note"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || '');
    items.push({ vid, title, poster, note, catId });
  }
  return items;
}

/** 2. 详情页 → 完整 meta + 集数列表 */
async function scrapeDetail(vid) {
  const url = `${BASE}/hanxiaoquan/${vid}.html`;
  const html = await get(url);

  const name = stripTags((html.match(/<h1 class="page-title">([\s\S]*?)<\/h1>/) || [])[1] || '');
  const poster = (html.match(/<div class="module-item-pic">[\s\S]{0,600}?data-src="(https?:[^"]+)"/) || [])[1] || '';
  const year = extractField(html, '上映');
  const updated = extractField(html, '更新');
  const director = extractPeople(html, '导演');
  const cast = extractPeople(html, '主演');
  const description = extractField(html, '剧情');
  const area = (html.match(/searchtype=\d+&tid=\d+&area=([^"]+)"/) || [])[1] || '';
  const typeTag = (html.match(/<a href="\/hxq\/\d+\.html" title="([^"]+)" class="tag-link">/) || [])[1] || '';

  // 集数：<a title="第01集" href="/play/{vid}-0-0.html">
  // 同一集可能有多个线路（云播/快播），sid 不同
  const episodes = [];
  const epMap = new Map();
  const epRe = /<a title="([^"]*)" href="\/play\/(\d+)-(\d+)-(\d+)\.html"/g;
  let m;
  while ((m = epRe.exec(html)) !== null) {
    const sid = parseInt(m[3], 10);
    const ep = parseInt(m[4], 10);
    const key = `${sid}:${ep}`;
    if (epMap.has(key)) continue;
    epMap.set(key, {
      label: stripTags(m[1]),
      sid,
      ep,
    });
  }

  // 解析播放线路分组名：<a href="#playlist1" ...>云播资源</a><small>(172)</small>
  const lineNames = {};
  const grpRe = /<a href="#playlist(\d+)"[^>]*>(?:<i[^>]*><\/i>)?([^<]+)<\/a>\s*<small>\((\d+)\)<\/small>/g;
  while ((m = grpRe.exec(html)) !== null) {
    lineNames[m[1]] = stripTags(m[2]);
  }

  for (const e of epMap.values()) {
    e.line = lineNames[String(e.sid)] || `线路${e.sid + 1}`;
    episodes.push(e);
  }
  episodes.sort((a, b) => a.sid - b.sid || a.ep - b.ep);

  // 真实集数（不同集号的数量），用于 movie/series 判定
  const totalEps = new Set(episodes.map((e) => e.ep)).size;

  // 演职员文本（meta.credits 备用）
  const credits = [];
  if (director.length) credits.push({ role: '导演', name: director.join(', ') });
  if (cast.length) credits.push({ role: '主演', name: cast.join(', ') });

  return {
    vid, name, poster, year, updated, area, typeTag,
    description, credits, episodes, totalEps,
    url: `${BASE}/hanxiaoquan/${vid}.html`,
  };
}

/** 3. 播放页 → m3u8 直链 */
async function scrapeStream(vid, sid, ep) {
  const url = `${BASE}/play/${vid}-${sid}-${ep}.html`;
  const html = await get(url, `${BASE}/hanxiaoquan/${vid}.html`);
  const now = (html.match(/var now="([^"]*)"/) || [])[1] || '';
  if (!now) throw new Error('未找到 m3u8');
  return { url: now };
}

/* ---------------- Stremio JSON 生成 ---------------- */

function isSeries(detail) {
  // 用详情页解析出的真实集数判定（不受 --max-eps 截断影响）
  if (typeof detail.totalEps === 'number') return detail.totalEps > 1;
  return new Set(detail.episodes.map((e) => e.ep)).size > 1;
}

/** 按集号归组：ep -> [线路...] */
function groupByEpisode(detail) {
  const map = new Map();
  for (const e of detail.episodes) {
    if (!map.has(e.ep)) map.set(e.ep, []);
    map.get(e.ep).push(e);
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ep, list]) => ({
      ep,
      label: list[0].label,
      lines: list.map((x) => ({ sid: x.sid, line: x.line, m3u8: x.m3u8 })),
    }));
}

function buildPoster(detail) {
  if (!detail.poster) return undefined;
  return { type: 'poster', url: detail.poster };
}

function buildMeta(detail) {
  const meta = {
    id: `jennyhow_${detail.vid}`,
    type: isSeries(detail) ? 'series' : 'movie',
    name: detail.name,
    poster: buildPoster(detail),
    background: buildPoster(detail),
    description: detail.description || detail.name,
    releaseInfo: detail.year || undefined,
    country: detail.area || undefined,
    genres: detail.typeTag ? [detail.typeTag] : undefined,
    imdbRating: undefined,
    credits: detail.credits.length ? detail.credits : undefined,
    website: detail.url,
  };
  // 清理 undefined
  Object.keys(meta).forEach((k) => { if (meta[k] === undefined) delete meta[k]; });

  if (isSeries(detail)) {
    // 季集结构：单季
    const videos = groupByEpisode(detail).map((g) => ({
      id: `jennyhow_${detail.vid}_s1e${g.ep + 1}`,
      title: g.label || `第${g.ep + 1}集`,
      season: 1,
      episode: g.ep + 1,
      released: detail.updated ? new Date(detail.updated.replace(/-/g, '/')).getTime() : undefined,
      overview: detail.description,
    }));
    videos.forEach((v) => { if (v.released === undefined) delete v.released; });
    if (!videos.length) { delete meta.videos; return meta; }
    meta.videos = videos;
    // 无 imdb id 时，series 需要提供 videos 才能正常播放
    meta.videos.forEach((v) => { v.overview = v.overview || detail.description; });
  }
  return meta;
}

function buildStreams(detail) {
  // movie: stream/movie/jennyhow_{vid}.json
  // series: stream/series/jennyhow_{vid}:1:{ep+1}.json  （Stremio 按 id 精确请求）
  if (!isSeries(detail)) {
    const groups = groupByEpisode(detail);
    const g = groups[0];
    if (!g) return [];
    const streams = g.lines.map((l) => ({
      url: l.m3u8,
      title: `${detail.name}${detail.year ? ` (${detail.year})` : ''} · ${l.line}`,
      behaviorHints: { notWebReady: true },
    }));
    return [{
      path: `stream/movie/jennyhow_${detail.vid}.json`,
      body: { streams },
    }];
  }
  return groupByEpisode(detail).map((g) => ({
    path: `stream/series/jennyhow_${detail.vid}_s1e${g.ep + 1}.json`,
    body: {
      streams: g.lines.map((l) => ({
        url: l.m3u8,
        title: `${detail.name} 第${g.ep + 1}集 · ${l.line}`,
        behaviorHints: { notWebReady: true },
      })),
    },
  }));
}

/* ---------------- 断点缓存 ---------------- */
// 抓取进度落盘，避免中断后重头再来（站点限流下耗时很长）
// 分两类缓存：
//   details —— 详情页 HTML 派生的元数据（体积小，永久有效）
//   streams —— m3u8 直链（体积小）
const CACHE_FILE = path.join(__dirname, '.cache.json');

function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      return { details: c.details || {}, streams: c.streams || {} };
    }
  } catch (e) { /* ignore */ }
  return { details: {}, streams: {} };
}

function saveCache(cache) {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache), 'utf8');
  } catch (e) { /* ignore */ }
}

/* ---------------- 主流程 ---------------- */
async function main() {
  const args = parseArgs();
  const catIds = args.cats.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => CATS[n]);

  console.log('═'.repeat(60));
  console.log('jennyhow.com → Stremio 静态插件数据生成');
  console.log(`分类: ${catIds.map((c) => `${c}(${CATS[c]})`).join(', ')} | 每分类页数: ${args.pages} | 并发: ${args.concurrency}`);
  console.log('═'.repeat(60));

  // 1) 抓列表
  const listTasks = [];
  for (const c of catIds) {
    for (let p = 1; p <= args.pages; p++) listTasks.push({ c, p });
  }
  console.log(`\n[1/4] 抓取 ${listTasks.length} 个列表页...`);
  const listRes = await pool(listTasks, args.concurrency, (t) => scrapeList(t.c, t.p));

  const byVid = new Map();
  const perCatCount = new Map();
  let listFail = 0;
  listRes.forEach((r, i) => {
    if (!r.ok) { listFail++; console.log(`  ✗ 列表 ${listTasks[i].c}-${listTasks[i].p}: ${r.error}`); return; }
    r.value.forEach((it) => {
      // 每个分类最多保留 perCat 条，避免抓取量爆炸
      const c = perCatCount.get(it.catId) || 0;
      if (c >= args.perCat) return;
      perCatCount.set(it.catId, c + 1);

      if (!byVid.has(it.vid)) byVid.set(it.vid, { ...it, cats: [it.catId] });
      else byVid.get(it.vid).cats.push(it.catId);
    });
  });
  const perCatSummary = [...perCatCount.entries()].map(([c, n]) => `${c}:${n}`).join(' ');
  console.log(`  ✓ 去重后 ${byVid.size} 条条目（每分类上限 ${args.perCat}：${perCatSummary}；失败 ${listFail} 个列表页）`);

  // 2) 抓详情
  const vids = [...byVid.keys()];
  if (args.limit > 0) vids.length = Math.min(vids.length, args.limit);

  // 2) 抓详情页（带缓存复用）
  const cache = loadCache();
  console.log(`\n[2/4] 抓取 ${vids.length} 个详情页...`);
  const detailRes = await pool(vids, Math.min(args.concurrency, 3), async (v) => {
    const key = `d${v}`;
    if (cache.details[key]) return cache.details[key];
    const d = await scrapeDetail(v);
    // 存一份深拷贝，运行时对象可随意修改而不影响缓存
    cache.details[key] = JSON.parse(JSON.stringify(d));
    return d;
  });
  const details = [];
  let dFail = 0;
  detailRes.forEach((r, i) => {
    if (!r.ok) { dFail++; console.log(`  ✗ ${vids[i]}: ${r.error}`); return; }
    const d = r.value;
    d.cats = byVid.get(d.vid).cats;
    d.title = byVid.get(d.vid).title;
    if (!d.poster) d.poster = byVid.get(d.vid).poster;
    details.push(d);
  });
  console.log(`  ✓ ${details.length} 个详情成功（失败 ${dFail}）`);
  saveCache(cache);

  const writeJson = (rel, obj) => {
    const fp = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, JSON.stringify(obj, null, 2), 'utf8');
  };

  // 边抓边写：每完成一部作品就落盘，避免中途被中断导致全部丢失。
  // 已完成（有 m3u8）的作品立即产出 catalog/meta/stream。
  const written = new Set();
  const writeOne = (d) => {
    if (!d.episodes.length) return;
    const meta = buildMeta(d);
    writeJson(`meta/${meta.type}/jennyhow_${d.vid}.json`, { meta });
    for (const f of buildStreams(d)) writeJson(f.path, f.body);
    written.add(d.vid);
  };

  // 3) 抓播放页（拿 m3u8）
  // 站点限流策略见 get() 注释：慢速 + 长退避 + 断点续抓。
  // --max-eps N 可限制每部作品抓取的集数，快速验证时用得到。
  if (args.maxEps > 0) {
    for (const d of details) {
      // 每条线路只保留前 N 集
      // 注意：必须创建新数组，不能就地改 d.episodes —— d 与 cache.details 里的对象是同一引用，
      // 就地修改会污染缓存，导致下次运行时真实集数丢失。
      const byLine = new Map();
      const kept = [];
      for (const e of d.episodes) {
        const c = byLine.get(e.sid) || 0;
        if (c < args.maxEps) { byLine.set(e.sid, c + 1); kept.push(e); }
      }
      d.episodes = kept;
    }
    console.log(`  · 已按 --max-eps ${args.maxEps} 限制每部作品的集数`);
  }

  const totalLines = details.reduce((s, d) => s + d.episodes.length, 0);
  const totalEps = details.reduce((s, d) => s + new Set(d.episodes.map((e) => e.ep)).size, 0);
  const seriesCount = details.filter(isSeries).length;
  console.log(`  · 剧集 ${seriesCount} 部 / 电影 ${details.length - seriesCount} 部 / 共 ${totalEps} 集 (${totalLines} 条线路)`);

  console.log(`\n[3/4] 抓取 ${totalLines} 个播放页 (m3u8)...  预计 ${Math.ceil(totalLines * MIN_INTERVAL / 1000 / 60)} 分钟`);
  const epTasks = [];
  for (const d of details) {
    for (const e of d.episodes) epTasks.push({ d, e });
  }
  let done = 0;
  let okCount = 0;
  let cachedCount = 0;

  // 断点续抓：已缓存的直接用
  const pending = [];
  for (const t of epTasks) {
    const key = `${t.d.vid}-${t.e.sid}-${t.e.ep}`;
    if (cache.streams[key]) {
      t.e.m3u8 = cache.streams[key];
      done++; okCount++; cachedCount++;
    } else {
      pending.push(t);
    }
  }
  if (cachedCount) {
    console.log(`  ↺ 命中缓存 ${cachedCount} 个，待抓 ${pending.length} 个`);
  }
  console.log(`  预计 ${Math.ceil(pending.length * MIN_INTERVAL / 1000 / 60)} 分钟`);

  const streamRes = await pool(pending, Math.min(args.concurrency, 2), async ({ d, e }) => {
    const s = await scrapeStream(d.vid, e.sid, e.ep);
    e.m3u8 = s.url;
    cache.streams[`${d.vid}-${e.sid}-${e.ep}`] = s.url;
    done++;
    okCount++;
    if (done % 5 === 0) {
      console.log(`  ... ${done}/${epTasks.length}  (成功 ${okCount})`);
      saveCache(cache);
      // 边抓边写：该作品所有集都拿到后立即落盘
      const allDone = d.episodes.every((x) => x.m3u8);
      if (allDone) writeOne(d);
    }
  });
  saveCache(cache);
  let sFail = 0;
  streamRes.forEach((r, i) => {
    if (!r.ok) {
      sFail++;
      if (sFail <= 8) console.log(`  ✗ ${pending[i].d.vid}-${pending[i].e.sid}-${pending[i].e.ep}: ${r.error}`);
    }
  });
  console.log(`  ✓ m3u8 成功 ${okCount} (缓存 ${cachedCount}) / 失败 ${sFail}`);
  // 清理失败集
  for (const d of details) d.episodes = d.episodes.filter((e) => e.m3u8);

  if (args.dry) {
    console.log('\n[dry] 未写文件。样本：');
    details.slice(0, 3).forEach((d) => console.log(JSON.stringify(buildMeta(d), null, 2).slice(0, 500)));
    return;
  }

  // 4) 写文件
  console.log(`\n[4/4] 写入 ${args.out} ...`);
  const outDir = args.out;

  // catalog 需要所有作品都写完才能定稿，故在最后统一写；
  // meta/stream 则在抓取过程中即时写入。
  for (const d of details) writeOne(d);

  // catalog：按分类分，movie / series 分开
  const catalogMovie = { metas: [] };
  const catalogSeries = { metas: [] };
  for (const d of details) {
    const meta = buildMeta(d);
    const entry = {
      id: meta.id,
      name: meta.name,
      poster: meta.poster,
      description: meta.description,
      releaseInfo: meta.releaseInfo,
      type: meta.type,
    };
    Object.keys(entry).forEach((k) => { if (entry[k] === undefined) delete entry[k]; });
    (meta.type === 'series' ? catalogSeries : catalogMovie).metas.push(entry);
  }

  // 每个分类一份 catalog（用 catId 命名）
  for (const c of catIds) {
    const inCat = details.filter((d) => d.cats.includes(c));
    const m = { metas: [] }, s = { metas: [] };
    for (const d of inCat) {
      const meta = buildMeta(d);
      const entry = { id: meta.id, name: meta.name, poster: meta.poster, description: meta.description, releaseInfo: meta.releaseInfo, type: meta.type };
      Object.keys(entry).forEach((k) => { if (entry[k] === undefined) delete entry[k]; });
      (meta.type === 'series' ? s : m).metas.push(entry);
    }
    if (m.metas.length) writeJson(`catalog/movie/cat${c}.json`, m);
    if (s.metas.length) writeJson(`catalog/series/cat${c}.json`, s);
  }

  // meta + stream
  let streamFiles = 0;
  for (const d of details) {
    const meta = buildMeta(d);
    writeJson(`meta/${meta.type}/jennyhow_${d.vid}.json`, { meta });
    for (const f of buildStreams(d)) {
      writeJson(f.path, f.body);
      streamFiles++;
    }
  }

  console.log(`\n  ✓ catalog: ${catIds.length * 2} 个文件`);
  console.log(`  ✓ meta: ${details.length} 个文件`);
  console.log(`  ✓ stream: ${streamFiles} 个文件`);
  console.log(`\n完成。输出目录: ${outDir}`);
}

main().catch((e) => { console.error('致命错误:', e); process.exit(1); });
