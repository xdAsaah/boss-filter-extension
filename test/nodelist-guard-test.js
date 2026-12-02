/**
 * nodelist-guard-test.js — 防止「把 NodeList 当数组用」
 *
 * 真实事故：content.js 里
 *   const allLis = document.querySelectorAll('li');
 *   allLis.filter(...)          // ← Uncaught TypeError: allLis.filter is not a function
 * NodeList 只有 forEach，没有 filter/map/reduce/some/every/find/sort/slice。
 *
 * 本测试做**静态扫描**：找出「querySelectorAll(...) 的结果直接调数组方法」的地方，
 * 以及「先赋值给变量、再调数组方法、但没经过 Array.from / 展开运算符」的可疑处。
 *
 * 覆盖：
 *   A. 直接链式调用（确定是 bug）→ 必须为 0
 *   B. 变量形式（先赋值再用）→ 必须都经过 Array.from / [...x]
 *   C. 官方运行时验证：jsdom 里 NodeList 调用 filter 确实会抛错
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const SRCS = ['content', 'utils', 'background', 'popup'];
const ARRAY_METHODS = ['filter', 'map', 'reduce', 'some', 'every', 'find', 'findIndex',
  'sort', 'slice', 'concat', 'includes', 'push', 'pop', 'shift', 'reverse'];

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', '.git', 'test'].includes(e.name)) continue;
      walk(p, out);
    } else if (e.name.endsWith('.js')) {
      out.push(p);
    }
  }
  return out;
}

const files = [];
for (const d of SRCS) {
  const p = path.join(ROOT, d);
  if (fs.existsSync(p)) walk(p, files);
}

(async () => {
  // ============================================================
  console.log('\n【A】直接链式：querySelectorAll(...).filter( 等');
  {
    const hits = [];
    const re = new RegExp(
      'querySelectorAll\\s*\\([^)]*\\)\\s*\\.\\s*(' + ARRAY_METHODS.join('|') + ')\\s*\\('
    );
    for (const f of files) {
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      lines.forEach((line, i) => {
        // 跳过注释行
        if (/^\s*(\/\/|\*)/.test(line)) return;
        if (re.test(line)) hits.push(`${path.relative(ROOT, f)}:${i + 1}  ${line.trim().slice(0, 100)}`);
      });
    }
    assert(hits.length === 0,
      '没有「querySelectorAll(...).数组方法(」的直接链式调用',
      hits.join('\n     '));
  }

  // ============================================================
  console.log('\n【B】变量形式：先 querySelectorAll 赋值，再调数组方法');
  {
    const suspects = [];
    for (const f of files) {
      const lines = fs.readFileSync(f, 'utf8').split('\n');

      // 统计每个变量的**声明行**。只有「在整个文件里只声明一次」的变量才做判定，
      // 避免 links / candidates 这种同名多处声明造成的误报。
      const decls = {};
      lines.forEach((line, i) => {
        const m = line.match(/^\s*(?:const|let|var)\s+(\w+)\s*=/);
        if (m) (decls[m[1]] = decls[m[1]] || []).push({ i, line });
      });

      for (const [name, ds] of Object.entries(decls)) {
        if (ds.length !== 1) continue;                          // 多处声明 → 有歧义，跳过
        if (!/querySelectorAll/.test(ds[0].line)) continue;     // 不是来自 querySelectorAll
        if (/Array\.from|\[\.\.\./.test(ds[0].line)) continue;  // 已转成数组，安全

        const useRe = new RegExp('\\b' + name + '\\s*\\.\\s*(' + ARRAY_METHODS.join('|') + ')\\s*\\(');
        lines.forEach((line, i) => {
          if (/^\s*(\/\/|\*)/.test(line)) return;
          if (useRe.test(line)) {
            suspects.push(`${path.relative(ROOT, f)}:${i + 1}  ${line.trim().slice(0, 100)}`);
          }
        });
      }
    }
    assert(suspects.length === 0,
      '不存在「NodeList 变量直接调数组方法」的可疑写法',
      suspects.join('\n     '));
  }

  // ============================================================
  console.log('\n【C】运行时验证：NodeList 确实没有 filter');
  {
    const dom = new JSDOM('<!DOCTYPE html><html><body><ul><li>a</li><li>b</li></ul></body></html>');
    const list = dom.window.document.querySelectorAll('li');

    assert(typeof list.forEach === 'function', 'NodeList 有 forEach');
    assert(typeof list.filter !== 'function', '★ NodeList 没有 filter（这就是报错原因）');
    assert(typeof list.map !== 'function', 'NodeList 没有 map');
    assert(typeof list.slice !== 'function', 'NodeList 没有 slice');

    // 正确写法
    const arr = Array.from(list).filter(x => x.textContent === 'a');
    assert(arr.length === 1, 'Array.from(list).filter(...) 正常工作');
    const arr2 = [...list].map(x => x.textContent);
    assert(arr2.join(',') === 'a,b', '[...list].map(...) 正常工作');
  }

  // ============================================================
  console.log('\n【D】确认修复点：定义处就转成数组');
  {
    for (const file of ['content/content.js', 'content/debug.js']) {
      const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
      const decl = src.match(/const allLis = ([^;]+);/);
      assert(!!decl && /Array\.from/.test(decl[1]),
        file + ' 里 allLis 定义处就用了 Array.from',
        decl ? decl[1].slice(0, 60) : '(找不到声明)');
    }
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32mNodeList 误用防护测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31mNodeList 误用防护测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
