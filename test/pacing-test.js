/**
 * pacing-test.js — 操作节奏（防风控）
 *
 * 背景：实测投递 1 秒/个时，BOSS 会给 URL 打上 `_security_check` 安全校验标记。
 * 本套件验证：
 *   A. 三种预设的区间正确，且互相有区分
 *   B. 返回的是随机值（不是固定节拍）
 *   C. 风控等级升高 → 自动加倍/四倍
 *   D. autoSlowdown=false 时不降速
 *   E. custom 模式回落到调用方自己的值
 *   F. 配置缺省/非法时退回 normal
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
  const store = {};
  dom.window.chrome = {
    storage: {
      sync: { get: (k, cb) => cb(store), set: (o, cb) => { Object.assign(store, o); cb && cb(); } },
      local: { get: (k, cb) => cb({}), set: (o, cb) => { cb && cb(); } },
    },
    runtime: { id: 'test', getManifest: () => ({ version: '1.0.0' }) },
  };
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  return { P: vm.runInContext('BossPacer', ctx), S: vm.runInContext('Storage', ctx), store, ctx };
}

/** 采样 n 次，返回统计 */
function sample(P, kind, n = 60) {
  const vals = [];
  for (let i = 0; i < n; i++) vals.push(P.ms(kind));
  vals.sort((a, b) => a - b);
  return { min: vals[0], max: vals[n - 1], avg: Math.round(vals.reduce((a, b) => a + b, 0) / n), vals };
}

(async () => {
  // ============================================================
  console.log('\n【A】三种预设的区间');
  {
    const expected = {
      slow: { page: [4000, 8000], scan: [2500, 4000], apply: [8000, 15000] },
      normal: { page: [2500, 5000], scan: [1500, 2800], apply: [4000, 9000] },
      fast: { page: [1500, 2500], scan: [800, 1700], apply: [1000, 3000] },
    };
    for (const [preset, table] of Object.entries(expected)) {
      for (const kind of ['page', 'scan', 'apply']) {
        const [lo, hi] = table[kind];
        assert(
          JSON.stringify(BossPRESET(preset)[kind]) === JSON.stringify([lo, hi]),
          `${preset}.${kind} = [${lo}, ${hi}]`,
          JSON.stringify(BossPRESET(preset)[kind])
        );
      }
    }
  }

  // ============================================================
  console.log('\n【B】返回随机值（不是固定节拍）');
  {
    const { P } = boot();
    P.setConfig({ pacing: { preset: 'normal' } });
    const s = sample(P, 'apply', 60);
    assert(s.vals.length === 60, '采样 60 次');
    assert(new Set(s.vals).size > 30, `结果有 ${new Set(s.vals).size} 种不同取值（够随机）`);
    assert(s.min >= 4000 * 0.8 - 1 && s.max <= 9000 * 1.2 + 1,
      `取值落在抖动后的 [4000,9000] 范围内（${s.min}~${s.max}）`);
  }

  // ============================================================
  console.log('\n【C】风控自动降速：等级 1 加倍，等级 2 四倍');
  {
    const { P } = boot();
    P.setConfig({ pacing: { preset: 'normal', autoSlowdown: true } });

    assert(P.riskLevel === 0, '初始风控等级 0');

    P.markRisk(1);
    assert(P.riskLevel === 1, 'markRisk(1) → 等级 1');
    const s1 = sample(P, 'apply', 40);
    assert(s1.avg >= 8000 && s1.avg <= 18000,
      `等级 1 时投递等待加倍（均值 ${s1.avg}ms）`, String(s1.avg));

    P.markRisk(2);
    assert(P.riskLevel === 2, 'markRisk(2) → 等级 2');
    const s2 = sample(P, 'apply', 40);
    assert(s2.avg >= 16000 && s2.avg <= 36000,
      `等级 2 时再翻倍（均值 ${s2.avg}ms）`, String(s2.avg));

    assert(s2.avg > s1.avg * 1.5, '等级 2 明显慢于等级 1');

    P.resetRisk();
    assert(P.riskLevel === 0, 'resetRisk() → 回到 0');
  }

  // ============================================================
  console.log('\n【D】关掉 autoSlowdown → 不降速');
  {
    const { P } = boot();
    P.setConfig({ pacing: { preset: 'normal', autoSlowdown: false } });
    P.markRisk(2);
    const s = sample(P, 'apply', 40);
    assert(s.avg <= 11000, `即使风控等级 2，均值仍在正常区间（${s.avg}ms）`, String(s.avg));
  }

  // ============================================================
  console.log('\n【E】custom 模式回落到调用方自己的值');
  {
    const { P } = boot();
    P.setConfig({ pacing: { preset: 'custom' } });
    assert(P.ms('apply', 1500) === 1500, 'ms("apply", 1500) → 1500');
    assert(P.ms('page', 800) === 800, 'ms("page", 800) → 800');
    assert(P.ms('scan', 0) === 0, 'ms("scan", 0) → 0');
  }

  // ============================================================
  console.log('\n【F】配置缺省 / 非法');
  {
    const { P } = boot();
    P.setConfig(null);
    const s = sample(P, 'apply', 20);
    assert(s.avg >= 3000 && s.avg <= 11000, `没有配置 → 用 normal（均值 ${s.avg}ms）`);

    P.setConfig({ pacing: { preset: '乱写的' } });
    const s2 = sample(P, 'page', 20);
    assert(s2.avg >= 1900 && s2.avg <= 6200, `非法 preset → 退回 normal（均值 ${s2.avg}ms）`);
  }

  // ============================================================
  console.log('\n【G】最小间隔保护：不会返回 0 或负数');
  {
    const { P } = boot();
    P.setConfig({ pacing: { preset: 'fast' } });
    for (let i = 0; i < 50; i++) {
      const v = P.ms('scan');
      if (v < 300) { assert(false, '出现小于 300ms 的间隔', String(v)); break; }
    }
    assert(true, 'fast 预设下也不会低于 300ms');
  }

  // ============================================================
  console.log('\n【H】Storage 默认配置里有 pacing');
  {
    const { S } = boot();
    const cfg = await S.getConfig();
    assert(cfg.pacing && typeof cfg.pacing === 'object', '配置里有 pacing');
    assert(cfg.pacing.preset === 'normal', `默认 preset = normal（实际 ${cfg.pacing.preset}）`);
    assert(cfg.pacing.autoSlowdown === true, '默认开启自动降速');
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m操作节奏测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m操作节奏测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);

  function BossPRESET(p) {
    const { P } = boot();
    return P.PRESETS[p];
  }
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
