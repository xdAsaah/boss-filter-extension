/**
 * BOSS筛选投递插件 — 集成测试（加载真实 content.js 全套脚本）
 *
 * 与 run-test.js 的区别：
 *   run-test.js         只测 filter.js 的筛选算法
 *   integration-test.js 按 manifest 顺序加载【全部真实脚本】，只 mock chrome API，
 *                       完整跑一遍插件的真实启动链路：
 *                         init() → injectPanel() → injectDebugBar() → scanAndFilter()
 *                         → applyVisualFilter() → 自动深度扫描调度 → 全选匹配交互
 *
 * 运行:
 *   NODE_PATH=<workspace>/node_modules node test/integration-test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const MOCK_HTML = fs.readFileSync(path.join(__dirname, 'mock-boss-page.html'), 'utf8');

// manifest 里的加载顺序
const SCRIPTS = [
  'utils/storage.js',
  'content/filter.js',
  'content/apply.js',
  'content/jd-scanner.js',
  'content/detail-apply.js',
  'content/auto-pilot.js',
  'content/auto-search.js',
  'content/content.js',
];

const TEST_CONFIG = {
  enabled: true,
  keywords: { mode: 'or', include: ['agent'], exclude: [] },
  companyBlacklist: ['外包', '人力资源'],
  hrActivity: { enabled: true, minLevel: 'today' },
  location: { enabled: true, cities: ['杭州'], districts: [] },
  salary: { enabled: false, min: 0, max: 100 },
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0;
const failures = [];
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; failures.push(label + (detail ? '  → ' + detail : '')); console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

async function main() {
  console.log('\n' + '='.repeat(64));
  console.log(' BOSS筛选投递插件 — 集成测试 (真实 content.js 全套脚本)');
  console.log('='.repeat(64));

  const dom = new JSDOM(MOCK_HTML, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/job?query=agent&city=101210100',
  });
  const { window } = dom;
  const document = window.document;

  // ---- mock chrome API（只用插件真正调用的那几个）----
  const store = JSON.parse(JSON.stringify(TEST_CONFIG));
  const localStore = {};
  window.chrome = {
    storage: {
      sync: {
        get(keys, cb) { cb(JSON.parse(JSON.stringify(store))); },
        set(items, cb) { Object.assign(store, items); if (cb) cb(); },
      },
      local: {
        set(items, cb) { Object.assign(localStore, items); if (cb) cb(); },
        get(keys, cb) {
          let out = {};
          if (keys == null) out = JSON.parse(JSON.stringify(localStore));
          else if (typeof keys === 'string') out = { [keys]: localStore[keys] };
          else if (Array.isArray(keys)) for (const k of keys) if (k in localStore) out[k] = localStore[k];
          cb(out);
        },
        remove(keys, cb) { (Array.isArray(keys) ? keys : [keys]).forEach(k => delete localStore[k]); if (cb) cb(); },
      },
    },
    // ★ id 必须给：content.js 用 chrome.runtime.id 判断扩展上下文是否还活着
    //   （扩展重载后旧脚本会失效，此时不能继续跑）
    runtime: { id: 'test-extension', onMessage: { addListener() {} }, sendMessage() {} },
  };
  // 静音页面 console
  //
  // ★ console.error 要**收集起来**而不是丢掉：
  //   content.js 启动失败时会走 console.error('[BossFilter] 启动失败:', e)，
  //   以前这里直接静音 → init 后半段崩了测试也发现不了
  //   （真实事故：bossLog 里误用未定义变量 version，面板已注入但流程全断）。
  window.console.log = () => {};
  window.console.warn = () => {};
  const startupErrors = [];
  window.console.error = (...args) => {
    startupErrors.push(args.map(a => (a && a.stack) || String(a)).join(' '));
  };

  // ---- 按 manifest 顺序加载真实脚本 ----
  const ctx = dom.getInternalVMContext();
  for (const rel of SCRIPTS) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    vm.runInContext(src, ctx, { filename: rel });
  }
  // 这些模块用 const 声明，不会挂到 window 上；通过词法绑定取出来
  const mods = vm.runInContext(
    '({ BossJdScanner, BossApply, BossFilter, BossStorage: window.BossStorage })', ctx);

  // 探针：拦截深度扫描，避免真的去点详情（深扫本身已在 run-test T2 覆盖）
  const deepScanCalls = [];
  mods.BossJdScanner.deepScan = async function (cards, progressCb, completeCb) {
    deepScanCalls.push(cards.map(c => c.jobId));
    if (completeCb) completeCb(cards.length, cards.length, []);
    return [];
  };

  // ---- 等 init() + 首次 scanAndFilter（content.js 在 init 后 1s 扫描）----
  await sleep(1600);

  console.log('\n【I1】插件启动与面板注入');
  assert(!!document.getElementById('boss-filter-panel'), '浮动面板 #boss-filter-panel 已注入');
  assert(!!document.getElementById('boss-debug-bar'), '调试条 #boss-debug-bar 已注入');
  assert(!!document.getElementById('bfp-toggle'), '浮动按钮已注入');
  assert(!!document.getElementById('bfp-select-all'), '「全选匹配」按钮已注入');

  const status = (id) => { const el = document.getElementById(id); return el ? el.textContent.trim() : null; };

  console.log('\n【I2】扫描结果写入 UI');
  console.log('  调试条: ' + status('bfp-debug-state'));
  assert(/卡片:7/.test(status('bfp-debug-state') || ''), '调试条显示 7 张卡片', status('bfp-debug-state'));
  assert(status('bfp-matched') === '2', '面板「匹配岗位」= 2', String(status('bfp-matched')));
  assert(status('bfp-pending') === '2', '面板「待扫描」= 2', String(status('bfp-pending')));
  assert(status('bfp-selected') === '0', '面板「已选中」= 0', String(status('bfp-selected')));
  assert(status('bfp-badge') === '2', '浮动按钮角标 = 2', String(status('bfp-badge')));

  console.log('\n【I2b】淘汰明细落盘 _bossScanDump');
  const dump = localStore._bossScanDump;
  assert(!!dump, '已写入 _bossScanDump');
  assert(dump && dump.count === 7, '落盘 7 条（按 jobId 去重）', dump && String(dump.count));
  assert(dump && Array.isArray(dump.cards) && dump.cards.length === 7, 'cards 数组 7 条', dump && String(dump.cards.length));
  assert(dump && dump.lastQuery === 'agent', 'lastQuery = agent', dump && String(dump.lastQuery));
  assert(dump && dump.config && !!dump.config.salary, '带配置快照（含 salary）');
  assert(dump && dump.cards.every(c =>
    c.jobId && typeof c.title === 'string' && typeof c.company === 'string' &&
    typeof c.reason === 'string' && typeof c.matched === 'boolean' && typeof c.scannedAt === 'number'
  ), '每条含 jobId/title/company/reason/matched/scannedAt');
  assert(dump && dump.cards.filter(c => c.matched).length === 2, '落盘里命中 2 条', dump && String(dump.cards.filter(c => c.matched).length));

  console.log('\n【I3】卡片视觉状态（真实 applyVisualFilter）');
  const visual = {
    matched: document.querySelectorAll('.bfp-matched').length,
    pending: document.querySelectorAll('.bfp-pending').length,
    hidden: document.querySelectorAll('.bfp-hidden').length,
    checkboxes: document.querySelectorAll('.bfp-checkbox').length,
    hrBadges: document.querySelectorAll('.bfp-hr-badge').length,
  };
  console.log('  ' + JSON.stringify(visual));
  assert(visual.matched === 2, '2 张卡片标记为匹配(绿)', String(visual.matched));
  assert(visual.pending === 2, '2 张卡片标记为待扫描(琥珀)', String(visual.pending));
  assert(visual.hidden === 3, '3 张卡片标记为淘汰', String(visual.hidden));
  assert(visual.checkboxes === 2, '仅匹配项注入了勾选框', String(visual.checkboxes));
  assert(visual.hrBadges === 2, 'HR 活跃度标签注入了 2 个', String(visual.hrBadges));

  // 淘汰卡片确实被降低透明度
  const deadOpacity = document.querySelector('.bfp-hidden').style.opacity;
  assert(deadOpacity === '0.25', '淘汰卡片透明度 0.25', deadOpacity);

  console.log('\n【I4】「全选匹配」交互');
  document.getElementById('bfp-select-all').click();
  await sleep(200);
  const applyBtn = document.getElementById('bfp-start-apply');
  const afterSelect = {
    selected: status('bfp-selected'),
    applyBtnText: applyBtn.textContent.trim(),
    checked: document.querySelectorAll('.bfp-checkbox.checked').length,
    applyDisabled: applyBtn.disabled,
  };
  console.log('  ' + JSON.stringify(afterSelect));
  assert(afterSelect.selected === '2', '全选后「已选中」= 2', afterSelect.selected);
  assert(afterSelect.checked === 2, '2 个勾选框变为选中态', String(afterSelect.checked));
  assert(afterSelect.applyDisabled === false, '「投递已勾选」按钮已激活');
  assert(/\(2\)/.test(afterSelect.applyBtnText), '按钮上显示数量 (2)', afterSelect.applyBtnText);

  console.log('\n【I5】「取消全选」交互');
  document.getElementById('bfp-deselect-all').click();
  await sleep(200);
  assert(status('bfp-selected') === '0', '取消全选后「已选中」= 0', status('bfp-selected'));
  assert(document.getElementById('bfp-start-apply').disabled === true, '「一键投递」按钮回到禁用');

  console.log('\n【I6】自动深度扫描调度（content.js 3秒后自动触发）');
  await sleep(2200);
  console.log('  自动触发的深扫任务: ' + JSON.stringify(deepScanCalls));
  assert(deepScanCalls.length === 1, '自动触发了 1 次深度扫描', String(deepScanCalls.length));
  assert(deepScanCalls[0] && deepScanCalls[0].sort().join(',') === 'job1002,job1006',
    '只扫描待扫描的 job1002 / job1006', deepScanCalls[0] ? deepScanCalls[0].join(',') : 'none');

  // ============================================================
  console.log('\n【I7】启动过程没有抛错（init 完整跑完）');
  {
    // 这条能抓住「面板注入成功但 init 后半段崩了」的情况，
    // 例如引用了未定义变量：ReferenceError: version is not defined
    const startupFailed = startupErrors.filter(e => /启动失败/.test(e));
    assert(startupFailed.length === 0,
      '★ content.js 启动无异常（init 完整执行）',
      startupFailed.join(' | ').slice(0, 300));

    const otherErrs = startupErrors.filter(e => !/启动失败/.test(e));
    assert(otherErrs.length === 0,
      '启动过程中没有其它 console.error',
      otherErrs.join(' | ').slice(0, 300));
  }

  dom.window.close();

  console.log('\n' + '='.repeat(64));
  console.log(` 集成测试结果: \x1b[32m${passed} 通过\x1b[0m, ${failed > 0 ? '\x1b[31m' : ''}${failed} 失败\x1b[0m`);
  if (failures.length) { console.log('\n 失败项:'); failures.forEach(f => console.log('   - ' + f)); }
  console.log('='.repeat(64) + '\n');
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error('执行异常:', e); process.exit(1); });
