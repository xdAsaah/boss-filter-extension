/**
 * salary-range-semantics-test.js — 薪资下限比较的语义
 *
 * 真实事故：用户设日薪下限 249，结果 18 个里 13 个是 150~200 元/天。
 * 根因：_compareSalary 拿 **岗位薪资上限 sal.max** 跟用户下限比：
 *   if (min > 0 && sal.max > 0 && sal.max < min) → 淘汰
 * 于是「200-250元/天」因为上限 250 >= 249 被放行，日薪筛选形同失效。
 *
 * 现在的语义：看**岗位最低薪资 sal.min** —— 达不到我的下限就淘汰。
 *
 * 覆盖：
 *   A. 日薪：低于下限淘汰 / 达标保留 / 无阈值放行
 *   B. 月薪：同理
 *   C. 上限判断仍然生效
 *   D. 单位标签不重复（旧版输出过「10K-15KK/月」）
 *   E. 解析不出薪资 → 失败放行（不误杀）
 *   F. 用用户真实遇到的 6 个薪资值做回归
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

const DAY = { min: 249, max: 500 };
const MONTH = { min: 18, max: 30 };
const cfg = { salary: { enabled: true, unit: 'both', day: DAY, month: MONTH } };
const chk = (min, max, unit) => F.checkSalary({ salary: { min, max, unit } }, cfg);

(async () => {
  // ============================================================
  console.log('\n【A】日薪（下限 249，上限 500）');
  {
    const r1 = chk(200, 250, 'day');
    assert(r1.pass === false, '★ 200-250 → 淘汰（下限 200 < 249）', JSON.stringify(r1));
    assert(/薪资低于下限/.test(r1.reason), '原因写明「薪资低于下限」', r1.reason);

    assert(chk(150, 250, 'day').pass === false, '150-250 → 淘汰');
    assert(chk(130, 260, 'day').pass === false, '130-260 → 淘汰');
    assert(chk(150, 300, 'day').pass === false, '★ 150-300 → 淘汰（上限高不代表最低薪资达标）');
    assert(chk(249, 300, 'day').pass === true, '249-300 → 保留（正好达标）');
    assert(chk(250, 280, 'day').pass === true, '250-280 → 保留');
    assert(chk(300, 500, 'day').pass === true, '300-500 → 保留');
    assert(chk(600, 800, 'day').pass === false, '600-800 → 淘汰（高于上限 500）');

    // 无阈值 → 放行
    const r2 = F.checkSalary({ salary: { min: 100, max: 150, unit: 'day' } },
      { salary: { enabled: true, unit: 'both', day: { min: 0, max: 0 }, month: MONTH } });
    assert(r2.pass === true, '日薪没设阈值 → 放行');
  }

  // ============================================================
  console.log('\n【B】月薪（下限 18K，上限 30K）');
  {
    assert(chk(10, 15, 'month').pass === false, '10-15K → 淘汰');
    assert(chk(15, 20, 'month').pass === false, '15-20K → 淘汰（最低 15 < 18）');
    assert(chk(18, 25, 'month').pass === true, '18-25K → 保留');
    assert(chk(25, 40, 'month').pass === true, '★ 25-40K → 保留（最低 25 >= 18，上限 40 超了也不淘汰）');
    assert(chk(35, 50, 'month').pass === false, '35-50K → 淘汰（最低 35 > 上限 30）');
  }

  // ============================================================
  console.log('\n【C】单位标签不重复');
  {
    const r = chk(10, 15, 'month');
    assert(!/KK/.test(r.reason), '★ 月薪原因里没有重复的「KK」', r.reason);
    assert(/10-15K\/月/.test(r.reason), '格式为「10-15K/月」', r.reason);

    const r2 = chk(100, 200, 'day');
    assert(/元\/天/.test(r2.reason), '日薪格式为「100-200元/天」', r2.reason);
  }

  // ============================================================
  console.log('\n【D】解析不出薪资 → 失败放行（不误杀）');
  {
    assert(F.checkSalary({ salary: { min: 0, max: 0, unit: 'unknown' } }, cfg).pass === true,
      'min=0 → 放行');
    assert(F.checkSalary({ salary: {} }, cfg).pass === true, '空 salary → 放行');
    assert(F.checkSalary({}, cfg).pass === true, '没有 salary 字段 → 放行');
  }

  // ============================================================
  console.log('\n【E】用户真实遇到的 18 个结果里的薪资回归');
  {
    // 审计时抓到的实际薪资
    const realCases = [
      { min: 200, max: 250, unit: 'day', want: false, note: '同趣科技 游戏开发实习生' },
      { min: 200, max: 250, unit: 'day', want: false, note: '恩和生物 测试实习生' },
      { min: 150, max: 250, unit: 'day', want: false, note: '杭州五维 Agent data实习生' },
      { min: 130, max: 260, unit: 'day', want: false, note: '杭州循证 开发工程师' },
      { min: 250, max: 280, unit: 'day', want: true, note: '杭州元乾曜象 AI 3D Agent' },
      { min: 300, max: 500, unit: 'day', want: true, note: '杭州英飞思 AI测试实习生' },
    ];
    let bad = 0;
    for (const c of realCases) {
      const r = F.checkSalary({ salary: { min: c.min, max: c.max, unit: c.unit } }, cfg);
      const ok = r.pass === c.want;
      if (!ok) bad++;
      console.log(`    ${ok ? '✓' : '✗'} ${c.min}-${c.max}元/天 → ${r.pass ? '保留' : '淘汰'}  (${c.note})`);
    }
    assert(bad === 0, '6 个真实薪资全部符合预期（4 个该淘汰的确实淘汰了）', `错 ${bad} 个`);
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m薪资区间语义测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m薪资区间语义测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
