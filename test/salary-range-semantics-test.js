/**
 * salary-range-semantics-test.js — 薪资筛选的「区间交集」语义
 *
 * 规则（用户最终确定）：**岗位薪资区间与我的可接受区间有交集就通过**。
 * 也就是说，我的下限落在对方的区间内就行；对方区间更好（下限更高）也算通过。
 *
 * 这个函数改过三次，前两次都翻车，所以这里把边界钉死：
 *   版本1 · 用 sal.max < min  → 「200-250」因上限 250≥249 被放行，筛选形同失效
 *   版本2 · 用 sal.min < min  → 「300-500」这种明显更好的岗位反被误杀
 *   版本3 · 区间交集（当前）  → 两边都不误判
 *
 * 以「日薪 250~400、月薪 18~30K」为例：
 *   200-250 元/天 → ✅（250 正好够到下限）
 *   150-200 元/天 → ❌（最高才 200）
 *   130-260 元/天 → ✅（区间包含 250）
 *   300-500 元/天 → ✅（比要求更好）
 *   500-600 元/天 → ❌（最低 500 超过上限 400）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>',
  { runScripts: 'outside-only', url: 'https://www.zhipin.com/' });
const ctx = dom.getInternalVMContext();
dom.window.console.log = () => {};
vm.runInContext(fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8'), ctx, { filename: 's.js' });
vm.runInContext(fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8'), ctx, { filename: 'f.js' });
const F = vm.runInContext('BossFilter', ctx);

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

const cfg = { salary: { enabled: true, unit: 'both', day: { min: 250, max: 400 }, month: { min: 18, max: 30 } } };
const chk = (min, max, unit) => F.checkSalary({ salary: { min, max, unit } }, cfg);

(async () => {
  // ============================================================
  console.log('\n【A】日薪：我的范围 [250, 400]');
  {
    // 通过
    const passCases = [
      [200, 250, '250 正好落在边界上（含下限）'],
      [130, 260, '区间包含 250'],
      [150, 300, '区间包含 250'],
      [250, 280, '正好从下限起步'],
      [300, 500, '比要求更好，不该误杀'],
      [400, 450, '刚好碰到上限'],
    ];
    for (const [a, b, note] of passCases) {
      const r = chk(a, b, 'day');
      assert(r.pass === true, `${a}-${b} 元/天 → 通过（${note}）`, JSON.stringify(r));
    }

    // 淘汰
    const failCases = [
      [150, 200, '最高 200 够不到 250'],
      [100, 150, '差太远'],
      [500, 600, '最低 500 超过上限 400'],
      [450, 800, '最低 450 超过上限 400'],
    ];
    for (const [a, b, note] of failCases) {
      const r = chk(a, b, 'day');
      assert(r.pass === false, `${a}-${b} 元/天 → 淘汰（${note}）`, JSON.stringify(r));
    }

    const low = chk(150, 200, 'day');
    assert(/薪资低于下限/.test(low.reason), '薪资太低的淘汰原因正确', low.reason);
    const high = chk(500, 600, 'day');
    assert(/薪资高于上限/.test(high.reason), '薪资太高的淘汰原因正确', high.reason);
  }

  // ============================================================
  console.log('\n【B】月薪：我的范围 [18, 30]');
  {
    for (const [a, b, note] of [
      [15, 20, '20 够到 18'],
      [18, 25, '正好起步'],
      [25, 40, '比要求更好'],
      [12, 24, '区间包含 18'],
      [30, 45, '刚好碰到上限'],
    ]) {
      const r = chk(a, b, 'month');
      assert(r.pass === true, `${a}-${b}K/月 → 通过（${note}）`, JSON.stringify(r));
    }

    for (const [a, b, note] of [
      [10, 15, '最高 15 够不到 18'],
      [8, 12, '差太远'],
      [35, 50, '最低 35 超过上限 30'],
    ]) {
      const r = chk(a, b, 'month');
      assert(r.pass === false, `${a}-${b}K/月 → 淘汰（${note}）`, JSON.stringify(r));
    }
  }

  // ============================================================
  console.log('\n【C】单位标签不重复');
  {
    const r = chk(10, 15, 'month');
    assert(!/KK/.test(r.reason), '月薪原因里没有重复的「KK」', r.reason);
    assert(/K\/月/.test(r.reason), '格式为「10-15K/月」', r.reason);
    const r2 = chk(100, 200, 'day');
    assert(/元\/天/.test(r2.reason), '日薪格式为「100-200元/天」', r2.reason);
  }

  // ============================================================
  console.log('\n【D】解析不出薪资 → 失败放行（不误杀）');
  {
    assert(F.checkSalary({ salary: { min: 0, max: 0, unit: 'unknown' } }, cfg).pass === true, 'min=0 → 放行');
    assert(F.checkSalary({ salary: {} }, cfg).pass === true, '空 salary → 放行');
    assert(F.checkSalary({}, cfg).pass === true, '没有 salary 字段 → 放行');
  }

  // ============================================================
  console.log('\n【D2】不设上限（max=0）时只卡下限');
  {
    const c2 = { salary: { enabled: true, unit: 'both', day: { min: 250, max: 0 }, month: { min: 0, max: 0 } } };
    assert(F.checkSalary({ salary: { min: 300, max: 999, unit: 'day' } }, c2).pass === true, '300-999 → 通过（无上限）');
    assert(F.checkSalary({ salary: { min: 100, max: 200, unit: 'day' } }, c2).pass === false, '100-200 → 淘汰');
  }

  // ============================================================
  console.log('\n【E】用户真实遇到的薪资值回归');
  {
    // 这是审计 18 个结果时抓到的真实薪资
    const realCases = [
      { min: 200, max: 250, unit: 'day', want: true, note: '同趣科技 游戏开发实习生（250 够到下限）' },
      { min: 200, max: 250, unit: 'day', want: true, note: '恩和生物 测试实习生' },
      { min: 150, max: 250, unit: 'day', want: true, note: '杭州五维 Agent data实习生（含 250）' },
      { min: 130, max: 260, unit: 'day', want: true, note: '杭州循证 开发工程师（含 250）' },
      { min: 250, max: 280, unit: 'day', want: true, note: '杭州元乾曜象 AI 3D Agent' },
      { min: 300, max: 500, unit: 'day', want: true, note: '杭州英飞思 AI测试实习生' },
      { min: 100, max: 150, unit: 'day', want: false, note: '低于下限的实习岗' },
    ];
    let bad = 0;
    for (const c of realCases) {
      const r = F.checkSalary({ salary: { min: c.min, max: c.max, unit: c.unit } }, cfg);
      const ok = r.pass === c.want;
      if (!ok) bad++;
      console.log(`    ${ok ? '✓' : '✗'} ${c.min}-${c.max}元/天 → ${r.pass ? '保留' : '淘汰'}  (${c.note})`);
    }
    assert(bad === 0, '7 个真实薪资全部符合「区间交集」预期', `错 ${bad} 个`);
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m薪资区间语义测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m薪资区间语义测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
