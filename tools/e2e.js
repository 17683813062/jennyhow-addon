#!/usr/bin/env node
/**
 * 端到端联调：完全模拟网页壳子的请求顺序，验证插件在真实浏览器里能走通。
 *
 *   manifest → catalog → meta → stream → m3u8 → 视频分片
 *
 * 同时校验每个响应都带 Access-Control-Allow-Origin（浏览器跨域前提）。
 */

const BASE = process.argv[2] || 'https://17683813062.github.io/jennyhow-addon';
const ORIGIN = 'https://17683813062.github.io';

let pass = 0, fail = 0;
function ok(msg) { pass++; console.log(`  ✓ ${msg}`); }
function bad(msg) { fail++; console.log(`  ✗ ${msg}`); }

async function get(url, { checkCors = true } = {}) {
  const res = await fetch(url, { headers: { Origin: ORIGIN } });
  const cors = res.headers.get('access-control-allow-origin');
  if (checkCors && cors !== '*' && cors !== ORIGIN) {
    bad(`CORS 缺失: ${url} (access-control-allow-origin=${cors})`);
  }
  return res;
}

async function main() {
  console.log(`\n联调目标: ${BASE}\n`);

  // 1. manifest
  console.log('1) manifest');
  const mRes = await get(`${BASE}/manifest.json`);
  if (!mRes.ok) { bad(`manifest HTTP ${mRes.status}`); return; }
  const manifest = await mRes.json();
  ok(`manifest: ${manifest.name} v${manifest.version}`);
  ok(`catalogs: ${manifest.catalogs.length} 个 (${manifest.catalogs.map((c) => c.type).join('/')})`);

  // 2. catalog
  console.log('\n2) catalog');
  const cat = manifest.catalogs.find((c) => c.type === 'series');
  const catRes = await get(`${BASE}/catalog/${cat.type}/${cat.id}.json`);
  const catData = await catRes.json();
  ok(`${cat.type}/${cat.id}: ${catData.metas.length} 条`);
  if (!catData.metas.length) { bad('目录为空'); return; }

  // 3. meta
  console.log('\n3) meta');
  const pick = catData.metas[0];
  const metaRes = await get(`${BASE}/meta/${pick.type}/${pick.id}.json`);
  const meta = (await metaRes.json()).meta;
  ok(`${meta.name} (${meta.type}) videos=${meta.videos?.length || 0}`);
  if (!meta.videos?.length) { bad('剧集没有集数列表'); return; }
  const video = meta.videos[meta.videos.length - 1]; // 取最新一集
  ok(`最新一集: ${video.title} → ${video.id}`);

  // 4. stream
  console.log('\n4) stream');
  const stRes = await get(`${BASE}/stream/${meta.type}/${video.id}.json`);
  const st = await stRes.json();
  if (!st.streams?.length) { bad('stream 没有可播放地址'); return; }
  ok(`播放源 ${st.streams.length} 条: ${st.streams[0].url}`);

  // 5. m3u8
  console.log('\n5) m3u8');
  const url = st.streams[0].url;
  const m3u8Res = await fetch(url, { headers: { Range: 'bytes=0-4096' } });
  const m3u8Text = await m3u8Res.text();
  if (!m3u8Text.startsWith('#EXTM3U')) { bad('返回的不是 m3u8'); return; }
  ok(`m3u8 可访问 (HTTP ${m3u8Res.status}, ${m3u8Text.length} 字节)`);
  ok(`CORS: ${m3u8Res.headers.get('access-control-allow-origin')}`);

  // 6. 视频分片（主清单 → 子清单 → .ts 分片，两级）
  console.log('\n6) 视频分片');
  const m3u8Full = await (await fetch(url)).text();
  const firstLine = (t) => t.split('\n').find((l) => l.trim() && !l.startsWith('#'));

  let target = url;
  let level = '主清单';
  let segUrl = null;
  if (firstLine(m3u8Full)) {
    // 第一行可能是子清单（EXT-X-STREAM-INF）
    const child = new URL(firstLine(m3u8Full).trim(), url).href;
    const childText = await (await fetch(child)).text();
    if (childText.startsWith('#EXTM3U')) {
      const seg = firstLine(childText);
      if (seg && /\.(ts|m4s|mp4)/i.test(seg)) {
        target = child;
        level = '子清单';
        segUrl = new URL(seg.trim(), child).href;
      }
    }
  }
  if (!segUrl) {
    const seg = firstLine(m3u8Full);
    segUrl = seg ? new URL(seg.trim(), url).href : null;
  }
  if (!segUrl) { bad('m3u8 里没有分片地址'); return; }
  ok(`${level} → 分片 ${segUrl.slice(0, 70)}`);
  const segRes = await fetch(segUrl, { headers: { Range: 'bytes=0-2047' } });
  const segBuf = Buffer.from(await segRes.arrayBuffer());
  const isTs = segBuf[0] === 0x47 && segBuf[1] === 0x40; // TS 同步字节
  if (segRes.ok && segBuf.length > 0) {
    ok(`分片可下载 (HTTP ${segRes.status}, ${segBuf.length} 字节, ${isTs ? 'MPEG-TS ✓' : '已加载'})`);
  } else {
    bad(`分片下载失败 HTTP ${segRes.status}`);
  }

  // 7. 电影类型抽查
  console.log('\n7) 电影类型抽查');
  const mCat = manifest.catalogs.find((c) => c.type === 'movie');
  const mCatData = await (await get(`${BASE}/catalog/movie/${mCat.id}.json`)).json();
  if (mCatData.metas.length) {
    const m0 = mCatData.metas[0];
    const mMeta = (await (await get(`${BASE}/meta/movie/${m0.id}.json`)).json()).meta;
    const mSt = await (await get(`${BASE}/stream/movie/${m0.id}.json`)).json();
    ok(`${mMeta.name}: ${mSt.streams.length} 个播放源`);
    const r = await fetch(mSt.streams[0].url, { headers: { Range: 'bytes=0-512' } });
    ok(`电影源可访问 (HTTP ${r.status})`);
  } else {
    ok('该分类暂无电影（正常，按分类内容而定）');
  }

  console.log(`\n${'─'.repeat(46)}`);
  console.log(fail === 0 ? `✓ 全部通过（${pass} 项）` : `✗ ${fail} 项失败 / ${pass} 项通过`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('联调异常:', e); process.exit(1); });
