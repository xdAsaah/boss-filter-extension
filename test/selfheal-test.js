/**
 * 自愈注入测试
 *
 * 验证 background/service-worker.js 的决策逻辑：
 *   1. BOSS 页面 + 检测到内容脚本已运行 → 什么都不做
 *   2. BOSS 页面 + 检测不到内容脚本     → 触发补注入（CSS + 全部 JS）
 *   3. 非 BOSS 页面                     → 什么都不做
 *   4. 检测失败（executeScript 抛错）   → 不动手，避免重复注入报「Identifier already declared」
 *   5. 【关键】service-worker 里的文件清单必须与 manifest.json 完全一致
 *      —— 防止以后改 manifest 忘了同步，导致自愈注入漏文件
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function assert(cond, name, extra) {
  if (cond) { console.log('  ✓ ' + name); pass++; }
  else { console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); fail++; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 造一个假的 chrome API，记录所有调用 */
function makeChrome() {
  const calls = { insertCSS: [], executeScript: [], logs: [], warns: [] };
  const listeners = { onUpdated: [], onMessage: [], onInstalled: [] };

  const chrome = {
    runtime: {
      getManifest: () => ({ version: '1.4.3' }),
      onInstalled: { addListener: fn => listeners.onInstalled.push(fn) },
      onMessage: { addListener: fn => listeners.onMessage.push(fn) },
    },
    tabs: {
      onUpdated: { addListener: fn => listeners.onUpdated.push(fn) },
    },
    scripting: {
      insertCSS: async (opts) => { calls.insertCSS.push(opts); },
      executeScript: async (opts) => {
        calls.executeScript.push(opts);
        // 如果是检测探针（有 func），返回预置结果
        if (opts.func) return [{ result: chrome.__probeResult }];
        return [{ result: null }];
      },
    },
    __probeResult: undefined,
    __calls: calls,
    __listeners: listeners,
  };
  return chrome;
}

/** 在 sandbox 里实现 importScripts（service worker 用来加载 utils/inject-files.js） */
function runInSandbox(sandbox, relPath) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  vm.runInContext(src, sandbox, { filename: relPath });
}

/** 载入 service-worker.js（用假 chrome 替换全局） */
function loadSW(probeResult) {
  const chrome = makeChrome();
  chrome.__probeResult = probeResult;

  const sandbox = {
    chrome,
    console: {
      log: (...a) => chrome.__calls.logs.push(a.join(' ')),
      warn: (...a) => chrome.__calls.warns.push(a.join(' ')),
      error: () => {},
    },
    setTimeout, clearTimeout, Promise, JSON, Object, Array, String, RegExp, Date, Math, Number,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.importScripts = (...urls) => {
    for (const u of urls) runInSandbox(sandbox, String(u).replace(/^\//, ''));
  };

  vm.createContext(sandbox);
  runInSandbox(sandbox, 'background/service-worker.js');
  return chrome;
}

/** 单独读取 utils/inject-files.js 的内容 */
function readInjectFiles() {
  const sandbox = { console };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  runInSandbox(sandbox, 'utils/inject-files.js');
  return sandbox.BossInjectFiles;
}

/** 触发一次 tabs.onUpdated */
async function fireUpdate(chrome, url, status = 'complete') {
  const fn = chrome.__listeners.onUpdated[0];
  await fn(1, { status }, { id: 1, url });
  // 等一下内容注入的短延时
  await sleep(800);
}

(async () => {
  console.log('=== 自愈注入逻辑测试 ===\n');

  // ---------- T1: 清单一致性（单一真相源） ----------
  console.log('【T1】运行时权限与注入清单');
  {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    const files = readInjectFiles();
    const mfJs = manifest.content_scripts[0].js;
    const mfCss = manifest.content_scripts[0].css;

    assert(!!files && Array.isArray(files.js) && files.js.length > 0,
      '能读到 inject-files.js 的 JS 清单', JSON.stringify(files && files.js));

    assert(JSON.stringify(files.js) === JSON.stringify(mfJs),
      'JS 清单与 manifest 完全一致（顺序也一致）',
      'inject-files=' + JSON.stringify(files.js) + ' manifest=' + JSON.stringify(mfJs));
    assert(JSON.stringify(files.css) === JSON.stringify(mfCss),
      'CSS 清单与 manifest 一致',
      'inject-files=' + JSON.stringify(files.css) + ' manifest=' + JSON.stringify(mfCss));
    assert(files.js.every(f => fs.existsSync(path.join(ROOT, f))),
      'JS 清单中的文件都存在');
    assert(files.css.every(f => fs.existsSync(path.join(ROOT, f))),
      'CSS 清单中的文件都存在');
    assert(Array.isArray(manifest.optional_host_permissions) &&
      manifest.optional_host_permissions.includes('https://www.zhipin.com/*') &&
      manifest.optional_host_permissions.includes('https://zhipin.com/*'),
      'BOSS 站点是运行时可选权限');
    assert(!manifest.host_permissions,
      '不再使用会被 Edge 默认扣留的安装时 host_permissions');
    assert(!!manifest.content_scripts,
      '保留 content_scripts 以生成可注入的 scriptable_host');

    // popup 也要能读到同一份清单（popup.html 里必须引入 inject-files.js）
    const popupHtml = fs.readFileSync(path.join(ROOT, 'popup/popup.html'), 'utf8');
    const popupJs = fs.readFileSync(path.join(ROOT, 'popup/popup.js'), 'utf8');
    assert(/inject-files\.js/.test(popupHtml), 'popup.html 引入了 inject-files.js');
    assert(/id="btnInject"/.test(popupHtml), 'popup.html 有「注入到当前页面」按钮');
    assert(/id="injectStatus"/.test(popupHtml), 'popup.html 有注入状态显示位');
    assert(/id="btnReload"/.test(popupHtml), 'popup.html 有「重载页面」兜底按钮');
    assert(/id="injectHint"/.test(popupHtml), 'popup.html 有被拦截时的提示块');
    assert(/id="btnCopyDiag"/.test(popupHtml), 'popup.html 有「复制诊断信息」按钮');
    assert(/chrome\.permissions\.request/.test(popupJs), 'popup.js 使用标准运行时授权请求');
    assert(!/edge:\/\/extensions/.test(popupHtml), '不再要求用户进入 Edge 扩展设置手动改权限');
  }

  // ---------- T2: 已注入 → 不动作 ----------
  console.log('\n【T2】BOSS 页面 + 内容脚本已运行 → 不补注入');
  {
    const chrome = loadSW(true);
    await fireUpdate(chrome, 'https://www.zhipin.com/web/geek/jobs?query=agent');
    // 探针调用 1 次，但没有真正的文件注入
    const fileInjections = chrome.__calls.executeScript.filter(c => c.files);
    assert(fileInjections.length === 0, '没有补注入任何文件', '实际 ' + fileInjections.length);
    assert(chrome.__calls.insertCSS.length === 0, '没有插 CSS');
    assert(chrome.__calls.executeScript.length === 1, '只调用了 1 次探针', '实际 ' + chrome.__calls.executeScript.length);
  }

  // ---------- T3: 未注入 → 补注入 ----------
  console.log('\n【T3】BOSS 页面 + 检测不到内容脚本 → 补注入全套');
  {
    const chrome = loadSW(false);
    await fireUpdate(chrome, 'https://www.zhipin.com/web/geek/jobs?query=agent');
    const fileInjections = chrome.__calls.executeScript.filter(c => c.files);
    const expectJs = readInjectFiles().js;

    assert(chrome.__calls.insertCSS.length === 1, '插入了 CSS');
    assert(fileInjections.length === expectJs.length,
      'JS 文件逐个注入，数量 = ' + expectJs.length, '实际 ' + fileInjections.length);
    const injected = fileInjections.map(c => c.files[0]);
    assert(JSON.stringify(injected) === JSON.stringify(expectJs),
      '注入的文件与 manifest 顺序一致',
      JSON.stringify(injected));
    assert(fileInjections.every(c => c.target.tabId === 1), '注入目标是正确的 tab');
    assert(chrome.__calls.logs.some(l => /自愈注入完成/.test(l)), '日志里记录了自愈完成');
  }

  // ---------- T4: 非 BOSS 页面 → 不动作 ----------
  console.log('\n【T4】非 BOSS 页面 → 完全不动作');
  {
    const chrome = loadSW(false);
    await fireUpdate(chrome, 'https://www.example.com/');
    assert(chrome.__calls.executeScript.length === 0, '连探针都没调用', '实际 ' + chrome.__calls.executeScript.length);
    assert(chrome.__calls.insertCSS.length === 0, '没有插 CSS');
  }

  // ---------- T5: 页面还在加载 → 不动作 ----------
  console.log('\n【T5】status 不是 complete → 不动作');
  {
    const chrome = loadSW(false);
    const fn = chrome.__listeners.onUpdated[0];
    await fn(1, { status: 'loading' }, { id: 1, url: 'https://www.zhipin.com/web/geek/jobs' });
    await sleep(300);
    assert(chrome.__calls.executeScript.length === 0, '没有调用探针', '实际 ' + chrome.__calls.executeScript.length);
  }

  // ---------- T6: 检测抛错 → 不动手（防重复注入） ----------
  console.log('\n【T6】探针抛错（无法检测）→ 不补注入，避免重复声明报错');
  {
    const chrome = loadSW(undefined);
    // 让 executeScript 抛错，模拟「页面还没就绪 / 没有权限」
    chrome.scripting.executeScript = async (opts) => {
      chrome.__calls.executeScript.push(opts);
      throw new Error('Cannot access contents of the page');
    };
    await fireUpdate(chrome, 'https://www.zhipin.com/web/geek/jobs?query=agent');
    const fileInjections = chrome.__calls.executeScript.filter(c => c.files);
    assert(fileInjections.length === 0, '检测失败时不盲目补注入', '实际 ' + fileInjections.length);
  }

  // ---------- T7: 子域也认 ----------
  console.log('\n【T7】zhipin 子域也识别');
  {
    const chrome = loadSW(false);
    await fireUpdate(chrome, 'https://m.zhipin.com/some/page');
    assert(chrome.__calls.executeScript.length >= 1, '子域也触发检测');
  }

  // ---------- T8: 伪装域名不误伤 ----------
  console.log('\n【T8】伪造域名（zhipin.com.evil.com）不识别');
  {
    const chrome = loadSW(false);
    await fireUpdate(chrome, 'https://zhipin.com.evil.com/');
    assert(chrome.__calls.executeScript.length === 0, '不误注入到伪域名', '实际 ' + chrome.__calls.executeScript.length);
  }

  console.log('\n' + '='.repeat(56));
  console.log(' 自愈注入测试: ' + pass + ' 通过, ' + fail + ' 失败');
  console.log('='.repeat(56) + '\n');
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.stack); process.exit(1); });
