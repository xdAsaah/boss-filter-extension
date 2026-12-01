// ==UserScript==
// @name         BOSS插件 · 地基自检（烟测）
// @namespace    boss-filter-smoke
// @version      1.0.2
// @description  只做一件事：证明 Tampermonkey 能把脚本注入 zhipin.com、能用存储、能 fetch 详情页。跑通了才值得做完整移植。
// @author       -
// @match        https://www.zhipin.com/*
// @match        https://zhipin.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const TAG = '[BOSS地基自检]';
  const RESULT_KEY = 'boss_smoke_last_run';

  // ---------- 0) 最早的存活标记：document-start 就落盘，抗页面被反爬清空 ----------
  const BOOT = 'boot-' + Date.now();
  try { GM_setValue('boss_smoke_boot', BOOT); } catch (e) {}
  // document-start 时 documentElement 可能还是 null，落不上就等 DOM 出现再补
  const stamp = () => {
    try {
      if (document.documentElement) {
        document.documentElement.setAttribute('data-boss-smoke', BOOT);
        return true;
      }
    } catch (e) {}
    return false;
  };
  if (!stamp()) {
    document.addEventListener('readystatechange', function once() {
      if (stamp()) document.removeEventListener('readystatechange', once);
    });
  }

  const report = {
    ok: true,
    at: new Date().toLocaleString(),
    url: location.href,
    tmVersion: (typeof GM_info !== 'undefined' && GM_info.version) || '?',
    scriptVersion: (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '1.0.0',
    storageWrite: null,
    storageRead: null,
    cssApi: null,
    menuApi: null,
    jobCardBox: 0,
    detailLinks: 0,
    fetchDetail: null,
    errors: [],
  };

  // ---------- 1) 存储 API ----------
  try {
    const probe = 'probe-' + Date.now();
    GM_setValue('boss_smoke_probe', probe);
    const back = GM_getValue('boss_smoke_probe', null);
    report.storageWrite = 'OK';
    report.storageRead = back === probe ? 'OK' : 'MISMATCH (' + back + ')';
    if (back !== probe) report.errors.push('storage read mismatch');
  } catch (e) {
    report.storageWrite = 'ERR ' + e.message;
    report.errors.push('storage: ' + e.message);
  }

  // ---------- 2) 样式注入 ----------
  try {
    GM_addStyle('#boss-smoke-badge{position:fixed;z-index:2147483647;}');
    report.cssApi = 'OK';
  } catch (e) {
    report.cssApi = 'ERR ' + e.message;
    report.errors.push('addStyle: ' + e.message);
  }

  // ---------- 3) 菜单命令 ----------
  try {
    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('查看上次自检结果', () => {
        const last = GM_getValue(RESULT_KEY, null);
        alert(last ? JSON.stringify(last, null, 2) : '还没有结果');
      });
      report.menuApi = 'OK';
    } else {
      report.menuApi = 'N/A';
    }
  } catch (e) {
    report.menuApi = 'ERR ' + e.message;
  }

  // ---------- 4) 关键 DOM 信号（跟正式插件用同一套判断） ----------
  try {
    report.jobCardBox = document.querySelectorAll('li.job-card-box').length;
    report.detailLinks = document.querySelectorAll('a[href*="job_detail"]').length;
  } catch (e) {
    report.errors.push('dom: ' + e.message);
  }

  // ---------- 5) 详情页 fetch（正式插件的 JD 深扫就靠它） ----------
  (async () => {
    try {
      const a = document.querySelector('a[href*="job_detail"]');
      if (a) {
        const href = a.getAttribute('href');
        const r = await fetch(href, { credentials: 'include' });
        const html = await r.text();
        report.fetchDetail = r.status + ' / ' + html.length + ' bytes';
      } else {
        report.fetchDetail = 'skip: 页面上没有 job_detail 链接';
      }
    } catch (e) {
      report.fetchDetail = 'ERR ' + e.message;
      report.errors.push('fetch: ' + e.message);
    }

    try { GM_setValue(RESULT_KEY, report); } catch (e) {}

    // 有错就标红
    if (report.errors.length) report.ok = false;

    console.log(TAG, report);
    paint(report);
  })();

  // ---------- 展示 ----------
  function paint(r) {
    if (document.getElementById('boss-smoke-badge')) return;

    const el = document.createElement('div');
    el.id = 'boss-smoke-badge';
    el.style.cssText = [
      'position:fixed', 'left:8px', 'bottom:8px', 'z-index:2147483647',
      'background:#111', 'color:' + (r.ok ? '#4ADE80' : '#F87171'),
      'font:11px/1.6 monospace', 'padding:7px 11px', 'border-radius:5px',
      'box-shadow:0 2px 10px rgba(0,0,0,.45)', 'max-width:70vw', 'pointer-events:auto',
    ].join(';');

    el.innerHTML =
      (r.ok ? '✅ 油猴地基自检 · 成功' : '❌ 油猴地基自检 · 有错误') + '<br>' +
      'TM v' + r.tmVersion + ' ｜ 存储写:' + r.storageWrite + ' ｜ 读:' + r.storageRead + ' ｜ CSS:' + r.cssApi + '<br>' +
      '岗位卡片:' + r.jobCardBox + ' ｜ job_detail 链接:' + r.detailLinks + '<br>' +
      '详情页 fetch:' + r.fetchDetail +
      (r.errors.length ? '<br>错误: ' + r.errors.join(' / ') : '');

    (document.body || document.documentElement).appendChild(el);

    // 25 秒后自己消失，不挡页面
    setTimeout(() => el.remove(), 25000);
  }
})();
