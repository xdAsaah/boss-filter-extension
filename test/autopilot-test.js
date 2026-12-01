/**
 * autopilot-test.js — 自动驾驶主循环逻辑测试
 *
 * 真实投递无法自动化测试（会给真人 HR 发消息），所以这里把
 * BossApply / BossStorage / chrome.storage 全部 mock 掉，
 * 只验证「主循环本身」的行为是否正确：
 *   - 匹配岗位逐个投递
 *   - 到达上限就停
 *   - 已处理过的岗位不重复投
 *   - 连续失败自动熔断
 *   - 撞上风控提示立即停
 *   - 续跑保留进度
 *   - 翻页逻辑（点按钮 / 滚到底）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const AUTO_JS = fs.readFileSync(path.join(__dirname, '..', 'content', 'auto-pilot.js'), 'utf8');

let passed = 0, failed = 0;
const failures = [];
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; failures.push(label); console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const BASE_CONFIG = {
  apply: { greeting: '你好', intervalMin: 0, intervalMax: 0, maxPerSession: 50 },
};

/** 造一个卡片对象 */
function card(i, patch = {}) {
  return Object.assign({
    jobId: 'job' + i,
    title: 'Agent 工程师 ' + i,
    company: '公司' + i,
    matched: true,
    needsDeepScan: false,
    applied: false,
  }, patch);
}

/**
 * 启动一个隔离的自动驾驶环境
 */
function boot({ pages, limit = 50, applyResult, blockText = '', resumeState = null, config = BASE_CONFIG }) {
  // 用一个空页面承载 document / window
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="wrap"></div></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.console.warn = () => {};
  dom.window.console.error = () => {};

  // ---- mock chrome.storage.local ----
  const store = {};
  if (resumeState) store._bossAutoRun = resumeState;
  ctx.chrome = {
    storage: {
      local: {
        get: (keys, cb) => { const r = {}; (Array.isArray(keys) ? keys : [keys]).forEach(k => { r[k] = store[k] !== undefined ? store[k] : null; }); cb(r); },
        set: (obj, cb) => { Object.assign(store, obj); cb && cb(); },
        remove: (keys, cb) => { (Array.isArray(keys) ? keys : [keys]).forEach(k => delete store[k]); cb && cb(); },
      },
    },
  };

  // ---- mock 依赖对象 ----
  const applyCalls = [];
  let pageIdx = 0;
  const applyResults = applyResult || (() => ({ success: true, reason: '' }));

  ctx.BossApply = {
    isRunning: false,
    init: async () => {},
    stop: async () => {},
    applyOne: async (c) => {
      applyCalls.push(c.jobId);
      return applyResults(c, applyCalls.length);
    },
  };
  // 内存版的「已投递历史 + 每日计数」，模拟 chrome.storage.local 那层。
  //   ★ 投递改成「先占坑再投」后，applyOne 抛错也必须留下占坑记录，
  //     所以这里要真实维护一个集合，而不是无脑返回 false。
  const appliedSet = new Set();
  let dailyCount = 0;
  ctx.BossStorage = {
    isApplied: async (id) => appliedSet.has(id),
    addAppliedJob: async (id) => { if (appliedSet.has(id)) return { added: false }; appliedSet.add(id); dailyCount++; return { added: true }; },
    unmarkAppliedJob: async (id) => { if (!appliedSet.has(id)) return { removed: false }; appliedSet.delete(id); dailyCount = Math.max(0, dailyCount - 1); return { removed: true }; },
    getDailyCount: async () => dailyCount,
    bumpDailyCount: async () => ++dailyCount,
    getAppliedJobs: async () => [...appliedSet],
  };
  ctx.__appliedSet = appliedSet;
  ctx.__getDaily = () => dailyCount;
  ctx.__resetDaily = (n) => { dailyCount = n; };
  ctx.BossJdScanner = { stop: async () => {} };

  vm.runInContext(AUTO_JS, ctx, { filename: 'auto-pilot.js' });
  const AP = vm.runInContext('BossAutoPilot', ctx);
  AP.MAX_HARD_TIMEOUT = 60000;

  // 注入 hooks：getCards 按页返回
  const logs = [];
  AP.hooks = {
    getCards: async () => pages(Math.min(pageIdx, pages.length - 1)) || [],
    rescan: async () => {},
    deepScan: async () => {},
    log: (m, t) => logs.push((t || 'info') + ':' + m),
    progress: () => {},
    onFinish: () => {},
  };

  // 保留真实的 nextPage，供 T7/T8 单独测试
  AP.__realNextPage = AP.nextPage.bind(AP);

  // 翻页：默认单页；需要多页的测试自己覆盖
  AP.nextPage = async () => {
    pageIdx++;
    if (pageIdx < pages.length) { await AP.hooks.rescan(); return true; }
    pageIdx = pages.length - 1;
    return false;
  };

  if (blockText && dom.window.document.body) {
    dom.window.document.body.textContent = blockText;
  }

  return { AP, ctx, dom, applyCalls, logs, store, config };
}

/** 等待主循环结束（必须等到 isRunning=false 且 state.active=false） */
async function waitDone(AP, timeout = 30000) {
  const t0 = Date.now();
  // 先等它真的跑起来
  while (!AP.isRunning && Date.now() - t0 < 3000) await sleep(20);
  while (AP.isRunning && Date.now() - t0 < timeout) await sleep(50);
  return AP.state;
}

(async () => {
  console.log('自动驾驶主循环测试\n');

  // ---------- T1 单页全部投递 ----------
  console.log('【T1】单页 3 个匹配岗位 → 全部投递后结束');
  {
    const cards = [card(1), card(2), card(3)];
    const { AP, applyCalls, config } = boot({ pages: () => cards });
    await AP.start(config);
    const st = await waitDone(AP);
    assert(applyCalls.length === 3, '投递了 3 个岗位', '实际 ' + applyCalls.length);
    assert(st.applied === 3, '成功计数 = 3', '实际 ' + st.applied);
    assert(st.active === false, '运行已结束');
    assert(st.finishReason === '没有更多结果了', '结束原因正确', st.finishReason);
    assert(applyCalls.join(',') === 'job1,job2,job3', '投递顺序与页面顺序一致', applyCalls.join(','));
  }

  // ---------- T2 到达上限 ----------
  console.log('\n【T2】上限 = 2，页面有 5 个 → 只投 2 个');
  {
    const cards = [1, 2, 3, 4, 5].map(i => card(i));
    const cfg = { apply: { greeting: '你好', intervalMin: 0, intervalMax: 0, maxPerSession: 2 } };
    const { AP, applyCalls } = boot({ pages: () => cards, config: cfg });
    await AP.start(cfg);
    const st = await waitDone(AP);
    assert(applyCalls.length === 2, '只投了 2 个', '实际 ' + applyCalls.length);
    assert(st.applied === 2, '成功计数 = 2', '实际 ' + st.applied);
    assert(st.finishReason === '达到投递上限', '结束原因 = 达到投递上限', st.finishReason);
  }

  // ---------- T2b 不限数量（maxPerSession = 0）----------
  console.log('\n【T2b】上限 = 0（不限），页面 5 个 → 全部投完');
  {
    const cards = [1, 2, 3, 4, 5].map(i => card(i));
    const cfg = { apply: { greeting: '你好', intervalMin: 0, intervalMax: 0, maxPerSession: 0 } };
    const { AP, applyCalls } = boot({ pages: () => cards, config: cfg });
    await AP.start(cfg);
    const st = await waitDone(AP);
    assert(applyCalls.length === 5, '5 个全投了（数量上限不再打断）', '实际 ' + applyCalls.length);
    assert(st.applied === 5, '成功计数 = 5', '实际 ' + st.applied);
    assert(st.limit === 0, '运行时 limit = 0 表示不限', '实际 ' + st.limit);
    assert(st.finishReason === '没有更多结果了', '结束原因是「没有更多结果」而非「达到投递上限」', st.finishReason);
  }

  // ---------- T2c maxPerSession 缺省 → 同样视为不限 ----------
  console.log('\n【T2c】配置里没有 maxPerSession → 也视为不限');
  {
    const cards = [1, 2, 3, 4].map(i => card(i));
    const cfg = { apply: { greeting: '你好', intervalMin: 0, intervalMax: 0 } };
    const { AP, applyCalls } = boot({ pages: () => cards, config: cfg });
    await AP.start(cfg);
    const st = await waitDone(AP);
    assert(applyCalls.length === 4, '4 个全投了', '实际 ' + applyCalls.length);
    assert(st.limit === 0, '缺省时 limit = 0（不再默认 50）', '实际 ' + st.limit);
  }

  // ---------- T3 不重复投已处理的 ----------
  console.log('\n【T3】状态里有已处理的 jobId → 跳过不重复投');
  {
    const cards = [card(1), card(2), card(3)];
    const resume = { active: true, autoResume: true, startedAt: Date.now(), limit: 50, applied: 1, skipped: 0, failed: 0, pages: 0, processed: ['job1'] };
    const { AP, applyCalls, config } = boot({ pages: () => cards, resumeState: resume });
    await AP.start(config, true);   // 续跑
    const st = await waitDone(AP);
    assert(!applyCalls.includes('job1'), 'job1 没有被重复投递', applyCalls.join(','));
    assert(applyCalls.length === 2, '投了剩下的 2 个', '实际 ' + applyCalls.length);
    assert(st.applied === 3, '续跑后累计成功 = 1 + 2 = 3', '实际 ' + st.applied);
  }

  // ---------- T4 连续失败熔断 ----------
  console.log('\n【T4】连续失败 5 次 → 自动熔断');
  {
    const cards = [1, 2, 3, 4, 5, 6, 7, 8].map(i => card(i));
    const { AP, applyCalls, config } = boot({
      pages: () => cards,
      applyResult: () => ({ success: false, reason: '找不到沟通按钮' }),
    });
    await AP.start(config);
    const st = await waitDone(AP);
    assert(applyCalls.length === 5, '失败 5 次后就停了', '实际 ' + applyCalls.length);
    assert(st.failed === 5, '失败计数 = 5', '实际 ' + st.failed);
    assert(st.finishReason === '连续失败过多', '结束原因 = 连续失败过多', st.finishReason);
  }

  // ---------- T5 风控熔断 ----------
  console.log('\n【T5】页面出现「今日沟通人数已达上限」→ 立即停');
  {
    const cards = [card(1), card(2)];
    const { AP, applyCalls, config } = boot({
      pages: () => cards,
      blockText: '今日沟通人数已达上限，明天再试',
    });
    await AP.start(config);
    const st = await waitDone(AP);
    assert(applyCalls.length === 0, '一个都没投', '实际 ' + applyCalls.length);
    assert(/安全验证/.test(st.finishReason || ''), '结束原因是触发风控', st.finishReason);
  }

  // ---------- T6 多页 ----------
  console.log('\n【T6】两页岗位 → 自动翻页继续投');
  {
    const page1 = [card(1), card(2)];
    const page2 = [card(3), card(4)];
    const { AP, applyCalls, config } = boot({ pages: (i) => (i === 0 ? page1 : page2) });
    // 手动接管翻页，模拟两页
    let idx = 0;
    AP.hooks.getCards = async () => (idx === 0 ? page1 : page2);
    AP.nextPage = async () => { idx++; return idx < 2; };
    await AP.start(config);
    const st = await waitDone(AP);
    assert(applyCalls.length === 4, '两页共投 4 个', '实际 ' + applyCalls.length);
    assert(st.pages === 2, '翻页计数 = 2', '实际 ' + st.pages);
  }

  // ---------- T7 nextPage 真实实现：点「下一页」按钮 ----------
  console.log('\n【T7】nextPage：点击「下一页」按钮后卡片增加');
  {
    const { AP, dom } = boot({ pages: () => [card(1)] });
    const doc = dom.window.document;
    doc.body.innerHTML = `
      <ul><li class="job-card-box">a</li></ul>
      <div class="options-pages"><a ka="page-prev">上一页</a><a ka="page-next" id="next">下一页</a></div>
    `;
    doc.getElementById('next').addEventListener('click', () => {
      const li = doc.createElement('li');
      li.className = 'job-card-box';
      li.textContent = 'b';
      doc.querySelector('ul').appendChild(li);
    });
    const before = doc.querySelectorAll('li.job-card-box').length;
    const res = await AP.__realNextPage();
    const after = doc.querySelectorAll('li.job-card-box').length;
    assert(after > before, `卡片数从 ${before} 增加到 ${after}`);
    assert(res === true, '返回 true（有新内容）');
  }

  // ---------- T8 nextPage：没有新内容 ----------
  console.log('\n【T8】nextPage：点了按钮但没加载出新卡片 → 返回 false');
  {
    const { AP, dom } = boot({ pages: () => [card(1)] });
    dom.window.document.body.innerHTML = `
      <ul><li class="job-card-box">a</li></ul>
      <div class="options-pages"><a ka="page-next" id="next">下一页</a></div>
    `;
    AP._cardCount = () => 1;   // 卡片数恒定
    AP.PAGE_WAIT_MS = 200;     // 别真等 12 秒
    const _sleep = AP.sleep.bind(AP);
    AP.sleep = async (ms) => _sleep(Math.min(ms, 10));
    const res = await AP.__realNextPage();
    assert(res === false, '返回 false（没有更多结果）');
  }

  console.log('\n' + '='.repeat(60));
  console.log(` 自动驾驶测试: \x1b[32m${passed} 通过\x1b[0m, ${failed} 失败`);
  if (failures.length) failures.forEach(f => console.log('   - ' + f));
  console.log('='.repeat(60));
  process.exit(failed > 0 ? 1 : 0);
})();
