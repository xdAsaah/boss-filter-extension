/**
 * card-applied-mark-test.js — 识别列表卡片上的「已沟通」标记
 *
 * 背景：用户反馈「推荐的基本都投了」。
 * 根因是 appliedJobs 只记录**本插件投过的**，用户自己在 BOSS 上手动聊过的
 * 岗位完全不在里面 —— 于是这些岗位每次搜索都重新出现、又被投一次。
 *
 * BOSS 没有「只看未沟通」的 URL 参数（第三方油猴脚本也是自己维护列表），
 * 所以这里从**列表卡片本身**找「已沟通 / 已投递」标记。
 *
 * 保守策略：只在**短标签节点**上匹配，不用整卡文本 ——
 * JD 摘要里出现「沟通」二字太常见，整卡匹配会大面积误杀。
 *
 * 覆盖：
 *   A. 各种「已沟通」文案都能识别
 *   B. data-contact / data-chat 属性
 *   C. ★ 不误判：JD 摘要里出现「沟通」、标题里出现「沟通」
 *   D. 端到端：带标记的卡片被 applyFilter 淘汰，原因写明「页面已标记」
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
  const dom = new JSDOM(html, {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  return { F: vm.runInContext('BossFilter', ctx), dom };
}

/** 造一张卡片；extra 是额外的 HTML（放标记） */
function card({ title = 'AI Agent 开发工程师', extra = '', attrs = '', jd = '' } = {}) {
  return `<li class="job-card-box" ${attrs}>
    <div class="job-info">
      <div class="job-title">
        <a class="job-name" href="/job_detail/abc${Math.random().toString(36).slice(2, 8)}.html">${title}</a>
        <span class="job-salary">15-25K</span>
      </div>
      <ul class="tag-list"><li>1-3年</li><li>本科</li></ul>
      ${extra}
      ${jd ? `<div class="job-desc">${jd}</div>` : ''}
    </div>
    <div class="job-card-footer">
      <a class="boss-info"><span class="boss-name">某科技</span></a>
      <span class="company-location">杭州·西湖区</span>
    </div>
  </li>`;
}

(async () => {
  // ============================================================
  console.log('\n【A】各种「已沟通」文案');
  {
    const CASES = [
      ['<span class="tag">已沟通</span>', '已沟通'],
      ['<span>已投递</span>', '已投递'],
      ['<i class="status">继续沟通</i>', '继续沟通'],
      ['<em>已聊过</em>', '已聊过'],
      ['<b>沟通过</b>', '沟通过'],
      ['<label class="state-tag">已沟通</label>', 'label 标签'],
      ['<span class="chat-status">已沟通</span>', 'class 含 chat'],
    ];
    for (const [extra, note] of CASES) {
      const { F, dom } = boot(`<ul>${card({ extra })}</ul>`);
      const li = dom.window.document.querySelector('li');
      const p = F.parseJobCard(li);
      assert(p.applied === true, `识别「${note}」`, String(p.applied));
    }
  }

  // ============================================================
  console.log('\n【B】data-* 属性');
  {
    for (const [attrs, note] of [
      ['data-contact="1"', 'data-contact=1'],
      ['data-chat="true"', 'data-chat=true'],
    ]) {
      const { F, dom } = boot(`<ul>${card({ attrs })}</ul>`);
      const li = dom.window.document.querySelector('li');
      const p = F.parseJobCard(li);
      assert(p.applied === true, `识别 ${note}`, String(p.applied));
    }
  }

  // ============================================================
  console.log('\n【C】★ 不误判');
  {
    // 1) 普通卡片
    {
      const { F, dom } = boot(`<ul>${card()}</ul>`);
      const p = F.parseJobCard(dom.window.document.querySelector('li'));
      assert(p.applied === false, '普通卡片 → applied=false');
    }

    // 2) JD 摘要里出现「沟通」（整卡文本匹配会误判）
    {
      const { F, dom } = boot(`<ul>${card({
        jd: '岗位职责：负责与产品经理沟通需求，与客户沟通方案，需要良好的沟通能力。',
      })}</ul>`);
      const p = F.parseJobCard(dom.window.document.querySelector('li'));
      assert(p.applied === false, '★ JD 摘要含「沟通」二字 → 不误判', String(p.applied));
    }

    // 3) 标题里出现「沟通」
    {
      const { F, dom } = boot(`<ul>${card({ title: '沟通协作平台开发工程师' })}</ul>`);
      const p = F.parseJobCard(dom.window.document.querySelector('li'));
      assert(p.applied === false, '★ 标题含「沟通」→ 不误判', String(p.applied));
    }

    // 4) 长文本里出现「已沟通」（超过 6 字的标签不算）
    {
      const { F, dom } = boot(`<ul>${card({
        extra: '<span>该岗位已沟通，如需继续请点击继续沟通</span>',
      })}</ul>`);
      const p = F.parseJobCard(dom.window.document.querySelector('li'));
      assert(p.applied === false, '长句里的「已沟通」→ 不误判（只认短标签）', String(p.applied));
    }
  }

  // ============================================================
  console.log('\n【D】端到端：带标记的卡片被淘汰');
  {
    const { F, dom } = boot(`<ul>
      ${card({ title: 'AI Agent 开发工程师', extra: '<span class="tag">已沟通</span>' })}
      ${card({ title: 'AI 应用开发实习生' })}
    </ul>`);

    const cards = F.findJobCards().map(c => F.parseJobCard(c));
    F.config = {
      enabled: true,
      searchKeywords: [],
      keywords: { mode: 'or', include: [], exclude: [], titleOnly: false, fromSearch: false },
      titleBlocklist: { enabled: false, extra: [] },
      techStackExclude: { enabled: false, stacks: [] },
      companyBlacklist: [], excludeOutsourcing: false, excludeHeadhunter: false,
      skipContacted: true, appliedJobs: [],
      jobType: { enabled: false }, hrActivity: { enabled: false, minLevel: 'any' },
      location: { enabled: false, cities: [], districts: [], internOnly: false },
      salary: { enabled: false }, education: { enabled: false },
      experience: { enabled: false, values: [] },
    };
    F.filter(cards);

    const marked = cards.find(c => /已沟通/.test(c.title) || c.applied === true);
    const normal = cards.find(c => c.title === 'AI 应用开发实习生');

    assert(marked && marked.matched === false, '带「已沟通」标记的卡片 → 被淘汰', marked && marked.matchReason);
    assert(marked && /页面已标记/.test(marked.matchReason), '淘汰原因写明「页面已标记」', marked && marked.matchReason);
    assert(normal && normal.matched === true, '没有标记的卡片 → 正常保留', normal && normal.matchReason);
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m卡片已沟通标记测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m卡片已沟通标记测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
