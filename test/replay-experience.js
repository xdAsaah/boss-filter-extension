/**
 * 用真实 BOSS 列表快照复算「排除 1 年以上经验」的实际效果
 *
 * 数据源：test/real-list-snapshot.html（2026-09-29 从真实登录态导出的 15 张卡片）
 *
 * 输出：
 *   【A】真实快照里每张卡片的经验档位分布
 *   【B】新规则（默认排除 1-3年 及以上）下的通过数
 *   【C】单变量：保留 1-3年 会多出几个
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');
const SNAP = fs.readFileSync(path.join(__dirname, 'real-list-snapshot.html'), 'utf8');

const html = `<!DOCTYPE html><html><body><ul>${SNAP}</ul></body></html>`;
const dom = new JSDOM(html, {
  runScripts: 'outside-only', pretendToBeVisual: true,
  url: 'https://www.zhipin.com/web/geek/jobs?query=agent&city=101210100',
});
const ctx = dom.getInternalVMContext();
dom.window.console.log = () => {};
dom.window.console.warn = () => {};
vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
const F = vm.runInContext('BossFilter', ctx);
const LEVELS = vm.runInContext('EXPERIENCE_LEVELS', ctx);
const BY = vm.runInContext('EXPERIENCE_BY_CODE', ctx);

const cards = F.findJobCards().map(c => F.parseJobCard(c));
console.log(`快照卡片数: ${cards.length}\n`);

const BASE = {
  enabled: true,
  keywords: { mode: 'or', include: [], exclude: [] },
  companyBlacklist: [],
  jobType: { enabled: false },
  hrActivity: { enabled: false, minLevel: 'any' },
  location: { enabled: false, cities: [], districts: [] },
  salary: { enabled: false },
  skipContacted: false,
};

// ---------- 【A】档位分布 ----------
console.log('【A】真实快照的经验档位分布');
const dist = {};
for (const c of cards) {
  const k = c.experience ? `${c.experience.code} ${c.experience.label}` : '(认不出)';
  dist[k] = (dist[k] || 0) + 1;
}
for (const [k, v] of Object.entries(dist).sort()) console.log(`   ${String(v).padStart(2)} 张  ${k}`);
console.log('   ' + '-'.repeat(46));
console.log(`   样本卡片的原始标签（前 6 张）:`);
cards.slice(0, 6).forEach(c => {
  console.log(`     ${(c.experience ? c.experience.label : '认不出').padEnd(8)} | ${(c.tags || []).join(' / ')}`);
});

// ---------- 【B】新规则 ----------
function run(cfg, label) {
  F.config = cfg;
  const cs = F.findJobCards().map(c => F.parseJobCard(c));
  F.filter(cs);
  const pass = cs.filter(c => c.matched);
  console.log(`\n${label}`);
  console.log(`   通过 ${pass.length}/${cs.length}`);
  const killed = cs.filter(c => !c.matched);
  if (killed.length) {
    console.log(`   淘汰明细（按原因分组）:`);
    const g = {};
    killed.forEach(c => { const r = (c.matchReason || '').split(':')[0]; (g[r] = g[r] || []).push(c.experience ? c.experience.label : '?'); });
    for (const [r, arr] of Object.entries(g)) console.log(`     · ${r}: ${arr.length} 张 [${arr.join(', ')}]`);
  }
  return pass.length;
}

console.log('\n' + '='.repeat(60));
console.log(' 【B】复算');
console.log('='.repeat(60));

const nDefault = run({ ...BASE, experience: { enabled: true, values: ['01', '08', '02', '03'] } },
  '▶ 默认规则：保留「经验不限/在校生/应届生/1年以内」，排除 1-3年 及以上');

const nKeep13 = run({ ...BASE, experience: { enabled: true, values: ['01', '08', '02', '03', '04'] } },
  '▶ 变体：额外保留 1-3年');

const nOff = run({ ...BASE, experience: { enabled: false, values: [] } },
  '▶ 对照：关闭经验筛选');

console.log('\n' + '='.repeat(60));
console.log(' 【C】结论');
console.log('='.repeat(60));
console.log(`   关闭经验筛选          : ${nOff} 个`);
console.log(`   默认（排除 1-3年+）   : ${nDefault} 个   ← 少 ${nOff - nDefault} 个`);
console.log(`   保留 1-3年            : ${nKeep13} 个   ← 少 ${nOff - nKeep13} 个`);
console.log('');
console.log('   ⚠️ 快照来自未登录/未渲染态，薪资与活跃度字段大量为空，');
console.log('      经验档位判定基于标签文本，与实际登录态一致。');
