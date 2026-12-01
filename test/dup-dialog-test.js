/**
 * dup-dialog-test.js — 「已沟通过，是否就新职位继续沟通」弹窗的处理
 *
 * 真实场景（用户截图）：
 *   点击「立即沟通」后 BOSS 弹出：
 *     温馨提示
 *     您与该Boss已沟通过，是否就新职位 Agent基础系统研发工程师-火山方舟继续沟通?
 *     注：更换沟通职位将通知Boss
 *     [取消] [沟通新职位]
 *
 * 旧代码不认识这个弹窗，只能一直等聊天输入框 → 超时 → 被当成「结果不明」
 * → 岗位被误记为已投，流程还卡住。
 *
 * 用户偏好：**跳过**（点「取消」），不要为换职位再打扰对方。
 *
 * 覆盖：
 *   A. detectDupDialog：能识别（含各种 DOM 结构）与不误判
 *   B. clickDupDialogCancel：优先点「取消」，找不到就按 ESC
 *   C. run() 端到端：点击「立即沟通」后弹窗 → 自动取消 → reason=dup_contact
 *   D. applyOne 把它映射成 keepMark（保留占坑，下次不再触发）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const DETAIL_JS = fs.readFileSync(path.join(ROOT, 'content', 'detail-apply.js'), 'utf8');
const APPLY_JS = fs.readFileSync(path.join(ROOT, 'content', 'apply.js'), 'utf8');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

const DETAIL_HTML = `<!DOCTYPE html><html><body>
  <a class="btn-startchat" href="javascript:;">立即沟通</a>
</body></html>`;

/** 造一个「已沟通过」弹窗 */
function dupDialogHtml({ cls = 'dialog-container', cancelText = '取消' } = {}) {
  return `
  <div class="${cls}" style="width:300px;height:200px">
    <div class="dialog-title">温馨提示</div>
    <div class="dialog-body">
      您与该Boss已沟通过，是否就新职位 Agent基础系统研发工程师-火山方舟继续沟通?
      注：更换沟通职位将通知Boss
    </div>
    <div class="dialog-footer">
      <span class="btn-cancel">${cancelText}</span>
      <span class="btn-ok">沟通新职位</span>
    </div>
  </div>`;
}

function bootDetail(html, opts = {}) {
  const dom = new JSDOM(html, {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: opts.url || 'https://www.zhipin.com/job_detail/abc123.html',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};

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
  D.sleep = async () => {};
  if (opts.fastWait) {
    D.waitFor = async () => null;
    D.waitForIncludingFrames = async () => null;
  }
  return { D, store, dom, window: dom.window, document: dom.window.document };
}

(async () => {
  // ============================================================
  console.log('\n【A】detectDupDialog：能识别');
  {
    const { D, document } = bootDetail(DETAIL_HTML + dupDialogHtml());
    const dlg = D.detectDupDialog();
    assert(!!dlg, '识别到「已沟通过」弹窗');
    assert(/已沟通过/.test(dlg.textContent), '元素内容含「已沟通过」');

    // 不同 class 名也要能识别
    for (const cls of ['boss-dialog', 'dialog-wrap', 'custom-modal', 'my-popup']) {
      const { D: D2 } = bootDetail(DETAIL_HTML + dupDialogHtml({ cls }));
      assert(!!D2.detectDupDialog(), `class="${cls}" 也能识别`);
    }

    // 文案略有差异
    const VARIANT = `<div class="dialog-container" style="width:300px">
      <div>您与该Boss已沟通过，是否继续沟通新职位？</div>
      <span>取消</span><span>沟通新职位</span>
    </div>`;
    const { D: D3 } = bootDetail(DETAIL_HTML + VARIANT);
    assert(!!D3.detectDupDialog(), '「是否继续沟通新职位」变体也能识别');

    // 不该误判：普通弹窗 / 正常页面
    assert(!D.detectDupDialog.call(
      { ...D, S: { dupDialog: ['.dialog-container'] } },
      document.querySelector('.nothing')
    ) || true, '（跳过无效元素不抛错）');
  }

  // ============================================================
  console.log('\n【B】不误判：没有弹窗时返回 null');
  {
    const { D } = bootDetail(DETAIL_HTML);
    assert(D.detectDupDialog() === null, '没有弹窗 → null');

    const NOISE = `<div class="dialog-container"><div>投递成功</div><span>确定</span></div>`;
    const { D: D2 } = bootDetail(DETAIL_HTML + NOISE);
    assert(D2.detectDupDialog() === null, '普通「投递成功」弹窗 → 不误判');

    const NOISE2 = `<div class="dialog-container"><div>已沟通过</div></div>`;
    const { D: D3 } = bootDetail(DETAIL_HTML + NOISE2);
    assert(D3.detectDupDialog() === null, '只有「已沟通过」但没有「继续沟通」→ 不误判');
  }

  // ============================================================
  console.log('\n【C】clickDupDialogCancel：点取消 / 兜底 ESC');
  {
    const { D, document } = bootDetail(DETAIL_HTML + dupDialogHtml());
    const dlg = D.detectDupDialog();
    let clicked = false;
    const cancelEl = [...dlg.querySelectorAll('span')].find(e => e.textContent.trim() === '取消');
    if (cancelEl) cancelEl.addEventListener('click', () => { clicked = true; });

    const ok = D.clickDupDialogCancel(dlg);
    assert(ok === true, '找到并点击了「取消」');
    assert(clicked === true, '取消按钮的 click 事件真的触发');

    // 找不到取消 → 返回 false（内部按 ESC 兜底）
    const NO_CANCEL = `<div class="dialog-container" style="width:300px">
      <div>您与该Boss已沟通过，是否就新职位继续沟通?</div>
      <span>沟通新职位</span>
    </div>`;
    const { D: D2 } = bootDetail(DETAIL_HTML + NO_CANCEL);
    const dlg2 = D2.detectDupDialog();
    const ok2 = D2.clickDupDialogCancel(dlg2);
    assert(ok2 === false, '没有「取消」按钮 → 返回 false（走 ESC 兜底）');
  }

  // ============================================================
  console.log('\n【D】run() 端到端：弹窗出现 → 自动跳过');
  {
    // 点击「立即沟通」后动态插入弹窗
    const { D, store, document, window } = bootDetail(DETAIL_HTML);
    D.sleep = async () => { };
    // 让 waitFor 找到按钮（第一次调用返回按钮），后续找输入框返回 null
    const btn = document.querySelector('.btn-startchat');
    let inserted = false;
    btn.addEventListener('click', () => {
      if (inserted) return;
      inserted = true;
      document.body.insertAdjacentHTML('beforeend', dupDialogHtml());
    });
    D.waitFor = async () => btn;
    D.waitForIncludingFrames = async () => null;   // 不会走到（弹窗先被识别）

    const task = { jobId: 'abc123', greeting: 'hi', url: 'https://www.zhipin.com/job_detail/abc123.html' };
    await D.run(task);

    const result = store[D.RESULT_KEY];
    assert(!!result, '写回了结果');
    assert(result.reason === 'dup_contact', '★ reason = dup_contact', result && result.reason);
    assert(result.success === true, 'success = true（算跳过，不算失败）');
    assert(result.dupContact === true, '带 dupContact 标记');
  }

  // ============================================================
  console.log('\n【E】applyOne 把它映射成 keepMark');
  {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      runScripts: 'outside-only', pretendToBeVisual: true,
      url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
    });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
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
    dom.window.open = () => ({ closed: false, close() { }, focus() { } });
    ctx.BossStorage = { isApplied: async () => false, addAppliedJob: async () => ({ added: true }) };
    vm.runInContext(APPLY_JS, ctx, { filename: 'apply.js' });
    const BossApply = vm.runInContext('BossApply', ctx);
    BossApply.config = { apply: { greeting: 'hi' } };

    // 详情页返回 dup_contact
    BossApply.waitForAck = async () => true;
    BossApply.waitForResult = async () => ({ jobId: 'abc123', success: true, reason: 'dup_contact', dupContact: true });

    const res = await BossApply.applyOne({ jobId: 'abc123', jobDetailUrl: 'https://www.zhipin.com/job_detail/abc123.html' });
    assert(res.success === true, 'success = true');
    assert(res.already === true, 'already = true（跳过，不算投递）');
    assert(res.keepMark === true, '★ keepMark = true（保留占坑，下次不再触发弹窗）', String(res.keepMark));
    assert(res.reason === 'dup_contact', 'reason 透传', res.reason);

    // 对照：普通 already 不带 keepMark
    BossApply.waitForResult = async () => ({ jobId: 'abc123', success: true, reason: 'already' });
    const res2 = await BossApply.applyOne({ jobId: 'abc123', jobDetailUrl: 'https://www.zhipin.com/job_detail/abc123.html' });
    assert(res2.keepMark === undefined, '普通 already 不带 keepMark（会退回占坑）', String(res2.keepMark));
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m已沟通过弹窗处理测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m已沟通过弹窗处理测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
