/**
 * replay-funnel.js — 用用户真实配置离线复算「302 → 11」的筛选漏斗
 *
 * 素材：test/real-list-snapshot.html（真实 BOSS 列表页导出，15 张卡片）
 * 配置：直接照抄用户 Edge 里 storage.sync 的真实值
 *   searchKeywords : ["agent"]
 *   keywords       : { include: [], exclude: [], mode: "or" }   ← 空的！
 *   jobType        : { enabled: true,  value: "intern" }
 *   hrActivity     : { enabled: true,  minLevel: "three_days" }
 *   location       : { enabled: true,  cities: ["杭州"] }
 *   salary         : { enabled: false }
 *   companyBlacklist: []
 *
 * 目的：给出「每张卡是被哪一条规则杀掉的」直方图，定位真正的漏斗瓶颈。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');
const REAL_LIST = fs.readFileSync(path.join(__dirname, 'real-list-snapshot.html'), 'utf8');

const USER_CONFIG = {
  enabled: true,
  searchKeywords: ['agent'],
  keywords: { include: [], exclude: [], mode: 'or' },
  companyBlacklist: [],
  jobType: { enabled: true, value: 'intern' },
  hrActivity: { enabled: true, minLevel: 'three_days' },
  location: { enabled: true, cities: ['杭州'], districts: [] },
  salary: { enabled: false, min: 0, max: 100 },
  apply: { greeting: 'x', intervalMin: 3, intervalMax: 6, maxPerSession: 50 },
};

function boot(config) {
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
  const BossFilter = vm.runInContext('BossFilter', ctx);
  BossFilter.config = config;
  return { dom, BossFilter };
}

function run(config, label) {
  const { BossFilter } = boot(config);
  const raw = BossFilter.findJobCards();
  const cards = raw.map(c => BossFilter.parseJobCard(c));
  BossFilter.filter(cards);

  const matched = cards.filter(c => c.matched);
  const pending = cards.filter(c => c.needsDeepScan);

  const hist = {};
  for (const c of cards) {
    if (c.matched) { hist['✅ 通过'] = (hist['✅ 通过'] || 0) + 1; continue; }
    if (c.needsDeepScan) { hist['🟠 待深度扫描'] = (hist['🟠 待深度扫描'] || 0) + 1; continue; }
    let key = c.matchReason || '(无原因)';
    key = key.replace(/：.*$/, '').replace(/\(.*\)$/, '').trim();
    hist[key] = (hist[key] || 0) + 1;
  }

  return { label, total: cards.length, matched: matched.length, pending: pending.length, hist, cards };
}

console.log('='.repeat(72));
console.log('离线复算：真实列表快照 × 用户真实配置');
console.log('='.repeat(72));

const base = run(USER_CONFIG, '用户当前配置');
console.log('\n【A】用户当前配置（jobType=实习 + HR三天内 + 地点杭州 + 关键词空）');
console.log(`    卡片 ${base.total} → 通过 ${base.matched} ｜ 待深扫 ${base.pending}`);
for (const [k, v] of Object.entries(base.hist).sort((a, b) => b[1] - a[1])) {
  console.log(`      ${k.padEnd(20)} ${v}`);
}

// 逐条关掉一个开关，看谁在杀人
const variants = [
  ['去掉「只要实习」', c => { c.jobType.enabled = false; }],
  ['去掉「HR三天内活跃」', c => { c.hrActivity.enabled = false; }],
  ['去掉「地点=杭州」', c => { c.location.enabled = false; }],
  ['只关「只要实习」（保留HR+地点）', c => { c.jobType.enabled = false; c.hrActivity.enabled = false; c.location.enabled = false; }],
];

console.log('\n【B】单变量归因（每次只动一条规则）');
console.log('    ' + '变体'.padEnd(34) + '通过数');
console.log('    ' + '-'.repeat(44));
for (const [label, mutate] of variants) {
  const cfg = JSON.parse(JSON.stringify(USER_CONFIG));
  mutate(cfg);
  const r = run(cfg, label);
  console.log('    ' + label.padEnd(34) + `${r.matched} / ${r.total}`);
}

console.log('\n【C】卡片原始字段抽样（看解析质量）');
const sample = base.cards.slice(0, 8);
for (const c of sample) {
  const salaryRaw = JSON.stringify(c.salaryText || '');
  console.log(
    `    ${(c.title || '(无标题)').slice(0, 26).padEnd(28)}` +
    ` type=${String(c.jobType).padEnd(9)}` +
    ` hr=${String(c.hrActivity && c.hrActivity.level).padEnd(11)}` +
    ` loc=${JSON.stringify(c.location || '')}`
  );
  console.log(`      salary=${salaryRaw}`);
}

console.log('\n【D】字段解析完整性（全量）');
const noTitle = base.cards.filter(c => !c.title).length;
const noLoc = base.cards.filter(c => !c.location).length;
const noSalary = base.cards.filter(c => !c.salaryText).length;
const typeDist = {};
base.cards.forEach(c => { typeDist[c.jobType] = (typeDist[c.jobType] || 0) + 1; });
const hrDist = {};
base.cards.forEach(c => {
  const lv = (c.hrActivity && c.hrActivity.level) || 'none';
  hrDist[lv] = (hrDist[lv] || 0) + 1;
});
console.log(`    标题缺失 ${noTitle}/${base.total} ｜ 地点缺失 ${noLoc}/${base.total} ｜ 薪资缺失 ${noSalary}/${base.total}`);
console.log(`    jobType 分布 : ${JSON.stringify(typeDist)}`);
console.log(`    hrActivity 分布: ${JSON.stringify(hrDist)}`);
