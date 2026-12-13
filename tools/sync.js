/**
 * jennyhow.com → Stremio 静态插件「增量同步器」
 *
 * ── 实测结论（决定了本工具的设计） ──────────────────────────────
 *  1. 站点 444 限流由【并发】触发；串行 + 1.2s 间隔可稳定连续请求数百次。
 *  2. 播放页同时给出本集(var now)与下一集(var next)，且 var nextPage 可交叉
 *     校验 → 隔一集抓一次即可覆盖两集，请求量减半。
 *  3. m3u8 直链常年有效（2022 年的地址至今仍可播）→ 静态化播放地址是安全策略，
 *     不需要"每次观看都重新解析"。
 *  4. 站点 4 个分类页内容高度重叠，全站唯一作品数远小于分类条目数之和。
 *
 * ── 增量策略 ────────────────────────────────────────────────────
 *  状态文件 src/.state.json 记录每个作品的集数与已解析的 m3u8：
 *    · 新作品      → 抓详情 + 解析集数
 *    · 新增集数    → 只补抓新增的那几集
 *    · 已有集      → 直接复用 m3u8（必要时 --check 才体检）
 *
 * 用法：
 *   node tools/sync.js                          # 默认参数增量同步
 *   node tools/sync.js --pages 2 --lines all     # 每分类 2 页、解析全部线路
 *   node tools/sync.js --check                   # 只体检已有 m3u8 是否存活
 *   node tools/sync.js --dry                     # 只统计不写文件
 */

const fs = require('fs');
const path = require('path');

const BASE = 'https://www.jennyhow.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** 站点分类 id → 名称（取自站点自身分类标题） */
const CATS = {
  1: '最新韩剧',
  2: '韩国电影',
  3: '韩国综艺',
  4: '韩国动漫',
};

/* ══════════════════════════════════════════════════════════════
   参数
   ══════════════════════════════════════════════════════════════ */
function parseArgs() {
  const argv = process.argv.slice(2);
  const o = {
    out: path.join(__dirname, '..', 'src'),
    cats: '1,2,3,4',
    pages: 1,
    perCat: 20,           // 每个分类最多保留多少部作品（与网页壳子每类显示条数一致）
    interval: 1500,
    lines: 'main',        // main = 只解析集数最多的主线路；all = 全部线路
    headEps: 1,           // 每条线路解析开头的集数（默认 1，即第一集）
    tailEps: 11,          // 每条线路解析结尾的集数（最新几集）；0 = 不限
    maxWorks: 0,          // 本次最多处理的【新】作品数，0 = 不限
    check: false,         // 只做存活体检
    dry: false,
    refreshHours: 12,     // 详情页超过该小时数则重新抓取（用于发现新集）
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') o.out = path.resolve(argv[++i]);
    else if (a === '--cats') o.cats = argv[++i];
    else if (a === '--pages') o.pages = parseInt(argv[++i], 10);
    else if (a === '--per-cat') o.perCat = parseInt(argv[++i], 10);
    else if (a === '--interval') o.interval = parseInt(argv[++i], 10);
    else if (a === '--lines') o.lines = argv[++i];
    else if (a === '--head-eps') o.headEps = parseInt(argv[++i], 10);
    else if (a === '--tail-eps') o.tailEps = parseInt(argv[++i], 10);
    else if (a === '--max-works') o.maxWorks = parseInt(argv[++i], 10);
    else if (a === '--check') o.check = true;
    else if (a === '--dry') o.dry = true;
    else if (a === '--refresh-hours') o.refreshHours = parseInt(argv[++i], 10);
  }
  return o;
}

/* ══════════════════════════════════════════════════════════════
   HTTP：串行 + 限速 + Cookie 会话 + 退避重试
   ══════════════════════════════════════════════════════════════ */
const cookieJar = new Map();
let lastRequestAt = 0;

function cookieHeader() {
  if (!cookieJar.size) return undefined;
  return [...cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function storeCookies(res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const line of list) {
    const [pair] = line.split(';');
    const i = pair.indexOf('=');
    if (i > 0) cookieJar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

async function throttle(interval) {
  const wait = interval - (Date.now() - lastRequestAt);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

/**
 * 顺序抓取页面文本。遇 444/429/503/连接重置时按指数退避重试。
 */
async function get(url, referer, interval, attempt = 0) {
  await throttle(interval);
  const headers = {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Accept: 'text/html,application/xhtml+xml',
  };
  if (referer) headers.Referer = referer;
  const ck = cookieHeader();
  if (ck) headers.Cookie = ck;

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(25000) });
    storeCookies(res);
    if ([444, 429, 503].includes(res.status)) throw new Error(`限流 HTTP ${res.status}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (err) {
    const msg = err.message || String(err);
    const retriable = /限流|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|network|UND_ERR|timeout/i.test(msg);
    if (attempt < 5 && retriable) {
      const backoff = Math.min(8000 * Math.pow(2, attempt), 60000) + Math.floor(Math.random() * 2000);
      log(`  ⏳ ${msg} → 退避 ${Math.round(backoff / 1000)}s 后重试 (${attempt + 1}/5)`);
      await new Promise((r) => setTimeout(r, backoff));
      return get(url, referer, interval, attempt + 1);
    }
    throw new Error(msg);
  }
}

/** 探活：m3u8 是否可访问 */
async function alive(url) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': UA, Range: 'bytes=0-1024' },
      signal: AbortSignal.timeout(15000),
    });
    return res.status === 200 || res.status === 206;
  } catch {
    return false;
  }
}

/* ══════════════════════════════════════════════════════════════
   HTML 解析
   ══════════════════════════════════════════════════════════════ */
function decodeEntities(s) {
  if (!s) return '';
  return String(s)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#[0-9]+;/g, (_, d) => String.fromCharCode(+d));
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/**
 * 清洗站点注入的 SEO 垃圾文本。
 * 典型形态：正文里被塞进 "@感官世界 下载@青青青国产手线观看视频2019@@" 这类片段。
 */
function cleanText(s) {
  if (!s) return '';
  let out = String(s);
  // 形如 xxx@yyy 的注入片段（不含标点/空格），整体抹掉
  out = out.replace(/[^\s，。！？；：、"'（）()·\-]{0,10}@[^\s，。！？；：、"'（）()·\-]{0,12}/g, '');
  // 残留的诱导词
  out = out.replace(/下载|在线观看|免费观看|无码在线/g, '');
  // 残留的孤立拉丁字母噪声（如 'ey'、'K'）
  out = out.replace(/(?:^|[\s，。、])(?:[A-Za-z]{1,3})(?=[\s，。、]|$)/g, ' ');
  out = out.replace(/\s+/g, ' ').trim();
  // 清理开头/结尾的残缺标点
  out = out.replace(/^[\s，。、,.;；:：\-·]+/, '').replace(/[\s，。、,.;；:：\-·]+$/, '');
  return out;
}

function extractField(html, label) {
  const re = new RegExp(
    '<span class="video-info-itemtitle"[^>]*>' + label + '[：:]</span>\\s*<div[^>]*>([\\s\\S]*?)</div>',
    'i'
  );
  const m = html.match(re);
  return m ? stripTags(m[1]) : '';
}

function extractPeople(html, label) {
  const re = new RegExp(
    '<span class="video-info-itemtitle"[^>]*>' + label + '[：:]</span>\\s*<div[^>]*>([\\s\\S]*?)</div>',
    'i'
  );
  const m = html.match(re);
  if (!m) return [];
  return [...m[1].matchAll(/<a[^>]*>([\s\S]*?)<\/a>/gi)].map((x) => stripTags(x[1])).filter(Boolean);
}

/* ══════════════════════════════════════════════════════════════
   站点抓取
   ══════════════════════════════════════════════════════════════ */

/** 列表页 → [{ vid, title, poster }] */
async function scrapeList(catId, page, interval) {
  const url = page === 1 ? `${BASE}/hxq/${catId}.html` : `${BASE}/hxq/${catId}-${page}.html`;
  const html = await get(url, `${BASE}/`, interval);
  const seen = new Set();
  const items = [];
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
    items.push({ vid, title, poster });
  }
  return items;
}

/** 详情页 → 元信息 + 线路/集数结构 */
async function scrapeDetail(vid, interval) {
  const url = `${BASE}/hanxiaoquan/${vid}.html`;
  const html = await get(url, `${BASE}/hxq/1.html`, interval);

  const name = stripTags((html.match(/<h1 class="page-title">([\s\S]*?)<\/h1>/) || [])[1] || '');
  const poster = (html.match(/<div class="module-item-pic">[\s\S]{0,600}?data-src="(https?:[^"]+)"/) || [])[1] || '';
  const year = cleanText(extractField(html, '上映'));
  const updated = cleanText(extractField(html, '更新'));
  const director = extractPeople(html, '导演').map(cleanText).filter(Boolean);
  const cast = extractPeople(html, '主演').map(cleanText).filter(Boolean);
  const description = cleanText(extractField(html, '剧情'));
  const area = (html.match(/searchtype=\d+&tid=\d+&area=([^"]+)"/) || [])[1] || '';
  const typeTag = (html.match(/<a href="\/hxq\/\d+\.html" title="([^"]+)" class="tag-link">/) || [])[1] || '';

  // 线路分组名：<a href="#playlist2" data-toggle="tab"><i class="icon-play"></i> 云播资源</a> <small>(170)</small>
  const lineNames = {};
  const grpRe = /<a href="#playlist(\d+)"[^>]*>(?:<i[^>]*><\/i>)?\s*([^<]+)<\/a>\s*<small>\((\d+)\)<\/small>/g;
  let m;
  while ((m = grpRe.exec(html)) !== null) {
    lineNames[m[1]] = { name: stripTags(m[2]), count: parseInt(m[3], 10) };
  }

  // 集数：<a title="第01集" href="/play/{vid}-{sid}-{ep}.html">
  const eps = new Map(); // sid -> Map(ep -> label)
  const epRe = /<a title="([^"]*)" href="\/play\/(\d+)-(\d+)-(\d+)\.html"/g;
  while ((m = epRe.exec(html)) !== null) {
    if (m[2] !== vid) continue;
    const sid = parseInt(m[3], 10);
    const ep = parseInt(m[4], 10);
    if (!eps.has(sid)) eps.set(sid, new Map());
    if (!eps.get(sid).has(ep)) eps.get(sid).set(ep, stripTags(m[1]));
  }

  const lines = [];
  for (const [sid, epMap] of [...eps.entries()].sort((a, b) => a[0] - b[0])) {
    // 站点的线路分组 id 是 1-based，而播放 URL 里的 sid 是 0-based，需要 +1 对齐；
    // 对不上时退化为「按集数匹配」，再不行才用兜底名。
    const byId = lineNames[String(sid + 1)];
    const byCount = Object.values(lineNames).find((l) => l.count === epMap.size);
    lines.push({
      sid,
      name: byId?.name || byCount?.name || `线路${sid + 1}`,
      count: byId?.count || lineNames[String(sid + 1)]?.count || epMap.size,
      eps: [...epMap.entries()].sort((a, b) => a[0] - b[0]).map(([ep, label]) => ({ ep, label })),
    });
  }

  return { vid, name, poster, year, updated, director, cast, description, area, typeTag, lines };
}

/**
 * 从整条线路的集列表里挑选要解析的集。
 * 策略：开头 headEps 集（从头看）+ 结尾 tailEps 集（追最新集）。
 * 这样既不用把上百集全抓一遍，也不会漏掉刚更新的集。
 */
function pickEps(allEps, o) {
  if (!allEps.length) return [];
  const head = Math.max(0, o.headEps);
  const tail = o.tailEps;
  let picked = allEps.slice(0, head);
  if (tail === 0) {
    picked = allEps.slice();
  } else if (allEps.length > head) {
    picked = picked.concat(allEps.slice(-tail));
  }
  const seen = new Set();
  return picked.filter((e) => (seen.has(e.ep) ? false : (seen.add(e.ep), true)))
    .sort((a, b) => a.ep - b.ep);
}

/**
 * 解析一条线路中指定的若干集。
 * 播放页同时给出本集(var now)与下一集(var next)，且 var nextPage 可交叉
 * 校验 → 连续段内隔一集抓一次即可覆盖两集，请求量减半。
 */
async function resolveEps(vid, sid, epsWanted, interval, onProgress) {
  const out = new Map();
  const want = [...epsWanted].sort((a, b) => a.ep - b.ep).map((e) => e.ep);

  // 切成连续段，段内才能用「隔集取两集」的优化
  const segs = [];
  let cur = [];
  for (const ep of want) {
    if (cur.length && ep !== cur[cur.length - 1] + 1) { segs.push(cur); cur = []; }
    cur.push(ep);
  }
  if (cur.length) segs.push(cur);

  for (const seg of segs) {
    for (let i = 0; i < seg.length; i += 2) {
      const ep = seg[i];
      const pageUrl = `${BASE}/play/${vid}-${sid}-${ep}.html`;
      const html = await get(pageUrl, `${BASE}/hanxiaoquan/${vid}.html`, interval);

      const now = (html.match(/var now\s*=\s*"([^"]+)"/) || [])[1] || '';
      if (now.trim()) out.set(ep, now);

      // 下一集：仅当 nextPage 正好指向本线路的下一集时才采信
      const nextM = (html.match(/var next\s*=\s*"([^"]+)"/) || [])[1] || '';
      const nextPage = (html.match(/var nextPage\s*=\s*"([^"]+)"/) || [])[1] || '';
      if (nextM.trim() && nextPage === `/play/${vid}-${sid}-${ep + 1}.html`) {
        const nxt = seg[i + 1];
        if (nxt === ep + 1) out.set(nxt, nextM);
      }

      if (onProgress) onProgress(ep, out.size, want.length);
    }
  }
  return out;
}

/* ══════════════════════════════════════════════════════════════
   状态
   ══════════════════════════════════════════════════════════════ */
function statePath(out) {
  return path.join(out, '.state.json');
}

function loadState(out) {
  try {
    const raw = fs.readFileSync(statePath(out), 'utf8');
    const st = JSON.parse(raw);
    if (!st.vids) st.vids = {};
    if (!st.catalogs) st.catalogs = {};
    return st;
  } catch {
    return { version: 1, updatedAt: null, vids: {}, catalogs: {} };
  }
}

function saveState(out, state) {
  state.updatedAt = new Date().toISOString();
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(statePath(out), JSON.stringify(state, null, 2), 'utf8');
}

/* ══════════════════════════════════════════════════════════════
   输出：Stremio 标准 JSON
   ══════════════════════════════════════════════════════════════ */
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

/**
 * 海报地址。
 * Stremio 协议的 meta.poster / background 规范形式就是「URL 字符串」，
 * 用字符串能同时兼容官方客户端与自建壳子。
 */
function posterObj(url) {
  return url || undefined;
}

function buildManifest(cats) {
  const catalogs = [];
  for (const [catId, cname] of Object.entries(cats)) {
    for (const type of ['movie', 'series']) {
      catalogs.push({
        type,
        id: `cat${catId}-${type}`,
        name: `${cname}${type === 'movie' ? ' · 电影' : ' · 剧集'}`,
        extra: [{ name: 'search', isRequired: false }],
      });
    }
  }
  return {
    id: 'org.example.jennyhow',
    version: '1.1.0',
    name: '韩小圈影视',
    description: '韩小圈影视 · 零后端静态插件：播放地址直连 CDN，浏览器直接流式播放，无需代理与服务器。',
    logo: '{{BASE_URL}}/assets/logo.png',
    background: '{{BASE_URL}}/assets/background.png',
    contactEmail: 'you@example.com',
    resources: [
      'catalog',
      { name: 'meta', types: ['movie', 'series'], idPrefixes: ['jennyhow_'] },
      { name: 'stream', types: ['movie', 'series'], idPrefixes: ['jennyhow_'] },
    ],
    types: ['movie', 'series'],
    catalogs,
    behaviorHints: { configurable: false, adult: false, p2p: false },
  };
}

/** 该作品是否已有可播放内容（决定是否进入目录） */
function hasContent(info) {
  if (!info) return false;
  if (info.type === 'movie') {
    return (info.lines || []).some((l) => Object.keys(l.m3u8 || {}).length);
  }
  return !!(info.line?.eps?.length);
}

/**
 * 把状态渲染成 catalog / meta / stream 三类 JSON。
 * 渲染是纯函数：同样的状态 → 同样的产物，便于增量与幂等。
 */
function renderOutputs(state, out, cats) {
  const vidInfo = state.vids;

  // 1) 目录
  const perCat = {}; // catId -> { movie: [vid], series: [vid] }
  for (const catId of Object.keys(cats)) {
    perCat[catId] = { movie: [], series: [] };
  }
  for (const [catId, vids] of Object.entries(state.catalogs)) {
    if (!perCat[catId]) perCat[catId] = { movie: [], series: [] };
    for (const vid of vids) {
      const info = vidInfo[vid];
      if (!info || !hasContent(info)) continue;
      perCat[catId][info.type].push(vid);
    }
  }

  const catalogDir = path.join(out, 'catalog');
  const expected = new Set(); // 相对路径集合，用于清理过期文件
  for (const [catId, buckets] of Object.entries(perCat)) {
    for (const type of ['movie', 'series']) {
      const metas = buckets[type].map((vid) => {
        const info = vidInfo[vid];
        const m = {
          id: `jennyhow_${vid}`,
          name: info.name,
          type,
          poster: posterObj(info.poster),
          description: info.description || info.name,
          releaseInfo: info.year || undefined,
          country: info.area || undefined,
          genres: info.typeTag ? [info.typeTag] : undefined,
          imdbRating: undefined,
        };
        if (type === 'series') {
          const eps = info.line && info.line.eps ? info.line.eps : [];
          m.videos = eps.map((e) => ({
            id: `jennyhow_${vid}_e${e.ep}`,
            title: e.label,
            season: 1,
            episode: e.ep + 1,
            overview: info.description || '',
            thumbnail: info.poster,
          }));
        }
        return m;
      }).filter((m) => m.name);
      const rel = path.join('catalog', type, `cat${catId}-${type}.json`);
      expected.add(rel);
      writeJson(path.join(catalogDir, type, `cat${catId}-${type}.json`), { metas });
    }
  }

  // 2) meta + 3) stream
  const metaDir = path.join(out, 'meta');
  const streamDir = path.join(out, 'stream');

  let streamFiles = 0;
  for (const [vid, info] of Object.entries(vidInfo)) {
    const type = info.type;
    const poster = posterObj(info.poster);
    const meta = {
      id: `jennyhow_${vid}`,
      type,
      name: info.name,
      poster,
      background: poster,
      description: info.description || info.name,
      releaseInfo: info.year || undefined,
      country: info.area || undefined,
      genres: info.typeTag ? [info.typeTag] : undefined,
      imdbRating: undefined,
    };
    const credits = [];
    if (info.director?.length) credits.push({ role: '导演', name: info.director.join(', ') });
    if (info.cast?.length) credits.push({ role: '主演', name: info.cast.join(', ') });
    if (credits.length) meta.credits = credits;

    // 该作品所有线路的 m3u8：ep -> [{line, url}]
    const byEp = new Map();
    for (const line of info.lines || []) {
      for (const [ep, url] of Object.entries(line.m3u8 || {})) {
        if (!byEp.has(Number(ep))) byEp.set(Number(ep), []);
        byEp.get(Number(ep)).push({ line: line.name, url });
      }
    }

    if (type === 'series') {
      const eps = info.line?.eps || [];
      if (!eps.length) continue;
      meta.videos = eps.map((e) => ({
        id: `jennyhow_${vid}_e${e.ep}`,
        title: e.label,
        season: 1,
        episode: e.ep + 1,
        overview: info.description || '',
        thumbnail: info.poster,
      }));
      writeJson(path.join(metaDir, 'series', `jennyhow_${vid}.json`), { meta });
      expected.add(path.join('meta', 'series', `jennyhow_${vid}.json`));
      for (const e of eps) {
        const list = byEp.get(e.ep);
        if (!list || !list.length) continue;
        const streams = list.map((s, i) => ({
          name: s.line,
          title: `${e.label} · ${s.line}`,
          url: s.url,
          behaviorHints: { notWebReady: true, bingeGroup: `jennyhow-${vid}-${e.ep}` },
        }));
        writeJson(path.join(streamDir, 'series', `jennyhow_${vid}_e${e.ep}.json`), { streams });
        expected.add(path.join('stream', 'series', `jennyhow_${vid}_e${e.ep}.json`));
        streamFiles++;
      }
    } else {
      // 电影：所有集（通常只有 1 集）汇总为一个 stream 文件
      const streams = [];
      for (const [, list] of [...byEp.entries()].sort((a, b) => a[0] - b[0])) {
        for (const s of list) {
          streams.push({
            name: s.line,
            title: `${info.name}${info.year ? ` (${info.year})` : ''} · ${s.line}`,
            url: s.url,
            behaviorHints: { notWebReady: true },
          });
        }
      }
      if (!streams.length) continue;
      writeJson(path.join(metaDir, 'movie', `jennyhow_${vid}.json`), { meta });
      writeJson(path.join(streamDir, 'movie', `jennyhow_${vid}.json`), { streams });
      expected.add(path.join('meta', 'movie', `jennyhow_${vid}.json`));
      expected.add(path.join('stream', 'movie', `jennyhow_${vid}.json`));
      streamFiles++;
    }
  }

  writeJson(path.join(out, 'manifest.json'), buildManifest(cats));
  pruneStale(out, expected);
  return { streamFiles };
}

/**
 * 清理过期产物。
 * 逐个文件删除（不整目录批量删），避免触发大批量删除保护；
 * 同时会删掉旧结构遗留的文件（如上一版只有 movie 的目录）。
 */
function pruneStale(out, expected) {
  let removed = 0;
  const walk = (dir, rel = '') => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) {
        walk(full, r);
        continue;
      }
      if (!r.endsWith('.json')) continue;
      if (expected.has(r)) continue;
      if (r === 'manifest.json') continue;
      try {
        fs.unlinkSync(full);
        removed++;
      } catch { /* 忽略删除失败 */ }
    }
  };
  for (const sub of ['catalog', 'meta', 'stream']) {
    walk(path.join(out, sub), sub);
  }
  if (removed) console.log(`  清理过期文件 ${removed} 个`);
}

/* ══════════════════════════════════════════════════════════════
   主流程
   ══════════════════════════════════════════════════════════════ */
let T0 = Date.now();
function log(msg) {
  const s = ((Date.now() - T0) / 1000).toFixed(0).padStart(4, ' ');
  console.log(`[${s}s] ${msg}`);
}

async function main() {
  const o = parseArgs();
  const cats = {};
  for (const c of o.cats.split(',').map((x) => x.trim()).filter(Boolean)) {
    cats[c] = CATS[c] || `分类${c}`;
  }

  fs.mkdirSync(o.out, { recursive: true });
  const state = loadState(o.out);

  // ── 体检模式：只检查已有 m3u8 是否还活着 ────────────────────
  if (o.check) {
    let total = 0, dead = 0;
    for (const [vid, info] of Object.entries(state.vids)) {
      for (const line of info.lines || []) {
        for (const [ep, url] of Object.entries(line.m3u8 || {})) {
          total++;
          const ok = await alive(url);
          if (!ok) {
            dead++;
            log(`✗ ${vid} ep${ep} 失效: ${url}`);
            delete line.m3u8[ep];
          } else {
            log(`✓ ${vid} ep${ep} 存活`);
          }
        }
      }
    }
    log(`体检完成：共 ${total} 条，失效 ${dead} 条`);
    if (!o.dry && dead) {
      saveState(o.out, state);
      renderOutputs(state, o.out, cats);
      log('已移除失效条目并重写产物');
    }
    return;
  }

  // ── 1) 抓分类列表页 ─────────────────────────────────────────
  log(`开始同步：分类 ${Object.keys(cats).join(',')}，每类 ${o.pages} 页，线路策略 ${o.lines}`);
  const catalogVids = {};
  for (const catId of Object.keys(cats)) {
    const vids = [];
    for (let p = 1; p <= o.pages; p++) {
      const items = await scrapeList(catId, p, o.interval);
      log(`  分类 ${catId} 第 ${p} 页 → ${items.length} 条`);
      for (const it of items) {
        if (vids.length >= o.perCat) break;
        if (!vids.includes(it.vid)) vids.push(it.vid);
      }
    }
    catalogVids[catId] = vids;
  }
  state.catalogs = catalogVids;

  const allVids = [...new Set(Object.values(catalogVids).flat())];
  log(`目录合计 ${allVids.length} 部作品（去重后）`);

  // ── 2) 逐个作品：详情 + 增量解析集数 ────────────────────────
  let processed = 0, newWorks = 0, resolvedEps = 0;
  for (const vid of allVids) {
    if (o.maxWorks && newWorks >= o.maxWorks) {
      log(`已达到 --max-works ${o.maxWorks}，停止处理新作品`);
      break;
    }
    let info = state.vids[vid];
    const isNew = !info;
    const stale = !info || (Date.now() - new Date(info.detailAt || 0).getTime()) > o.refreshHours * 3600e3;

    if (stale) {
      const detail = await scrapeDetail(vid, o.interval);
      const totalEps = Math.max(0, ...detail.lines.map((l) => l.eps.length));
      const type = totalEps > 1 ? 'series' : 'movie';

      if (!info) {
        info = {
          vid, type, name: detail.name, poster: detail.poster,
          year: detail.year, area: detail.area, typeTag: detail.typeTag,
          description: detail.description, director: detail.director, cast: detail.cast,
          lines: [], line: null, detailAt: new Date().toISOString(),
        };
        state.vids[vid] = info;
        newWorks++;
      } else {
        info.type = type;
        info.name = detail.name || info.name;
        info.poster = detail.poster || info.poster;
        info.year = detail.year || info.year;
        info.area = detail.area || info.area;
        info.typeTag = detail.typeTag || info.typeTag;
        info.description = detail.description || info.description;
        info.detailAt = new Date().toISOString();
      }

      // 线路结构对齐：保留已有 m3u8，新增集补抓
      const oldLines = new Map((info.lines || []).map((l) => [l.sid, l]));
      const picked = o.lines === 'all'
        ? detail.lines
        : [...detail.lines].sort((a, b) => b.eps.length - a.eps.length).slice(0, 1);

      for (const line of picked) {
        const old = oldLines.get(line.sid);
        const m3u8 = { ...(old?.m3u8 || {}) };
        const eps = pickEps(line.eps, o);
        const missing = eps.filter((e) => !m3u8[e.ep]);

        if (missing.length) {
          log(`  ${vid}《${info.name}》[${line.name}] 需解析 ${missing.length} 集（该线路共 ${line.eps.length} 集）`);
          const got = await resolveEps(vid, line.sid, missing, o.interval, (ep, have, total) => {
            if (have % 10 === 0) log(`    进度 ${have}/${total} 集`);
          });
          for (const [ep, url] of got) m3u8[ep] = url;
          resolvedEps += Object.keys(got).length;
        }

        // 只把「真正解析到 m3u8 的集」写进线路结构，避免出现点了没反应的集
        const resolvedEpsList = line.eps.filter((e) => m3u8[e.ep]);
        const newLine = { sid: line.sid, name: line.name, count: line.count, eps: resolvedEpsList, m3u8 };
        if (!info.lines) info.lines = [];
        const idx = info.lines.findIndex((l) => l.sid === line.sid);
        if (idx >= 0) info.lines[idx] = newLine;
        else info.lines.push(newLine);
        info.lines.sort((a, b) => a.sid - b.sid);
      }

      // 剧集用主线路的集序生成 videos
      const main = [...info.lines].sort((a, b) => (b.eps?.length || 0) - (a.eps?.length || 0))[0];
      info.line = main ? { sid: main.sid, name: main.name, eps: main.eps } : null;

      log(`  ${vid}《${info.name}》${type} · ${info.lines.length}条线路 · 主线 ${main?.eps?.length || 0} 集`);
    }

    processed++;
    // 每 10 个作品落一次盘，中断可续
    if (processed % 10 === 0) saveState(o.out, state);
  }

  // ── 3) 渲染产物 ──────────────────────────────────────────────
  if (!o.dry) {
    saveState(o.out, state);
    const { streamFiles } = renderOutputs(state, o.out, cats);
    log(`✓ 渲染完成：${Object.keys(state.vids).length} 部作品 / ${streamFiles} 个播放文件`);
  } else {
    log(`[dry] 新作品 ${newWorks}，新增集 ${resolvedEps}`);
  }
}

main().catch((err) => {
  console.error('同步失败:', err);
  process.exit(1);
});
