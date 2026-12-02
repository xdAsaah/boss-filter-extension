/**
 * BOSS筛选投递 — 后台 Service Worker
 *
 * 职责：
 *  1. 安装/更新时打印版本
 *  2. **自愈注入**：如果 BOSS 页面上没检测到内容脚本的启动哨兵，
 *     就用 chrome.scripting 手动补注入一次。
 *     —— 浏览器自动注入失败时，后台再用 scripting 补注入。
 */

// 注入清单来自 utils/inject-files.js
//
// ★ importScripts 在扩展「重新加载 / 更新」的瞬间可能失败：
//   "Uncaught NetworkError: Failed to execute 'importScripts' ...
//    The script at 'chrome-extension://.../utils/inject-files.js' failed to load."
//   这时整个 service worker 会直接挂掉，自愈注入、徽章、消息处理全废。
//   用 try/catch 兜底，失败时退回内联清单，保证后台还能工作。
try {
  importScripts('/utils/inject-files.js');
} catch (e) {
  console.warn('[BossFilter] inject-files.js 加载失败（扩展可能正在重载），改用内联清单:', e && e.message);
}

if (!self.BossInjectFiles) {
  self.BossInjectFiles = {
    js: [
      'utils/storage.js',
      'content/filter.js',
      'content/apply.js',
      'content/jd-scanner.js',
      'content/detail-apply.js',
      'content/auto-pilot.js',
      'content/auto-search.js',
      'content/content.js',
      'content/debug.js',
    ],
    css: ['content/inject.css'],
  };
}

const EXT_VERSION = chrome.runtime.getManifest().version;
const CONTENT_FILES = self.BossInjectFiles.js;
const CONTENT_CSS = self.BossInjectFiles.css;

const ZHIPIN_RE = /^https?:\/\/([a-z0-9-]+\.)*zhipin\.com\//i;

chrome.runtime.onInstalled.addListener((details) => {
  console.log('[BossFilter] 插件已' + (details.reason === 'install' ? '安装' : '更新') + ' v' + EXT_VERSION);
});

// ==================== 自愈注入 ====================

/**
 * 检查某个 tab 里内容脚本是否已运行。
 * 只要有「一丁点痕迹」就判为已运行 —— 因为脚本用 const 声明模块，
 * 重复注入会抛 "Identifier already declared"，所以宁可漏补也不要误补。
 */
async function hasBooted(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        try {
          return !!(window.__bossFilterBooted ||
                    document.documentElement.getAttribute('data-boss-ext') ||
                    typeof BossStorage !== 'undefined' ||
                    typeof BossFilter !== 'undefined' ||
                    typeof BossAutoSearch !== 'undefined');
        } catch (e) { return true; }   // 判断不了就当已注入，避免误补
      },
    });
    return res ? !!res.result : null;
  } catch (e) {
    return null;   // 无法检测（页面还没就绪 / 权限问题）
  }
}

/** 手动补注入：逐个文件注入，单个失败不阻断后续 */
async function reinject(tabId) {
  let ok = 0;
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: CONTENT_CSS });
  } catch (e) {}

  for (const f of CONTENT_FILES) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: [f] });
      ok++;
    } catch (e) {
      console.warn('[BossFilter] 注入 ' + f + ' 失败:', e && e.message);
    }
  }
  console.log('[BossFilter] 自愈注入完成：' + ok + '/' + CONTENT_FILES.length + ' → tab ' + tabId);
  return ok === CONTENT_FILES.length;
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  const url = tab && tab.url;
  if (!url || !ZHIPIN_RE.test(url)) return;

  // 等页面完成首轮渲染，避免 content script 过早执行。
  await new Promise(r => setTimeout(r, 400));

  const booted = await hasBooted(tabId);
  if (booted === true) return;               // 正常，什么都不做
  if (booted === null) return;               // 检测不了，别乱动

  console.log('[BossFilter] 未检测到内容脚本，尝试自愈注入…');
  await reinject(tabId);
});

// 保留的 ping 通道
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.action === 'ping') {
    sendResponse({ pong: true, version: EXT_VERSION });
  } else if (msg && msg.action === 'reinject' && sender.tab) {
    reinject(sender.tab.id).then(ok => sendResponse({ ok }));
    return true;   // 异步响应
  }
});
