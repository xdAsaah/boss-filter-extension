/**
 * autosearch-loop-test.js — 自动搜索「某组卡死拖垮整轮」的修复验证
 *
 * 真实事故（用户报「搜了一轮才 19 个」）：
 *   4 组任务（agent开发×2 + ai应用×2，按 108/102 经验档各搜一轮）
 *   第 1 组正常跑完；第 2 组反复重启 4 次 → 旧逻辑 abort 整轮
 *   → 剩下 2 组（ai应用）根本没搜，最终只有 19 个。
 *
 * 根因候选（两处都已修）：
 *   A. 某组重启超限时 abort 整轮，而不是跳过该组 → 一组出问题全盘皆输
 *   B. advance() 盲信 task.taskIndex 标记 done：一旦索引指到已完成的组，
 *      findIndex(!done) 永远返回同一组 → 反复跳同一个 URL → 无限重启
 *
 * 覆盖：
 *   1. 某组重启超限 → 跳过该组，跳到下一组（不 abort）
 *   2. 无进展检测：重启但结果没涨 → 第 2 次就跳过
 *   3. 所有组都跳过 → 正常收尾（active=false + onFinished）
 *   4. advance 索引纠偏：taskIndex 指向已完成组时仍能标记正确的组
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const AUTO_PILOT = fs.readFileSync(path.join(ROOT, 'content', 'auto-pilot.js'), 'utf8');
const AUTO_SEARCH = fs.readFileSync(path.join(ROOT, 'content', 'auto-search.js'), 'utf8');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

function boot() {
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

  const navs = [];
  AS._navigate = (u) => navs.push(u);
  AP.sleep = async () => {};

  const logs = [];
  let finished = null;
  AS.hooks = {
    getCards: async () => [],
    rescan: async () => {},
    deepScan: async () => {},
    log: (m, t) => logs.push((t || 'info') + ':' + m),
    progress: () => {},
    onFinished: (r) => { finished = r; },
  };

  return { AS, AP, store, navs, logs, getFinished: () => finished };
}

/** 造一个 4 组任务（模拟用户的真实场景） */
function mkTask(over = {}) {
  return {
    active: true,
    startedAt: Date.now(),
    taskIndex: 0,
    targetCount: 124,
    totalCollected: 19,
    attempts: {},
    tasks: [
      { keyword: 'agent开发', city: '杭州', experience: '108', done: true },   // 第 1 组已完成
      { keyword: 'agent开发', city: '杭州', experience: '102', done: false },
      { keyword: 'ai应用', city: '杭州', experience: '108', done: false },
      { keyword: 'ai应用', city: '杭州', experience: '102', done: false },
    ],
    ...over,
  };
}

(async () => {
  // ============================================================
  console.log('\n【1】某组重启超限 → 跳过该组，继续下一组（不中止整轮）');
  {
    const { AS, store, navs, logs } = boot();

    const task = mkTask({ taskIndex: 1, attempts: { '0': 1, '1': 5 } });  // 第 2 组已进入 5 次
    store[AS.TASK_KEY] = task;

    AS.collectAllPages = async () => [];   // 不该被调用（会先跳过）
    const handled = await AS.runOnPage({});

    assert(handled === true, 'runOnPage 接管了本页');
    assert(navs.length === 1, '只跳转一次（去下一组）', String(navs.length));
    // 第 3 组是 ai应用 + 108
    assert(/ai/.test(decodeURIComponent(navs[0] || '')), '跳到了下一组（ai应用）',
      decodeURIComponent(navs[0] || ''));
    assert(logs.some(l => /跳过该组继续/.test(l)), '日志写明跳过该组', logs.join(' | '));

    const saved = store[AS.TASK_KEY];
    assert(saved.tasks[1].done === true, '第 2 组被标记完成（跳过）');
    assert(saved.tasks[1].skipped === true, '第 2 组标记 skipped');
    assert(saved.taskIndex === 2, 'taskIndex 推进到第 3 组', String(saved.taskIndex));
    assert(saved.active === true, '整轮任务仍然 active（没有被 abort）✅');
  }

  // ============================================================
  console.log('\n【2】无进展检测：重启但结果没涨 → 第 2 次就跳过');
  {
    const { AS, store, navs, logs } = boot();

    // 第 2 组已进入 3 次，且累计一直是 19（没有进展）
    const task = mkTask({ taskIndex: 1, attempts: { '1': 3 }, progressMarks: { '1': 19 } });
    store[AS.TASK_KEY] = task;

    AS.collectAllPages = async () => [];
    await AS.runOnPage({});

    assert(logs.some(l => /没有增加/.test(l)), '日志写明「结果没有增加」', logs.join(' | '));
    assert(navs.length === 1, '跳转到下一组', String(navs.length));
    assert(store[AS.TASK_KEY].tasks[1].skipped === true, '无进展的组被跳过');
  }

  // ============================================================
  console.log('\n【3】所有组都跳过 → 正常收尾（不卡死）');
  {
    const { AS, store, logs, getFinished } = boot();

    const task = mkTask({
      taskIndex: 3,
      attempts: { '3': 5 },
      tasks: [
        { keyword: 'a', done: true },
        { keyword: 'b', done: true },
        { keyword: 'c', done: true },
        { keyword: 'd', done: false },
      ],
    });
    store[AS.TASK_KEY] = task;
    await AS._set({ [AS.RESULT_KEY]: [{ jobId: 'x' }, { jobId: 'y' }] });

    AS.collectAllPages = async () => [];
    await AS.runOnPage({});

    const saved = store[AS.TASK_KEY];
    assert(saved.active === false, '所有组处理完后 active=false');
    assert(saved.finishedAt, '写了 finishedAt');
    assert(getFinished() !== null, '回调了 onFinished（UI 不会卡住）');
    assert(logs.some(l => /全部任务已处理/.test(l)), '日志说明全部处理完', logs.join(' | '));
  }

  // ============================================================
  console.log('\n【4】advance 索引纠偏（根因修复）');
  {
    // 场景：taskIndex 指向一个**已经完成**的组。旧逻辑会去标记那个已完成的组，
    // 导致 findIndex(!done) 永远返回同一组 → 无限跳同一个 URL。
    const { AS, store } = boot();

    const task = mkTask({
      taskIndex: 0,           // ← 指向已完成组（错乱状态）
      tasks: [
        { keyword: 'agent开发', experience: '108', done: true },
        { keyword: 'agent开发', experience: '102', done: false },
        { keyword: 'ai应用', experience: '108', done: false },
      ],
    });
    store[AS.TASK_KEY] = task;
    await AS._set({ [AS.RESULT_KEY]: [] });

    await AS.advance(task, {}, [{ jobId: 'a' }]);

    const saved = store[AS.TASK_KEY];
    assert(saved.tasks[1].done === true, '纠偏成功：标记的是第 2 组（真正的未完成组）');
    assert(saved.taskIndex === 2, 'taskIndex 推进到下一个未完成组（2）', String(saved.taskIndex));
    // 下一组应该是 index 2
    const nextIdx = saved.tasks.findIndex(t => !t.done);
    assert(nextIdx === 2, '下一次 findIndex 返回第 3 组（不会死循环）', String(nextIdx));
  }

  // ============================================================
  console.log('\n【5】正常路径不受影响');
  {
    const { AS, store, navs } = boot();
    const task = mkTask({ taskIndex: 1, attempts: {} });
    store[AS.TASK_KEY] = task;
    await AS._set({ [AS.RESULT_KEY]: [] });

    // 正常收集返回 3 个
    AS.collectAllPages = async () => [{ jobId: 'n1' }, { jobId: 'n2' }, { jobId: 'n3' }];
    AS.waitForCards = async () => true;

    await AS.runOnPage({});
    const saved = store[AS.TASK_KEY];
    assert(saved.tasks[1].done === true, '第 2 组正常完成');
    assert(saved.tasks[1].skipped !== true, '没有被标记 skipped');
    assert(navs.length === 1, '跳到下一组');

    const results = await AS.loadResults();
    assert(results.length === 3, '结果正常保存', String(results.length));
  }

  // ============================================================
  console.log('\n【6】★ 关键：某组「没筛到东西」不能当成「卡住」');
  {
    // 真实事故：noProgress 阈值太严（attempts>=2），6 个组全被跳过、筛出 0 个。
    // 现在必须满足：进入 >=4 次 且 累计没涨 才算卡住。
    const { AS, store, navs } = boot();

    // 场景 A：第 2 次进入、累计 0 → 不该跳过，应该正常往下跑
    {
      const task = mkTask({ taskIndex: 1, attempts: { '1': 1 }, progressMarks: { '1': 0 }, totalCollected: 0 });
      store[AS.TASK_KEY] = task;
      AS.collectAllPages = async () => [];
      await AS.runOnPage({});
      const saved = store[AS.TASK_KEY];
      assert(saved.tasks[1].skipped !== true, '第 2 次进入 且 0 结果 → 不跳过（继续跑）✅');
      assert(saved.tasks[1].done === true, '走正常流程标记完成');
    }

    // 场景 B：第 3 次进入、累计 0 → 仍不跳过
    {
      const { AS: AS2, store: st2 } = boot();
      const task = mkTask({ taskIndex: 1, attempts: { '1': 2 }, progressMarks: { '1': 0 }, totalCollected: 0 });
      st2[AS2.TASK_KEY] = task;
      AS2.collectAllPages = async () => [];
      await AS2.runOnPage({});
      assert(st2[AS2.TASK_KEY].tasks[1].skipped !== true, '第 3 次进入 且 0 结果 → 仍不跳过 ✅');
    }

    // 场景 C：第 4 次进入、累计还是 0 → 才判定卡住
    {
      const { AS: AS3, store: st3, logs: lg3 } = boot();
      const task = mkTask({ taskIndex: 1, attempts: { '1': 3 }, progressMarks: { '1': 0 }, totalCollected: 0 });
      st3[AS3.TASK_KEY] = task;
      AS3.collectAllPages = async () => [];
      await AS3.runOnPage({});
      assert(st3[AS3.TASK_KEY].tasks[1].skipped === true, '第 4 次进入 且 0 结果 → 跳过');
      assert(lg3.some(l => /没有增加/.test(l)), '日志写明「结果没有增加」', lg3.join(' | '));
    }
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m自动搜索循环修复测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m自动搜索循环修复测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
