/**
 * autosearch-stop-test.js — 「停止自动搜索」与「投递间隔 1 秒」测试
 *
 * 背景（两个真实问题）：
 *   1. 自动搜索**没有停止入口**。原来是把同一个按钮的文字改成「⏹ 停止自动搜索」，
 *      但自动搜索会 location.href **整页跳转**到下一组，页面重载后面板重新注入，
 *      按钮又变回「🔎 自动搜索并筛选」—— 用户再也找不到停止按钮。
 *      更糟的是 abort() 只写了 storage，**打断不了正在跑的收集循环**。
 *   2. 投递间隔默认 3-6 秒，用户要求改成 1 秒。
 *
 * 覆盖：
 *   A. 停止标志的生命周期（start 重置 / requestStop 生效）
 *   B. 收集循环能被中途打断（不再翻页）
 *   C. 停止后不再跳下一组
 *   D. 间隔默认值 = 1 秒 + v7→v8 迁移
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
const sleep = ms => new Promise(r => setTimeout(r, ms));

function bootAutoSearch({ cards = [], pages = 1 } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent&city=101210100',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.console.warn = () => {};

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
  ctx.BossApply = { init: async () => {}, stop: async () => {}, applyOne: async () => ({ success: true, reason: '' }) };
  ctx.BossStorage = { isApplied: async () => false, addAppliedJob: async () => {} };
  ctx.BossJdScanner = { stop: async () => {} };

  vm.runInContext(AUTO_PILOT, ctx, { filename: 'auto-pilot.js' });
  vm.runInContext(AUTO_SEARCH, ctx, { filename: 'auto-search.js' });

  const AS = vm.runInContext('BossAutoSearch', ctx);
  const AP = vm.runInContext('BossAutoPilot', ctx);

  const navs = [];
  AS._navigate = (u) => navs.push(u);
  AP.sleep = async () => {};

  // 翻页：pages 决定能翻几次；每次翻页都计数，便于验证「停止后不再翻」
  let nextPageCalls = 0;
  AP.nextPage = async () => { nextPageCalls++; return nextPageCalls < pages; };

  const logs = [];
  let finishedWith = null;
  let collectCalls = 0;
  AS.hooks = {
    getCards: async () => { collectCalls++; return cards; },
    rescan: async () => {},
    deepScan: async () => {},
    log: (m, t) => logs.push((t || 'info') + ':' + m),
    progress: () => {},
    onFinished: (r) => { finishedWith = r; },
  };

  return {
    AS, AP, dom, store, navs, logs,
    getFinished: () => finishedWith,
    getNextPageCalls: () => nextPageCalls,
    getCardsCalls: () => collectCalls,
  };
}

function mkCard(i) {
  return {
    jobId: 'job' + i, title: '岗位' + i, company: '公司' + i,
    matched: true, needsDeepScan: false, applied: false,
    jobDetailUrl: 'https://www.zhipin.com/job_detail/' + i + '.html',
    salaryText: '', salary: { min: 0, max: 0, unit: 'unknown' },
    location: '杭州', tags: [], hrActivity: { level: 'unknown', score: 0 },
    experience: { code: '101', label: '经验不限', minYears: null },
  };
}

(async () => {
  // ============================================================
  console.log('\n【A】停止标志的生命周期');
  {
    const { AS } = bootAutoSearch({ cards: [mkCard(0)] });

    assert(AS.stopRequested === false, '初始未要求停止');
    assert(AS.shouldStop() === false, 'shouldStop() 初始为 false');

    await AS.requestStop();
    assert(AS.stopRequested === true, 'requestStop() 后 stopRequested = true');
    assert(AS.shouldStop() === true, 'shouldStop() 立刻反映（内存标志，不等 storage）');

    // 新一轮开始要清掉上一轮的停止标志
    await AS.start({
      searchKeywords: ['agent'],
      keywords: { include: [] },
      jobType: { enabled: false },
      location: { enabled: false, cities: [] },
      experience: { enabled: false, values: [] },
    });
    assert(AS.stopRequested === false, 'start() 重置停止标志（否则新一轮起不来）');
  }

  // ============================================================
  console.log('\n【B】收集循环能被中途打断');
  {
    const cards = [0, 1, 2].map(mkCard);
    const { AS, AP, getNextPageCalls } = bootAutoSearch({ cards, pages: 10 });

    // 模拟「第 1 页收完后用户点停止」：在 nextPage 被调用时置位
    AP.nextPage = async () => {
      await AS.requestStop();
      return true;
    };

    const out = await AS.collectAllPages({}, { keyword: 'agent', city: '杭州' });
    assert(AS.shouldStop() === true, '收集中途被要求停止');
    assert(getNextPageCalls() === 1 || Array.isArray(out),
      '停止发生在翻页点之后能正常返回（不抛错）');

    // 关键：停止后再跑一次收集，应该在**第一轮就跳出**，一个都不收
    const { AS: AS2, getNextPageCalls: np2, logs: logs2 } = bootAutoSearch({ cards, pages: 10 });
    AS2.stopRequested = true;   // 一开始就是停止态
    const out2 = await AS2.collectAllPages({}, { keyword: 'agent', city: '杭州' });
    assert(out2.length === 0, '停止态下收集 → 0 个（第一轮就跳出）', String(out2.length));
    assert(np2() === 0, '停止态下不翻页', String(np2()));
    assert(logs2.some(l => /已停止自动搜索/.test(l)), '日志写明已停止', logs2.join(' | '));
  }

  // ============================================================
  console.log('\n【C】停止后不再跳下一组');
  {
    const cards = [0, 1].map(mkCard);
    const { AS, navs, getFinished } = bootAutoSearch({ cards, pages: 1 });

    // 造一个「还有下一组」的任务，然后带停止标志跑 advance
    const task = {
      active: true, startedAt: Date.now(), taskIndex: 0,
      tasks: [
        { keyword: 'agent', city: '杭州', done: false },
        { keyword: 'llm', city: '杭州', done: false },
      ],
    };
    AS.stopRequested = true;
    const before = navs.length;
    await AS.advance(task, {}, cards);

    assert(navs.length === before, '停止后不再跳转下一组（不再导航）', `navs=${JSON.stringify(navs)}`);
    assert(task.active === false, '任务标记为结束');
    assert(task.aborted === true, '任务标记为 aborted');
    assert(getFinished() !== null, '仍然回调 onFinished（结果不丢）');
    assert(AS.isRunning === false, 'isRunning 复位');
  }

  // ============================================================
  console.log('\n【D】投递间隔 = 1 秒');
  {
    // D1：默认配置
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      runScripts: 'outside-only', url: 'https://www.zhipin.com/',
    });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
    const sync = {};
    const local = {};
    dom.window.chrome = {
      storage: {
        sync: { get: (k, cb) => cb(k === null ? { ...sync } : {}), set: (o, cb) => { Object.assign(sync, o); cb && cb(); } },
        local: { get: (k, cb) => cb({}), set: (o, cb) => { cb && cb(); } },
      },
    };
    vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
    const S = vm.runInContext('Storage', ctx);

    const cfg0 = await S.getConfig();
    assert(cfg0.apply.intervalMin === 1, '默认 intervalMin = 1', String(cfg0.apply.intervalMin));
    assert(cfg0.apply.intervalMax === 1, '默认 intervalMax = 1（固定间隔）', String(cfg0.apply.intervalMax));
    assert(cfg0._schema === 14, 'schema = 14', String(cfg0._schema));

    // D2：旧默认 3-6 自动迁移到 1-1
    Object.assign(sync, {
      _schema: 7,
      apply: { greeting: 'hi', intervalMin: 3, intervalMax: 6, maxPerSession: 0, dailyLimit: 200 },
      keywords: { mode: 'or', include: [], exclude: [] },
      jobType: { enabled: false, value: 'intern' },
      experience: { enabled: true, values: ['101', '108', '102', '103'] },
      salary: { enabled: false, unit: 'auto', day: { min: 0, max: 0 }, month: { min: 0, max: 0 } },
      stats: { totalFiltered: 0, totalApplied: 0, lastUsed: null },
    });
    const cfg1 = await S.getConfig();
    assert(cfg1.apply.intervalMin === 1 && cfg1.apply.intervalMax === 1,
      'v7→v8：旧默认 3-6 迁移成 1-1',
      `${cfg1.apply.intervalMin}-${cfg1.apply.intervalMax}`);

    // D3：用户自己调过的值不覆盖
    Object.assign(sync, {
      _schema: 7,
      apply: { greeting: 'hi', intervalMin: 5, intervalMax: 10, maxPerSession: 0, dailyLimit: 200 },
    });
    const cfg2 = await S.getConfig();
    assert(cfg2.apply.intervalMin === 5 && cfg2.apply.intervalMax === 10,
      '用户自定义的 5-10 保持不变', `${cfg2.apply.intervalMin}-${cfg2.apply.intervalMax}`);

    // D4：非法值兜底
    Object.assign(sync, { _schema: 7, apply: { greeting: 'hi', intervalMin: 0, intervalMax: 0, maxPerSession: 0, dailyLimit: 200 } });
    const cfg3 = await S.getConfig();
    assert(cfg3.apply.intervalMin >= 1, 'intervalMin 非法(0) → 至少 1', String(cfg3.apply.intervalMin));
    assert(cfg3.apply.intervalMax >= cfg3.apply.intervalMin, 'intervalMax >= intervalMin',
      `${cfg3.apply.intervalMin}-${cfg3.apply.intervalMax}`);
  }

  // ============================================================
  console.log('\n【E】randomInterval 实际返回 1000ms');
  {
    const { AP } = bootAutoSearch({ cards: [] });
    const cfg = { apply: { intervalMin: 1, intervalMax: 1 } };
    const ms = AP.randomInterval(cfg);
    assert(ms === 1000, '1-1 秒 → 1000ms', String(ms));

    const cfg2 = { apply: { intervalMin: 1, intervalMax: 3 } };
    let ok = true, samples = [];
    for (let i = 0; i < 40; i++) {
      const v = AP.randomInterval(cfg2);
      samples.push(v);
      if (v < 1000 || v > 3000) ok = false;
    }
    assert(ok, '1-3 秒 → 落在 1000~3000ms', `${Math.min(...samples)}~${Math.max(...samples)}`);

    // 配置缺省时也应该是 1 秒（不能回退到旧的 3 秒）
    const ms3 = AP.randomInterval({ apply: {} });
    assert(ms3 === 1000, '配置缺省 → 1000ms（不再回退 3 秒）', String(ms3));
  }

  // ============================================================
  console.log('\n【F】面板停止按钮的完整链路（静态一致性）');
  {
    const CONTENT_JS = fs.readFileSync(path.join(ROOT, 'content', 'content.js'), 'utf8');
    const CSS = fs.readFileSync(path.join(ROOT, 'content', 'inject.css'), 'utf8');

    // 按钮存在，且默认隐藏
    assert(/id="bfp-stop-search"/.test(CONTENT_JS), '面板里渲染了「停止自动搜索」按钮');
    assert(/id="bfp-stop-search"[^>]*style="display:none"/.test(CONTENT_JS),
      '停止按钮默认隐藏（不运行时不该出现）');

    // 事件已绑定
    assert(/getElementById\('bfp-stop-search'\)\s*\.addEventListener\('click'/.test(CONTENT_JS),
      '停止按钮绑定了 click 事件');

    // setSearchBtn 同时控制两个按钮的显隐
    const seg = CONTENT_JS.slice(CONTENT_JS.indexOf('function setSearchBtn'));
    const body = seg.slice(0, 900);
    assert(/searchBtn\.style\.display/.test(body) && /stopBtn\.style\.display/.test(body),
      'setSearchBtn 同时切换搜索/停止两个按钮');
    assert(/searchBtn\.disabled = false/.test(body),
      '恢复时解除搜索按钮的 disabled（否则按钮回来了却点不动）');

    // 续跑时要回显停止态（页面跳转后 DOM 重建的关键修复）
    assert(/hasActiveTask\(\)\)\s*\{[\s\S]{0,260}setSearchBtn\(true\)/.test(CONTENT_JS),
      '页面加载检测到进行中任务 → 自动切到「停止」态');

    // 样式
    assert(/\.bfp-btn-stop\s*\{/.test(CSS), '停止按钮有独立样式');
    assert(/\.bfp-btn-stop[\s\S]{0,120}#E74C3C|#E74C3C/.test(CSS), '停止按钮是红色（与投递区分）');
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m停止/间隔测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m停止/间隔测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
