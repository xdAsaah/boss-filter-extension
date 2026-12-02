/**
 * extension-loadable-test.js — 保证扩展能被浏览器正常加载
 *
 * 真实事故：作者在扩展根目录放了个诊断脚本 `_leveldb.js`，
 * Edge 报错拒绝加载：
 *   Cannot load extension with file or directory name _leveldb.js.
 *   Filenames starting with "_" are reserved for use by the system.
 *
 * Chrome/Edge 的硬性规则：扩展包内**任何**文件名/目录名不能以 `_` 开头
 * （`_` 前缀保留给 `_locales`、`_metadata` 等系统目录）。
 *
 * 本测试检查：
 *   A. 扩展目录内没有 `_` 开头的文件/目录
 *   B. manifest.json 里引用的每个文件都真实存在
 *   C. 没有 0 字节的关键脚本
 *   D. manifest.json 本身合法、版本号格式正确
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

/** 递归列出扩展内所有条目（跳过 .git） */
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const p = path.join(dir, e.name);
    out.push({ name: e.name, path: p, isDir: e.isDirectory() });
    if (e.isDirectory()) walk(p, out);
  }
  return out;
}

(async () => {
  const entries = walk(ROOT);

  // ============================================================
  console.log('\n【A】文件名不能以 _ 开头（浏览器硬性限制）');
  {
    const bad = entries.filter(e => e.name.startsWith('_'));
    assert(bad.length === 0,
      '扩展目录内没有以「_」开头的文件或目录',
      bad.map(e => path.relative(ROOT, e.path) + (e.isDir ? '/' : '')).join(', '));
  }

  // ============================================================
  console.log('\n【B】manifest 引用的文件都存在');
  {
    const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    const refs = [];

    // content_scripts
    for (const cs of mf.content_scripts || []) {
      refs.push(...(cs.js || []), ...(cs.css || []));
    }
    // background
    if (mf.background) {
      if (mf.background.service_worker) refs.push(mf.background.service_worker);
      if (mf.background.scripts) refs.push(...mf.background.scripts);
    }
    // action / popup
    if (mf.action && mf.action.default_popup) refs.push(mf.action.default_popup);
    if (mf.options_page) refs.push(mf.options_page);
    // icons
    const addIcons = (obj) => { if (obj && typeof obj === 'object') refs.push(...Object.values(obj)); };
    addIcons(mf.icons);
    if (mf.action) addIcons(mf.action.default_icon);
    // web_accessible_resources（可能是通配符，跳过 *）
    for (const w of mf.web_accessible_resources || []) {
      for (const r of w.resources || []) if (!r.includes('*')) refs.push(r);
    }

    const missing = refs.filter(r => !fs.existsSync(path.join(ROOT, r)));
    assert(missing.length === 0,
      `manifest 引用的 ${refs.length} 个文件全部存在`,
      '缺失: ' + missing.join(', '));
  }

  // ============================================================
  console.log('\n【C】关键脚本不为空');
  {
    const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    const jsFiles = [];
    for (const cs of mf.content_scripts || []) jsFiles.push(...(cs.js || []));
    if (mf.background && mf.background.service_worker) jsFiles.push(mf.background.service_worker);

    const empties = jsFiles.filter(f => {
      const p = path.join(ROOT, f);
      return fs.existsSync(p) && fs.statSync(p).size < 50;
    });
    assert(empties.length === 0, '没有空的关键脚本', empties.join(', '));
  }

  // ============================================================
  console.log('\n【D】manifest.json 合法性');
  {
    let mf = null;
    try { mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')); } catch (e) {
      assert(false, 'manifest.json 能被解析', e.message);
    }
    if (mf) {
      assert(mf.manifest_version === 3, 'manifest_version = 3', String(mf.manifest_version));
      assert(/^\d+\.\d+(\.\d+)?$/.test(mf.version || ''), `version 格式合法（${mf.version}）`);
      assert(!!mf.name, '有 name');
      assert(Array.isArray(mf.permissions), '有 permissions 数组');
    }
  }

  // ============================================================
  console.log('\n【E】诊断工具不在扩展包内');
  {
    // 开发用的脚本应放在扩展目录之外（见 ../tools/）
    const suspicious = entries.filter(e => !e.isDir &&
      /^(leveldb|audit|diag|probe|extract|verify-user|analyze)/i.test(e.name));
    assert(suspicious.length === 0,
      '扩展目录内没有诊断/审计类脚本',
      suspicious.map(e => e.name).join(', '));
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m扩展可加载性测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m扩展可加载性测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
