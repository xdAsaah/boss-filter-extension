/**
 * salary-contacted-test.js — 薪资筛选（单位感知） + 已沟通过滤
 *
 * 背景（用户实测反馈）：
 *   1. 想找实习，但薪资筛选只有一个「K/月」区间。实习工资是 `150-300元/天`，
 *      拿「K/月」的阈值去比，15 比 150 小，永远筛不出正确结果。
 *   2. BOSS 的搜索推荐会反复推同一批岗位，聊过的岗位还会再冒出来。
 *      原来只有投递那一刻会跳过已投递，结果列表里照样出现。
 *
 * 覆盖：
 *   T1  parseSalary / detectSalaryUnit —— 单位识别（元/天 vs K/月 vs 判不出）
 *   T2  resolveSalaryUnit —— auto 跟随求职类型
 *   T3  日薪筛选：实习场景（100~400 元/天）
 *   T4  月薪筛选：全职场景（10~30K/月）
 *   T5  失败一律放行：薪资空 / 单位判不出 → 不淘汰
 *   T6  已沟通过滤：本地投递记录 / 详情页标记 / 开关关闭
 *   T7  配置迁移 v2 → v3：旧 { min, max } 搬进 month，日志字段补齐
 *   T8  jd-scanner.verifyApplied —— 详情页复核「是否已沟通」（含失败放行）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');
const SCANNER_JS = fs.readFileSync(path.join(ROOT, 'content', 'jd-scanner.js'), 'utf8');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');

let passed = 0, failed = 0;
const failures = [];
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; failures.push(label); console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

function bootFilter(url = 'https://www.zhipin.com/web/geek/jobs?query=agent') {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true, url,
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.console.warn = () => {};
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  return vm.runInContext('BossFilter', ctx);
}

/** 造一个真实结构的岗位卡片 */
function cardHtml({ title, salary = '', tags = [], company = '某公司', location = '杭州·余杭区', jid = '' }) {
  return `<li class="job-card-box"${jid ? ` data-jid="${jid}"` : ''}>
    <div class="job-info">
      <div class="job-title clearfix">
        <a href="/job_detail/${jid || 'x'}.html" class="job-name">${title}</a>
        <span class="job-salary">${salary}</span>
      </div>
      <ul class="tag-list">${tags.map(t => `<li>${t}</li>`).join('')}</ul>
    </div>
    <div class="job-card-footer">
      <a class="boss-info"><span class="boss-name">${company}</span></a>
      <span class="company-location">${location}</span>
    </div>
  </li>`;
}

/** 在指定 HTML 上解析 + 筛选，返回卡片数组 */
function runFilter(cardsSpec, cfgPatch, url) {
  const html = `<!DOCTYPE html><html><body><div class="job-list-box">${cardsSpec.join('')}</div></body></html>`;
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: url || 'https://www.zhipin.com/web/geek/jobs' });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  const F = vm.runInContext('BossFilter', ctx);

  F.config = Object.assign({
    enabled: true,
    keywords: { mode: 'or', include: [], exclude: [] },
    jobType: { enabled: false, value: 'intern' },
    companyBlacklist: [],
    hrActivity: { enabled: false, minLevel: 'any' },
    location: { enabled: false, cities: [], districts: [] },
    salary: { enabled: false, unit: 'auto', day: { min: 0, max: 0 }, month: { min: 0, max: 0 } },
    skipContacted: true,
    appliedJobs: [],
  }, cfgPatch || {});

  const cards = F.findJobCards().map(c => F.parseJobCard(c));
  F.filter(cards);
  return cards;
}

function bootStorage(initial) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { runScripts: 'outside-only' });
  const ctx = dom.getInternalVMContext();
  const store = Object.assign({}, initial);
  ctx.chrome = {
    storage: {
      sync: {
        get: (keys, cb) => {
          if (keys === null || keys === undefined) return cb(Object.assign({}, store));
          const r = {};
          (Array.isArray(keys) ? keys : [keys]).forEach(k => { r[k] = store[k] !== undefined ? store[k] : null; });
          cb(r);
        },
        set: (obj, cb) => { Object.assign(store, obj); cb && cb(); },
      },
    },
  };
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  return { Storage: vm.runInContext('Storage', ctx), store };
}

(async () => {

  // ---------- T1 薪资单位识别 ----------
  console.log('\n【T1】薪资文本 → 数值 + 单位');
  {
    const F = bootFilter();
    const cases = [
      ['150-300元/天', 150, 300, 'day', '实习日薪'],
      ['200元/天', 200, 200, 'day', '单值日薪'],
      ['15-25K', 15, 25, 'month', 'K 月薪'],
      ['15-25K·16薪', 15, 25, 'month', '带几薪'],
      ['15000-25000元/月', 15, 25, 'month', '绝对月薪归一成 K'],
      ['25元/小时', 25, 25, 'hour', '时薪'],
      ['面议', 0, 0, 'unknown', '谈不出来'],
      ['', 0, 0, 'unknown', '空文本'],
    ];
    for (const [text, min, max, unit, desc] of cases) {
      const got = F.parseSalary(text);
      const ok = got.min === min && got.max === max && got.unit === unit;
      assert(ok, `${desc}：「${text}」→ ${min}-${max} ${unit}`,
        `实际 ${got.min}-${got.max} ${got.unit}`);
    }
  }

  // ---------- T1b 卡片解析：没有薪资时不能从标签里「抠」出假薪资 ----------
  console.log('\n【T1b】卡片薪资字段为空时，不能被「1-3年 / 5天/周」污染');
  {
    const cards = runFilter([
      cardHtml({ title: 'Agent 研发工程师', salary: '', tags: ['1-3年', '本科'] }),
      cardHtml({ title: 'AI agent 实习生', salary: '', tags: ['5天/周', '3个月'] }),
    ], {});
    assert(cards[0].salary.min === 0 && cards[0].salary.max === 0,
      '「1-3年」不会被当成薪资 1-3', JSON.stringify(cards[0].salary));
    assert(cards[0].salaryText === '', 'salaryText 保持为空', JSON.stringify(cards[0].salaryText));
    assert(cards[1].salary.unit === 'unknown' && cards[1].salary.min === 0,
      '「5天/周」不会被当成日薪', JSON.stringify(cards[1].salary));

    // 薪资筛选开启时，这些卡必须放行（失败不误杀）
    const cards2 = runFilter([
      cardHtml({ title: 'Agent 研发', salary: '', tags: ['1-3年'] }),
    ], { salary: { enabled: true, unit: 'day', day: { min: 100, max: 400 }, month: { min: 0, max: 0 } } });
    assert(cards2[0].matched === true, '薪资解析不出 + 已开日薪筛选 → 放行 ✅', cards2[0].matchReason);
  }

  // ---------- T2 auto 跟随求职类型 ----------
  console.log('\n【T2】薪资单位 auto 跟随求职类型');
  {
    const F = bootFilter();
    const mk = (unit, jt) => ({ jobType: jt, salary: { enabled: true, unit, day: {}, month: {} } });
    assert(F.resolveSalaryUnit(mk('auto', { enabled: true, value: 'intern' })) === 'day', 'auto + 只要实习 → 日薪');
    assert(F.resolveSalaryUnit(mk('auto', { enabled: true, value: 'fulltime' })) === 'month', 'auto + 只要全职 → 月薪');
    assert(F.resolveSalaryUnit(mk('auto', { enabled: false, value: 'intern' })) === 'month', 'auto + 类型未开 → 月薪');
    assert(F.resolveSalaryUnit(mk('day', { enabled: true, value: 'fulltime' })) === 'day', '显式选日薪 → 不被求职类型覆盖');
  }

  // ---------- T3 日薪筛选（实习场景，用户要的「几百到几百一天」） ----------
  console.log('\n【T3】实习场景：只留 100~400 元/天');
  {
    const cards = runFilter([
      cardHtml({ title: 'AI agent 开发实习生', salary: '150-300元/天', tags: ['5天/周'] }),
      cardHtml({ title: '大模型实习生', salary: '200-400元/天', tags: ['4天/周'] }),
      cardHtml({ title: '低薪实习', salary: '50-80元/天', tags: ['3天/周'] }),
      cardHtml({ title: '高价实习', salary: '500-600元/天', tags: ['5天/周'] }),
      cardHtml({ title: '月薪岗', salary: '20-35K', tags: ['3-5年'] }),
      cardHtml({ title: '薪资没写', salary: '', tags: ['本科'] }),
    ], {
      jobType: { enabled: true, value: 'intern' },
      _serverJobType: '1902',           // 服务端已按实习筛，本地类型判定不淘汰
      salary: { enabled: true, unit: 'auto', day: { min: 100, max: 400 }, month: { min: 0, max: 0 } },
    });

    const byTitle = {};
    cards.forEach(c => { byTitle[c.title] = c; });

    assert(byTitle['AI agent 开发实习生'].matched === true, '150-300 元/天 → 通过 ✅');
    assert(byTitle['大模型实习生'].matched === true, '200-400 元/天 → 通过（刚好压上限）✅');
    assert(byTitle['低薪实习'].matched === false, '50-80 元/天 → 淘汰（低于下限）');
    assert(/低于下限/.test(byTitle['低薪实习'].matchReason), '淘汰原因写明「低于下限」', byTitle['低薪实习'].matchReason);
    assert(byTitle['高价实习'].matched === false, '500-600 元/天 → 淘汰（高于上限）');
    assert(/高于上限/.test(byTitle['高价实习'].matchReason), '淘汰原因写明「高于上限」', byTitle['高价实习'].matchReason);
    assert(byTitle['月薪岗'].matched === false, '20-35K → 淘汰（单位不符：要日薪）');
    assert(/单位不符/.test(byTitle['月薪岗'].matchReason), '淘汰原因写明「单位不符」', byTitle['月薪岗'].matchReason);
    assert(byTitle['薪资没写'].matched === true, '薪资为空 → 放行（失败不误杀）✅');
  }

  // ---------- T4 月薪筛选（全职场景） ----------
  console.log('\n【T4】全职场景：只留 10~30K/月');
  {
    const cards = runFilter([
      cardHtml({ title: 'Agent 工程师', salary: '20-35K', tags: ['3-5年'] }),
      cardHtml({ title: '初级 Agent 开发', salary: '5-8K', tags: ['1-3年'] }),
      cardHtml({ title: '实习岗', salary: '150-300元/天', tags: ['5天/周'] }),
    ], {
      jobType: { enabled: true, value: 'fulltime' },
      salary: { enabled: true, unit: 'auto', day: { min: 100, max: 400 }, month: { min: 10, max: 30 } },
    });
    const byTitle = {};
    cards.forEach(c => { byTitle[c.title] = c; });

    assert(byTitle['Agent 工程师'].matched === true, '20-35K → 通过（下限 20 在区间内）✅');
    assert(byTitle['初级 Agent 开发'].matched === false, '5-8K → 淘汰（低于 10K）');
    assert(byTitle['实习岗'].matched === false, '日薪岗 → 淘汰（单位不符：要月薪）');
  }

  // ---------- T5 旧结构兼容 ----------
  console.log('\n【T5】兼容 v2 旧结构 { min, max }（语义 K/月）');
  {
    const F = bootFilter();
    const lim = F.salaryLimits({ salary: { enabled: true, min: 12, max: 40 } }, 'month');
    assert(lim.min === 12 && lim.max === 40, '旧结构被当作月薪阈值', `实际 ${lim.min}-${lim.max}`);
    const lim2 = F.salaryLimits({ salary: { enabled: true, min: 12, max: 40 } }, 'day');
    assert(lim2.min === 0 && lim2.max === 0, '日薪侧没有阈值 → 不筛', `实际 ${lim2.min}-${lim2.max}`);

    const cards = runFilter([
      cardHtml({ title: 'Agent 工程师', salary: '25-40K', tags: ['3-5年'] }),
    ], { salary: { enabled: true, min: 30, max: 60 } }, 'https://www.zhipin.com/web/geek/jobs');
    // 岗位最低 25K < 要求下限 30K → 淘汰（旧实现用上限 40 比较，会误放行）
    assert(cards[0].matched === false, '旧结构下 25-40K 低于 30K 下限 → 淘汰');
  }

  // ---------- T6 已沟通过滤 ----------
  console.log('\n【T6】已沟通过滤');
  {
    // 6a 本地记录
    const cards = runFilter([
      cardHtml({ title: '聊过的 Agent 实习', salary: '150-300元/天', jid: 'J001' }),
      cardHtml({ title: '没聊过的 Agent 实习', salary: '150-300元/天', jid: 'J002' }),
    ], { appliedJobs: ['J001'] });
    assert(cards[0].matched === false, '在本地投递记录里的岗位 → 淘汰');
    assert(/已沟通过/.test(cards[0].matchReason), '淘汰原因写明「已沟通过」', cards[0].matchReason);
    assert(cards[1].matched === true, '不在记录里的岗位 → 保留 ✅');

    // 6b 关掉开关 → 不淘汰
    const cards2 = runFilter([
      cardHtml({ title: '聊过的 Agent 实习', salary: '150-300元/天', jid: 'J001' }),
    ], { appliedJobs: ['J001'], skipContacted: false });
    assert(cards2[0].matched === true, '关闭已沟通过滤后 → 不再淘汰', cards2[0].matchReason);

    // 6c 详情页标记（card.applied）
    const F = bootFilter();
    assert(F.isContacted({ jobId: 'X', applied: true }, { appliedJobs: [] }) === true, '详情页标记 applied=true → 判为已沟通');
    assert(F.isContacted({ jobId: 'X' }, { appliedJobs: [] }) === false, '无标记 + 无记录 → 未沟通');
    assert(F.isContacted({ jobId: 'X' }, { appliedJobs: ['X'] }) === true, '本地记录命中 → 已沟通');

    const cards3 = runFilter([
      cardHtml({ title: '手动聊过的岗位', salary: '150-300元/天', jid: 'J009' }),
    ], {});
    cards3[0].applied = true;          // 模拟详情页复核结果
    const F3 = bootFilter();
    F3.config = {
      enabled: true,
      keywords: { mode: 'or', include: [], exclude: [] },
      jobType: { enabled: false, value: 'intern' },
      companyBlacklist: [], hrActivity: { enabled: false, minLevel: 'any' },
      location: { enabled: false, cities: [], districts: [] },
      salary: { enabled: false, unit: 'auto', day: {}, month: {} },
      skipContacted: true, appliedJobs: [],
    };
    F3.applyFilter(cards3[0], F3.config);
    assert(cards3[0].matched === false, '详情页复核标记后 → 被淘汰');
    assert(/详情页/.test(cards3[0].matchReason), '原因标明来自详情页标记', cards3[0].matchReason);
  }

  // ---------- T7 配置迁移 v2 → v3 ----------
  console.log('\n【T7】配置迁移 v2 → v3');
  {
    const { Storage, store } = bootStorage({
      keywords: { mode: 'or', include: ['agent'], exclude: [] },
      salary: { enabled: true, min: 10, max: 50 },
    });
    const cfg = await Storage.getConfig();
    assert(cfg.salary.month.min === 10 && cfg.salary.month.max === 50,
      '旧 { min:10, max:50 } 搬进 salary.month', JSON.stringify(cfg.salary.month));
    assert(cfg.salary.day && cfg.salary.day.min === 100, '日薪默认区间补齐（100）', JSON.stringify(cfg.salary.day));
    assert(cfg.salary.unit === 'both', '薪资单位默认 both（两套区间同时生效）', cfg.salary.unit);
    assert(cfg.salary.min === undefined && cfg.salary.max === undefined, '扁平旧字段已清理');
    assert(cfg.skipContacted === true, '已沟通过滤默认开启');
    assert(cfg.checkDetailApplied === false, '详情页复核默认关闭（避免默认变慢）');
    assert(store._schema === Storage.SCHEMA, '迁移标记写回存储');

    const cfg2 = await Storage.getConfig();
    assert(cfg2.salary.month.min === 10 && cfg2.salary.day.min === 100, '重复读取结果稳定');

    // 新结构不要再被迁移覆盖
    const { Storage: S2 } = bootStorage({
      _schema: Storage.SCHEMA,
      salary: { enabled: true, unit: 'day', day: { min: 200, max: 500 }, month: { min: 5, max: 9 } },
    });
    const c3 = await S2.getConfig();
    assert(c3.salary.day.min === 200 && c3.salary.month.min === 5, '已是新结构 → 原样保留',
      `${c3.salary.day.min}/${c3.salary.month.min}`);
  }

  // ---------- T8 详情页「已沟通」复核 ----------
  console.log('\n【T8】jd-scanner.verifyApplied —— 详情页复核');
  {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      runScripts: 'outside-only', pretendToBeVisual: true,
      url: 'https://www.zhipin.com/web/geek/jobs',
    });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
    dom.window.console.warn = () => {};

    const PAGES = {
      'https://www.zhipin.com/job_detail/a.html': '<div class="side-popper">已投递</div><div class="job-sec-text">JD</div>',
      'https://www.zhipin.com/job_detail/b.html': '<a class="btn btn-startchat">继续沟通</a><div class="job-sec-text">JD</div>',
      'https://www.zhipin.com/job_detail/c.html': '<a class="btn btn-startchat">立即沟通</a><div class="job-sec-text">JD</div>',
      'https://www.zhipin.com/job_detail/d.html': '__THROW__',
    };
    let fetchCount = 0;
    ctx.fetch = (url) => {
      fetchCount++;
      if (PAGES[url] === '__THROW__') return Promise.reject(new Error('network down'));
      if (!PAGES[url]) return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') });
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(PAGES[url]) });
    };

    vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
    vm.runInContext(SCANNER_JS, ctx, { filename: 'jd-scanner.js' });
    const Sc = vm.runInContext('BossJdScanner', ctx);
    Sc.randomInterval = () => 1;    // 测试里别真的等 1 秒

    const cards = [
      { jobId: 'a', title: '已投递岗', jobDetailUrl: 'https://www.zhipin.com/job_detail/a.html' },
      { jobId: 'b', title: '继续沟通岗', jobDetailUrl: 'https://www.zhipin.com/job_detail/b.html' },
      { jobId: 'c', title: '可投岗', jobDetailUrl: 'https://www.zhipin.com/job_detail/c.html' },
      { jobId: 'd', title: '请求失败岗', jobDetailUrl: 'https://www.zhipin.com/job_detail/d.html' },
      { jobId: 'e', title: '404 岗', jobDetailUrl: 'https://www.zhipin.com/job_detail/e.html' },
    ];

    const contacted = await Sc.verifyApplied(cards);
    const ids = contacted.map(c => c.jobId).sort().join(',');

    assert(fetchCount === 5, '每个岗位只请求一次详情页', '实际 ' + fetchCount);
    assert(ids === 'a,b', '.side-popper「已投递」+「继续沟通」都被判为已沟通', '实际 ' + ids);
    assert(cards[2].applied === false, '「立即沟通」→ 未沟通 ✅');
    assert(cards[3].applied === undefined, '请求失败 → 不改判（失败放行，不误杀）✅');
    assert(cards[4].applied === undefined, 'HTTP 404 → 不改判', String(cards[4].applied));
  }

  // ---------- T9 深扫时发现「已投递」→ 直接剔除 ----------
  console.log('\n【T9】深扫读到「已投递」→ 立刻判为已沟通');
  {
    const mkCtx = (html) => {
      const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        runScripts: 'outside-only', pretendToBeVisual: true,
        url: 'https://www.zhipin.com/web/geek/jobs',
      });
      const c = dom.getInternalVMContext();
      dom.window.console.log = () => {};
      dom.window.console.warn = () => {};
      c.fetch = () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(html) });
      vm.runInContext(FILTER_JS, c, { filename: 'filter.js' });
      vm.runInContext(SCANNER_JS, c, { filename: 'jd-scanner.js' });
      return { F: vm.runInContext('BossFilter', c), Sc: vm.runInContext('BossJdScanner', c) };
    };

    const appliedHtml = '<div class="side-popper">已投递</div><div class="job-sec-text">这里是足够长的岗位描述内容，用来通过长度判断，关键词 agent 也在里面。</div>';
    const openHtml = '<a class="btn btn-startchat">立即沟通</a><div class="job-sec-text">这里是足够长的岗位描述内容，用来通过长度判断，关键词 agent 也在里面。</div>';

    // 9a 开关打开 → 剔除
    {
      const { F, Sc } = mkCtx(appliedHtml);
      Sc.randomInterval = () => 1;
      F.config = { skipContacted: true, keywords: { mode: 'or', include: ['agent'] } };
      const card = { jobId: 'x', title: '聊过的岗', jobDetailUrl: 'https://www.zhipin.com/job_detail/x.html', matched: false, needsDeepScan: true, allText: '' };
      await Sc.deepScan([card], () => {}, () => {});
      assert(card.matched === false && card.needsDeepScan === false, '已投递岗不再保持「待扫描」状态');
      assert(/已沟通过/.test(card.matchReason), '淘汰原因写明「已沟通过」', card.matchReason);
    }

    // 9b 开关关闭 → 保持原判（不因为已沟通而剔除）
    {
      const { F, Sc } = mkCtx(openHtml);
      Sc.randomInterval = () => 1;
      F.config = { skipContacted: true, keywords: { mode: 'or', include: ['agent'] } };
      const card = { jobId: 'y', title: '可投岗', jobDetailUrl: 'https://www.zhipin.com/job_detail/y.html', matched: false, needsDeepScan: true, allText: '' };
      await Sc.deepScan([card], () => {}, () => {});
      assert(card.applied === false, '「立即沟通」→ applied=false');
      assert(card.matched === true, '关键词命中 → 正常匹配 ✅', card.matchReason);
    }
  }

  // ---------- 收尾 ----------
  console.log('\n' + '-'.repeat(56));
  if (failed === 0) {
    console.log(`\x1b[32m全部通过：${passed} 项断言\x1b[0m`);
  } else {
    console.log(`\x1b[31m${failed} 项失败 / 共 ${passed + failed} 项\x1b[0m`);
    failures.forEach(f => console.log('   · ' + f));
  }
  process.exit(failed === 0 ? 0 : 1);
})();
