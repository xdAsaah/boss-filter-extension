/**
 * apply-ack-test.js — 一键投递「假成功」的修复验证
 *
 * 真实事故（用户报「一键投递根本没完成」）：
 *   日志里 32 次投递**全部**是「详情页处理超时（结果不明）」，
 *   _bossApplyResult 一个都没写回 —— 说明详情页根本没执行。
 *   但旧逻辑把超时一律当 ambiguous → 保留占坑 + 今日计数 +1
 *   → 用户看到"已记为已投"，BOSS 上实际一个会话都没建立，
 *     今日计数还从 23 虚增到 55，且这些岗位以后永远被跳过。
 *
 * 修复：
 *   详情页 content script 一启动就写 ACK 心跳。
 *   列表页先等 ACK（15s）：
 *     - 没等到 → 详情页没起来 → **普通失败**（回滚占坑，可重试）
 *     - 等到了 → 才是「结果不明」（保留占坑，防重复投）
 *
 * 覆盖：
 *   A. 无 ACK → 失败（非 ambiguous），任务被清理
 *   B. 有 ACK 但无结果 → ambiguous + started
 *   C. 有 ACK + 成功结果 → success
 *   D. 有 ACK + 失败结果 → 失败（无 ambiguous）
 *   E. window.open 被拦截 → 失败 + 清理任务
 *   F. detail-apply 启动时写 ACK；URL 不匹配时写回失败结果（不漏）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const APPLY_JS = fs.readFileSync(path.join(ROOT, 'content', 'apply.js'), 'utf8');
const DETAIL_JS = fs.readFileSync(path.join(ROOT, 'content', 'detail-apply.js'), 'utf8');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

/** 在列表页上下文里启动 apply.js */
function bootList({ openReturnsNull = false } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.console.warn = () => {};

  const store = {};
  ctx.chrome = {
    storage: {
      local: {
        get: (keys, cb) => { const r = {}; (Array.isArray(keys) ? keys : [keys]).forEach(k => { r[k] = store[k] !== undefined ? store[k] : null; }); cb(r); },
        set: (obj, cb) => { Object.assign(store, obj); cb && cb(); },
        remove: (keys, cb) => { (Array.isArray(keys) ? keys : [keys]).forEach(k => delete store[k]); cb && cb(); },
      },
    },
  };

  const opened = [];
  dom.window.open = (url) => {
    if (openReturnsNull) return null;
    const w = { closed: false, close() { this.closed = true; }, focus() { } };
    opened.push({ url, w });
    return w;
  };

  ctx.BossStorage = { isApplied: async () => false, addAppliedJob: async () => ({ added: true }) };
  vm.runInContext(APPLY_JS, ctx, { filename: 'apply.js' });

  const BossApply = vm.runInContext('BossApply', ctx);
  BossApply.config = { apply: { greeting: 'hi', intervalMin: 1, intervalMax: 1, maxPerSession: 0 } };
  return { BossApply, store, opened, dom };
}

/** 在详情页上下文里启动 detail-apply.js */
function bootDetail({ href = 'https://www.zhipin.com/job_detail/abc123.html' } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true, url: href,
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.console.warn = () => {};

  const store = {};
  ctx.chrome = {
    storage: {
      local: {
        get: (keys, cb) => { const r = {}; (Array.isArray(keys) ? keys : [keys]).forEach(k => { r[k] = store[k] !== undefined ? store[k] : null; }); cb(r); },
        set: (obj, cb) => { Object.assign(store, obj); cb && cb(); },
        remove: (keys, cb) => { (Array.isArray(keys) ? keys : [keys]).forEach(k => delete store[k]); cb && cb(); },
      },
    },
  };
  vm.runInContext(DETAIL_JS, ctx, { filename: 'detail-apply.js' });
  const D = vm.runInContext('BossDetailApply', ctx);
  // 让 run() 走最短路径（找不到按钮 → 写失败结果）
  D.sleep = async () => {};
  D.waitFor = async () => null;
  return { D, store };
}

const CARD = {
  jobId: 'abc123',
  title: 'AI Agent 开发',
  jobDetailUrl: 'https://www.zhipin.com/job_detail/abc123.html',
};

(async () => {
  const TASK_KEY = '_bossApplyTask';
  const RESULT_KEY = '_bossApplyResult';
  const ACK_KEY = '_bossApplyAck';

  // ============================================================
  console.log('\n【A】详情页没写 ACK → 普通失败（不是 ambiguous）');
  {
    const { BossApply, store } = bootList();
    BossApply.waitForAck = async () => false;          // 模拟详情页没起来
    BossApply.waitForResult = async () => { throw new Error('不应该走到这里'); };

    const res = await BossApply.applyOne(CARD);

    assert(res.success === false, 'success = false');
    assert(res.ambiguous !== true, '★ 不是 ambiguous（不会保留占坑）', String(res.ambiguous));
    assert(/详情页未启动/.test(res.reason), '原因写明「详情页未启动」', res.reason);
    assert(store[TASK_KEY] === undefined, '残留任务被清理');
    assert(store[ACK_KEY] === undefined, 'ACK 被清理');
  }

  // ============================================================
  console.log('\n【B】有 ACK 但没结果 → ambiguous + started');
  {
    const { BossApply } = bootList();
    BossApply.waitForAck = async () => true;
    BossApply.waitForResult = async () => null;        // 详情页执行了但超时

    const res = await BossApply.applyOne(CARD);
    assert(res.success === false, 'success = false');
    assert(res.ambiguous === true, '★ 是 ambiguous（保留占坑防重复投）', String(res.ambiguous));
    assert(res.started === true, '标记 started=true（证明确实执行过）', String(res.started));
    assert(/超时/.test(res.reason), '原因写明超时', res.reason);
  }

  // ============================================================
  console.log('\n【C】有 ACK + 成功结果 → success');
  {
    const { BossApply } = bootList();
    BossApply.waitForAck = async () => true;
    BossApply.waitForResult = async () => ({ jobId: CARD.jobId, success: true, reason: 'sent' });

    const res = await BossApply.applyOne(CARD);
    assert(res.success === true, 'success = true');
    assert(res.already !== true, '不是 already');
  }

  // ============================================================
  console.log('\n【D】有 ACK + 失败结果 → 失败（无 ambiguous）');
  {
    const { BossApply } = bootList();
    BossApply.waitForAck = async () => true;
    BossApply.waitForResult = async () => ({ jobId: CARD.jobId, success: false, reason: '找不到「立即沟通」按钮' });

    const res = await BossApply.applyOne(CARD);
    assert(res.success === false, 'success = false');
    assert(res.ambiguous !== true, '不是 ambiguous（明确失败，可回滚占坑）', String(res.ambiguous));
    assert(/立即沟通/.test(res.reason), '原因透传', res.reason);
  }

  // ============================================================
  console.log('\n【E】window.open 被拦截 → 失败 + 清理');
  {
    const { BossApply, store } = bootList({ openReturnsNull: true });
    const res = await BossApply.applyOne(CARD);
    assert(res.success === false, 'success = false');
    assert(/拦截/.test(res.reason), '原因写明被拦截', res.reason);
    assert(store[TASK_KEY] === undefined, '任务被清理（不会残留成脏任务）');
  }

  // ============================================================
  console.log('\n【F】detail-apply：写 ACK + URL 不匹配也写回结果');
  {
    // F1：正常（URL 匹配）→ 写 ACK，并写回结果
    {
      const { D, store } = bootDetail();
      store[TASK_KEY] = { jobId: 'abc123', url: CARD.jobDetailUrl, greeting: 'hi', ts: Date.now() };
      D._query = () => null;   // 找不到任何按钮 → 走「找不到立即沟通」
      await D.checkAndRun();
      assert(!!store[ACK_KEY], '★ 详情页启动时写了 ACK 心跳', JSON.stringify(store[ACK_KEY]));
      assert(store[ACK_KEY].jobId === 'abc123', 'ACK 里带 jobId');
      assert(!!store[RESULT_KEY], '写回了结果');
      assert(store[RESULT_KEY].success === false, '找不到按钮 → 失败结果');
    }

    // F2：URL 不匹配 → 也要写回失败结果（旧逻辑静默 return，导致列表页干等 45s）
    {
      const { D, store } = bootDetail({ href: 'https://www.zhipin.com/job_detail/OTHER999.html' });
      store[TASK_KEY] = { jobId: 'abc123', url: CARD.jobDetailUrl, greeting: 'hi', ts: Date.now() };
      const handled = await D.checkAndRun();
      assert(handled === true, 'return true（接管了本页）');
      assert(!!store[RESULT_KEY], '★ URL 不匹配也写回结果（不再静默超时）', JSON.stringify(store[RESULT_KEY]));
      assert(store[RESULT_KEY].success === false, '结果是失败');
      assert(/URL/.test(store[RESULT_KEY].reason), '原因写明 URL 不匹配', store[RESULT_KEY].reason);
      assert(store[TASK_KEY] === undefined, '任务被清理');
    }

    // F3：过期任务 → 丢弃且不写 ACK
    {
      const { D, store } = bootDetail();
      store[TASK_KEY] = { jobId: 'abc123', url: CARD.jobDetailUrl, greeting: 'hi', ts: Date.now() - 999999 };
      await D.checkAndRun();
      assert(!store[ACK_KEY], '过期任务不写 ACK');
      assert(store[TASK_KEY] === undefined, '过期任务被清理');
    }
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m投递心跳/假成功修复测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m投递心跳/假成功修复测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
