#!/usr/bin/env node
/**
 * 校验静态插件产物是否符合 Stremio 协议 v2。
 *
 * 检查项：
 *   1. manifest.json 结构合法，catalogs 指向的文件都存在
 *   2. catalog 里的每个 meta id 都能找到对应 meta 文件
 *   3. meta.videos[].id 都能找到对应 stream 文件，且文件内 id 自洽
 *   4. stream 的 url 都是合法的 http(s) 地址（m3u8 / mp4）
 *   5. 没有残留 {{BASE_URL}} 占位符
 *
 * 用法: node tools/verify.js [srcDir]
 */

const fs = require('fs');
const path = require('path');

const SRC = path.resolve(process.argv[2] || path.join(__dirname, '..', 'src'));
const errors = [];
const warnings = [];

function fail(msg) { errors.push(msg); }
function warn(msg) { warnings.push(msg); }

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail(`${path.relative(SRC, file)} JSON 解析失败: ${e.message}`);
    return null;
  }
}

/* ---------- 1. manifest ---------- */
const manifestPath = path.join(SRC, 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error('manifest.json 不存在');
  process.exit(1);
}
const manifest = readJson(manifestPath);
if (manifest) {
  for (const key of ['id', 'version', 'name', 'resources', 'types', 'catalogs']) {
    if (!manifest[key]) fail(`manifest 缺少必需字段: ${key}`);
  }
  if (!Array.isArray(manifest.resources)) fail('resources 必须是数组');
  else {
    const names = manifest.resources.map((r) => (typeof r === 'string' ? r : r.name));
    for (const need of ['catalog', 'meta', 'stream']) {
      if (!names.includes(need)) fail(`manifest.resources 缺少 ${need}`);
    }
  }
  for (const cat of manifest.catalogs || []) {
    const f = path.join(SRC, 'catalog', cat.type, `${cat.id}.json`);
    if (!fs.existsSync(f)) fail(`catalog 文件缺失: catalog/${cat.type}/${cat.id}.json`);
    else {
      const data = readJson(f);
      if (data && !Array.isArray(data.metas)) fail(`catalog/${cat.type}/${cat.id}.json 缺少 metas 数组`);
    }
  }
}

/* ---------- 2 & 3. meta / stream 对应关系 ---------- */
let metaCount = 0;
let streamCount = 0;
let urlCount = 0;
const seenVideoIds = new Set();

for (const type of ['movie', 'series']) {
  const metaDir = path.join(SRC, 'meta', type);
  if (!fs.existsSync(metaDir)) continue;
  for (const f of fs.readdirSync(metaDir)) {
    if (!f.endsWith('.json')) continue;
    const data = readJson(path.join(metaDir, f));
    if (!data || !data.meta) continue;
    metaCount++;
    const meta = data.meta;

    if (!meta.id) fail(`meta/${type}/${f} 缺少 id`);
    if (meta.type !== type) fail(`meta/${type}/${f} 的 type=${meta.type} 与目录不符`);
    if (!meta.name) warn(`meta/${type}/${f} 缺少 name`);

    if (type === 'series') {
      if (!Array.isArray(meta.videos) || !meta.videos.length) {
        fail(`meta/${type}/${f} 是剧集但没有 videos`);
        continue;
      }
      for (const v of meta.videos) {
        if (!v.id) { fail(`meta/${type}/${f} 的某个 video 缺少 id`); continue; }
        if (seenVideoIds.has(v.id)) fail(`video id 重复: ${v.id}`);
        seenVideoIds.add(v.id);
        const sf = path.join(SRC, 'stream', 'series', `${v.id}.json`);
        if (!fs.existsSync(sf)) { fail(`stream 缺失: stream/series/${v.id}.json`); continue; }
        const sd = readJson(sf);
        if (!sd || !Array.isArray(sd.streams) || !sd.streams.length) {
          fail(`stream/series/${v.id}.json 没有可播放的 streams`);
          continue;
        }
        streamCount++;
        for (const s of sd.streams) {
          urlCount++;
          if (!/^https?:\/\//.test(s.url || '')) fail(`stream/series/${v.id}.json 的 url 非法: ${s.url}`);
          if (!/\.(m3u8|mp4|mkv)(\?|$)/i.test(s.url || '')) {
            warn(`stream/series/${v.id}.json 的 url 不是常见媒体格式: ${s.url}`);
          }
        }
      }
    } else {
      const sf = path.join(SRC, 'stream', 'movie', `${meta.id}.json`);
      if (!fs.existsSync(sf)) { fail(`stream 缺失: stream/movie/${meta.id}.json`); continue; }
      const sd = readJson(sf);
      if (!sd || !Array.isArray(sd.streams) || !sd.streams.length) {
        fail(`stream/movie/${meta.id}.json 没有可播放的 streams`);
        continue;
      }
      streamCount++;
      for (const s of sd.streams) {
        urlCount++;
        if (!/^https?:\/\//.test(s.url || '')) fail(`stream/movie/${meta.id}.json 的 url 非法: ${s.url}`);
      }
    }
  }
}

/* ---------- 4. catalog → meta 交叉检查 ---------- */
let catalogCount = 0;
for (const type of ['movie', 'series']) {
  const catDir = path.join(SRC, 'catalog', type);
  if (!fs.existsSync(catDir)) continue;
  for (const f of fs.readdirSync(catDir)) {
    if (!f.endsWith('.json')) continue;
    const data = readJson(path.join(catDir, f));
    if (!data || !Array.isArray(data.metas)) continue;
    for (const m of data.metas) {
      catalogCount++;
      const mf = path.join(SRC, 'meta', type, `${m.id}.json`);
      if (!fs.existsSync(mf)) fail(`catalog/${type}/${f} 引用的 meta 不存在: ${m.id}`);
    }
  }
}

/* ---------- 5. 占位符残留 ---------- */
/* manifest.json 在 src/ 下是模板态（{{BASE_URL}} 由发布脚本替换），
   所以只在检测 dist/ 这类已构建产物时才检查它。 */
const isTemplate = path.basename(SRC) === 'src';

function scanDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) scanDir(full);
    else if (/\.(json|html|js|css|txt)$/i.test(e.name)) {
      if (isTemplate && e.name === 'manifest.json') continue;
      if (fs.readFileSync(full, 'utf8').includes('{{BASE_URL}}')) {
        fail(`仍有未替换的占位符: ${path.relative(SRC, full)}`);
      }
    }
  }
}
scanDir(SRC);

/* ---------- 汇总 ---------- */
console.log(`meta 文件      : ${metaCount}`);
console.log(`stream 文件    : ${streamCount}`);
console.log(`catalog 条目   : ${catalogCount}`);
console.log(`可播放 url 数  : ${urlCount}`);
if (warnings.length) {
  console.log(`\n⚠ ${warnings.length} 条提醒:`);
  for (const w of warnings.slice(0, 10)) console.log(`  - ${w}`);
  if (warnings.length > 10) console.log(`  ... 还有 ${warnings.length - 10} 条`);
}
if (errors.length) {
  console.log(`\n✗ ${errors.length} 个错误:`);
  for (const e of errors.slice(0, 25)) console.log(`  - ${e}`);
  if (errors.length > 25) console.log(`  ... 还有 ${errors.length - 25} 个`);
  process.exit(1);
}
console.log('\n✓ 校验全部通过');
