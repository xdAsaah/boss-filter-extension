/**
 * interruptible-stop-test.js — 「点停止后半天没反应」的修复验证
 *
 * 真实问题：投递间隔按节奏可能是 4~9 秒，风控降速后 16~36 秒。
 * 旧实现是 `await sleep(interval)` —— 纯等待，中途不检查停止标志，
 * 用户点了停止要等这一觉睡完，表现就是「半天没反应」。
 *
 * 修复：BossPacer.sleepInterruptible(ms, shouldStop) 分段等待，
 *       每 200ms 检查一次，停止指令最多 200ms 就生效。
 *
 * 覆盖：
 *   A. 停止信号能打断等待，且响应时间 < 500ms
 *   B. 没有停止信号时睡满
 *   C. 长等待（36 秒级）也能立即中断
 *   D. 边界：ms=0 / 负数 / 非数字
 *   E. shouldStop 抛错不会让等待卡死
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

function boot() {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>',
    { runScripts: 'outside-only', url: 'https://www.zhipin.com/' });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.chrome = {
    storage: {
      sync: { get: (k, cb) => cb({}), set: (o, cb) => { cb && cb(); } },
      local: { get: (k, cb) => cb({}), set: (o, cb) => { cb && cb(); } },
    },
    runtime: { id: 'test', getManifest: () => ({ version: '1.0.0' }) },
  };
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  return vm.runInContext('BossPacer', ctx);
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  const P = boot();

  assert(typeof P.sleepInterruptible === 'function', 'BossPacer.sleepInterruptible 存在');

  // ============================================================
  console.log('\n【A】停止信号能打断等待');
  {
    let stop = false;
    const t0 = Date.now();

    // 300ms 后置停止信号，等待总长 30 秒（模拟风控降速后的长间隔）
    setTimeout(() => { stop = true; }, 300);

    const done = await P.sleepInterruptible(30000, () => stop);
    const elapsed = Date.now() - t0;

    assert(done === false, '返回 false（表示被中断）');
    assert(elapsed < 1000, `★ 300ms 就响应了，没有等满 30 秒（实际 ${elapsed}ms）`, String(elapsed));
  }

  // ============================================================
  console.log('\n【B】没有停止信号时睡满');
  {
    const t0 = Date.now();
    const done = await P.sleepInterruptible(600, () => false);
    const elapsed = Date.now() - t0;
    assert(done === true, '返回 true（睡满了）');
    assert(elapsed >= 590 && elapsed < 1200, `实际等了 ${elapsed}ms（约 600ms）`, String(elapsed));
  }

  // ============================================================
  console.log('\n【C】超长等待（36 秒级）也能立即中断');
  {
    let stop = false;
    const t0 = Date.now();
    setTimeout(() => { stop = true; }, 200);
    const done = await P.sleepInterruptible(36000, () => stop);
    const elapsed = Date.now() - t0;
    assert(done === false, '被中断');
    assert(elapsed < 800, `★ 36 秒的等待 200ms 就断了（实际 ${elapsed}ms）`, String(elapsed));
  }

  // ============================================================
  console.log('\n【D】边界值');
  {
    const t0 = Date.now();
    const r1 = await P.sleepInterruptible(0, () => false);
    assert(r1 === true, 'ms=0 → 立即返回 true');
    assert(Date.now() - t0 < 200, 'ms=0 不卡');

    const r2 = await P.sleepInterruptible(-100, () => false);
    assert(r2 === true, '负数 → 立即返回 true');

    const r3 = await P.sleepInterruptible('abc', () => false);
    assert(r3 === true, '非数字 → 立即返回 true');
  }

  // ============================================================
  console.log('\n【E】shouldStop 抛错不会卡死');
  {
    const t0 = Date.now();
    let threw = false;
    try {
      await P.sleepInterruptible(200, () => { throw new Error('boom'); });
    } catch (e) {
      threw = true;
    }
    const elapsed = Date.now() - t0;
    // 抛错传播出来也算正常（调用方 try/catch），关键是别卡住
    assert(elapsed < 1000, `没有卡死（${elapsed}ms）`, String(elapsed));
    console.log(`    （shouldStop 抛错时 ${threw ? '异常向外传播' : '被忽略'}）`);
  }

  // ============================================================
  console.log('\n【F】确认投递循环用的是可中断版本');
  {
    const applySrc = fs.readFileSync(path.join(ROOT, 'content', 'apply.js'), 'utf8');
    assert(/_sleepOrStop/.test(applySrc), 'apply.js 有 _sleepOrStop 方法');
    assert(/_sleepOrStop\(this\.randomInterval\(\)\)/.test(applySrc),
      '★ 投递间隔调用的是 _sleepOrStop（不再是裸 sleep）');
    assert(!/await this\.sleep\(this\.randomInterval\(\)\)/.test(applySrc),
      '不再有裸的 sleep(randomInterval())');

    const pilotSrc = fs.readFileSync(path.join(ROOT, 'content', 'auto-pilot.js'), 'utf8');
    assert(/_sleepOrStop\(ms\)/.test(pilotSrc), '★ auto-pilot 的间隔也改成可中断');

    const contentSrc = fs.readFileSync(path.join(ROOT, 'content', 'content.js'), 'utf8');
    assert(/sleepInterruptible\(ms, \(\) => !resultsApplying\)/.test(contentSrc),
      '★ 结果面板的「一键投递」间隔可被中断');
    assert(/正在停止/.test(contentSrc), '停止按钮点了会立即显示「正在停止」');
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m可中断停止测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m可中断停止测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
