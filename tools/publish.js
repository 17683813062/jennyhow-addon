#!/usr/bin/env node
/**
 * 把 jennyhow 静态插件发布到 GitHub Pages（零外部依赖，只用 Node 内置模块）。
 *
 * 流程：
 *   1. 从 Windows 凭据管理器 / git credential 取 GitHub Token
 *   2. 仓库不存在则创建
 *   3. 渲染 src → dist（替换 {{BASE_URL}}）
 *   4. 通过 GitHub REST API 提交到 gh-pages 分支
 *   5. 开启 Pages
 *
 * 用法：
 *   node tools/publish.js --repo owner/name
 *   node tools/publish.js --repo owner/name --token TOKEN
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');

const args = {};
process.argv.slice(2).forEach((a, i, arr) => {
  if (a.startsWith('--')) args[a.slice(2)] = arr[i + 1];
});

const REPO = args.repo;
if (!REPO) {
  console.error('用法: node tools/publish.js --repo owner/name [--token TOKEN]');
  process.exit(1);
}
const [OWNER, NAME] = REPO.split('/');
const ROOT = path.join(__dirname, '..');
const BRANCH = args.branch || 'gh-pages';
const SRC = path.resolve(args.dir || path.join(ROOT, 'src'));
const DIST = path.resolve(args.dist || path.join(ROOT, 'dist'));
const BASE_URL = `https://${OWNER}.github.io/${NAME}`;
const SKIP_PAGES = Boolean(args['skip-pages']);
const INCLUDE_STATE = Boolean(args['include-state']);
const RENDER = args.render !== 'false';

/* ---------- 取 Token ---------- */
function tokenFromGit() {
  try {
    const out = execFileSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
    });
    const m = out.match(/^password=(.+)$/m);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

const TOKEN = args.token || tokenFromGit();
if (!TOKEN) {
  console.error('拿不到 GitHub Token，请用 --token 指定');
  process.exit(1);
}

/* ---------- API ---------- */
function api(method, endpoint, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const url = endpoint.startsWith('http')
      ? endpoint
      : `https://api.github.com${endpoint}`;
    const req = https.request(
      url,
      {
        method,
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'jennyhow-publisher',
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
        timeout: 60000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try { json = JSON.parse(text); } catch { json = { raw: text }; }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
          else reject(new Error(`${method} ${endpoint} -> ${res.statusCode}: ${text.slice(0, 300)}`));
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    if (data) req.write(data);
    req.end();
  });
}

/** 仓库级接口：自动补上 /repos/{owner}/{repo} 前缀 */
function repoApi(method, endpoint, body) {
  return api(method, `/repos/${REPO}${endpoint}`, body);
}

/* ---------- 渲染 src → dist ---------- */
function collect(dir, base = '') {
  const out = [];
  const SKIP = new Set(['.git', 'node_modules', '.workbuddy', 'dist']);
  // .state.json 是增量同步的状态文件：源码分支需要它，Pages 产物不需要
  if (!INCLUDE_STATE) SKIP.add('.state.json');
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    // GitHub tree API 要求 posix 路径分隔符，Windows 上 path.join 会产生反斜杠
    const rel = base ? `${base}/${entry.name}` : entry.name;
    // GitHub 禁止通过 API 写入 .github/workflows/（需要 token 带 workflow scope），
    // 这里跳过，内容副本保存在 tools/workflows/sync.yml。
    if (rel.startsWith('.github/workflows/')) continue;
    if (entry.isDirectory()) out.push(...collect(full, rel));
    else out.push({ path: rel, full });
  }
  return out;
}

function build() {
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });
  const files = collect(SRC);
  for (const f of files) {
    const dest = path.join(DIST, ...f.path.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (RENDER && /\.(json|html|js|css|txt|md)$/i.test(f.path)) {
      const content = fs.readFileSync(f.full, 'utf8').replace(/\{\{BASE_URL\}\}/g, BASE_URL);
      fs.writeFileSync(dest, content, 'utf8');
    } else {
      fs.copyFileSync(f.full, dest);
    }
  }
  // .nojekyll：阻止 GitHub Pages 忽略下划线开头的目录
  if (RENDER) fs.writeFileSync(path.join(DIST, '.nojekyll'), '', 'utf8');
  return files.length;
}

/* ---------- 主流程 ---------- */
async function main() {
  // 1. 确保仓库存在
  try {
    await api('GET', `/repos/${REPO}`);
    console.log(`仓库存在: ${REPO}`);
  } catch (e) {
    if (!/404/.test(e.message)) throw e;
    console.log(`创建仓库 ${REPO} ...`);
    await api('POST', '/user/repos', {
      name: NAME,
      private: false,
      description: '韩小圈影视 · 零后端 Stremio 静态插件',
      auto_init: true,
    });
    await new Promise((r) => setTimeout(r, 1500));
  }

  // 2. 渲染（把 {{BASE_URL}} 替换成真实地址）
  const n = build();
  console.log(`渲染 ${n} 个文件 → ${path.relative(ROOT, DIST) || DIST}  (BASE_URL=${BASE_URL})`);

  // 3. 创建 blob
  const files = collect(DIST);
  const entries = [];
  let done = 0;
  for (const f of files) {
    const content = fs.readFileSync(f.full).toString('base64');
    const blob = await repoApi('POST', '/git/blobs', { content, encoding: 'base64' });
    entries.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
    done++;
    if (done % 50 === 0 || done === files.length) console.log(`   blob ${done}/${files.length}`);
  }

  // 4. tree + commit
  let baseTree = null;
  let parent = null;
  try {
    const ref = await repoApi('GET', `/git/ref/heads/${BRANCH}`);
    parent = ref.object.sha;
    const commit = await repoApi('GET', `/git/commits/${parent}`);
    baseTree = commit.tree.sha;
  } catch { /* 首次发布 */ }

  const treeBody = { tree: entries };
  if (baseTree) treeBody.base_tree = baseTree;
  const tree = await repoApi('POST', '/git/trees', treeBody);

  const commitBody = {
    message: args.message || `deploy: sync jennyhow addon data (${BRANCH})`,
    tree: tree.sha,
  };
  if (parent) commitBody.parents = [parent];
  const commit = await repoApi('POST', '/git/commits', commitBody);

  try {
    await repoApi('PATCH', `/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: true });
  } catch {
    await repoApi('POST', '/git/refs', { ref: `refs/heads/${BRANCH}`, sha: commit.sha });
  }
  console.log(`已提交分支 ${BRANCH}: ${commit.sha.slice(0, 10)}`);

  if (SKIP_PAGES) {
    console.log(`\n推送完成: ${REPO}@${BRANCH}`);
    return;
  }

  // 5. 开启 Pages
  try {
    await api('POST', `/repos/${REPO}/pages`, { source: { branch: BRANCH, path: '/' } });
    console.log('Pages 已开启');
  } catch (e) {
    if (/409/.test(e.message)) console.log('Pages 已开启（无需重复配置）');
    else console.warn(`Pages 配置提示: ${e.message.slice(0, 120)}`);
  }

  console.log('\n插件地址:');
  console.log(`  ${BASE_URL}/manifest.json`);
  console.log(`站点地址:`);
  console.log(`  ${BASE_URL}/`);
}

main().catch((err) => {
  console.error('发布失败:', err.message);
  process.exit(1);
});
