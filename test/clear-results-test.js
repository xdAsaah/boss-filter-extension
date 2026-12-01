/**
 * clear-results-test.js — 「清除所有筛选结果」测试
 *
 * 需求：筛选结果面板里加一个清除按钮，否则结果累积后没法重新筛选。
 *
 * 覆盖：
 *   A. BossAutoSearch.clearResults() 真的把 storage 清空
 *   B. 结果合并 / 重新搜索的行为（清空后不会残留旧结果）
 *   C. 面板按钮的完整链路（模板 / 绑定 / 样式）静态一致性
 *   D. 清除时若自动搜索仍在跑 → 先停止再清空（避免清完又被写回）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const AUTO_PILOT = fs.readFileSync(path.join(ROOT, 'content', 'auto-pilot.js'), 'utf8');
const AUTO_SEARCH = fs.readFileSync(path.join(ROOT, 'content', 'auto-search.js'), 'utf8');
const CONTENT_JS = fs.readFileSync(path.join(ROOT, 'content', 'content.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'content', 'inject.css'), 'utf8');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

function bootAutoSearch() {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};

  const store = {};
  ctx.chrome = {
    storage: {
      local: {
        get: (keys, cb) => { const r = {}; (Array.isArray(keys) ? keys : [keys]).forEach(k => { r[k] = store[k] !== undefined ? store[k] : null; }); cb(r); },
        set: (obj, cb) => { Object.assign(store, obj); cb && cb(); },
        remove: (keys, cb) => { (Array.isArray(keys) ? keys : [keys]).forEach(k => delete store[k]); cb && cb(); },
      },
    },
  };
  ctx.BossApply = { init: async () => {}, stop: async () => {}, applyOne: async () => ({ success: true }) };
  ctx.BossStorage = { isApplied: async () => false, addAppliedJob: async () => {} };
  ctx.BossJdScanner = { stop: async () => {} };

  vm.runInContext(AUTO_PILOT, ctx, { filename: 'auto-pilot.js' });
  vm.runInContext(AUTO_SEARCH, ctx, { filename: 'auto-search.js' });

  const AS = vm.runInContext('BossAutoSearch', ctx);
  AS._navigate = () => {};
  return { AS, store };
}

const RESULT = (id) => ({ jobId: id, title: '岗位' + id, company: '公司', location: '杭州', salaryText: '', jobDetailUrl: '', keyword: 'agent', city: '杭州' });

(async () => {
  // ============================================================
  console.log('\n【A】clearResults 真的清空 storage');
  {
    const { AS, store } = bootAutoSearch();

    await AS._set({ [AS.RESULT_KEY]: [RESULT('a'), RESULT('b'), RESULT('c')] });
    assert((await AS.loadResults()).length === 3, '先写入 3 条结果');

    await AS.clearResults();
    assert((await AS.loadResults()).length === 0, 'clearResults 后结果为空');
    assert(Array.isArray(store[AS.RESULT_KEY]), 'storage 里是空数组而不是 undefined',
      JSON.stringify(store[AS.RESULT_KEY]));

    // 清空后还能正常合并新结果
    const [merged] = AS.mergeResults([], [RESULT('d')]);
    assert(merged.length === 1, '清空后可以写入新结果', String(merged.length));
  }

  // ============================================================
  console.log('\n【B】清空 → 重新搜索不会残留旧结果');
  {
    const { AS } = bootAutoSearch();

    // 模拟上一轮遗留
    await AS._set({ [AS.RESULT_KEY]: [RESULT('old1'), RESULT('old2')] });
    await AS.clearResults();

    // 新一轮 start() 内部也会 clearResults（双保险）
    const before = await AS.loadResults();
    assert(before.length === 0, '清空后 loadResults 为 0');

    // 合并新结果时不含旧的
    const [merged, added] = AS.mergeResults(before, [RESULT('new1')]);
    assert(merged.length === 1 && added.length === 1, '新结果只有 1 条，旧的不残留',
      JSON.stringify(merged.map(r => r.jobId)));
  }

  // ============================================================
  console.log('\n【C】面板按钮的完整链路（静态一致性）');
  {
    // 按钮存在
    assert(/id="bfp-res-clear"/.test(CONTENT_JS), '结果面板里有「清除全部」按钮');
    assert(/🗑 清除全部/.test(CONTENT_JS), '按钮文案是「清除全部」');

    // 位置：在 toolbar 里，和全选/取消全选一起
    const toolbar = CONTENT_JS.slice(CONTENT_JS.indexOf('bfp-res-toolbar'), CONTENT_JS.indexOf('bfp-res-list'));
    assert(/bfp-res-clear/.test(toolbar), '按钮在 toolbar 区域内');

    // 事件绑定
    assert(/getElementById\('bfp-res-clear'\)\s*\.addEventListener\('click'\s*,\s*clearAllResults\)/.test(CONTENT_JS),
      '按钮绑定了 clearAllResults');

    // 函数存在且调用了 clearResults
    assert(/async function clearAllResults\s*\(/.test(CONTENT_JS), '存在 clearAllResults 函数');
    const fnBody = CONTENT_JS.slice(CONTENT_JS.indexOf('async function clearAllResults'));
    const body = fnBody.slice(0, 1600);
    assert(/BossAutoSearch\.clearResults\(\)/.test(body), '内部调用了 BossAutoSearch.clearResults()');
    assert(/updateResultsBadge\(\)/.test(body), '清空后刷新了结果徽章');
    assert(/resultsPanelEl\.style\.display = 'none'/.test(body), '清空后关闭结果面板');
    assert(/resultsSelected\.clear\(\)/.test(body), '清空后重置勾选集合');

    // 危险样式
    assert(/\.bfp-res-clear\s*\{/.test(CSS), '有独立的清除按钮样式');
    assert(/C0392B|E74C3C/.test(CSS.slice(CSS.indexOf('.bfp-res-clear'))), '清除按钮用红色区分');
  }

  // ============================================================
  console.log('\n【D】清除时若搜索仍在跑 → 先停止再清空');
  {
    const fnBody = CONTENT_JS.slice(CONTENT_JS.indexOf('async function clearAllResults'));
    const body = fnBody.slice(0, 1600);

    // 必须先 requestStop，再 clearResults（顺序错了会被正在跑的那轮写回来）
    const stopIdx = body.indexOf('requestStop');
    const clearIdx = body.indexOf('clearResults');
    assert(stopIdx >= 0, '清除流程里会调用 requestStop');
    assert(clearIdx >= 0, '清除流程里会调用 clearResults');
    assert(stopIdx < clearIdx, '先 stop 再 clear（顺序正确）', `stop@${stopIdx} clear@${clearIdx}`);

    // 有 active 判断
    assert(/hasActiveTask|isRunning/.test(body), '会检查是否还有进行中的任务');

    // 投递中不允许清除
    assert(/resultsApplying/.test(body), '投递进行中会拒绝清除');

    // 二次确认
    assert(/confirm\(/.test(body), '有二次确认，避免误点');
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m清除结果测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m清除结果测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
