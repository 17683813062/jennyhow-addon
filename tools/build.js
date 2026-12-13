/**
 * 构建：把 src/ 复制到 dist/，并把 {{BASE_URL}} 替换为实际部署域名。
 *
 * 用法：node tools/build.js [baseUrl]
 *   node tools/build.js https://user.github.io/jennyhow-addon
 */

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const DIST = path.join(__dirname, '..', 'dist');

const BASE_URL = process.argv[2] || 'https://17683813062.github.io/jennyhow-addon';

function rmrf(p) {
  if (!fs.existsSync(p)) return;
  fs.rmSync(p, { recursive: true, force: true });
}

function walk(dir, base = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(full, rel));
    else out.push({ full, rel });
  }
  return out;
}

function main() {
  if (!fs.existsSync(SRC)) {
    console.error('src/ 不存在，请先运行 scrape.js');
    process.exit(1);
  }
  rmrf(DIST);
  fs.mkdirSync(DIST, { recursive: true });

  const files = walk(SRC);
  let placeholderLeft = 0;
  let count = 0;

  for (const f of files) {
    const dest = path.join(DIST, f.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });

    if (/\.(json|html|js|css|txt|md)$/i.test(f.rel)) {
      let content = fs.readFileSync(f.full, 'utf8');
      content = content.replace(/\{\{BASE_URL\}\}/g, BASE_URL);
      if (content.includes('{{BASE_URL}}')) {
        placeholderLeft++;
        console.error(`  ! 仍有占位符: ${f.rel}`);
      }
      fs.writeFileSync(dest, content, 'utf8');
    } else {
      fs.copyFileSync(f.full, dest);
    }
    count++;
  }

  const manifestPath = path.join(DIST, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.error('manifest.json 不存在');
    process.exit(1);
  }
  try {
    JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    console.error(`manifest.json 解析失败: ${e.message}`);
    process.exit(1);
  }

  console.log(`✓ 构建完成: ${count} 个文件 → ${DIST}`);
  console.log(`  BASE_URL = ${BASE_URL}`);
  if (placeholderLeft) process.exit(1);
}

main();
