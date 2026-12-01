/**
 * deepscan-test.js — 验证「深度扫描读 JD 再做关键词匹配」这条链路
 *
 * 场景：关键词只出现在职位描述（JD）里，列表卡片上看不到。
 *   1. 卡片级筛选 → 全部进 needsDeepScan（待扫描）
 *   2. 深度扫描用 fetch 拉详情页 HTML → 解析 .job-sec-text → 并入匹配范围
 *   3. recheckKeywords 重查 → JD 命中的转为匹配
 *
 * 用的都是真实素材：
 *   - 列表卡片：test/real-list-snapshot.html（真实 BOSS 列表页导出）
 *   - 详情页 JD：真实 JD 文本（含「具身智能」，但卡片上不出现这个词）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');
const SCANNER_JS = fs.readFileSync(path.join(ROOT, 'content', 'jd-scanner.js'), 'utf8');
const REAL_LIST = fs.readFileSync(path.join(__dirname, 'real-list-snapshot.html'), 'utf8');

// 真实 JD 文本（从 /job_detail/65fa687acf1736010nN83N6_FltY.html 抓到）
const REAL_JD = `岗位描述：面向科研的AI平台研发，主要是AI，数学，物理，具身智能领域。探索 AI 在学习、实验、计算、协作及自动化研究中的应用。
任职要求
1. 本科及以上学历，计算机、物理、数学等相关专业；
2. 熟悉 Python，有良好的工程习惯；
3. 对大模型、多智能体系统有热情。`;

function makeDetailHtml(jd) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>岗位详情</title></head><body>
<div class="job-detail-box">
  <div class="job-banner"><div class="name">Agent研发实习生<span class="salary">200-300元/天</span></div></div>
  <div class="job-detail-section">
    <h3>职位描述</h3>
    <div class="text job-sec-text">${jd}</div>
  </div>
  <div class="job-boss-info"><div class="boss-info-attr">某某科技·招聘HR</div></div>
  <a href="javascript:;" class="btn btn-startchat">立即沟通</a>
</div>
</body></html>`;
}

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

/** 起一个 jsdom 环境，加载真实 filter.js + jd-scanner.js，并注入可编程的 fetch */
function boot({ jd = REAL_JD, fetchMode = 'ok', config }) {
  const dom = new JSDOM(REAL_LIST, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent&city=101210100',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.console.warn = () => {};
  dom.window.console.error = () => {};

  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  vm.runInContext(SCANNER_JS, ctx, { filename: 'jd-scanner.js' });

  const BossFilter = vm.runInContext('BossFilter', ctx);
  BossFilter.config = config;

  // 注入 fetch：模拟详情页请求
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (fetchMode === 'fail') return { ok: false, status: 403, text: async () => '' };
    return { ok: true, status: 200, text: async () => makeDetailHtml(jd) };
  };
  dom.window.fetch = fetchImpl;
  ctx.fetch = fetchImpl;

  const BossJdScanner = vm.runInContext('BossJdScanner', ctx);
  return { dom, BossFilter, BossJdScanner, calls };
}

async function scanAll(scanner, cards) {
  let newMatches = [];
  let scanned = 0, total = 0;
  await new Promise(resolve => {
    scanner.deepScan(cards, () => {}, (s, t, nm) => {
      scanned = s; total = t; newMatches = nm; resolve();
    });
  });
  return { scanned, total, newMatches };
}

(async () => {
  console.log('深度扫描（JD 关键词复核）端到端测试\n');

  // ---------- T1：关键词只存在于 JD ----------
  console.log('【T1】关键词「具身智能」只在 JD 里，卡片上看不到');
  {
    const cfg = {
      enabled: true,
      keywords: { mode: 'or', include: ['具身智能'], exclude: [] },
      companyBlacklist: [],
      hrActivity: { enabled: false, minLevel: 'any' },
      location: { enabled: false, cities: [], districts: [] },
      salary: { enabled: false, min: 0, max: 100 },
    };
    const { BossFilter, BossJdScanner, calls } = boot({ config: cfg });
    const cards = BossFilter.findJobCards().map(c => BossFilter.parseJobCard(c));
    BossFilter.filter(cards);

    assert(cards.length === 15, '发现 15 张真实卡片', '实际 ' + cards.length);
    assert(cards.filter(c => c.matched).length === 0, '卡片级匹配数为 0（关键词不在卡片上）',
      '实际 ' + cards.filter(c => c.matched).length);
    assert(cards.filter(c => c.needsDeepScan).length === 15, '15 张全部标记为「待深度扫描」',
      '实际 ' + cards.filter(c => c.needsDeepScan).length);

    const todo = cards.filter(c => c.needsDeepScan);
    const r = await scanAll(BossJdScanner, todo);

    assert(r.scanned === 15, '深度扫描处理了 15 个岗位', '实际 ' + r.scanned);
    assert(calls.length === 15, '每个岗位各发起 1 次详情页请求', '实际 ' + calls.length);
    assert(calls.every(u => /job_detail/.test(u)), '请求地址都是 /job_detail/ 详情页');
    assert(r.newMatches.length === 15, '15 个岗位因 JD 命中关键词转为「匹配」', '实际 ' + r.newMatches.length);
    assert(cards.every(c => c.matched), '扫描后卡片状态全部为已匹配');
    assert(cards.every(c => !c.needsDeepScan), '待扫描标记已清除');
    assert(cards[0].jdText && cards[0].jdText.includes('具身智能'), 'JD 正文已缓存到 card.jdText');
    assert(/JD关键词命中/.test(cards[0].matchReason), '匹配原因标注为「JD关键词命中」',
      cards[0].matchReason);
  }

  // ---------- T2：JD 里也没有关键词 ----------
  console.log('\n【T2】关键词「kubernetes」卡片和 JD 都没有');
  {
    const cfg = {
      enabled: true,
      keywords: { mode: 'or', include: ['kubernetes'], exclude: [] },
      companyBlacklist: [],
      hrActivity: { enabled: false, minLevel: 'any' },
      location: { enabled: false, cities: [], districts: [] },
      salary: { enabled: false, min: 0, max: 100 },
    };
    const { BossFilter, BossJdScanner } = boot({ config: cfg });
    const cards = BossFilter.findJobCards().map(c => BossFilter.parseJobCard(c));
    BossFilter.filter(cards);
    const todo = cards.filter(c => c.needsDeepScan);
    assert(todo.length === 15, '15 张待扫描');
    const r = await scanAll(BossJdScanner, todo);
    assert(r.newMatches.length === 0, '没有新增匹配', '实际 ' + r.newMatches.length);
    assert(cards.filter(c => c.matched).length === 0, '扫描后仍全部不匹配');
    assert(/JD无关键词/.test(cards[0].matchReason), '匹配原因标注为「JD无关键词」', cards[0].matchReason);
  }

  // ---------- T3：详情页请求失败 → 不误杀 ----------
  console.log('\n【T3】详情页请求失败（403）时不应把岗位判死');
  {
    const cfg = {
      enabled: true,
      keywords: { mode: 'or', include: ['具身智能'], exclude: [] },
      companyBlacklist: [],
      hrActivity: { enabled: false, minLevel: 'any' },
      location: { enabled: false, cities: [], districts: [] },
      salary: { enabled: false, min: 0, max: 100 },
    };
    const { BossFilter, BossJdScanner } = boot({ config: cfg, fetchMode: 'fail' });
    const cards = BossFilter.findJobCards().map(c => BossFilter.parseJobCard(c));
    BossFilter.filter(cards);
    const before = cards.filter(c => c.matched).length;
    const r = await scanAll(BossJdScanner, cards.filter(c => c.needsDeepScan));
    assert(r.newMatches.length === 0, '没有新增匹配');
    assert(!cards.some(c => /JD提取失败|JD无关键词/.test(c.matchReason)),
      '没有把失败误判成「无关键词」');
    assert(cards.filter(c => c.matched).length === before, '匹配数保持不变（失败放行）');
  }

  // ---------- T4：HR 活跃度解析不出时不误杀 ----------
  console.log('\n【T4】HR 活跃度筛选：解析不出时应放行而非淘汰');
  {
    const cfg = {
      enabled: true,
      keywords: { mode: 'or', include: ['agent'], exclude: [] },
      companyBlacklist: [],
      hrActivity: { enabled: true, minLevel: 'today' },
      location: { enabled: true, cities: ['杭州'], districts: [] },
      salary: { enabled: false, min: 0, max: 100 },
    };
    const { BossFilter } = boot({ config: cfg });
    const cards = BossFilter.findJobCards().map(c => BossFilter.parseJobCard(c));
    BossFilter.filter(cards);
    assert(cards.filter(c => c.matched).length === 15,
      'HR活跃度开启时仍有 15 张匹配（不再因 unknown 全灭）',
      '实际 ' + cards.filter(c => c.matched).length);
    assert(!cards.some(c => /HR活跃度不足/.test(c.matchReason) && /unknown/.test(c.matchReason)),
      '没有出现「HR活跃度不足: unknown」这种误杀原因');
  }

  console.log('\n' + '='.repeat(60));
  console.log(` 深度扫描测试: \x1b[32m${passed} 通过\x1b[0m, ${failed} 失败`);
  console.log('='.repeat(60));
  process.exit(failed > 0 ? 1 : 0);
})();
