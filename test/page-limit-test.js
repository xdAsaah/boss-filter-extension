/**
 * page-limit-test.js — 「单组最多翻几页」可配置 + 支持不限
 *
 * 背景：用户问「为什么只扫 20 页，不能一直扫吗」。
 * 原来 MAX_PAGE_PER_TASK 硬编码 20，BOSS 无限滚动列表经常在达标前就被截断。
 *
 * 现在：config.collect.maxPagesPerTask
 *   - 默认 50
 *   - 0 = 不限（一直翻到「卡片数不再增长」或「达到目标」）
 *
 * 覆盖：
 *   A. 默认值 50
 *   B. 配置生效：10 页上限 → 最多翻 10 页
 *   C. 0 = 不限 → 翻到卡片数不再增长才停
 *   D. 达到目标数量时提前停（不受页数影响）
 *   E. 配置缺省/非法时退回默认
 *   F. 常量本身已从 20 提到 50
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const AUTO_PILOT = fs.readFileSync(path.join(ROOT, 'content', 'auto-pilot.js'), 'utf8');
const AUTO_SEARCH = fs.readFileSync(path.join(ROOT, 'content', 'auto-search.js'), 'utf8');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

/**
 * 起一个自动搜索上下文，模拟无限滚动列表
 * @param {object} opts
 *   pageCards  每翻一页新增多少张卡片
 *   bottomAt   翻到第几页后"到底"（卡片不再增长）
 *   killChance 是否让卡片全部被淘汰（用于测"命中 0 也要翻页"）
 */
function boot({ pageCards = 5, bottomAt = 100, allMatched = true } = {}) {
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
  const AP = vm.runInContext('BossAutoPilot', ctx);
  AS._navigate = () => {};
  AP.sleep = async () => {};

  // ★ 关键：卡片总数随翻页增长，翻到底后不再增长（模拟 BOSS 无限滚动）
  let pages = 0;
  let cardTotal = pageCards;

  AP.nextPage = async () => {
    pages++;
    if (pages > bottomAt) return false;      // 真的到底了，翻不动
    cardTotal += pageCards;                  // 新卡片加载
    return true;
  };
  AP._cardCount = () => cardTotal;

  const logs = [];
  AS.hooks = {
    getCards: async () => new Array(cardTotal).fill(0).map((_, i) => ({
      jobId: 'j' + i,
      title: '岗位' + i,
      company: '公司',
      location: '杭州',
      salaryText: '',
      jobDetailUrl: 'https://www.zhipin.com/job_detail/j' + i + '.html',
      matched: allMatched,
      needsDeepScan: false,
      applied: false,
    })),
    rescan: async () => {},
    deepScan: async () => {},
    log: (m, t) => logs.push((t || 'info') + ':' + m),
    progress: () => {},
    onFinished: () => {},
  };

  return { AS, AP, logs, getPages: () => pages, getCards: () => cardTotal };
}

(async () => {
  // ============================================================
  console.log('\n【A】默认值 50');
  {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      runScripts: 'outside-only', url: 'https://www.zhipin.com/',
    });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
    dom.window.chrome = {
      storage: {
        sync: { get: (k, cb) => cb({}), set: (o, cb) => { cb && cb(); } },
        local: { get: (k, cb) => cb({}), set: (o, cb) => { cb && cb(); } },
      },
    };
    vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
    const S = vm.runInContext('Storage', ctx);
    const cfg = await S.getConfig();
    assert(cfg.collect && cfg.collect.maxPagesPerTask === 50,
      '默认 maxPagesPerTask = 50', JSON.stringify(cfg.collect));
  }

  // ============================================================
  console.log('\n【B】配置生效：10 页上限 → 最多翻 10 页');
  {
    const { AS, getPages, logs } = boot({ pageCards: 5, bottomAt: 100 });
    await AS.collectAllPages({ collect: { maxPagesPerTask: 10 } }, { keyword: 'x', city: '杭州' }, 0, 9999);
    assert(getPages() === 10, '正好翻 10 页就停（原本 20 页硬限制已生效为配置值）', String(getPages()));
    assert(logs.some(l => /已到页数上限（10 页）/.test(l)),
      '日志说明「已到页数上限」，并提示怎么改',
      logs.filter(l => /页数/.test(l)).join(' | '));
  }

  // ============================================================
  console.log('\n【C】0 = 不限 → 翻到卡片不再增长才停');
  {
    // 每页 +5 张，第 20 页后到底
    const { AS, getPages, getCards } = boot({ pageCards: 5, bottomAt: 20 });
    await AS.collectAllPages({ collect: { maxPagesPerTask: 0 } }, { keyword: 'x', city: '杭州' }, 0, 9999);
    assert(getPages() >= 20, '★ 翻了至少 20 页（远超原来 20 页限制的"卡死点"）', String(getPages()));
    assert(getCards() > 100, '卡片数确实累积增长了', String(getCards()));
    assert(getPages() <= 23, '到底后及时停止，不会无限翻', String(getPages()));
  }

  // ============================================================
  console.log('\n【D】达到目标数量时提前停（不受页数影响）');
  {
    const { AS, getPages } = boot({ pageCards: 200, bottomAt: 100 });
    const out = await AS.collectAllPages({ collect: { maxPagesPerTask: 50 } }, { keyword: 'x', city: '杭州' }, 0, 5);
    assert(out.length >= 5, '收集到至少目标数量', String(out.length));
    assert(getPages() === 0, '第 1 页就达到目标，没有再翻页', String(getPages()));
  }

  // ============================================================
  console.log('\n【E】配置缺省 / 非法 → 退回常量默认');
  {
    for (const [label, cfg] of [
      ['没有 collect 配置', {}],
      ['maxPagesPerTask 非法（"abc"）', { collect: { maxPagesPerTask: 'abc' } }],
      ['maxPagesPerTask 负数（-1）', { collect: { maxPagesPerTask: -1 } }],
    ]) {
      const { AS, getPages } = boot({ pageCards: 5, bottomAt: 200 });
      await AS.collectAllPages(cfg, { keyword: 'x' }, 0, 9999);
      assert(getPages() === AS.MAX_PAGE_PER_TASK,
        `${label} → 用默认 ${AS.MAX_PAGE_PER_TASK}`, String(getPages()));
    }
  }

  // ============================================================
  console.log('\n【F】常量本身已从 20 提到 50');
  {
    const { AS } = boot();
    assert(AS.MAX_PAGE_PER_TASK === 50, 'MAX_PAGE_PER_TASK = 50（原 20）', String(AS.MAX_PAGE_PER_TASK));
  }

  // ============================================================
  console.log('\n【G】枯竭检测：连续多页没新增就提前换搜索词');
  {
    // 全部不匹配 → 每页新增 0，连续 6 页后判定枯竭
    const { AS, getPages, logs } = boot({ pageCards: 5, bottomAt: 100, allMatched: false });
    await AS.collectAllPages({ collect: { maxPagesPerTask: 20 } }, { keyword: 'x' }, 0, 9999);
    assert(getPages() <= 8, '★ 连续无新增后提前结束，不会白翻 20 页', String(getPages()));
    assert(getPages() >= 5, '但也不会一两页就放弃', String(getPages()));
    assert(logs.some(l => /基本搜完了/.test(l)), '日志说明该搜索词已搜完',
      logs.filter(l => /搜完/.test(l)).join(' | '));
  }

  // ============================================================
  console.log('\n【G2】有新岗位时不会被枯竭检测误杀');
  {
    // 每页都有新命中 → 应该一直翻到上限
    const { AS, getPages } = boot({ pageCards: 2, bottomAt: 100, allMatched: true });
    await AS.collectAllPages({ collect: { maxPagesPerTask: 12 } }, { keyword: 'x' }, 0, 99999);
    assert(getPages() === 12, '每页都有新增 → 正常翻到页数上限', String(getPages()));
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m翻页上限测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m翻页上限测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
