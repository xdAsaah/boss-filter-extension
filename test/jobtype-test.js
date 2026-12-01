/**
 * jobtype-test.js — 「求职类型」（实习 / 全职）判定与配置迁移测试
 *
 * 背景：用户之前把「实习」写进关键词，结果它被当成 JD 关键词去匹配，
 *       起不到「只要实习岗」的作用。现在改成独立的筛选条件：
 *       按薪资单位（元/天 vs K）+ 标签判定岗位性质。
 *
 * 覆盖：
 *   1. detectJobType 的判定规则（用真实页面见过的样本）
 *   2. 「只要实习」筛选时，全职岗被淘汰、判不出的放行
 *   3. 配置迁移：关键词里的「实习」自动搬到 jobType，并拆出搜索关键词
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');

let passed = 0, failed = 0;
const failures = [];
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; failures.push(label); console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

function bootFilter() {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.console.warn = () => {};
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  return vm.runInContext('BossFilter', ctx);
}

/** 造一个卡片 DOM（用真实 BOSS 结构） */
function cardHtml({ title, salary, tags = [], company = '某公司', location = '杭州·余杭区' }) {
  return `<li class="job-card-box">
    <div class="job-info">
      <div class="job-title clearfix">
        <a href="/job_detail/x.html" class="job-name">${title}</a>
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

function bootStorage(initial) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { runScripts: 'outside-only' });
  const ctx = dom.getInternalVMContext();
  const store = Object.assign({}, initial);
  ctx.chrome = {
    storage: {
      sync: {
        // keys=null 时返回全部（模拟真实 chrome.storage 行为）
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
  console.log('求职类型（实习/全职）测试\n');

  // ---------- T1 判定规则 ----------
  console.log('【T1】岗位类型判定（用真实页面见过的样本）');
  {
    const F = bootFilter();
    const cases = [
      [{ title: 'AI agent 开发实习生', salaryText: '150-300元/天', tags: ['5天/周', '3个月', '本科'] }, 'intern', '日薪 + 实习生'],
      [{ title: '算法实习生【AI agent】', salaryText: '150-300元/天', tags: ['4天/周', '3个月', '本科'] }, 'intern', '日薪'],
      [{ title: 'AI Agent 研发工程师', salaryText: '25-40K·16薪', tags: ['3-5年', '本科'] }, 'fulltime', 'K 月薪'],
      [{ title: 'Agent 工程师', salaryText: '20-35K', tags: ['经验不限', '本科'] }, 'fulltime', 'K 月薪'],
      [{ title: 'Agent开发实习生', salaryText: '', tags: ['5天/周', '2个月', '本科'] }, 'intern', '标题 + 标签'],
      [{ title: '某岗位', salaryText: '', tags: ['在校/应届', '本科'] }, 'intern', '在校/应届标签'],
      [{ title: '某岗位', salaryText: '', tags: ['1-3年', '本科'] }, 'fulltime', '年限标签'],
      [{ title: '某岗位', salaryText: '', tags: ['本科'] }, 'unknown', '信息不足 → unknown'],
    ];
    for (const [input, expect, desc] of cases) {
      const got = F.detectJobType(input);
      assert(got === expect, `${desc} → ${expect}`, `实际 ${got}`);
    }

    // 卡片解析要带上 jobType 字段
    const dom = new JSDOM(`<!DOCTYPE html><html><body><div class="job-list-box">
      ${cardHtml({ title: 'AI agent 开发实习生', salary: '150-300元/天', tags: ['5天/周', '本科'] })}
    </div></body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://www.zhipin.com/web/geek/jobs' });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
    vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
    const F2 = vm.runInContext('BossFilter', ctx);
    const cards = F2.findJobCards().map(c => F2.parseJobCard(c));
    assert(cards[0] && cards[0].jobType === 'intern', '卡片解析结果里带 jobType=intern',
      cards[0] ? String(cards[0].jobType) : 'no card');
  }

  // ---------- T2 「只要实习」筛选 ----------
  console.log('\n【T2】开启「只要实习」后的筛选结果');
  {
    const dom = new JSDOM(`<!DOCTYPE html><html><body><div class="job-list-box">
      ${cardHtml({ title: 'AI agent 开发实习生', salary: '150-300元/天', tags: ['5天/周', '本科'] })}
      ${cardHtml({ title: 'Agent 工程师', salary: '25-40K', tags: ['3-5年', '本科'] })}
      ${cardHtml({ title: 'Agent 研发', salary: '', tags: ['本科'] })}
    </div></body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://www.zhipin.com/web/geek/jobs' });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
    vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
    const F = vm.runInContext('BossFilter', ctx);

    F.config = {
      enabled: true,
      searchKeywords: ['agent'],
      keywords: { mode: 'or', include: ['agent'], exclude: [] },
      jobType: { enabled: true, value: 'intern' },
      companyBlacklist: [],
      hrActivity: { enabled: false, minLevel: 'any' },
      location: { enabled: false, cities: [], districts: [] },
      salary: { enabled: false, min: 0, max: 100 },
    };
    const cards = F.findJobCards().map(c => F.parseJobCard(c));
    F.filter(cards);

    const intern = cards.find(c => c.jobType === 'intern');
    const fulltime = cards.find(c => c.jobType === 'fulltime');
    const unknown = cards.find(c => c.jobType === 'unknown');

    assert(intern && intern.matched === true, '实习岗通过 ✅');
    assert(fulltime && fulltime.matched === false, '全职岗被淘汰 ✅');
    assert(fulltime && /不是实习岗/.test(fulltime.matchReason), '淘汰原因写着「不是实习岗」',
      fulltime ? fulltime.matchReason : '');
    assert(unknown && unknown.matched === true, '判不出类型的岗位放行（不误杀）✅');
  }

  // ---------- T2b 服务端已筛选 → 本地判定降级为不淘汰 ----------
  console.log('\n【T2b】URL 已带 jobType 参数时，本地判定只记录不淘汰');
  {
    const dom = new JSDOM(`<!DOCTYPE html><html><body><div class="job-list-box">
      ${cardHtml({ title: 'Agent 工程师', salary: '25-40K', tags: ['3-5年', '本科'] })}
      ${cardHtml({ title: 'AI agent 开发实习生', salary: '150-300元/天', tags: ['5天/周'] })}
    </div></body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://www.zhipin.com/web/geek/jobs?jobType=1902' });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
    vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
    const F = vm.runInContext('BossFilter', ctx);

    F.config = {
      enabled: true,
      searchKeywords: ['agent'],
      keywords: { mode: 'or', include: ['agent'], exclude: [] },
      jobType: { enabled: true, value: 'intern' },
      _serverJobType: '1902',          // ★ 本页 URL 已按实习服务端筛选
      companyBlacklist: [],
      hrActivity: { enabled: false, minLevel: 'any' },
      location: { enabled: false, cities: [], districts: [] },
      salary: { enabled: false, min: 0, max: 100 },
    };
    const cards = F.findJobCards().map(c => F.parseJobCard(c));
    F.filter(cards);

    const ft = cards.find(c => c.jobType === 'fulltime');
    assert(ft && ft.matched === true, '服务端已筛实习 → 月薪岗不再被本地误杀 ✅');
    assert(ft && ft.serverScreenedJobType === true, '卡片上标记了「服务端已筛选」');
  }

  // ---------- T3 配置迁移 ----------
  console.log('\n【T3】老配置迁移：关键词里的「实习」搬到求职类型');
  {
    const { Storage, store } = bootStorage({
      keywords: { mode: 'or', include: ['agent', '实习'], exclude: [] },
      companyBlacklist: ['示例公司A', '示例公司B', '示例公司C'],
      location: { enabled: true, cities: ['杭州'], districts: [] },
      stats: { totalFiltered: 0, totalApplied: 0, lastUsed: null },
    });

    const cfg = await Storage.getConfig();
    assert(cfg.jobType && cfg.jobType.enabled === true, '自动开启「求职类型」筛选');
    assert(cfg.jobType.value === 'intern', '类型判定为「实习」', cfg.jobType.value);
    assert(cfg.keywords.include.join(',') === 'agent', '「实习」已从关键词里移除',
      cfg.keywords.include.join(','));
    assert(cfg.searchKeywords.join(',') === 'agent', '搜索关键词 = agent（不含「实习」）',
      cfg.searchKeywords.join(','));
    assert(store._schema === Storage.SCHEMA, '迁移标记已写回存储（只跑一次）');

    // 再读一次不应重复改动
    const cfg2 = await Storage.getConfig();
    assert(cfg2.jobType.value === 'intern' && cfg2.searchKeywords.join(',') === 'agent', '重复读取结果稳定');

    // 用户手动设置过 searchKeywords 时不应被覆盖
    const { Storage: S2 } = bootStorage({
      _schema: Storage.SCHEMA,
      searchKeywords: ['大模型'],
      keywords: { mode: 'or', include: ['agent'], exclude: [] },
    });
    const c3 = await S2.getConfig();
    assert(c3.searchKeywords.join(',') === '大模型', '已有 searchKeywords 不被覆盖', c3.searchKeywords.join(','));
  }

  // ---------- T3b v3 → v4：投递上限默认值 50 → 0（不限）----------
  console.log('\n【T3b】老配置迁移：单次投递上限 50 → 0（不限）');
  {
    const { Storage } = bootStorage({
      _schema: 3,
      apply: { greeting: '你好', intervalMin: 3, intervalMax: 6, maxPerSession: 50 },
    });
    const cfg = await Storage.getConfig();
    assert(cfg.apply.maxPerSession === 0, '停在历史默认值 50 → 迁移为 0（不限）', String(cfg.apply.maxPerSession));

    const { Storage: S2 } = bootStorage({
      _schema: 3,
      apply: { greeting: '你好', intervalMin: 3, intervalMax: 6, maxPerSession: 20 },
    });
    const c2 = await S2.getConfig();
    assert(c2.apply.maxPerSession === 20, '用户自定义过的 20 保持不变', String(c2.apply.maxPerSession));

    const { Storage: S3 } = bootStorage({
      _schema: 3,
      apply: { greeting: '你好', intervalMin: 3, intervalMax: 6, maxPerSession: -5 },
    });
    const c3 = await S3.getConfig();
    assert(c3.apply.maxPerSession === 0, '非法值（负数）→ 0（不限）', String(c3.apply.maxPerSession));

    const { Storage: S4, store: st4 } = bootStorage({
      _schema: 3,
      apply: { greeting: '你好', intervalMin: 3, intervalMax: 6, maxPerSession: 'abc' },
    });
    const c4 = await S4.getConfig();
    assert(c4.apply.maxPerSession === 0, '非法值（非数字）→ 0（不限）', String(c4.apply.maxPerSession));
    assert(st4._schema === S4.SCHEMA, '迁移标记已推进到 v4');
  }

  // ---------- T4 不开启时不影响原有行为 ----------
  console.log('\n【T4】求职类型关闭时，不应影响筛选');
  {
    const dom = new JSDOM(`<!DOCTYPE html><html><body><div class="job-list-box">
      ${cardHtml({ title: 'AI agent 开发实习生', salary: '150-300元/天', tags: ['5天/周'] })}
      ${cardHtml({ title: 'Agent 工程师', salary: '25-40K', tags: ['3-5年'] })}
    </div></body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://www.zhipin.com/web/geek/jobs' });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
    vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
    const F = vm.runInContext('BossFilter', ctx);
    F.config = {
      enabled: true,
      keywords: { mode: 'or', include: ['agent'], exclude: [] },
      jobType: { enabled: false, value: 'intern' },
      companyBlacklist: [],
      hrActivity: { enabled: false, minLevel: 'any' },
      location: { enabled: false, cities: [], districts: [] },
      salary: { enabled: false, min: 0, max: 100 },
    };
    const cards = F.findJobCards().map(c => F.parseJobCard(c));
    F.filter(cards);
    assert(cards.filter(c => c.matched).length === 2, '关闭时两类岗位都保留', '实际 ' + cards.filter(c => c.matched).length);
  }

  console.log('\n' + '='.repeat(60));
  console.log(` 求职类型测试: \x1b[32m${passed} 通过\x1b[0m, ${failed} 失败`);
  if (failures.length) failures.forEach(f => console.log('   - ' + f));
  console.log('='.repeat(60));
  process.exit(failed > 0 ? 1 : 0);
})();
