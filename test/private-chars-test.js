/**
 * private-chars-test.js — BOSS 私用区数字字符归一化 + 无效卡片过滤
 *
 * 背景（真实用户数据里发现的 bug）：
 *   用户反馈「筛选结果里有没有不符合设置的岗位」，审计存储发现：
 *   1. 所有 salaryText 都是 "-元/天"，数字不见了 →
 *      parseSalary 返回 min=0 → checkSalary 直接放行 → **薪资筛选完全失效**
 *   2. 原因：BOSS 用自定义字体渲染数字，DOM 里存的是私用区字符
 *      U+E031~U+E03A 对应 0~9（实测确认）
 *   3. 结果里混进一条脏数据：jobId="职位描述_查看更多信息"、
 *      jobDetailUrl="javascript:;" —— 卡片选择器误命中详情面板
 *
 * 覆盖：
 *   A. normalizePrivateChars 映射正确（含真实样本）
 *   B. 修复后 parseSalary 能正确解析
 *   C. 修复后薪资筛选真正生效（能淘汰超范围的岗位）
 *   D. 无效卡片被淘汰
 *   E. 不误伤普通文本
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

/** 把 ASCII 数字串转成 BOSS 私用区字符（0xC031 + 数字） */
const PRIV = (s) => String(s).replace(/[0-9]/g, d => String.fromCharCode(0xE031 + Number(d)));

const BASE = {
  enabled: true,
  keywords: { mode: 'or', include: [], exclude: [] },
  companyBlacklist: [],
  excludeOutsourcing: false,
  excludeHeadhunter: false,
  jobType: { enabled: false },
  hrActivity: { enabled: false, minLevel: 'any' },
  location: { enabled: false, cities: [], districts: [], internOnly: false },
  salary: { enabled: false },
  skipContacted: false,
  experience: { enabled: false, values: [] },
  education: { enabled: false, level: 'bachelor' },
};

(async () => {
  // ============================================================
  console.log('\n【A】normalizePrivateChars 映射');
  {
    const F = boot();

    assert(F.normalizePrivateChars(PRIV('0')) === '0', 'U+E031 → 0');
    assert(F.normalizePrivateChars(PRIV('9')) === '9', 'U+E03A → 9');
    assert(F.normalizePrivateChars(PRIV('0123456789')) === '0123456789',
      '0-9 全部正确映射', F.normalizePrivateChars(PRIV('0123456789')));

    // 真实样本：U+E033 U+E031 U+E031 - U+E033 U+E036 U+E031 元/天  → 200-250元/天
    const real = PRIV('200') + '-' + PRIV('250') + '元/天';
    assert(F.normalizePrivateChars(real) === '200-250元/天', '真实薪资样本还原', F.normalizePrivateChars(real));

    // 不误伤：普通文本、中文、未知私用区字符
    assert(F.normalizePrivateChars('300-400元/天') === '300-400元/天', '普通文本不变');
    assert(F.normalizePrivateChars('') === '', '空串不变');
    assert(F.normalizePrivateChars(null) === '', 'null → 空串');
    const unknown = '\uE100';
    assert(F.normalizePrivateChars(unknown) === unknown, '未知私用区字符保持原样（不误伤）');
  }

  // ============================================================
  console.log('\n【B】修复后 parseSalary 能正确解析');
  {
    const F = boot();

    // 修复前：'-元/天' → min=0（失效）
    const broken = PRIV('200') + '-' + PRIV('250') + '元/天';
    const p1 = F.parseSalary(broken);
    assert(p1.min === 200 && p1.max === 250 && p1.unit === 'day',
      '私用区薪资 → 200-250 元/天', JSON.stringify(p1));

    const p2 = F.parseSalary(PRIV('150') + '-' + PRIV('300') + '元/天');
    assert(p2.min === 150 && p2.max === 300, '150-300 元/天', JSON.stringify(p2));

    // 月薪（K）也可能是私用区
    const p3 = F.parseSalary(PRIV('15') + '-' + PRIV('25') + 'K');
    assert(p3.min === 15 && p3.max === 25 && p3.unit === 'month',
      '私用区月薪 → 15-25K', JSON.stringify(p3));

    // 普通文本依然正常
    const p4 = F.parseSalary('300-400元/天');
    assert(p4.min === 300 && p4.max === 400, '普通文本照常解析', JSON.stringify(p4));
  }

  // ============================================================
  console.log('\n【C】修复后薪资筛选真正生效');
  {
    const F = boot();
    const cfg = { salary: { enabled: true, unit: 'both', day: { min: 250, max: 0 }, month: { min: 15, max: 40 } } };

    // 200-250：上限 250 正好够到 250 下限 → 通过（区间交集语义）
    const c1 = { salary: F.parseSalary(PRIV('200') + '-' + PRIV('250') + '元/天') };
    assert(F.checkSalary(c1, cfg).pass === true, '200-250 元/天 → 区间够到 250，通过');

    // 150-200：最高 200 够不到 250 → 淘汰
    const c1b = { salary: F.parseSalary(PRIV('150') + '-' + PRIV('200') + '元/天') };
    assert(F.checkSalary(c1b, cfg).pass === false, '150-200 元/天 → 够不到 250，淘汰');
    assert(/薪资低于下限/.test(F.checkSalary(c1b, cfg).reason), '淘汰原因写明薪资低于下限',
      F.checkSalary(c1b, cfg).reason);

    // 150-200：完全低于 250 → 淘汰
    const c2 = { salary: F.parseSalary(PRIV('150') + '-' + PRIV('200') + '元/天') };
    const r2 = F.checkSalary(c2, cfg);
    assert(r2.pass === false, '150-200 元/天 → 低于下限 250，淘汰 ✅（修复前会被放行）');
    assert(/低于下限/.test(r2.reason), '淘汰原因写明低于下限', r2.reason);

    // 300-400：通过
    const c3 = { salary: F.parseSalary(PRIV('300') + '-' + PRIV('400') + '元/天') };
    assert(F.checkSalary(c3, cfg).pass === true, '300-400 元/天 → 通过');

    // 月薪 10-12K < 15 → 淘汰
    const c4 = { salary: F.parseSalary(PRIV('10') + '-' + PRIV('12') + 'K') };
    assert(F.checkSalary(c4, cfg).pass === false, '月薪 10-12K → 低于下限 15，淘汰');

    // ★ 对照：修复前（不归一化）会怎样
    const raw = PRIV('150') + '-' + PRIV('200') + '元/天';
    const notNormalized = { min: 0, max: 0, unit: 'day' };   // 旧 parseSalary 对私用区的结果
    assert(F.checkSalary({ salary: notNormalized }, cfg).pass === true,
      '对照：min=0 时会被放行（这就是修复前的失效表现）');
  }

  // ============================================================
  console.log('\n【D】无效卡片被淘汰');
  {
    const html = `<!DOCTYPE html><html><body><ul>
      <li class="job-card-box"><div class="job-info">
        <div class="job-title"><a class="job-name" href="/job_detail/abc123.html">正常岗</a></div>
        <ul class="tag-list"><li>经验不限</li></ul></div>
        <div class="job-card-footer"><a class="boss-info"><span class="boss-name">公司A</span></a>
        <span class="company-location"> 杭州 </span></div></li>

      <li class="job-card-box"><div class="job-info">
        <div class="job-title"><a class="job-name" href="javascript:;">职位描述</a></div>
        <ul class="tag-list"><li>查看更多信息</li></ul></div>
        <div class="job-card-footer"><a class="boss-info"><span class="boss-name">查看更多信息</span></a>
        <span class="company-location"> 杭州 </span></div></li>
    </ul></body></html>`;

    const F = boot(html);
    const cards = F.findJobCards().map(c => F.parseJobCard(c));
    F.config = { ...BASE };
    F.filter(cards);

    const normal = cards.find(c => c.title === '正常岗');
    const bad = cards.find(c => c.title === '职位描述');
    assert(normal && normal.matched === true, '正常卡片 → 保留');
    if (bad) {
      assert(bad.matched === false, 'jobDetailUrl=javascript: 的卡片 → 淘汰');
      assert(/无效卡片/.test(bad.matchReason), '淘汰原因写明「无效卡片」', bad.matchReason);
    } else {
      assert(true, '（该卡片被判为无效，未进入解析）');
      assert(true, '（同上）');
    }
  }

  // ============================================================
  console.log('\n【E】端到端：私用区薪资 + 筛选项');
  {
    const html = `<!DOCTYPE html><html><body><ul>
      <li class="job-card-box"><div class="job-info">
        <div class="job-title"><a class="job-name" href="/job_detail/a1.html">低薪实习</a>
          <span class="job-salary">${PRIV('150')}-${PRIV('200')}元/天</span></div>
        <ul class="tag-list"><li>经验不限</li></ul></div>
        <div class="job-card-footer"><a class="boss-info"><span class="boss-name">公司A</span></a>
        <span class="company-location"> 杭州 </span></div></li>

      <li class="job-card-box"><div class="job-info">
        <div class="job-title"><a class="job-name" href="/job_detail/b1.html">高薪实习</a>
          <span class="job-salary">${PRIV('300')}-${PRIV('400')}元/天</span></div>
        <ul class="tag-list"><li>经验不限</li></ul></div>
        <div class="job-card-footer"><a class="boss-info"><span class="boss-name">公司B</span></a>
        <span class="company-location"> 杭州 </span></div></li>
    </ul></body></html>`;

    const F = boot(html);
    const cards = F.findJobCards().map(c => F.parseJobCard(c));
    F.config = { ...BASE, salary: { enabled: true, unit: 'both', day: { min: 250, max: 0 }, month: { min: 0, max: 0 } } };
    F.filter(cards);

    const low = cards.find(c => c.title === '低薪实习');
    const high = cards.find(c => c.title === '高薪实习');
    assert(low.salaryText === '150-200元/天', '薪资文本已归一化', low.salaryText);
    assert(low.matched === false, '日薪 150-200 < 250 → 淘汰 ✅');
    assert(high.matched === true, '日薪 300-400 → 保留 ✅');
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m私用区字符/无效卡片测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m私用区字符/无效卡片测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
