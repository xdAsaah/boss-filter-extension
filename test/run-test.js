/**
 * BOSS筛选投递插件 — 自动化有效性测试
 *
 * 用 jsdom 加载 mock 岗位页面，把真实的 content/filter.js 注入进去，
 * 完整跑一遍「卡片发现 → 解析 → 两层筛选 → 深度扫描重查」链路，
 * 断言每一步的结果，定位 0 匹配到底卡在哪一环。
 *
 * 运行:
 *   NODE_PATH=<workspace>/node_modules node test/run-test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

// ---------- 路径 ----------
const ROOT = path.resolve(__dirname, '..');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');
const MOCK_HTML = fs.readFileSync(path.join(__dirname, 'mock-boss-page.html'), 'utf8');

// ---------- 测试配置（模拟用户真实设置）----------
const TEST_CONFIG = {
  enabled: true,
  keywords: { mode: 'or', include: ['agent'], exclude: [] },
  companyBlacklist: ['外包', '人力资源'],
  hrActivity: { enabled: true, minLevel: 'today' },
  location: { enabled: true, cities: ['杭州'], districts: [] },
  salary: { enabled: false, min: 0, max: 100 }
};

// ---------- 断言工具 ----------
let passed = 0, failed = 0;
const failures = [];

function assert(cond, label, detail) {
  if (cond) {
    passed++;
    console.log('  \x1b[32m✓\x1b[0m ' + label);
  } else {
    failed++;
    failures.push(label + (detail ? '  → ' + detail : ''));
    console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : ''));
  }
}

// ---------- 在 jsdom 里加载页面 + filter.js ----------
function boot(html, opts = {}) {
  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/job?query=agent&city=101210100'
  });

  // 静音插件内部的 console.log，避免刷屏（测试自己打印结果）
  const quiet = { log() {}, warn() {}, error() {}, info() {} };
  vm.runInContext('globalThis.console = globalThis.console;', dom.getInternalVMContext());
  dom.window.console.log = quiet.log;
  dom.window.console.warn = quiet.warn;
  dom.window.console.error = quiet.error;

  const ctx = dom.getInternalVMContext();
  // 把真实 filter.js 跑进页面上下文，并挂到 globalThis 方便取出
  vm.runInContext(FILTER_JS + '\n;globalThis.__BossFilter = BossFilter;', ctx, { filename: 'filter.js' });

  const BossFilter = dom.window.__BossFilter;
  BossFilter.config = opts.config || TEST_CONFIG;
  return { dom, window: dom.window, document: dom.window.document, BossFilter };
}

function obfuscateClasses(html) {
  // 把所有 class 名替换成随机名，模拟 BOSS 改版/混淆 class
  let i = 0;
  const map = {};
  return html.replace(/class="([^"]*)"/g, (m, cls) => {
    const mapped = cls.split(/\s+/).map(c => {
      if (!map[c]) map[c] = 'x' + (++i).toString(36) + 'q';
      return map[c];
    }).join(' ');
    return 'class="' + mapped + '"';
  });
}

// ============================================================
console.log('\n' + '='.repeat(64));
console.log(' BOSS筛选投递插件 — 有效性测试');
console.log('='.repeat(64));
console.log('测试配置:');
console.log('  关键词(OR): ' + JSON.stringify(TEST_CONFIG.keywords.include));
console.log('  排除公司: ' + JSON.stringify(TEST_CONFIG.companyBlacklist));
console.log('  HR活跃度:   ' + TEST_CONFIG.hrActivity.minLevel);
console.log('  地点:       ' + JSON.stringify(TEST_CONFIG.location.cities));
console.log('  薪资:       ' + (TEST_CONFIG.salary.enabled ? '启用' : '关闭'));

// ------------------------------------------------------------
// TEST 1: 标准 DOM（真实 BOSS class 名）— 走 L1 已知选择器
// ------------------------------------------------------------
console.log('\n【T1】标准 DOM：卡片发现 + 两层筛选');
{
  const { document, BossFilter } = boot(MOCK_HTML);

  const cards = BossFilter.findJobCards();
  assert(cards.length === 7, 'findJobCards 找到 7 张卡片', '实际 ' + cards.length);
  assert(cards.every(c => c.tagName === 'LI'), '所有卡片都是 li 元素');

  const parsed = cards.map(c => BossFilter.parseJobCard(c));
  BossFilter.filter(parsed);

  const matched = parsed.filter(c => c.matched);
  const pending = parsed.filter(c => c.needsDeepScan);
  const dead = parsed.filter(c => !c.matched && !c.needsDeepScan);

  console.log('\n  解析结果:');
  parsed.forEach(c => {
    const state = c.matched ? '\x1b[32m匹配\x1b[0m' : c.needsDeepScan ? '\x1b[33m待扫描\x1b[0m' : '\x1b[90m淘汰\x1b[0m';
    console.log(`    [${state}] ${c.jobId.padEnd(8)} ${(c.title || '(空)').padEnd(20)} | ${(c.location || '(空)').slice(0, 10).padEnd(12)} | ${(c.hrText || '(无)').padEnd(6)} | ${c.matchReason}`);
  });

  // 卡片级直接命中：job1001 (标题含Agent) + job1007 (标题含Agent)
  assert(matched.length === 2, '卡片级直接匹配 2 个 (job1001 / job1007)', '实际 ' + matched.length);
  assert(matched.some(c => c.jobId === 'job1001'), 'job1001「Agent开发工程师」直接匹配');
  assert(matched.some(c => c.jobId === 'job1007'), 'job1007「智能体(Agent)后端」直接匹配');

  // 待深度扫描：job1002 (标题&卡片无 agent，JD 才有) + job1006 (前端，JD 也没有)
  assert(pending.length === 2, '2 个标记待深度扫描 (job1002 / job1006)', '实际 ' + pending.length);
  assert(pending.some(c => c.jobId === 'job1002'), 'job1002「大模型应用开发实习生」待扫描');
  assert(pending.some(c => c.jobId === 'job1006'), 'job1006「前端开发工程师」待扫描');

  // 层1 硬过滤淘汰：job1003 (北京) / job1004 (3日活跃) / job1005 (外包公司)
  assert(dead.length === 3, '层1 淘汰 3 个 (job1003 / job1004 / job1005)', '实际 ' + dead.length);
  const deadIds = dead.map(c => c.jobId).sort();
  assert(deadIds.join(',') === 'job1003,job1004,job1005', '淘汰的正是地点/HR/排除公司三个', deadIds.join(','));

  const d3 = parsed.find(c => c.jobId === 'job1003');
  assert(/地点/.test(d3.matchReason), 'job1003 淘汰原因是地点不符', d3.matchReason);
  const d4 = parsed.find(c => c.jobId === 'job1004');
  assert(/HR活跃度/.test(d4.matchReason), 'job1004 淘汰原因是HR活跃度不足', d4.matchReason);
  const d5 = parsed.find(c => c.jobId === 'job1005');
  assert(/排除公司/.test(d5.matchReason), 'job1005 淘汰原因是排除公司', d5.matchReason);

  // 字段解析质量
  const c1 = parsed.find(c => c.jobId === 'job1001');
  assert(/Agent/.test(c1.title), '标题解析正确', c1.title);
  assert(/杭州/.test(c1.location), '地点解析正确', c1.location);
  assert(c1.salary.min === 20 && c1.salary.max === 35, '薪资解析正确 (20-35K)', JSON.stringify(c1.salary));
  assert(/星耀智能科技/.test(c1.company), '公司名解析正确', c1.company);
  assert(c1.hrActivity.level === 'today', 'HR活跃度解析为 today', c1.hrActivity.level);
}

// ------------------------------------------------------------
// TEST 2: 深度扫描重查 — JD 里含关键词的应转为匹配
// ------------------------------------------------------------
console.log('\n【T2】深度扫描：JD 关键词重查');
{
  const { BossFilter } = boot(MOCK_HTML);
  const parsed = BossFilter.findJobCards().map(c => BossFilter.parseJobCard(c));
  BossFilter.filter(parsed);

  // 模拟 jd-scanner 打开详情后，把 JD 文本追加进 allText
  const JDS = {
    job1002: '岗位职责：负责智能体（Agent）框架搭建，熟悉 LangChain / LlamaIndex，参与多模态应用落地。',
    job1006: '岗位职责：负责公司中后台系统前端开发，熟悉 React / Vue，有工程化经验优先。'
  };

  parsed.forEach(card => {
    if (!card.needsDeepScan) return;
    const jd = JDS[card.jobId] || '';
    card.jdText = jd;
    card.allText = `${card.allText} ${jd.toLowerCase()}`;
    BossFilter.recheckKeywords(card, BossFilter.config);
  });

  const afterMatched = parsed.filter(c => c.matched);
  console.log('\n  深度扫描后:');
  parsed.filter(c => ['job1002', 'job1006'].includes(c.jobId)).forEach(c => {
    console.log(`    ${c.jobId} ${(c.title || '').padEnd(20)} → matched=${c.matched}  reason=${c.matchReason}`);
  });

  assert(afterMatched.length === 3, '深度扫描后匹配数 2 → 3', '实际 ' + afterMatched.length);
  const c2 = parsed.find(c => c.jobId === 'job1002');
  assert(c2.matched === true, 'job1002 JD含Agent → 转为匹配');
  assert(/JD关键词命中/.test(c2.matchReason), 'job1002 匹配原因标注为 JD 命中', c2.matchReason);
  const c6 = parsed.find(c => c.jobId === 'job1006');
  assert(c6.matched === false, 'job1006 JD无Agent → 保持不匹配');
  assert(c6.needsDeepScan === false, 'job1006 扫描后清除待扫描标记');
}

// ------------------------------------------------------------
// TEST 3: class 名混淆 — 走启发式扫描（L2/L3/L4）
// ------------------------------------------------------------
console.log('\n【T3】class 名全混淆：智能启发式发现');
{
  const obfHtml = obfuscateClasses(MOCK_HTML);
  const { document, BossFilter } = boot(obfHtml);
  assert(document.querySelectorAll('[class*="job-card"],[class*="job-name"],[class*="salary"]').length === 0,
    '确认 mock 页面的 class 已被全部替换（DOM 中无已知类名）',
    '仍有 ' + document.querySelectorAll('[class*="job-card"],[class*="job-name"],[class*="salary"]').length + ' 个');

  const cards = BossFilter.findJobCards();
  assert(cards.length === 7, 'class 混淆后仍找到 7 张卡片', '实际 ' + cards.length);

  const parsed = cards.map(c => BossFilter.parseJobCard(c));
  BossFilter.filter(parsed);
  const matched = parsed.filter(c => c.matched);
  const pending = parsed.filter(c => c.needsDeepScan);
  assert(matched.length === 2, '混淆 DOM 下卡片级匹配仍为 2', '实际 ' + matched.length);
  assert(pending.length === 2, '混淆 DOM 下待扫描仍为 2', '实际 ' + pending.length);

  // 混淆后标题仍应解析正确（验证打分择优不依赖类名）
  const titles = parsed.map(c => c.title);
  assert(titles.some(t => /Agent开发工程师/.test(t)), '混淆 DOM 下标题仍解析为岗位名', JSON.stringify(titles));
  assert(!titles.some(t => /有限公司$/.test(t)), '混淆 DOM 下没有把公司名当标题', JSON.stringify(titles));
}

// ------------------------------------------------------------
// TEST 4: 关键词大小写 & 中文关键词
// ------------------------------------------------------------
console.log('\n【T4】关键词边界：大小写 / 中文 / 排除词');
{
  const cfg = JSON.parse(JSON.stringify(TEST_CONFIG));
  cfg.keywords.include = ['AGENT'];   // 大写，代码里 toLowerCase 应能命中
  const { BossFilter } = boot(MOCK_HTML, { config: cfg });
  const parsed = BossFilter.findJobCards().map(c => BossFilter.parseJobCard(c));
  BossFilter.filter(parsed);
  assert(parsed.filter(c => c.matched).length === 2, '大写关键词 AGENT 能命中', '实际 ' + parsed.filter(c => c.matched).length);
}
{
  const cfg = JSON.parse(JSON.stringify(TEST_CONFIG));
  cfg.keywords.include = ['智能体'];   // 纯中文关键词
  const { BossFilter } = boot(MOCK_HTML, { config: cfg });
  const parsed = BossFilter.findJobCards().map(c => BossFilter.parseJobCard(c));
  BossFilter.filter(parsed);
  const m = parsed.filter(c => c.matched);
  assert(m.some(c => c.jobId === 'job1007'), '中文关键词「智能体」命中 job1007', m.map(c => c.jobId).join(','));
}
{
  const cfg = JSON.parse(JSON.stringify(TEST_CONFIG));
  cfg.keywords.include = ['agent'];
  cfg.keywords.exclude = ['实习'];     // 排除实习
  const { BossFilter } = boot(MOCK_HTML, { config: cfg });
  const parsed = BossFilter.findJobCards().map(c => BossFilter.parseJobCard(c));
  BossFilter.filter(parsed);
  const c2 = parsed.find(c => c.jobId === 'job1002');
  assert(c2.matched === false && c2.needsDeepScan === false, '排除词「实习」直接淘汰 job1002', c2.matchReason);
}

// ------------------------------------------------------------
// TEST 5: 空关键词 = 不按关键词过滤（层1 通过即匹配）
// ------------------------------------------------------------
console.log('\n【T5】无关键词：仅按地点/HR/黑名单过滤');
{
  const cfg = JSON.parse(JSON.stringify(TEST_CONFIG));
  cfg.keywords.include = [];
  const { BossFilter } = boot(MOCK_HTML, { config: cfg });
  const parsed = BossFilter.findJobCards().map(c => BossFilter.parseJobCard(c));
  BossFilter.filter(parsed);
  const matched = parsed.filter(c => c.matched);
  // 通过层1的: job1001,1002,1006,1007 (杭州+今日活跃+非黑名单), 1003地点1004HR1005黑名单淘汰
  assert(matched.length === 4, '无关键词时 4 个通过层1', '实际 ' + matched.length);
  assert(parsed.filter(c => c.needsDeepScan).length === 0, '无关键词时不产生待扫描项');
}

// ------------------------------------------------------------
// TEST 6: 结构信号兜底 — 启发式打分完全失效时仍能发现卡片
// ------------------------------------------------------------
console.log('\n【T6】结构信号兜底：启发式失效时靠 job_detail 链接发现卡片');
{
  const { BossFilter } = boot(MOCK_HTML);
  // 模拟真实页面里 class 名和文本特征都对不上的极端情况
  BossFilter._scoreJobCard = () => -999;
  const cards = BossFilter.findJobCards();
  assert(cards.length === 7, '启发式打分全失效 → 靠 job_detail 链接仍找到 7 张', '实际 ' + cards.length);
  assert(cards.every(c => c.tagName === 'LI'), '返回的仍是 li 卡片节点（非内层元素）');
}
{
  // 去掉详情链接 → 应回落到启发式扫描
  const htmlNoLink = MOCK_HTML.replace(/<a href="https:\/\/www\.zhipin\.com\/job_detail[^>]*>/g, '<span>').replace(/<\/a>\r?\n(\s*<span class="salary">)/g, '</span>\n$1');
  const { BossFilter } = boot(htmlNoLink);
  const cards = BossFilter.findJobCards();
  assert(cards.length === 7, '无详情链接时回落到启发式扫描，仍找到 7 张', '实际 ' + cards.length);
}

// ============================================================
console.log('\n' + '='.repeat(64));
console.log(` 测试结果: \x1b[32m${passed} 通过\x1b[0m, ${failed > 0 ? '\x1b[31m' : ''}${failed} 失败\x1b[0m`);
if (failures.length) {
  console.log('\n 失败项:');
  failures.forEach(f => console.log('   - ' + f));
}
console.log('='.repeat(64) + '\n');

process.exit(failed > 0 ? 1 : 0);
