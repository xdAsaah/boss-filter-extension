/**
 * real-dom-test.js — 用「真实 BOSS直聘 页面快照」验证插件逻辑
 *
 * 快照来源：test/real-list-snapshot.html（从真实登录态浏览器导出的 15 张岗位卡片）
 * 做法：jsdom 加载真实 DOM + 注入真实的 content/filter.js，跑完整筛选链路，
 *       对比不同配置下的匹配数，定位 0 匹配的真正原因。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');
const REAL_HTML = fs.readFileSync(path.join(__dirname, 'real-list-snapshot.html'), 'utf8');

function boot(config) {
  const dom = new JSDOM(REAL_HTML, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent&city=101210100',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.console.warn = () => {};
  dom.window.console.error = () => {};
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  const BossFilter = vm.runInContext('BossFilter', ctx);
  BossFilter.config = config;
  return { BossFilter, dom };
}

function run(label, config) {
  const { BossFilter } = boot(config);
  const cards = BossFilter.findJobCards();
  const parsed = cards.map(c => BossFilter.parseJobCard(c));
  BossFilter.filter(parsed);
  const matched = parsed.filter(c => c.matched);
  const pending = parsed.filter(c => c.needsDeepScan);
  return { cards, parsed, matched, pending, label };
}

function show(label, r) {
  console.log('\n' + '='.repeat(70));
  console.log('【' + label + '】');
  console.log(`  发现卡片 ${r.cards.length} 张 | 直接匹配 ${r.matched.length} | 待深度扫描 ${r.pending.length} | 淘汰 ${r.cards.length - r.matched.length - r.pending.length}`);
  r.parsed.slice(0, 15).forEach((c, i) => {
    console.log(`   [${String(i).padStart(2)}] ${(c.matched ? '绿' : c.needsDeepScan ? '橙' : '灰')} | ${(c.title || '(空)').slice(0, 22).padEnd(24)} | ${(c.company || '(空)').slice(0, 16).padEnd(18)} | ${(c.location || '(空)').slice(0, 18).padEnd(20)} | HR:${(c.hrActivity && c.hrActivity.level) || '无'}(${(c.hrActivity && c.hrActivity.score) || 0}) ${c.matchReason ? '← ' + c.matchReason : ''}`);
  });
}

console.log('真实 BOSS直聘 页面快照测试');
console.log('快照卡片数:', (REAL_HTML.match(/class="job-card-box"/g) || []).length);

// A. 用户当前配置（HR活跃度默认开启 + 要求今日活跃）
const cfgDefault = {
  enabled: true,
  keywords: { mode: 'or', include: ['agent'], exclude: [] },
  companyBlacklist: [],
  hrActivity: { enabled: true, minLevel: 'today' },
  location: { enabled: true, cities: ['杭州'], districts: [] },
  salary: { enabled: false, min: 0, max: 100 },
};
show('A. 当前默认配置（HR活跃度=开启/今日活跃 + 地点=杭州 + 关键词 agent）', run('A', cfgDefault));

// B. 关掉 HR 活跃度
const cfgNoHr = JSON.parse(JSON.stringify(cfgDefault));
cfgNoHr.hrActivity.enabled = false;
show('B. 关闭 HR活跃度筛选', run('B', cfgNoHr));

// C. 只留关键词
const cfgOnlyKw = {
  enabled: true,
  keywords: { mode: 'or', include: ['agent'], exclude: [] },
  companyBlacklist: [],
  hrActivity: { enabled: false, minLevel: 'any' },
  location: { enabled: false, cities: [], districts: [] },
  salary: { enabled: false, min: 0, max: 100 },
};
show('C. 只保留关键词 agent', run('C', cfgOnlyKw));

// D. 关键词 agent + 实习
const cfgKw2 = JSON.parse(JSON.stringify(cfgOnlyKw));
cfgKw2.keywords.include = ['agent', '实习'];
show('D. 关键词 agent + 实习', run('D', cfgKw2));

// E. 原始字段解析质量
const r = run('E', cfgOnlyKw);
console.log('\n' + '='.repeat(70));
console.log('【E. 字段解析质量（前 6 张）】');
r.parsed.slice(0, 6).forEach((c, i) => {
  console.log(`  [${i}] 标题="${c.title}" 薪资="${c.salaryText}" (${JSON.stringify(c.salary)}) 公司="${c.company}" 地点="${c.location}" 标签=${JSON.stringify(c.tags)} HR文本="${c.hrText || ''}" jobId=${String(c.jobId).slice(0, 30)}`);
});
