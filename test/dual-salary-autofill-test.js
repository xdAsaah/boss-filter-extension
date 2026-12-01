/**
 * dual-salary-autofill-test.js — 「薪资双区间同时生效」+「筛满即止」测试
 *
 * 背景：
 *   1. 薪资原来只能在「日薪 / 月薪」二选一（unit 单选），用户要求两套区间同时设置、同时生效。
 *   2. 每日上限改成 150，并要求「筛出 150 个就自动执行投递」。
 *
 * 覆盖：
 *   A. both 模式：日薪岗按 day 区间、月薪岗按 month 区间，互不干扰
 *   B. 单一单位模式仍保留旧语义（单位不符 → 淘汰）
 *   C. 阈值全 0 / 解析不出 → 放行（失败不误杀）
 *   D. 筛满即止：达到目标数量就停止翻页
 *   E. advance 达到目标 → 不再跳下一组
 *   F. 配置默认值（dailyLimit 150 / autoApplyAfterSearch / unit both）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');
const AUTO_PILOT = fs.readFileSync(path.join(ROOT, 'content', 'auto-pilot.js'), 'utf8');
const AUTO_SEARCH = fs.readFileSync(path.join(ROOT, 'content', 'auto-search.js'), 'utf8');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

function bootFilter() {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  return vm.runInContext('BossFilter', ctx);
}

function bootAutoSearch({ cards = [], pages = 10 } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent&city=101210100',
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

  const navs = [];
  AS._navigate = (u) => navs.push(u);
  AP.sleep = async () => {};

  let nextPageCalls = 0;
  AP.nextPage = async () => { nextPageCalls++; return nextPageCalls < pages; };

  const logs = [];
  let finished = null;
  // 每「翻一页」就多返回一批卡片，模拟无限滚动
  let batch = 1;
  AS.hooks = {
    getCards: async () => cards.slice(0, Math.min(cards.length, batch * (cards.length / pages | 0 || 1))),
    rescan: async () => { batch++; },
    deepScan: async () => {},
    log: (m, t) => logs.push((t || 'info') + ':' + m),
    progress: () => {},
    onFinished: (r) => { finished = r; },
  };

  return { AS, AP, navs, logs, getFinished: () => finished, getNextPageCalls: () => nextPageCalls };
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

/** 造一张带薪资的卡片对象（直接喂给 checkSalary） */
const sal = (min, max, unit) => ({ salary: { min, max, unit } });

(async () => {
  // ============================================================
  console.log('\n【A】both 模式：两套区间同时生效');
  {
    const F = bootFilter();
    const cfg = {
      enabled: true,
      salary: { enabled: true, unit: 'both', day: { min: 150, max: 300 }, month: { min: 15, max: 30 } },
    };

    // 日薪岗按 day 区间判
    assert(F.checkSalary(sal(150, 300, 'day'), cfg).pass === true, '日薪 150-300 → 通过（正好在区间内）');
    assert(F.checkSalary(sal(200, 250, 'day'), cfg).pass === true, '日薪 200-250 → 通过');
    assert(F.checkSalary(sal(100, 140, 'day'), cfg).pass === false, '日薪 100-140 → 低于下限 150 淘汰');
    assert(/低于下限/.test(F.checkSalary(sal(100, 140, 'day'), cfg).reason), '淘汰原因写明「低于下限」',
      F.checkSalary(sal(100, 140, 'day'), cfg).reason);
    assert(F.checkSalary(sal(320, 400, 'day'), cfg).pass === false, '日薪 320-400 → 高于上限 300 淘汰');

    // 月薪岗按 month 区间判
    assert(F.checkSalary(sal(20, 25, 'month'), cfg).pass === true, '月薪 20-25K → 通过');
    assert(F.checkSalary(sal(35, 40, 'month'), cfg).pass === false, '月薪 35-40K → 高于上限 30 淘汰');
    assert(F.checkSalary(sal(8, 12, 'month'), cfg).pass === false, '月薪 8-12K → 低于下限 15 淘汰');

    // ★ 关键：日薪岗不受月薪阈值影响，反之亦然
    const dayOnlyBad = { salary: { day: { min: 0, max: 0 }, month: { min: 50, max: 0 } } };
    assert(F.checkSalary(sal(200, 250, 'day'), { salary: { enabled: true, unit: 'both', ...dayOnlyBad.salary } }).pass === true,
      '只设月薪阈值时，日薪岗放行（不串味）');

    const monthOnlyBad = { salary: { day: { min: 500, max: 0 }, month: { min: 0, max: 0 } } };
    assert(F.checkSalary(sal(20, 25, 'month'), { salary: { enabled: true, unit: 'both', ...monthOnlyBad.salary } }).pass === true,
      '只设日薪阈值时，月薪岗放行（不串味）');

    // 单位不符在 both 模式下**不淘汰**（两套都收）
    assert(F.checkSalary(sal(200, 250, 'day'), cfg).pass === true && F.checkSalary(sal(20, 25, 'month'), cfg).pass === true,
      'both 模式：日薪岗和月薪岗可以同时通过 ✅');
  }

  // ============================================================
  console.log('\n【B】单一单位模式保留旧语义');
  {
    const F = bootFilter();
    const cfgDayOnly = {
      enabled: true,
      salary: { enabled: true, unit: 'day', day: { min: 150, max: 300 }, month: { min: 0, max: 0 } },
    };
    assert(F.checkSalary(sal(200, 250, 'day'), cfgDayOnly).pass === true, 'unit=day：日薪岗通过');
    const r = F.checkSalary(sal(20, 25, 'month'), cfgDayOnly);
    assert(r.pass === false, 'unit=day：月薪岗因单位不符被淘汰');
    assert(/单位不符/.test(r.reason), '淘汰原因写明「单位不符」', r.reason);

    const cfgMonthOnly = {
      enabled: true,
      salary: { enabled: true, unit: 'month', day: { min: 0, max: 0 }, month: { min: 15, max: 30 } },
    };
    assert(F.checkSalary(sal(20, 25, 'month'), cfgMonthOnly).pass === true, 'unit=month：月薪岗通过');
    assert(F.checkSalary(sal(200, 250, 'day'), cfgMonthOnly).pass === false, 'unit=month：日薪岗淘汰');
  }

  // ============================================================
  console.log('\n【C】失败放行');
  {
    const F = bootFilter();
    const cfg = {
      enabled: true,
      salary: { enabled: true, unit: 'both', day: { min: 150, max: 300 }, month: { min: 15, max: 30 } },
    };
    assert(F.checkSalary(sal(0, 0, 'unknown'), cfg).pass === true, '薪资解析不出 → 放行');
    assert(F.checkSalary(sal(100, 200, 'unknown'), cfg).pass === true, '单位判不出 → 放行');
    assert(F.checkSalary(sal(30, 50, 'hour'), cfg).pass === true, '时薪岗不参与薪资筛选 → 放行');

    const allZero = { enabled: true, salary: { enabled: true, unit: 'both', day: { min: 0, max: 0 }, month: { min: 0, max: 0 } } };
    assert(F.checkSalary(sal(50, 80, 'day'), allZero).pass === true, '阈值全 0 → 放行');
  }

  // ============================================================
  console.log('\n【D】筛满即止：达到目标就停止翻页');
  {
    // 每页能拿到 5 张卡，目标 3 个 → 第 1 页后就该停
    const cards = [0, 1, 2, 3, 4].map(mkCard);
    const { AS, getNextPageCalls, logs } = bootAutoSearch({ cards, pages: 10 });
    AS.hooks.getCards = async () => cards;   // 每页都返回 5 张

    const out = await AS.collectAllPages({}, { keyword: 'agent', city: '杭州' }, 0, 3);
    assert(out.length >= 3, '收集到至少 3 个（达到目标）', String(out.length));
    assert(getNextPageCalls() === 0, '达到目标后不再翻页', String(getNextPageCalls()));
    assert(logs.some(l => /达到目标/.test(l)), '日志写明达到目标', logs.filter(l => /目标/.test(l)).join(' | '));
  }

  // ============================================================
  console.log('\n【E】筛满即止：不设目标时行为不变');
  {
    const cards = [0, 1].map(mkCard);
    const { AS, getNextPageCalls } = bootAutoSearch({ cards, pages: 1 });
    AS.hooks.getCards = async () => cards;

    const out = await AS.collectAllPages({}, { keyword: 'agent', city: '杭州' }, 0, 0);  // target=0
    assert(out.length === 2, 'target=0 → 按原逻辑收集全部', String(out.length));
  }

  // ============================================================
  console.log('\n【F】advance：达到目标后不跳下一组');
  {
    const cards = [0, 1, 2].map(mkCard);
    const { AS, navs, getFinished, logs } = bootAutoSearch({ cards, pages: 1 });

    const task = {
      active: true, startedAt: Date.now(), taskIndex: 0,
      targetCount: 2,
      tasks: [
        { keyword: 'agent', city: '杭州', done: false },
        { keyword: 'llm', city: '杭州', done: false },
      ],
    };
    const before = navs.length;
    await AS.advance(task, {}, cards);

    assert(navs.length === before, '达到目标后不跳转下一组', `navs=${JSON.stringify(navs)}`);
    assert(task.active === false, '任务标记结束');
    assert(getFinished() !== null, '回调 onFinished（结果交给自动投递）');
    assert(logs.some(l => /停止搜索/.test(l)), '日志写明停止搜索', logs.filter(l => /搜索/.test(l)).join(' | '));

    // 没达到目标 → 继续下一组
    const { AS: AS2, navs: navs2 } = bootAutoSearch({ cards, pages: 1 });
    const task2 = {
      active: true, startedAt: Date.now(), taskIndex: 0,
      targetCount: 100,   // 目标远大于实际
      tasks: [
        { keyword: 'agent', city: '杭州', done: false },
        { keyword: 'llm', city: '杭州', done: false },
      ],
    };
    await AS2.advance(task2, {}, cards);
    assert(navs2.length > 0, '没达到目标 → 正常跳到下一组', `navs=${JSON.stringify(navs2)}`);
  }

  // ============================================================
  console.log('\n【G】配置默认值');
  {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      runScripts: 'outside-only', url: 'https://www.zhipin.com/',
    });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
    const sync = {};
    dom.window.chrome = {
      storage: {
        sync: {
          get: (k, cb) => cb(k === null ? { ...sync } : Object.fromEntries(
            [].concat(k).filter(x => x in sync).map(x => [x, sync[x]]))),
          set: (o, cb) => { Object.assign(sync, o); cb && cb(); },
        },
        local: { get: (k, cb) => cb({}), set: (o, cb) => { cb && cb(); } },
      },
    };
    vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
    const S = vm.runInContext('Storage', ctx);

    const cfg = await S.getConfig();
    assert(cfg.apply.dailyLimit === 150, '每日上限默认 150', String(cfg.apply.dailyLimit));
    assert(cfg.apply.autoApplyAfterSearch === true, '筛满自动投递默认开启');
    assert(cfg.salary.unit === 'both', '薪资单位默认 both', cfg.salary.unit);
    assert(cfg.salary.day && cfg.salary.month, '日薪/月薪两套阈值都在', JSON.stringify(cfg.salary));

    // 旧配置（schema 9）：unit=day + dailyLimit=200 → 迁移
    Object.assign(sync, {
      _schema: 9,
      salary: { enabled: true, unit: 'day', day: { min: 120, max: 260 }, month: { min: 12, max: 25 } },
      apply: { greeting: 'hi', intervalMin: 1, intervalMax: 1, maxPerSession: 0, dailyLimit: 200 },
      keywords: { mode: 'or', include: [], exclude: [] },
      jobType: { enabled: false, value: 'intern' },
      experience: { enabled: true, values: ['101'] },
      stats: { totalFiltered: 0, totalApplied: 0, lastUsed: null },
    });
    const cfg2 = await S.getConfig();
    assert(cfg2.salary.unit === 'both', 'v9→v10：unit 迁移为 both', cfg2.salary.unit);
    assert(cfg2.salary.day.min === 120 && cfg2.salary.month.min === 12,
      '迁移不丢两套阈值', JSON.stringify({ day: cfg2.salary.day, month: cfg2.salary.month }));
    assert(cfg2.apply.dailyLimit === 150, 'v9→v10：200 → 150', String(cfg2.apply.dailyLimit));
    assert(cfg2.apply.autoApplyAfterSearch === true, 'v9→v10：补上 autoApplyAfterSearch');
    assert(cfg2._schema === 14, 'schema 推进到 14', String(cfg2._schema));

    // 用户自定义的 dailyLimit 不被覆盖
    Object.assign(sync, { _schema: 9, apply: { greeting: 'hi', intervalMin: 1, intervalMax: 1, maxPerSession: 0, dailyLimit: 80 } });
    const cfg3 = await S.getConfig();
    assert(cfg3.apply.dailyLimit === 80, '用户设的 80 不被迁移覆盖', String(cfg3.apply.dailyLimit));
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m薪资双区间/筛满即止测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m薪资双区间/筛满即止测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
