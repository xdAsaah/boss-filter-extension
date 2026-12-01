/**
 * keywords-fromsearch-test.js — 「用搜索关键词匹配岗位名称」
 *
 * 用户诉求：不想再单独维护一份「岗位关键词」，直接拿搜索词去匹配岗位。
 *
 * 关键难点：搜索词是「agent开发」，但岗位标题往往只写「Agent Harness」
 * 「Agent 工程师」——拿整串匹配一个都命中不了。
 * 解法：去掉岗位后缀（开发/工程师/实习生/岗位/专员/经理/助理/方向）得到核心词，
 *       原词和核心词都参与匹配。
 *
 * 覆盖：
 *   A. deriveTitleKeywords：后缀剥离
 *   B. resolveKeywordList：搜索词 + 自定义补充词合并 / 关闭时只用自定义词
 *   C. 端到端：标题命中保留、不命中淘汰
 *   D. fromSearch 不改变匹配范围（titleOnly 仍由用户控制，深扫不被废掉）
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

const CARD = (title, company = '某公司') => `
<li class="job-card-box">
  <div class="job-info">
    <div class="job-title"><a class="job-name" href="/job_detail/${encodeURIComponent(title + '|' + company)}.html">${title}</a>
      <span class="job-salary"></span></div>
    <ul class="tag-list"><li>经验不限</li><li>本科</li></ul>
  </div>
  <div class="job-card-footer">
    <a class="boss-info"><span class="boss-name">${company}</span></a>
    <span class="company-location"> 杭州 </span>
  </div>
</li>`;

const BASE = {
  enabled: true,
  searchKeywords: ['agent开发', 'ai应用开发'],
  keywords: { mode: 'or', include: [], exclude: [], titleOnly: false, fromSearch: true },
  titleBlocklist: { enabled: false, extra: [] },
  techStackExclude: { enabled: false, stacks: [] },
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
  console.log('\n【A】deriveTitleKeywords：剥掉岗位后缀');
  {
    const F = boot();

    assert(JSON.stringify(F.deriveTitleKeywords(['agent开发'])) === '["agent开发","agent"]',
      '「agent开发」→ 原词 + 「agent」', JSON.stringify(F.deriveTitleKeywords(['agent开发'])));

    assert(JSON.stringify(F.deriveTitleKeywords(['ai应用开发'])) === '["ai应用开发","ai应用"]',
      '「ai应用开发」→ 原词 + 「ai应用」', JSON.stringify(F.deriveTitleKeywords(['ai应用开发'])));

    assert(JSON.stringify(F.deriveTitleKeywords(['AI工程师'])) === '["AI工程师","AI"]',
      '「AI工程师」→ 「AI」', JSON.stringify(F.deriveTitleKeywords(['AI工程师'])));

    assert(JSON.stringify(F.deriveTitleKeywords(['全栈'])) === '["全栈"]',
      '「全栈」没有后缀 → 原样', JSON.stringify(F.deriveTitleKeywords(['全栈'])));

    // 多级剥后缀
    const multi = F.deriveTitleKeywords(['ai应用开发工程师']);
    assert(multi.includes('ai应用'), '「ai应用开发工程师」能剥到「ai应用」', JSON.stringify(multi));

    // 去重
    const dup = F.deriveTitleKeywords(['agent开发', 'agent']);
    assert(dup.filter(x => x === 'agent').length === 1, '去重（agent 只出现一次）', JSON.stringify(dup));

    // 空值安全
    assert(JSON.stringify(F.deriveTitleKeywords([])) === '[]', '空数组 → []');
    assert(JSON.stringify(F.deriveTitleKeywords(null)) === '[]', 'null → []');
    assert(JSON.stringify(F.deriveTitleKeywords(['', '  '])) === '[]', '空串被忽略');
  }

  // ============================================================
  console.log('\n【B】resolveKeywordList：词源合并');
  {
    const F = boot();

    // 默认：搜索词 + 自定义补充词
    const r1 = F.resolveKeywordList({
      searchKeywords: ['agent开发', 'ai应用开发'],
      keywords: { include: ['大模型', '全栈'], fromSearch: true },
    });
    assert(r1.fromSearch === true, 'fromSearch = true');
    assert(r1.words.includes('agent'), '包含搜索词派生的 agent', JSON.stringify(r1.words));
    assert(r1.words.includes('ai应用'), '包含 ai应用', JSON.stringify(r1.words));
    assert(r1.words.includes('大模型') && r1.words.includes('全栈'),
      '包含自定义补充词', JSON.stringify(r1.words));

    // 关掉 fromSearch → 只用自定义词（旧行为）
    const r2 = F.resolveKeywordList({
      searchKeywords: ['agent开发'],
      keywords: { include: ['智能体'], fromSearch: false },
    });
    assert(r2.fromSearch === false, 'fromSearch = false');
    assert(JSON.stringify(r2.words) === '["智能体"]', '只用自定义词', JSON.stringify(r2.words));

    // 搜索词为空 + fromSearch → 退回自定义词
    const r3 = F.resolveKeywordList({
      searchKeywords: [],
      keywords: { include: ['agent'], fromSearch: true },
    });
    assert(JSON.stringify(r3.words) === '["agent"]', '搜索词为空时退回自定义词', JSON.stringify(r3.words));
  }

  // ============================================================
  console.log('\n【C】端到端：用搜索词匹配岗位名称');
  {
    const html = `<!DOCTYPE html><html><body><ul>
      ${CARD('Agent Harness（实习生）')}
      ${CARD('AI应用开发实习生')}
      ${CARD('大模型Agent 开发工程师')}
      ${CARD('Java后端开发工程师')}
      ${CARD('AI编译器实习生')}
    </ul></body></html>`;

    const F = boot(html);
    const cards = F.findJobCards().map(c => F.parseJobCard(c));
    F.config = { ...BASE, keywords: { ...BASE.keywords, titleOnly: true } };
    F.filter(cards);

    const by = t => cards.find(c => c.title === t);
    assert(by('Agent Harness（实习生）').matched === true, '「Agent Harness」命中（靠 agent）✅');
    assert(by('AI应用开发实习生').matched === true, '「AI应用开发实习生」命中（靠 ai应用）✅');
    assert(by('大模型Agent 开发工程师').matched === true, '「大模型Agent 开发工程师」命中 ✅');
    assert(by('Java后端开发工程师').matched === false, '「Java后端开发」不命中 → 淘汰');
    assert(by('AI编译器实习生').matched === false, '「AI编译器实习生」不命中 → 淘汰（搜索词里没有）');
    assert(/岗位名称不含关键词/.test(by('Java后端开发工程师').matchReason),
      '淘汰原因写明岗位名称不含关键词', by('Java后端开发工程师').matchReason);
  }

  // ============================================================
  console.log('\n【D】fromSearch 不改变匹配范围');
  {
    const html = `<!DOCTYPE html><html><body><ul>${CARD('算法工程师')}</ul></body></html>`;

    // titleOnly=false + fromSearch=true：未命中 → 仍标记待深扫（保留 JD 复核能力）
    {
      const F = boot(html);
      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = { ...BASE, keywords: { ...BASE.keywords, titleOnly: false } };
      F.filter(cards);
      assert(cards[0].matched === false, '未命中 → 不直接匹配');
      assert(cards[0].needsDeepScan === true,
        '★ 仍然标记待深扫（fromSearch 没有废掉 JD 复核）', String(cards[0].needsDeepScan));
      assert(/待深度扫描/.test(cards[0].matchReason), '原因写明待深扫', cards[0].matchReason);
    }

    // titleOnly=true：未命中 → 直接淘汰，不深扫
    {
      const F = boot(html);
      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = { ...BASE, keywords: { ...BASE.keywords, titleOnly: true } };
      F.filter(cards);
      assert(cards[0].matched === false, 'titleOnly：未命中 → 淘汰');
      assert(cards[0].needsDeepScan === false, 'titleOnly：不深扫（省时间）', String(cards[0].needsDeepScan));
    }
  }

  // ============================================================
  console.log('\n【E】深扫复核仍然用合并后的词');
  {
    // 卡片标题不含关键词，但 JD 里有 → 深扫后应转为匹配
    const F = boot();
    const card = {
      title: '算法工程师',
      allText: '算法工程师 负责 agent 平台建设',
      needsDeepScan: true,
      matched: false,
    };
    F.recheckKeywords(card, BASE);
    assert(card.matched === true, '深扫后 JD 命中 agent → 转为匹配');
    assert(/JD关键词命中/.test(card.matchReason), '原因写明 JD 命中', card.matchReason);
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m搜索词匹配岗位名称测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m搜索词匹配岗位名称测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
