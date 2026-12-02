/**
 * dedup-daily-test.js — 「不重复投递」与「每日上限」测试
 *
 * 背景（三个真实缺陷）：
 *   1. appliedJobs 以前存在 chrome.storage.sync 且只留 1000 条，
 *      聊多了早期记录被丢弃 → 那些岗位会被重复投递；
 *      且接近 sync 单 item 8KB 上限时写失败是**静默**的。
 *   2. 投递是「等 applyOne 返回成功后才写记录」，而 applyOne 有 45s 超时。
 *      超时时 BOSS 那边会话其实已经建立，本地却没记 → 下一轮又投一次。
 *   3. 面板「今日投递」读的是 stats.totalApplied（历史累计，永不重置）——
 *      标签在撒谎，且无法表达「每天最多投 N 个」。
 *
 * 覆盖：
 *   A. 历史存 local、不截断、可批量查
 *   B. 每日计数：跨天归零、上限语义、回滚
 *   C. 迁移：sync 里的旧 appliedJobs 搬进 local
 *   D. 自动驾驶：先占坑再投 + 每日上限拦截
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');
const AUTO_JS = fs.readFileSync(path.join(ROOT, 'content', 'auto-pilot.js'), 'utf8');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 建一个带 chrome.storage（sync + local）的上下文，跑真实 storage.js */
function bootStorage(seedSync = {}, seedLocal = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://www.zhipin.com/',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  const sync = JSON.parse(JSON.stringify(seedSync));
  const local = JSON.parse(JSON.stringify(seedLocal));
  dom.window.chrome = {
    storage: {
      sync: {
        get: (k, cb) => cb(k === null ? { ...sync } : Object.fromEntries(
          [].concat(k).filter(x => x in sync).map(x => [x, sync[x]]))),
        set: (o, cb) => { Object.assign(sync, o); cb && cb(); },
      },
      local: {
        get: (k, cb) => cb(k === null ? { ...local } : Object.fromEntries(
          [].concat(k).filter(x => x in local).map(x => [x, local[x]]))),
        set: (o, cb) => { Object.assign(local, o); cb && cb(); },
      },
    },
  };
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  return { ctx, S: vm.runInContext('Storage', ctx), sync, local };
}

(async () => {
  // ============================================================
  console.log('\n【A】已投递历史：存 local、不截断、可批量查');
  {
    const { S, local } = bootStorage({ _schema: 6 });

    // 2000 条 —— 旧实现会被截到 1000，丢掉的会重投
    for (let i = 0; i < 2000; i++) await S.addAppliedJob('job' + i, false);
    const all = await S.getAppliedJobs();

    assert(all.length === 2000, '2000 条历史全部保留（旧实现会截到 1000）', String(all.length));
    assert(all[0] === 'job0', '最早的记录没被 splice 丢掉', all[0]);
    assert(await S.isApplied('job0') === true, 'job0 仍判为已投（不会重复投）✅');
    assert(await S.isApplied('job1999') === true, 'job1999 判为已投');

    const d = local[S.DATA_KEY];
    assert(!!d && Array.isArray(d.appliedJobs), '历史写在 chrome.storage.local 的 bossData 里');

    const r = await S.addAppliedJob('job0', false);
    assert(r.added === false, '重复记同一个 jobId → added=false（幂等）');
    assert((await S.getAppliedJobs()).length === 2000, '重复记不会撑大列表');

    const hit = await S.filterApplied(['job5', 'nope', 'job100']);
    assert(hit.join(',') === 'job5,job100', 'filterApplied 一次 IO 判一批', hit.join(','));

    await S.clearAppliedJobs();
    assert((await S.getAppliedJobs()).length === 0, 'clearAppliedJobs 清空历史');
    assert(await S.getDailyCount() === 0, '清空后今日计数也归零');
  }

  // ============================================================
  console.log('\n【B】每日计数：跨天归零 + 上限语义');
  {
    const { S } = bootStorage({ _schema: 6 });

    assert(await S.getDailyCount() === 0, '初始今日计数 = 0');

    await S.addAppliedJob('a', true);
    await S.addAppliedJob('b', true);
    await S.addAppliedJob('a', true);   // 重复 → 不加计数
    assert(await S.getDailyCount() === 2, '投 2 个不同岗位 → 今日计数 = 2（重复的不加）',
      String(await S.getDailyCount()));

    // 伪造一条「昨天」的记录 → 读的时候必须归零
    await S.setData({ daily: { date: '2000-01-01', count: 99 } });
    assert(await S.getDailyCount() === 0, '日期是昨天 → 跨天自动归零 ✅');

    const d2 = await S.getData();
    assert(d2.daily.date === S.today(), '归零时把日期刷成今天', d2.daily.date);

    // 回滚（明确失败时用）
    await S.addAppliedJob('x', true);
    await S.addAppliedJob('y', true);
    assert(await S.getDailyCount() === 2, '投 2 个 → 2');
    await S.unmarkAppliedJob('x');
    assert(await S.getDailyCount() === 1, '回滚一个 → 今日计数回到 1（不会多算）',
      String(await S.getDailyCount()));
    assert(await S.isApplied('x') === false, '被回滚的岗位重新可投');
    assert(await S.isApplied('y') === true, '另一个不受影响');

    const rr = await S.unmarkAppliedJob('never');
    assert(rr.removed === false, '回滚不存在的 jobId → removed=false（不报错）');
    assert(await S.getDailyCount() === 1, '回滚不存在的条目不会把计数弄负');
  }

  // ============================================================
  console.log('\n【C】迁移：sync 里的旧 appliedJobs 搬进 local');
  {
    const { S } = bootStorage({
      _schema: 5,
      enabled: true,
      keywords: { mode: 'or', include: [], exclude: [] },
      jobType: { enabled: false, value: 'intern' },
      experience: { enabled: true, values: ['101', '108', '102', '103'] },
      companyBlacklist: [],
      salary: { enabled: false, unit: 'auto', day: { min: 100, max: 400 }, month: { min: 0, max: 100 } },
      apply: { greeting: 'hi', intervalMin: 3, intervalMax: 6, maxPerSession: 0 },
      appliedJobs: ['old1', 'old2', 'old3'],   // 旧位置
      stats: { totalFiltered: 0, totalApplied: 3, lastUsed: null },
    });

    const cfg = await S.getConfig();
    assert(cfg._schema === 15, 'schema 推进到 15', String(cfg._schema));
    assert(cfg.appliedJobs === undefined, '配置里不再有 appliedJobs（已迁走）');
    assert(cfg.apply.dailyLimit === 150, '新增 dailyLimit 默认 150', String(cfg.apply.dailyLimit));

    const list = await S.getAppliedJobs();
    assert(list.slice().sort().join(',') === 'old1,old2,old3', '旧记录已搬进 local', list.join(','));
    assert(await S.isApplied('old1') === true, '迁移后旧岗位仍判为已投（不重投）✅');

    // 迁移是「合并」而不是「覆盖」：local 里已有一部分，sync 里是另一部分
    const { S: S2, sync: sy2, local: lo2 } = bootStorage(
      { _schema: 5, appliedJobs: ['a', 'b'], apply: {}, keywords: {}, jobType: {}, salary: {}, stats: {} },
      { bossData: { appliedJobs: ['b', 'c'], daily: { date: '', count: 0 } } }
    );
    const cfg2 = await S2.getConfig();
    const merged = await S2.getAppliedJobs();
    assert(merged.slice().sort().join(',') === 'a,b,c',
      '迁移时与 local 已有记录合并去重',
      `merged=${JSON.stringify(merged)} rawSync=${JSON.stringify(sy2.appliedJobs)} rawLocal=${JSON.stringify(lo2.bossData)} cfgHasField=${'appliedJobs' in cfg2}`);
  }

  // ============================================================
  console.log('\n【D】自动驾驶：先占坑再投 + 每日上限拦截');
  {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://www.zhipin.com/',
    });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};

    // auto-pilot 用 chrome.storage.local 存续跑状态（_bossAutoRun）
    const localKV = {};
    dom.window.chrome = {
      storage: {
        local: {
          get: (k, cb) => cb(k === null ? { ...localKV } : Object.fromEntries(
            [].concat(k).filter(x => x in localKV).map(x => [x, localKV[x]]))),
          set: (o, cb) => { Object.assign(localKV, o); cb && cb(); },
          remove: (k, cb) => { [].concat(k).forEach(x => delete localKV[x]); cb && cb(); },
        },
      },
    };

    // 内存版 local 数据层。
    // ★ 用「原地 push/splice」而不是重新赋值：BossStorage 的闭包捕获的是变量绑定，
    //   一旦 `applied = []` 重新赋值，闭包看到的还是旧数组。
    const applied = [];
    let daily = 0;
    ctx.BossStorage = {
      isApplied: async (id) => applied.includes(id),
      addAppliedJob: async (id, c) => { if (applied.includes(id)) return { added: false }; applied.push(id); if (c) daily++; return { added: true }; },
      unmarkAppliedJob: async (id, c) => { const i = applied.indexOf(id); if (i < 0) return { removed: false }; applied.splice(i, 1); if (c) daily = Math.max(0, daily - 1); return { removed: true }; },
      getDailyCount: async () => daily,
      getAppliedJobs: async () => [...applied],
    };
    const setApplied = (list) => { applied.length = 0; (list || []).forEach(x => applied.push(x)); };
    const state = () => ({ applied: [...applied], daily });

    let applyResults = [];
    const calls = [];
    ctx.BossApply = {
      init: async () => {}, stop: async () => {},
      applyOne: async (c) => { calls.push(c.jobId); return applyResults[calls.length - 1] || { success: true }; },
    };
    ctx.BossJdScanner = { stop: async () => {} };

    vm.runInContext(AUTO_JS, ctx, { filename: 'auto-pilot.js' });
    const AP = vm.runInContext('BossAutoPilot', ctx);
    AP.MAX_HARD_TIMEOUT = 60000;

    const mkCards = (n) => Array.from({ length: n }, (_, i) => ({
      jobId: 'j' + i, title: '岗位' + i, matched: true, needsDeepScan: false, applied: false,
    }));

    function setup(cards, opts = {}) {
      calls.length = 0;
      if (!opts.keep) {
        setApplied(opts.applied || []);
        daily = opts.daily !== undefined ? opts.daily : 0;
      }
      AP.isRunning = false; AP.stopRequested = false; AP.state = null;
      AP.hooks = {
        getCards: async () => cards,
        rescan: async () => {}, deepScan: async () => {},
        log: () => {}, progress: () => {}, onFinish: () => {},
      };
      AP.nextPage = async () => false;
    }

    // ★ intervalMin 必须给非 0：randomInterval 里是 (intervalMin || 3)，传 0 会被当成 3 秒
    const CFG = (extra = {}) => ({
      apply: { greeting: 'hi', intervalMin: 0.01, intervalMax: 0.01, maxPerSession: 0, dailyLimit: 0, ...extra },
    });

    /** 等自动驾驶跑完 */
    async function settle() {
      const t0 = Date.now();
      while (AP.isRunning && Date.now() - t0 < 15000) await sleep(20);
      await sleep(30);
    }

    // ---- D1：全部成功 ----
    applyResults = [{ success: true }, { success: true }, { success: true }];
    setup(mkCards(3), {});
    await AP.start(CFG());
    await settle();
    assert(calls.length === 3, 'D1 3 个都投了', String(calls.length));
    assert(state().applied.length === 3, 'D1 3 个都记入已投', JSON.stringify(state().applied));
    assert(state().daily === 3, 'D1 今日计数 = 3', String(state().daily));

    // ---- D2：超时 → 保留占坑，绝不重投 ----
    applyResults = [
      { success: true },
      { success: false, ambiguous: true, reason: '详情页处理超时（结果不明）' },
      { success: true },
    ];
    setup(mkCards(3), {});
    await AP.start(CFG());
    await settle();
    assert(calls.length === 3, 'D2 超时也要继续处理后面的岗位', String(calls.length));
    assert(state().applied.includes('j1') === true,
      'D2 超时（结果不明）→ 仍记为已投（占坑保留）✅', JSON.stringify(state().applied));
    assert(state().applied.length === 3, 'D2 3 个都在已投名单里', JSON.stringify(state().applied));

    // ---- D2b：再跑一轮，超时的那个不该被重投 ----
    setup(mkCards(3), { applied: ['j0', 'j1', 'j2'], daily: 3 });
    await AP.start(CFG());
    await settle();
    assert(calls.length === 0, 'D2b 第二轮：3 个全部跳过，一个都没重投 ✅', String(calls.length));

    // ---- D3：明确失败 → 回滚占坑 ----
    applyResults = [{ success: false, reason: '找不到「立即沟通」按钮' }];
    setup(mkCards(1), {});
    await AP.start(CFG());
    await settle();
    assert(state().applied.length === 0, 'D3 明确失败 → 回滚占坑（下次还能投）✅',
      JSON.stringify(state().applied));
    // 注意：每日额度的回滚由 storage.unmarkAppliedJob 负责，
    // 上面的独立用例用真实 storage.js 验证，这里不重复断言 stub 的行为。

    // D3 的每日额度回滚，用**真实 storage.js** 验证（stub 容易和实现漂移）
    {
      const { S } = bootStorage({ _schema: 6 });
      await S.addAppliedJob('z1', true);          // 占坑
      assert(await S.getDailyCount() === 1, 'D3 占坑后今日计数 = 1');
      await S.unmarkAppliedJob('z1');             // 明确失败 → 回滚
      assert(await S.getDailyCount() === 0, 'D3 明确失败 → 今日额度也退回（真实 storage）✅',
        String(await S.getDailyCount()));
      assert(await S.isApplied('z1') === false, 'D3 岗位记录也回滚了');
    }

    // ---- D4：每日上限拦截 ----
    applyResults = Array(10).fill({ success: true });
    setup(mkCards(10), {});
    await AP.start(CFG({ dailyLimit: 3 }));
    await settle();
    assert(calls.length === 3, 'D4 每日上限 3 → 只投 3 个就停', String(calls.length));
    assert(state().daily === 3, 'D4 今日计数 = 3', String(state().daily));
    const fin = AP.state && AP.state.finishReason;
    assert(fin === '今日投递已达上限', 'D4 结束原因 = 今日投递已达上限', String(fin));

    // ---- D5：已到上限时开场就停 ----
    setup(mkCards(5), { applied: [], daily: 3 });
    await AP.start(CFG({ dailyLimit: 3 }));
    await settle();
    assert(calls.length === 0, 'D5 今日已满 → 一个都不投', String(calls.length));

    // ---- D6：dailyLimit = 0 → 不限 ----
    applyResults = Array(6).fill({ success: true });
    setup(mkCards(6), {});
    await AP.start(CFG({ dailyLimit: 0 }));
    await settle();
    assert(calls.length === 6, 'D6 每日上限 0 = 不限 → 6 个全投', String(calls.length));
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m去重/每日上限测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m去重/每日上限测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
