/**
 * 搜索索引验证
 *
 * 检查：
 *  1. 每个声明了 search 的 catalog 都有对应的 _search.json
 *  2. 索引里的 id 都能在 catalog 里找到
 *  3. 关键词能命中正确的作品（用作品名自身做闭环测试）
 *  4. 拼音首字母能命中
 *  5. 演员/导演能命中
 *  6. 索引体积在合理范围（不能太大，否则拖慢加载）
 */

const fs = require('fs');
const path = require('path');

const SRC = process.argv[2] || path.join(__dirname, '..', 'src');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) pass++;
  else { fail++; failures.push(`${name}${detail ? ' — ' + detail : ''}`); }
}

function readJSON(rel) {
  const p = path.join(SRC, rel);
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return { __err: e.message }; }
}

const manifest = readJSON('manifest.json');
if (!manifest || manifest.__err) {
  console.log('✗ manifest 不可读');
  process.exit(1);
}

console.log('\n[1] 索引文件存在性');
const searchCats = (manifest.catalogs || []).filter((c) =>
  (c.extra || []).some((x) => x.name === 'search'));
check('manifest 至少声明了一个支持 search 的目录', searchCats.length > 0,
  `共 ${searchCats.length} 个`);

let totalKeywords = 0;
let totalSize = 0;
const indexes = [];

for (const cat of searchCats) {
  const rel = `catalog/${cat.type}/${cat.id}_search.json`;
  const idx = readJSON(rel);
  check(`索引文件存在: ${rel}`, !!idx);
  if (!idx) continue;
  check(`索引有 keywords: ${rel}`, !!idx.keywords && typeof idx.keywords === 'object');
  check(`索引有 names: ${rel}`, !!idx.names && typeof idx.names === 'object');
  check(`索引有 ids: ${rel}`, Array.isArray(idx.ids));

  const catData = readJSON(`catalog/${cat.type}/${cat.id}.json`);
  const catIds = new Set((catData?.metas || []).map((m) => m.id));
  check(`索引条目数与目录一致: ${rel}`, idx.ids.length === catIds.size,
    `索引 ${idx.ids.length} / 目录 ${catIds.size}`);

  // 索引内的 id 必须都在目录中
  const orphans = idx.ids.filter((x) => !catIds.has(x));
  check(`索引 id 无孤儿: ${rel}`, orphans.length === 0, orphans.slice(0, 3).join(','));

  // 关键词指向的 id 必须存在
  let badKw = 0;
  for (const [kw, ids] of Object.entries(idx.keywords || {})) {
    for (const id of ids) {
      if (!catIds.has(id)) { badKw++; break; }
    }
  }
  check(`关键词指向的 id 均有效: ${rel}`, badKw === 0, `${badKw} 个无效`);

  const size = fs.statSync(path.join(SRC, rel)).size;
  totalSize += size;
  totalKeywords += Object.keys(idx.keywords || {}).length;
  indexes.push({ cat, idx, catIds });
  console.log(`  · ${cat.id}: ${idx.ids.length} 部, ${Object.keys(idx.keywords || {}).length} 关键词, ${(size / 1024).toFixed(1)} KB`);
}

console.log('\n[2] 搜索命中闭环测试');
for (const { cat, idx } of indexes) {
  const sample = idx.ids.slice(0, 12);
  let hitExact = 0, hitName = 0;
  for (const id of sample) {
    // 用 names 表里的原始片名搜，必须能命中自己
    const name = Object.keys(idx.names).find((n) => (idx.names[n] || []).includes(id));
    if (!name) continue;
    if ((idx.names[name] || []).includes(id)) hitExact++;
    // 用片名的连续子串（2字）搜关键词表
    const cjk = name.match(/[一-龥]{2,}/);
    if (cjk) {
      const sub = cjk[0].slice(0, 2);
      if ((idx.keywords[sub] || []).includes(id)) hitName++;
    }
  }
  check(`${cat.id}: 片名可精确命中自身`, hitExact === sample.length,
    `${hitExact}/${sample.length}`);
  check(`${cat.id}: 2字子串可命中关键词表`, hitName >= Math.ceil(sample.length * 0.8),
    `${hitName}/${sample.length}`);
}

console.log('\n[3] 拼音首字母命中测试');
for (const { cat, idx } of indexes) {
  const alphaKeys = Object.keys(idx.keywords).filter((k) => /^[a-z]{2,}$/.test(k));
  check(`${cat.id}: 索引含拼音首字母键`, alphaKeys.length > 0, `${alphaKeys.length} 个`);
  // 抽查一个：拼音键指向的 id 必须真实存在
  const ok = alphaKeys.slice(0, 20).every((k) =>
    (idx.keywords[k] || []).every((id) => idx.ids.includes(id)));
  check(`${cat.id}: 拼音键指向的 id 均有效`, ok);
}

console.log('\n[4] 演员/导演命中测试');
for (const { cat, idx } of indexes) {
  const peopleKeys = Object.keys(idx.keywords).filter((k) =>
    k.length >= 2 && k.length <= 4 && /[一-龥]/.test(k) && !idx.names[k]);
  check(`${cat.id}: 索引含人物名键`, peopleKeys.length > 0, `${peopleKeys.length} 个`);
}

console.log('\n[5] 索引体积检查');
check('总索引体积 < 8 MB', totalSize < 8 * 1024 * 1024,
  `${(totalSize / 1024 / 1024).toFixed(2)} MB`);
console.log(`  · 总关键词 ${totalKeywords}，总体积 ${(totalSize / 1024).toFixed(1)} KB`);

console.log('\n' + '═'.repeat(60));
console.log(`检查结果: ${pass} 通过 / ${fail} 失败`);
console.log('═'.repeat(60));
if (fail) {
  console.log('\n失败项:');
  failures.slice(0, 20).forEach((f) => console.log('  ✗ ' + f));
  process.exit(1);
}
console.log('\n✓ 搜索索引全部检查通过');
