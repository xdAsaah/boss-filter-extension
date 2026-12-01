/**
 * headhunter-location-test.js — 「过滤猎头」+「地点只限实习」测试
 *
 * 背景：
 *   1. 用户要求把「猎头」从「外包」里拆出来，做成独立开关（默认开）。
 *      外包 = 你去甲方驻场、合同签在外包公司；
 *      猎头 = 中介替甲方招人，岗位其实是甲方的。
 *   2. 用户希望实习岗限制地点（要通勤），全职岗不限地点（可投外地/远程）。
 *      新增 location.internOnly 选项。
 *
 * 覆盖：
 *   A. 猎头识别（特征词 / 知名公司 / 不误杀 / 与外包互不干扰）
 *   B. 猎头过滤开关行为
 *   C. 地点限制只对实习岗：实习必查、全职跳过、判不出跳过
 *   D. 服务端已按实习筛选时，unknown 也按实习处理（关键边界）
 *   E. 配置默认值与迁移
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

function boot(html) {
  const dom = new JSDOM(html || '<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  return vm.runInContext('BossFilter', ctx);
}

const CARD = (company, title = 'Agent 工程师', tag = '经验不限') => `
<li class="job-card-box">
  <div class="job-info">
    <div class="job-title"><a class="job-name" href="/job_detail/${encodeURIComponent(company)}.html">${title}</a>
      <span class="job-salary"></span></div>
    <ul class="tag-list"><li>${tag}</li><li>本科</li></ul>
  </div>
  <div class="job-card-footer">
    <a class="boss-info"><span class="boss-name">${company}</span></a>
    <span class="company-location"> 杭州·西湖区 </span>
  </div>
</li>`;

const BASE = {
  enabled: true,
  keywords: { mode: 'or', include: [], exclude: [] },
  companyBlacklist: [],
  excludeOutsourcing: false,   // 关掉外包，单独测猎头
  excludeHeadhunter: true,
  jobType: { enabled: false },
  hrActivity: { enabled: false, minLevel: 'any' },
  location: { enabled: false, cities: [], districts: [], internOnly: false },
  salary: { enabled: false },
  skipContacted: false,
  experience: { enabled: false, values: [] },
};

(async () => {
  // ============================================================
  console.log('\n【A】猎头识别');
  {
    const F = boot();

    // 特征词
    for (const [name, want] of [
      ['某某猎头服务有限公司', '猎头'],
      ['XX人才寻访中心', '人才寻访'],
      ['专业招聘服务公司', '招聘服务'],
      ['人才推荐工作室', '人才推荐'],
    ]) {
      const hit = F.detectHeadhunter(name);
      assert(hit === want || (hit && name.includes(hit)), `特征词：${name} → 「${hit}」`, hit || '(未命中)');
    }

    // 知名猎头公司
    for (const name of ['锐仕方达', '科锐国际', '万宝盛华', '任仕达', '米高蒲志', '瀚纳仕', '光辉国际']) {
      const hit = F.detectHeadhunter(name);
      assert(!!hit, `知名猎头：${name} → 「${hit}」`, hit || '(未命中)');
    }

    // 不误杀正经公司
    for (const name of ['阿里巴巴', '字节跳动', '腾讯科技', '杭州零码软件', '大疆创新', '中软国际']) {
      assert(F.detectHeadhunter(name) === '', `不误杀（猎头）：${name}`, F.detectHeadhunter(name));
    }

    // ★ 两套规则互不干扰：外包表里没有「猎头」，猎头表里没有「外包」
    assert(F.detectOutsourcing('锐仕方达猎头') === '' || !F.detectOutsourcing('锐仕方达猎头').includes('猎头'),
      '外包规则不再把「猎头」算进去', F.detectOutsourcing('锐仕方达猎头'));
    assert(F.detectHeadhunter('中软国际') === '', '猎头规则不把外包公司算进去', F.detectHeadhunter('中软国际'));

    // 空值
    assert(F.detectHeadhunter('') === '', '空公司名 → 不判猎头');
    assert(F.detectHeadhunter(null) === '', 'null → 不判猎头');
  }

  // ============================================================
  console.log('\n【B】猎头过滤开关');
  {
    const html = `<!DOCTYPE html><html><body><ul>
      ${CARD('阿里巴巴', '正常岗')}
      ${CARD('锐仕方达', '猎头岗')}
      ${CARD('XX猎头服务有限公司', '猎头岗2')}
    </ul></body></html>`;

    // 开（默认）
    {
      const F = boot(html);
      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = { ...BASE, excludeHeadhunter: true };
      F.filter(cards);
      const by = t => cards.find(c => c.title === t);
      assert(by('正常岗').matched === true, '正经公司 → 保留');
      assert(by('猎头岗').matched === false, '猎头公司 → 淘汰');
      assert(/过滤猎头/.test(by('猎头岗').matchReason), '淘汰原因写明「过滤猎头」', by('猎头岗').matchReason);
      assert(/锐仕方达/.test(by('猎头岗').matchReason), '原因里带公司名', by('猎头岗').matchReason);
      assert(by('猎头岗2').matched === false, '特征词命中的猎头 → 淘汰');
    }

    // 关
    {
      const F = boot(html);
      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = { ...BASE, excludeHeadhunter: false };
      F.filter(cards);
      assert(cards.every(c => c.matched), '关掉猎头过滤 → 全部放行',
        cards.filter(c => !c.matched).map(c => c.title).join(','));
    }

    // 字段缺省 → 按默认开
    {
      const F = boot(html);
      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      const cfg = { ...BASE };
      delete cfg.excludeHeadhunter;
      F.config = cfg;
      F.filter(cards);
      assert(cards.find(c => c.title === '猎头岗').matched === false, '字段缺省 → 按默认过滤');
    }
  }

  // ============================================================
  console.log('\n【C】地点限制只对实习岗');
  {
    // 卡片：一个实习（日薪）、一个全职（月薪）、一个判不出
    const html = `<!DOCTYPE html><html><body><ul>
      <li class="job-card-box"><div class="job-info">
        <div class="job-title"><a class="job-name" href="/job_detail/a.html">实习岗</a>
          <span class="job-salary">200-300元/天</span></div>
        <ul class="tag-list"><li>经验不限</li></ul></div>
        <div class="job-card-footer"><a class="boss-info"><span class="boss-name">公司A</span></a>
        <span class="company-location"> 北京·朝阳区 </span></div></li>

      <li class="job-card-box"><div class="job-info">
        <div class="job-title"><a class="job-name" href="/job_detail/b.html">全职岗</a>
          <span class="job-salary">20-30K</span></div>
        <ul class="tag-list"><li>1-3年</li></ul></div>
        <div class="job-card-footer"><a class="boss-info"><span class="boss-name">公司B</span></a>
        <span class="company-location"> 上海·浦东新区 </span></div></li>

      <li class="job-card-box"><div class="job-info">
        <div class="job-title"><a class="job-name" href="/job_detail/c.html">判不出岗</a>
          <span class="job-salary"></span></div>
        <ul class="tag-list"><li>本科</li></ul></div>
        <div class="job-card-footer"><a class="boss-info"><span class="boss-name">公司C</span></a>
        <span class="company-location"> 深圳·南山区 </span></div></li>
    </ul></body></html>`;

    // 地点要杭州，internOnly = true
    {
      const F = boot(html);
      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = {
        ...BASE,
        location: { enabled: true, cities: ['杭州'], districts: [], internOnly: true },
      };
      F.filter(cards);
      const by = t => cards.find(c => c.title === t);

      assert(by('实习岗').jobType === 'intern', '实习岗被判定为 intern', by('实习岗').jobType);
      assert(by('全职岗').jobType === 'fulltime', '全职岗被判定为 fulltime', by('全职岗').jobType);
      assert(by('判不出岗').jobType === 'unknown', '第三张判不出类型', by('判不出岗').jobType);

      assert(by('实习岗').matched === false, '实习岗在北京 → 地点不符，淘汰');
      assert(/地点不匹配/.test(by('实习岗').matchReason), '原因写明地点不匹配', by('实习岗').matchReason);
      assert(by('全职岗').matched === true, '全职岗在上海 → 不限地点，保留 ✅');
      assert(by('判不出岗').matched === true, '判不出的岗位 → 不限地点，保留（失败放行）✅');
      assert(by('全职岗').locationExempt === true, '全职岗标记 locationExempt');
    }

    // 关掉 internOnly → 所有岗位都按地点筛
    {
      const F = boot(html);
      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = {
        ...BASE,
        location: { enabled: true, cities: ['杭州'], districts: [], internOnly: false },
      };
      F.filter(cards);
      assert(cards.every(c => c.matched === false), 'internOnly=false → 三个都因地点不符淘汰',
        cards.map(c => c.title + ':' + c.matched).join(' '));
    }

    // 城市匹配时，实习岗保留
    {
      const F = boot(html.replace(/北京·朝阳区/, '杭州·西湖区'));
      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = {
        ...BASE,
        location: { enabled: true, cities: ['杭州'], districts: [], internOnly: true },
      };
      F.filter(cards);
      assert(cards.find(c => c.title === '实习岗').matched === true, '实习岗在杭州 → 保留');
    }
  }

  // ============================================================
  console.log('\n【D】服务端已按实习筛选时，unknown 也按实习处理');
  {
    // 卡片判不出类型（标题不含「实习」、薪资为空、标签无经验线索）
    const html = `<!DOCTYPE html><html><body><ul>
      <li class="job-card-box"><div class="job-info">
        <div class="job-title"><a class="job-name" href="/job_detail/x.html">Agent 工程师</a>
          <span class="job-salary"></span></div>
        <ul class="tag-list"><li>本科</li></ul></div>
        <div class="job-card-footer"><a class="boss-info"><span class="boss-name">公司X</span></a>
        <span class="company-location"> 北京·朝阳区 </span></div></li>
    </ul></body></html>`;

    const F = boot(html);
    const cards = F.findJobCards().map(c => F.parseJobCard(c));
    assert(cards[0].jobType === 'unknown', '前提：卡片判不出类型', cards[0].jobType);

    F.config = {
      ...BASE,
      _serverJobType: '1902',   // URL 已带 jobType=1902（实习）
      location: { enabled: true, cities: ['杭州'], districts: [], internOnly: true },
    };
    F.filter(cards);
    assert(cards[0].matched === false,
      '服务端已按实习筛 → unknown 也按实习检查地点，地点不符要淘汰 ✅',
      cards[0].matchReason);

    // 不带 jobType 参数时 → unknown 视为非实习 → 不限地点
    const F2 = boot(html);
    const cards2 = F2.findJobCards().map(c => F2.parseJobCard(c));
    F2.config = {
      ...BASE,
      location: { enabled: true, cities: ['杭州'], districts: [], internOnly: true },
    };
    F2.filter(cards2);
    assert(cards2[0].matched === true, '没有 jobType 参数 → unknown 不限地点，保留 ✅');
  }

  // ============================================================
  console.log('\n【E】配置默认值与迁移');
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
    assert(cfg.excludeHeadhunter === true, '默认过滤猎头', String(cfg.excludeHeadhunter));
    assert(cfg.excludeOutsourcing === true, '默认也排除外包（两个独立开关都开）');
    assert(cfg.location.internOnly === false, '地点「只限实习」默认关闭', String(cfg.location.internOnly));

    // 旧配置（schema 10）→ 迁移补上两个字段
    Object.assign(sync, {
      _schema: 10,
      apply: { greeting: 'hi', intervalMin: 1, intervalMax: 1, maxPerSession: 0, dailyLimit: 150, autoApplyAfterSearch: true },
      salary: { enabled: false, unit: 'both', day: { min: 0, max: 0 }, month: { min: 0, max: 0 } },
      keywords: { mode: 'or', include: [], exclude: [] },
      jobType: { enabled: false, value: 'intern' },
      experience: { enabled: true, values: ['101'] },
      location: { enabled: true, cities: ['杭州'], districts: [] },   // 没有 internOnly
      stats: { totalFiltered: 0, totalApplied: 0, lastUsed: null },
    });
    const cfg2 = await S.getConfig();
    assert(cfg2._schema === 13, 'schema 推进到 13', String(cfg2._schema));
    assert(cfg2.excludeHeadhunter === true, 'v10→v11：补上 excludeHeadhunter=true');
    assert(cfg2.location.internOnly === false, 'v10→v11：补上 location.internOnly=false');
    assert(cfg2.location.cities.join(',') === '杭州', '原有城市配置不丢');

    // 用户手动关掉过 → 迁移不覆盖
    Object.assign(sync, { _schema: 10, excludeHeadhunter: false, location: { enabled: true, cities: ['杭州'], districts: [], internOnly: true } });
    const cfg3 = await S.getConfig();
    assert(cfg3.excludeHeadhunter === false, '用户关掉的猎头开关保持关闭');
    assert(cfg3.location.internOnly === true, '用户开启的 internOnly 保持不变');
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m猎头/地点测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m猎头/地点测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
