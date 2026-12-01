/**
 * title-filters-test.js — 「职能黑名单」「技术栈排除」「关键词只匹配标题」
 *
 * 背景：用户设了两个搜索词（agent开发 / ai应用），但结果里混进了
 *       「AI 产品经理」「ai运营」「Golang后端开发」等 —— 因为「岗位关键词」是空的，
 *       插件只做硬过滤，BOSS 返回什么就收什么。
 *
 * 本套件验证三个新开关，并用**用户真实结果里的 79 个标题**做效果回归。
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
  return {
    F: vm.runInContext('BossFilter', ctx),
    blocklist: vm.runInContext('TITLE_BLOCKLIST', ctx),
    stacks: vm.runInContext('TECH_STACKS', ctx),
  };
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
    <span class="company-location"> 杭州·西湖区 </span>
  </div>
</li>`;

const BASE = {
  enabled: true,
  keywords: { mode: 'or', include: [], exclude: [], titleOnly: false },
  titleBlocklist: { enabled: true, extra: [] },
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
  console.log('\n【A】职能黑名单：命中与不误杀');
  {
    const { F } = boot();

    // 用户真实遇到的三类
    for (const [title, want] of [
      ['Agent产品经理实习生', '产品经理'],
      ['AI产品经理（校招）', '产品经理'],
      ['ai运营', '运营'],
      ['海外 AI 销售实习生 (MJ000267)', '销售'],
      ['AI Agent视觉设计实习生（AIGC工作流）', '设计'],
      ['测试开发工程师', '测试'],
      ['校招生岗位（由此进入）', '由此进入'],
    ]) {
      const hit = F.detectTitleBlocklist(title, BASE);
      assert(!!hit, `「${title}」→ 被拦截（命中「${hit}」）`, hit || '(未命中)');
    }

    // ★ 不能误杀真正的开发岗
    for (const title of [
      '大模型Agent 开发工程师',
      'AI Agent 系统开发实习生（可转正）',
      'Agent Harness（实习生）(A11531)',
      'AI应用开发实习生',
      'Agent 全栈工程师实习生',
      'Python开发实习生',
      '算法工程师（大模型方向）',
    ]) {
      const hit = F.detectTitleBlocklist(title, BASE);
      assert(hit === '', `不误杀：「${title}」`, hit);
    }

    // 关掉
    assert(F.detectTitleBlocklist('AI产品经理', { titleBlocklist: { enabled: false } }) === '',
      '关闭开关 → 不再拦截');

    // 追加自定义词
    const hit = F.detectTitleBlocklist('管培生（技术方向）', { titleBlocklist: { enabled: true, extra: ['管培生'] } });
    assert(hit === '管培生', '自定义追加词生效', hit);

    // 空标题
    assert(F.detectTitleBlocklist('', BASE) === '', '空标题不误判');
    assert(F.detectTitleBlocklist(null, BASE) === '', 'null 不误判');
  }

  // ============================================================
  console.log('\n【B】技术栈排除：默认关、按需勾选');
  {
    const { F } = boot();
    const on = (stacks) => ({ techStackExclude: { enabled: true, stacks } });

    // 默认关 → 不排除
    assert(F.detectTechStack('Golang后端开发', { techStackExclude: { enabled: false, stacks: ['golang'] } }) === null,
      '默认关闭 → Golang 岗也放行');

    // 勾了 golang
    const g = F.detectTechStack('Golang后端开发', on(['golang']));
    assert(g && g.code === 'golang', '勾选 Golang → 命中', g && g.label);

    // 只排除勾选的
    assert(F.detectTechStack('Java研发工程师', on(['golang'])) === null,
      '只勾 Golang → Java 岗放行');
    assert(F.detectTechStack('Java研发工程师', on(['golang', 'java'])) !== null,
      '勾上 Java → 命中');

    // 各技术栈
    assert(F.detectTechStack('C++ 开发实习生', on(['cpp'])) !== null, 'C++ 命中');
    assert(F.detectTechStack('前端开发工程师', on(['frontend'])) !== null, '前端 命中');
    assert(F.detectTechStack('运维工程师', on(['ops'])) !== null, '运维 命中');

    // ★ 不误杀
    assert(F.detectTechStack('AI Agent 开发工程师', on(['golang', 'java', 'cpp', 'frontend', 'ops'])) === null,
      '不误杀：AI Agent 开发工程师');
    assert(F.detectTechStack('Python开发实习生', on(['golang', 'java', 'cpp'])) === null,
      '不误杀：Python 开发（未勾 Python）');
    // Java 不能匹配 JavaScript
    assert(F.detectTechStack('JavaScript 前端工程师', on(['java'])) === null,
      'java 不误匹配 JavaScript', '正则用了 (?!script)');
  }

  // ============================================================
  console.log('\n【C】关键词「只匹配标题」');
  {
    const html = `<!DOCTYPE html><html><body><ul>
      ${CARD('AI Agent开发实习生')}
      ${CARD('AI产品运营')}
    </ul></body></html>`;

    // 关：原逻辑（未命中 → 待深扫）
    {
      const { F } = boot(html);
      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = {
        ...BASE,
        titleBlocklist: { enabled: false },
        keywords: { mode: 'or', include: ['agent'], exclude: [], titleOnly: false },
      };
      F.filter(cards);
      const ok = cards.find(c => c.title === 'AI Agent开发实习生');
      const miss = cards.find(c => c.title === 'AI产品运营');
      assert(ok.matched === true, '标题含 agent → 直接匹配');
      assert(miss.needsDeepScan === true, '未命中 → 标记待深扫（走 JD 复核）', String(miss.needsDeepScan));
    }

    // 开：只在标题匹配，不再深扫
    {
      const { F } = boot(html);
      const cards = F.findJobCards().map(c => F.parseJobCard(c));
      F.config = {
        ...BASE,
        titleBlocklist: { enabled: false },
        keywords: { mode: 'or', include: ['agent'], exclude: [], titleOnly: true },
      };
      F.filter(cards);
      const ok = cards.find(c => c.title === 'AI Agent开发实习生');
      const miss = cards.find(c => c.title === 'AI产品运营');
      assert(ok.matched === true, 'titleOnly：标题含 agent → 保留');
      assert(ok.matchReason === '标题关键词命中', '原因写明「标题关键词命中」', ok.matchReason);
      assert(miss.matched === false, 'titleOnly：标题不含 → 淘汰');
      assert(miss.needsDeepScan === false, 'titleOnly：不再标记深扫（省时间）', String(miss.needsDeepScan));
      assert(/岗位名称不含关键词/.test(miss.matchReason), '原因写明标题不含关键词', miss.matchReason);
    }
  }

  // ============================================================
  console.log('\n【D】用真实结果里的标题做效果回归');
  {
    // 用户 79 条结果里出现过的标题（抽样）
    const REAL_TITLES = [
      // 应被职能黑名单砍掉
      { t: 'Agent产品经理实习生', drop: true },
      { t: '故事创作AI 产品经理', drop: true },
      { t: 'AI产品经理（校招）', drop: true },
      { t: 'AI软件产品经理（27届，需提前实习）', drop: true },
      { t: 'ai运营', drop: true },
      { t: '海外 AI 销售实习生 (MJ000267)', drop: true },
      { t: '测试开发工程师', drop: true },
      { t: '软件测试/软件开发', drop: true },
      { t: '运维工程师', drop: true, stack: 'ops' },
      { t: '校招生岗位（由此进入）', drop: true },
      // 技术栈（用户勾选后应被砍）
      { t: 'Golang后端开发', drop: true, stack: 'golang' },
      { t: 'java开发校招生', drop: true, stack: 'java' },
      { t: 'Java研发工程师（校招）', drop: true, stack: 'java' },
      { t: 'C++ 开发实习生（儿童益智/棋类教育方向）', drop: true, stack: 'cpp' },
      { t: '前端开发工程师（base杭州）', drop: true, stack: 'frontend' },
      // 应保留
      { t: '大模型Agent 开发工程师', drop: false },
      { t: 'AI Agent 系统开发实习生（可转正）', drop: false },
      { t: 'Agent Harness（实习生）(A11531)', drop: false },
      { t: 'AI应用开发实习生', drop: false },
      { t: 'Agent 全栈工程师实习生', drop: false },
      { t: 'Ai Agent研发实习生', drop: false },
      { t: 'AI开发实习生（生信Agent方向）', drop: false },
      { t: '大模型应用开发实习生', drop: false },
    ];

    const { F } = boot();
    const cfgBlock = { ...BASE, titleBlocklist: { enabled: true, extra: [] } };
    const cfgBlockPlusStacks = {
      ...BASE,
      titleBlocklist: { enabled: true, extra: [] },
      techStackExclude: { enabled: true, stacks: ['golang', 'java', 'cpp', 'dotnet', 'php', 'frontend', 'ops'] },
    };

    let wrongBlock = 0, wrongStacks = 0, kept = 0, dropped = 0;
    const shouldDrop = REAL_TITLES.filter(x => x.drop).length;
    const shouldKeep = REAL_TITLES.filter(x => !x.drop).length;
    for (const { t, drop, stack } of REAL_TITLES) {
      const bl = F.detectTitleBlocklist(t, cfgBlock);
      const ts = F.detectTechStack(t, cfgBlockPlusStacks);
      const killedByBlock = !!bl;
      const killedByStack = !!ts;
      const killed = killedByBlock || killedByStack;

      // 只有「仅靠职能黑名单」就能正确淘汰的，才算黑名单准确
      if (drop && !stack) {
        if (killedByBlock) dropped++; else { wrongBlock++; console.log(`    ⚠️ 黑名单漏了：${t}`); }
      }
      if (drop && stack) {
        if (killedByStack) dropped++; else { wrongStacks++; console.log(`    ⚠️ 技术栈漏了：${t}`); }
      }
      if (!drop) {
        if (killed) { wrongBlock++; console.log(`    ⚠️ 误杀：${t}  (bl=${bl} ts=${ts && ts.label})`); }
        else kept++;
      }
    }

    console.log(`    应淘汰 ${shouldDrop} 条 → 正确淘汰 ${dropped} 条（漏 ${wrongBlock + wrongStacks}）`);
    console.log(`    应保留 ${shouldKeep} 条 → 正确保留 ${kept} 条`);
    assert(wrongBlock === 0, '职能黑名单：0 误杀 / 0 漏网', `误判 ${wrongBlock} 条`);
    assert(wrongStacks === 0, '技术栈排除：0 漏网', `漏判 ${wrongStacks} 条`);
    assert(kept >= 8, '真正该保留的 AI/Agent 开发岗全部留下', `保留 ${kept} 条`);
  }

  // ============================================================
  console.log('\n【E】端到端：三个开关同时生效');
  {
    const html = `<!DOCTYPE html><html><body><ul>
      ${CARD('AI Agent开发实习生', '好公司')}
      ${CARD('AI产品经理', '某公司')}
      ${CARD('Golang后端开发', '某公司')}
    </ul></body></html>`;

    const { F } = boot(html);
    const cards = F.findJobCards().map(c => F.parseJobCard(c));
    F.config = {
      ...BASE,
      titleBlocklist: { enabled: true, extra: [] },
      techStackExclude: { enabled: true, stacks: ['golang'] },
    };
    F.filter(cards);

    const by = t => cards.find(c => c.title === t);
    assert(by('AI Agent开发实习生').matched === true, 'AI Agent 开发 → 保留');
    assert(by('AI产品经理').matched === false, '产品经理 → 被职能黑名单淘汰');
    assert(/职能不符/.test(by('AI产品经理').matchReason) || /无效卡片/.test(by('AI产品经理').matchReason),
      '淘汰原因可读', by('AI产品经理').matchReason);
    assert(by('Golang后端开发').matched === false, 'Golang → 被技术栈排除淘汰');
    assert(/技术栈不符/.test(by('Golang后端开发').matchReason), '原因写明技术栈', by('Golang后端开发').matchReason);
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m职能/技术栈过滤测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m职能/技术栈过滤测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
