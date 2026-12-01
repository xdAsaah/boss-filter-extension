/**
 * replay-salary-contact.js — 用真实列表快照离线复算两个新功能的效果
 *
 * 素材：test/real-list-snapshot.html（真实 BOSS 列表页导出）
 *
 * 【A】薪资单位感知：同一批卡片，分别按「日薪 100~400 元/天」和「月薪 10~30K」筛，
 *      看各淘汰了多少、原因分布 —— 验证单位不符能被正确识别。
 * 【B】已沟通过滤：把快照里前 N 个 jobId 假装成「已聊过」，看是否被剔掉。
 * 【C】解析出来的薪资单位分布 —— 确认 parseSalary 在真实数据上的判定质量。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');
const REAL_LIST = fs.readFileSync(path.join(__dirname, 'real-list-snapshot.html'), 'utf8');

const BASE = {
  enabled: true,
  searchKeywords: ['agent'],
  keywords: { include: [], exclude: [], mode: 'or' },
  companyBlacklist: [],
  jobType: { enabled: false, value: 'intern' },
  hrActivity: { enabled: false, minLevel: 'any' },
  location: { enabled: false, cities: [], districts: [] },
  salary: { enabled: false, unit: 'auto', day: { min: 0, max: 0 }, month: { min: 0, max: 0 } },
  skipContacted: true,
  appliedJobs: [],
};

function run(config) {
  const dom = new JSDOM(REAL_LIST, {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent&city=101210100',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.console.warn = () => {};
  dom.window.console.error = () => {};
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  const F = vm.runInContext('BossFilter', ctx);
  F.config = config;
  const cards = F.findJobCards().map(c => F.parseJobCard(c));
  F.filter(cards);
  return cards;
}

function hist(cards) {
  const h = {};
  for (const c of cards) {
    let k = c.matched ? '✅ 通过' : (c.matchReason || '(无原因)').replace(/：.*$/, '').replace(/\(.*\)$/, '').trim();
    h[k] = (h[k] || 0) + 1;
  }
  return h;
}

console.log('='.repeat(72));
console.log('离线复算：薪资单位感知 + 已沟通过滤（真实快照）');
console.log('='.repeat(72));

// ---- C 薪资解析质量 ----
const plain = run(BASE);
const unitDist = {};
plain.forEach(c => {
  const u = (c.salary && c.salary.unit) || 'unknown';
  unitDist[u] = (unitDist[u] || 0) + 1;
});
console.log('\n【C】真实卡片薪资解析（共 ' + plain.length + ' 张）');
console.log('    单位分布: ' + JSON.stringify(unitDist));
const sample = plain.slice(0, 6);
sample.forEach(c => {
  const s = c.salary || {};
  console.log(`      ${String(c.salaryText || '(空)').padEnd(16)} → ${s.min}-${s.max} ${s.unit}`);
});

// ---- A 薪资筛选 ----
console.log('\n【A】薪资筛选（单位感知）');
const dayCfg = JSON.parse(JSON.stringify(BASE));
dayCfg.salary = { enabled: true, unit: 'day', day: { min: 100, max: 400 }, month: { min: 0, max: 0 } };
const dayCards = run(dayCfg);
console.log(`    按「日薪 100~400 元/天」筛：通过 ${dayCards.filter(c => c.matched).length} / ${dayCards.length}`);
for (const [k, v] of Object.entries(hist(dayCards)).sort((a, b) => b[1] - a[1])) {
  console.log(`      ${k.padEnd(24)} ${v}`);
}

const monCfg = JSON.parse(JSON.stringify(BASE));
monCfg.salary = { enabled: true, unit: 'month', day: { min: 0, max: 0 }, month: { min: 10, max: 30 } };
const monCards = run(monCfg);
console.log(`    按「月薪 10~30K」筛：通过 ${monCards.filter(c => c.matched).length} / ${monCards.length}`);
for (const [k, v] of Object.entries(hist(monCards)).sort((a, b) => b[1] - a[1])) {
  console.log(`      ${k.padEnd(24)} ${v}`);
}

// ---- B 已沟通过滤 ----
console.log('\n【B】已沟通过滤（本地投递记录）');
const ids = plain.map(c => c.jobId).filter(Boolean);
const half = ids.slice(0, Math.ceil(ids.length / 2));
const contactCfg = JSON.parse(JSON.stringify(BASE));
contactCfg.appliedJobs = half;
const contactCards = run(contactCfg);
const killed = contactCards.filter(c => !c.matched).length;
console.log(`    标记 ${half.length} 个 jobId 为「已聊过」→ 淘汰 ${killed} 张`);
console.log(`    通过 ${contactCards.filter(c => c.matched).length} / ${contactCards.length}`);
const offCfg = JSON.parse(JSON.stringify(contactCfg));
offCfg.skipContacted = false;
const offCards = run(offCfg);
console.log(`    关掉开关后：通过 ${offCards.filter(c => c.matched).length} / ${offCards.length}（应恢复全部）`);
console.log(`    样例淘汰原因：${(contactCards.find(c => !c.matched) || {}).matchReason || '-'}`);
console.log('');
