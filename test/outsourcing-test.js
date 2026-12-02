/**
 * outsourcing-test.js — 「排除外包公司」与「投递间隔自定义」测试
 *
 * 背景：
 *   1. 用户要求加一个「排除外包 / 人力中介公司」选项，默认开启。
 *   2. 投递间隔改成用户自己填一个秒数（默认 1 秒），不再用 min-max 两个框。
 *
 * 覆盖：
 *   A. 外包识别规则（特征词 / 知名公司 / 不误杀正经公司）
 *   B. 筛选行为（默认开 → 淘汰；关掉 → 放行）
 *   C. 配置默认值与迁移
 *   D. 间隔单值语义（保存时 min=max）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');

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
  dom.window.console.warn = () => {};
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  return {
    dom, ctx,
    F: vm.runInContext('BossFilter', ctx),
    patterns: vm.runInContext('OUTSOURCING_PATTERNS', ctx),
    companies: vm.runInContext('OUTSOURCING_COMPANIES', ctx),
  };
}

const CARD = (company, title = 'Agent 工程师') => `
<li class="job-card-box">
  <div class="job-info">
    <div class="job-title"><a class="job-name" href="/job_detail/${encodeURIComponent(company)}.html">${title}</a>
      <span class="job-salary"></span></div>
    <ul class="tag-list"><li>经验不限</li><li>本科</li></ul>
  </div>
  <div class="job-card-footer">
    <a class="boss-info"><span class="boss-name">${company}</span></a>
    <span class="company-location"> 杭州·西湖区 </span>
  </div>
</li>`;

const BASE_CFG = {
  enabled: true,
  keywords: { mode: 'or', include: [], exclude: [] },
  companyBlacklist: [],
  jobType: { enabled: false },
  hrActivity: { enabled: false, minLevel: 'any' },
  location: { enabled: false, cities: [], districts: [] },
  salary: { enabled: false },
  skipContacted: false,
  experience: { enabled: false, values: [] },
};

(async () => {
  // ============================================================
  console.log('\n【A】外包识别规则');
  {
    const { F } = bootFilter();

    // 特征词命中（★ 猎头已拆成独立开关，不在这里测，见 headhunter-test.js）
    const 特征 = [
      ['某某信息技术外包有限公司', '外包'],
      ['上海蓝海人力资源有限公司', '人力'],
      ['诚联劳务派遣有限公司', '劳务'],
      ['XX人才服务集团', '人才服务'],
    ];
    for (const [name, want] of 特征) {
      const hit = F.detectOutsourcing(name);
      assert(hit === want || (hit && name.includes(hit)),
        `特征词命中：${name} → 「${hit}」`, hit || '(未命中)');
    }

    // 知名外包公司
    const 知名 = ['中软国际', '软通动力科技股份有限公司', '文思海辉', '博彦科技', '法本信息', '中电金信'];
    for (const name of 知名) {
      const hit = F.detectOutsourcing(name);
      assert(!!hit, `知名外包公司命中：${name} → 「${hit}」`, hit || '(未命中)');
    }

    // ★ 不能误杀正经公司
    const 正经 = ['阿里巴巴', '字节跳动', '腾讯科技', '杭州零码软件', '靖安科技', '如泽网络', '大疆创新'];
    for (const name of 正经) {
      assert(F.detectOutsourcing(name) === '', `不误杀：${name}`, F.detectOutsourcing(name));
    }

    // 空公司名 → 不判定（失败放行）
    assert(F.detectOutsourcing('') === '', '空公司名 → 不判外包');
    assert(F.detectOutsourcing(null) === '', 'null → 不判外包');
    assert(F.detectOutsourcing(undefined) === '', 'undefined → 不判外包');
  }

  // ============================================================
  console.log('\n【B】筛选行为');
  {
    const html = `<!DOCTYPE html><html><body><ul>
      ${CARD('阿里巴巴', '正常岗')}
      ${CARD('中软国际', '外包岗')}
      ${CARD('上海XX人力资源有限公司', '人力岗')}
    </ul></body></html>`;

    // B1：默认开 → 外包/人力被淘汰
    {
      const dom = new JSDOM(html, {
        runScripts: 'outside-only', pretendToBeVisual: true,
        url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
      });
      const ctx = dom.getInternalVMContext();
      dom.window.console.log = () => {}; dom.window.console.warn = () => {};
      vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
      vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
      const F = vm.runInContext('BossFilter', ctx);

      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = { ...BASE_CFG, excludeOutsourcing: true };
      F.filter(cards);

      const by = t => cards.find(c => c.title === t);
      assert(by('正常岗').matched === true, '正经公司 → 保留', by('正常岗').matchReason);
      assert(by('外包岗').matched === false, '知名外包公司 → 淘汰');
      assert(/排除外包公司/.test(by('外包岗').matchReason), '淘汰原因写明「排除外包公司」',
        by('外包岗').matchReason);
      assert(by('人力岗').matched === false, '人力中介 → 淘汰');
    }

    // B2：关掉开关 → 放行
    {
      const dom = new JSDOM(html, {
        runScripts: 'outside-only', pretendToBeVisual: true,
        url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
      });
      const ctx = dom.getInternalVMContext();
      dom.window.console.log = () => {}; dom.window.console.warn = () => {};
      vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
      vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
      const F = vm.runInContext('BossFilter', ctx);

      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = { ...BASE_CFG, excludeOutsourcing: false };
      F.filter(cards);
      assert(cards.every(c => c.matched), '关掉「排除外包」→ 全部放行',
        cards.filter(c => !c.matched).map(c => c.title).join(','));
    }

    // B3：没写这个字段的老配置 → 按默认（开）处理
    {
      const dom = new JSDOM(html, {
        runScripts: 'outside-only', pretendToBeVisual: true,
        url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
      });
      const ctx = dom.getInternalVMContext();
      dom.window.console.log = () => {}; dom.window.console.warn = () => {};
      vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
      vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
      const F = vm.runInContext('BossFilter', ctx);

      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      const cfg = { ...BASE_CFG };   // 没有 excludeOutsourcing 字段
      F.config = cfg;
      F.filter(cards);
      const by = t => cards.find(c => c.title === t);
      assert(by('外包岗').matched === false, '字段缺省 → 按默认开启处理（仍然淘汰）');
    }
  }

  // ============================================================
  console.log('\n【C】配置默认值与迁移');
  {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      runScripts: 'outside-only', url: 'https://www.zhipin.com/',
    });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
    const sync = {}, local = {};
    dom.window.chrome = {
      storage: {
        sync: {
          get: (k, cb) => cb(k === null ? { ...sync } : Object.fromEntries(
            [].concat(k).filter(x => x in sync).map(x => [x, sync[x]]))),
          set: (o, cb) => { Object.assign(sync, o); cb && cb(); },
        },
        local: {
          get: (k, cb) => cb({}),
          set: (o, cb) => { cb && cb(); },
        },
      },
    };
    vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
    const S = vm.runInContext('Storage', ctx);

    const cfg = await S.getConfig();
    assert(cfg.excludeOutsourcing === true, '默认开启「排除外包公司」', String(cfg.excludeOutsourcing));
    assert(cfg.apply.intervalMin === 1 && cfg.apply.intervalMax === 1,
      '默认间隔 1 秒', `${cfg.apply.intervalMin}-${cfg.apply.intervalMax}`);

    // 老配置（schema 8，没有 excludeOutsourcing）→ 迁移后补上 true
    Object.assign(sync, {
      _schema: 8,
      apply: { greeting: 'hi', intervalMin: 1, intervalMax: 1, maxPerSession: 0, dailyLimit: 200 },
      keywords: { mode: 'or', include: [], exclude: [] },
      jobType: { enabled: false, value: 'intern' },
      experience: { enabled: true, values: ['101', '108', '102', '103'] },
      salary: { enabled: false, unit: 'auto', day: { min: 0, max: 0 }, month: { min: 0, max: 0 } },
      stats: { totalFiltered: 0, totalApplied: 0, lastUsed: null },
    });
    const cfg2 = await S.getConfig();
    assert(cfg2.excludeOutsourcing === true, 'v8→v9 迁移：补上 excludeOutsourcing = true');
    assert(cfg2._schema === 15, 'schema 推进到 15', String(cfg2._schema));

    // 用户手动关掉过 → 不被迁移覆盖
    Object.assign(sync, { _schema: 8, excludeOutsourcing: false });
    const cfg3 = await S.getConfig();
    assert(cfg3.excludeOutsourcing === false, '用户关掉的开关在迁移时保留', String(cfg3.excludeOutsourcing));

    // 脏值（字符串）→ 归默认 true
    Object.assign(sync, { _schema: 9, excludeOutsourcing: 'yes' });
    const cfg4 = await S.getConfig();
    assert(cfg4.excludeOutsourcing === true, '脏值 "yes" → 归为 true', String(cfg4.excludeOutsourcing));
  }

  // ============================================================
  console.log('\n【D】间隔单值语义');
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

    // 用户填 5 秒 → min/max 都应是 5（固定间隔）
    const c1 = await S.updateConfig({ apply: { intervalMin: 5, intervalMax: 5 } });
    assert(c1.apply.intervalMin === 5 && c1.apply.intervalMax === 5, '填写 5 秒 → 5-5',
      `${c1.apply.intervalMin}-${c1.apply.intervalMax}`);

    // 老的范围配置（1-3）读出来仍是范围，筛选器按随机处理
    Object.assign(sync, { apply: { greeting: 'hi', intervalMin: 1, intervalMax: 3, maxPerSession: 0, dailyLimit: 200 } });
    const c2 = await S.getConfig();
    assert(c2.apply.intervalMin === 1 && c2.apply.intervalMax === 3,
      '老的范围配置保持原样（不强制收敛）', `${c2.apply.intervalMin}-${c2.apply.intervalMax}`);
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m外包/间隔设置测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m外包/间隔设置测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
