/**
 * auto-search-test.js — 自动搜索编排器测试
 *
 * 验证「自动搜索 → 筛选 → 汇总结果」这条链路：
 *   - 关键词 × 城市 组合展开
 *   - 搜索 URL 构造（含城市编码、中文关键词转义、未知城市兜底）
 *   - 结果去重与上限
 *   - 任务队列推进（一组跑完自动去下一组）
 *   - 全部跑完 → 标记结束 + 回调结果
 *   - 跨页续跑（页面加载后按 taskIndex 继续）
 *
 * 不涉及真实投递，全部用 mock。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const AUTO_PILOT = fs.readFileSync(path.join(ROOT, 'content', 'auto-pilot.js'), 'utf8');
const AUTO_SEARCH = fs.readFileSync(path.join(ROOT, 'content', 'auto-search.js'), 'utf8');

let passed = 0, failed = 0;
const failures = [];
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; failures.push(label); console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

function boot({ url = 'https://www.zhipin.com/web/geek/jobs?query=agent&city=101210100', cards = [] } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true, url,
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
  AP.nextPage = async () => false;     // 默认单页

  const logs = [];
  let finishedWith = null;
  AS.hooks = {
    getCards: async () => cards,
    rescan: async () => {},
    deepScan: async () => {},
    log: (m) => logs.push(m),
    progress: () => {},
    onFinished: (r) => { finishedWith = r; },
  };

  return { AS, AP, dom, store, navs, logs, getFinished: () => finishedWith };
}

function mkCard(i, extra = {}) {
  return Object.assign({
    jobId: 'job' + i,
    title: 'Agent 工程师 ' + i,
    company: '公司' + i,
    location: '杭州·滨江区',
    salaryText: '15-25K',
    jobDetailUrl: '/job_detail/job' + i + '.html',
    matched: true,
    needsDeepScan: false,
  }, extra);
}

(async () => {
  console.log('自动搜索编排器测试\n');

  // ---------- T1 组合展开 ----------
  console.log('【T1】关键词 × 城市 组合展开');
  {
    const { AS } = boot();
    const t1 = AS.buildTasks({ keywords: { include: ['agent', '实习'] }, location: { enabled: true, cities: ['杭州'] } });
    assert(t1.length === 2, '2 个关键词 × 1 个城市 = 2 组', '实际 ' + t1.length);
    assert(t1[0].keyword === 'agent' && t1[0].city === '杭州', '第一组是 agent + 杭州');

    const t2 = AS.buildTasks({ keywords: { include: ['agent', 'ai'] }, location: { enabled: true, cities: ['杭州', '上海'] } });
    assert(t2.length === 4, '2 × 2 = 4 组', '实际 ' + t2.length);

    const t3 = AS.buildTasks({ keywords: { include: [] }, location: { enabled: false, cities: [] } });
    assert(t3.length === 1 && t3[0].keyword === '' && t3[0].city === '', '无关键词无城市 → 1 组「不限」兜底');

    const t4 = AS.buildTasks({ keywords: { include: ['agent'] }, location: { enabled: false, cities: ['杭州'] } });
    assert(t4[0].city === '', '地点筛选关闭时不带城市');
  }

  // ---------- T2 URL 构造 ----------
  console.log('\n【T2】搜索 URL 构造');
  {
    const { AS } = boot();
    const u1 = AS.urlFor({ keyword: 'agent', city: '杭州' });
    assert(u1.includes('query=agent'), 'URL 含关键词', u1);
    assert(u1.includes('city=101210100'), '杭州编码为 101210100', u1);

    const u2 = AS.urlFor({ keyword: 'AI 实习', city: '上海' });
    assert(u2.includes('query=AI%20%E5%AE%9E%E4%B9%A0'), '中文与空格被正确转义', u2);
    assert(u2.includes('city=101020100'), '上海编码正确', u2);

    const u3 = AS.urlFor({ keyword: 'agent', city: '火星' });
    assert(!u3.includes('city='), '未知城市不带 city 参数（退化为默认城市）', u3);

    const u4 = AS.urlFor({ keyword: '', city: '' });
    assert(u4 === 'https://www.zhipin.com/web/geek/jobs', '空条件退化为不带参数的搜索页', u4);
  }

  // ---------- T2b 求职类型 → jobType 参数 ----------
  console.log('\n【T2b】求职类型服务端筛选参数');
  {
    const { AS } = boot();

    // 编码表
    assert(AS.JOB_TYPE_CODES.intern === '1902', 'intern → 1902', AS.JOB_TYPE_CODES.intern);
    assert(AS.JOB_TYPE_CODES.fulltime === '1901', 'fulltime → 1901', AS.JOB_TYPE_CODES.fulltime);

    // 取码
    assert(AS.jobTypeCode({ jobType: { enabled: true, value: 'intern' } }) === '1902', '启用实习 → 1902');
    assert(AS.jobTypeCode({ jobType: { enabled: true, value: 'fulltime' } }) === '1901', '启用全职 → 1901');
    assert(AS.jobTypeCode({ jobType: { enabled: false, value: 'intern' } }) === '', '未启用 → 不拼参数');
    assert(AS.jobTypeCode({ jobType: { enabled: true, value: 'whatever' } }) === '', '未知类型 → 不拼参数');
    assert(AS.jobTypeCode({}) === '' && AS.jobTypeCode(null) === '', '无配置 → 不拼参数');

    // 展开到 task
    const t = AS.buildTasks({
      keywords: { include: ['agent'] },
      location: { enabled: true, cities: ['杭州'] },
      jobType: { enabled: true, value: 'intern' },
    });
    assert(t.length === 1 && t[0].jobType === '1902', 'buildTasks 把 jobType 带进每个 task', JSON.stringify(t[0]));

    // 拼进 URL
    const u = AS.urlFor({ keyword: 'agent', city: '杭州', jobType: '1902' });
    assert(u.includes('jobType=1902'), 'URL 带上 jobType=1902', u);
    assert(u.includes('city=101210100') && u.includes('query=agent'), 'query 与 city 未被破坏', u);

    // 无 jobType 时 URL 不变（向后兼容旧 task）
    const u0 = AS.urlFor({ keyword: 'agent', city: '杭州' });
    assert(!u0.includes('jobType='), '旧 task 无 jobType → URL 不含该参数', u0);

    // 关闭求职类型时不带参数
    const tOff = AS.buildTasks({
      keywords: { include: ['agent'] },
      location: { enabled: false, cities: [] },
      jobType: { enabled: false, value: 'intern' },
    });
    assert(!tOff[0].jobType, '未启用求职类型 → task.jobType 为空');
  }

  // ---------- T3 结果去重 ----------
  console.log('\n【T3】结果合并去重');
  {
    const { AS } = boot();
    const a = [ { jobId: 'a' }, { jobId: 'b' } ];
    const b = [ { jobId: 'b' }, { jobId: 'c' } ];
    const [merged, added] = AS.mergeResults(a, b);
    assert(merged.length === 3, '合并后 3 条（b 去重）', '实际 ' + merged.length);
    assert(added.length === 1 && added[0].jobId === 'c', '新增 1 条 = c');

    // 上限
    AS.MAX_RESULTS = 5;
    const big = Array.from({ length: 10 }, (_, i) => ({ jobId: 'x' + i }));
    const [capped] = AS.mergeResults([], big);
    assert(capped.length === 5, '结果上限生效', '实际 ' + capped.length);
  }

  // ---------- T4 启动 ----------
  console.log('\n【T4】点「自动搜索」→ 建队列 + 跳第一组 + 清空旧结果');
  {
    const { AS, store, navs } = boot();
    store._bossSearchResults = [{ jobId: 'old' }];
    const cfg = { keywords: { include: ['agent', '实习'] }, location: { enabled: true, cities: ['杭州'] } };
    const r = await AS.start(cfg);
    assert(r.ok === true, '启动成功');
    assert(r.total === 2, '共 2 组');
    assert(store._bossSearchTask && store._bossSearchTask.active === true, '任务已写入并标记进行中');
    assert(store._bossSearchResults.length === 0, '旧结果已清空');
    assert(navs.length === 1 && navs[0].includes('query=agent'), '跳转到第一组', navs[0] || '');
  }

  // ---------- T5 队列推进 ----------
  console.log('\n【T5】一组跑完自动去下一组，全部跑完则结束');
  {
    const { AS, store, navs, getFinished } = boot();
    const cfg = { keywords: { include: ['agent', '实习'] }, location: { enabled: true, cities: ['杭州'] } };
    await AS.start(cfg);

    // 模拟第一组收集到 2 个
    const task = store._bossSearchTask;
    await AS.advance(task, cfg, [ { jobId: 'j1' }, { jobId: 'j2' } ]);

    assert(store._bossSearchTask.tasks[0].done === true, '第 1 组标记完成');
    assert(store._bossSearchTask.taskIndex === 1, '指向第 2 组');
    assert(navs.length === 2 && navs[1].includes('query=%E5%AE%9E%E4%B9%A0'), '跳转到第 2 组（实习）', navs[1] || '');
    assert(store._bossSearchResults.length === 2, '结果已保存 2 条');

    // 第二组
    const t2 = store._bossSearchTask;
    await AS.advance(t2, cfg, [ { jobId: 'j1' }, { jobId: 'j3' } ]);

    assert(store._bossSearchTask.active === false, '全部跑完 → 任务标记结束');
    assert(store._bossSearchTask.tasks.every(t => t.done), '两组都已标记完成');
    assert(navs.length === 2, '没有再多跳转');
    assert(store._bossSearchResults.length === 3, '跨组去重后共 3 条', '实际 ' + store._bossSearchResults.length);
    assert(Array.isArray(getFinished()) && getFinished().length === 3, '完成回调带回 3 条结果');
  }

  // ---------- T6 跨页续跑 ----------
  console.log('\n【T6】页面刷新后从 taskIndex 继续（不复跑已完成的组）');
  {
    const cards = [mkCard(1), mkCard(2)];
    const { AS, store, getFinished } = boot({ cards });
    const cfg = { keywords: { include: ['agent', '实习'] }, location: { enabled: true, cities: ['杭州'] } };
    await AS.start(cfg);

    // 第 1 页（query=agent）
    await AS.runOnPage(cfg);
    assert(store._bossSearchResults.length === 2, '第 1 组收集到 2 条', '实际 ' + store._bossSearchResults.length);
    assert(store._bossSearchTask.tasks[0].done === true, '第 1 组已完成');

    // 第 2 页（浏览器里 URL 会是 query=实习，但测试里 URL 没变——验证会按 taskIndex 走）
    // 换一批卡片模拟第二个搜索词的结果
    AS.hooks.getCards = async () => [mkCard(3), mkCard(1)];   // job1 与第一组重复
    await AS.runOnPage(cfg);

    assert(store._bossSearchResults.length === 3, '两组共 3 条（重复的 job1 被去重）', '实际 ' + store._bossSearchResults.length);
    assert(store._bossSearchTask.active === false, '全部完成');
    assert(getFinished() && getFinished().length === 3, '完成回调触发');
  }

  // ---------- T7 任务超时失效 ----------
  console.log('\n【T7】超过 1 小时的任务视为失效，不再接管页面');
  {
    const { AS, store } = boot();
    store._bossSearchTask = { active: true, startedAt: Date.now() - 2 * 60 * 60 * 1000, tasks: [{ keyword: 'agent', city: '杭州', done: false }], taskIndex: 0 };
    const active = await AS.hasActiveTask();
    assert(active === false, '过期任务 hasActiveTask() 返回 false');
    const took = await AS.runOnPage({});
    assert(took === false, 'runOnPage 不接管');
    assert(store._bossSearchTask.active === false, '任务被标记失效');
  }

  console.log('\n' + '='.repeat(60));
  console.log(` 自动搜索测试: \x1b[32m${passed} 通过\x1b[0m, ${failed} 失败`);
  if (failures.length) failures.forEach(f => console.log('   - ' + f));
  console.log('='.repeat(60));
  process.exit(failed > 0 ? 1 : 0);
})();
