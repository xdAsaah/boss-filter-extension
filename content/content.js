/**
 * BOSS筛选投递 — Content Script 主入口
 * 功能：注入浮动控制面板、实时筛选、批量投递协调
 */
(async function() {
  'use strict';

  // ==================== 启动哨兵（同步执行，最优先） ====================
  // 目的：脚本只要被注入，就一定会留下痕迹。
  // 如果页面上连哨兵都看不到 → 100% 是插件没加载/没注入，与页面逻辑无关。
  if (window.__bossFilterBooted) return;      // 防重复注入（后台自愈会重跑本文件）
  window.__bossFilterBooted = true;

  let EXT_VERSION = '?';
  try {
    EXT_VERSION = chrome.runtime.getManifest().version;
    document.documentElement.setAttribute('data-boss-ext', EXT_VERSION);
  } catch (e) {}

  // 页面可见的哨兵：极小、贴左下角，不会挡住 BOSS 自己的 UI
  function paintSentinel(state, detail) {
    try {
      let el = document.getElementById('boss-ext-sentinel');
      if (!el) {
        el = document.createElement('div');
        el.id = 'boss-ext-sentinel';
        el.style.cssText = [
          // 抬高一点，避开底部那条调试条（底部整条被它占着）
          'position:fixed', 'left:8px', 'bottom:34px', 'z-index:2147483646',
          'background:rgba(17,17,17,.86)', 'color:#fff', 'font:11px/1.5 monospace',
          'padding:3px 8px', 'border-radius:4px', 'pointer-events:none',
          'letter-spacing:.2px', 'max-width:60vw'
        ].join(';');
        (document.body || document.documentElement).appendChild(el);
      }
      el.textContent = 'BossFilter v' + EXT_VERSION + ' · ' + state +
        (detail ? ' · ' + String(detail).slice(0, 120) : '');
    } catch (e) {}
  }
  paintSentinel('已注入');

  // 任何未捕获的错误都显示出来，别再让页面「静默失败」
  window.addEventListener('error', (ev) => {
    paintSentinel('脚本报错', (ev && ev.message) || '');
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev && ev.reason;
    paintSentinel('异步报错', (r && (r.message || r)) || '');
  });

  let config = null;
  let observer = null;
  let panelEl = null;
  let allCards = [];
  // ★ 增量扫描缓存：Element → 已解析卡片。
  //   BOSS 是无限滚动，老卡片节点一直留在 DOM 里；以前每页都把全部卡片重新解析一遍，
  //   翻到第 20 页等于把 302 张再解析一次（整组累计约 3000 次，实际只有 302 张）。
  //   现在只解析新节点，老节点复用；filter() 仍然全量跑（300 张只要 ~2ms）。
  let parseCache = new WeakMap();
  let lastScanSig = '';
  let lastScanAt = 0;

  // ★ 淘汰明细落盘：把每次扫描到的岗位（含命中/淘汰原因）合并写入
  //   chrome.storage.local['_bossScanDump']，用于事后分析筛选规则是否误杀。
  //   只存本地，不上传；按 jobId 合并，最多 4000 条，超出丢最早的。
  const SCAN_DUMP_KEY = '_bossScanDump';
  const SCAN_DUMP_MAX = 4000;
  let scanDumpMap = new Map();      // jobId → 记录
  let scanDumpRun = 0;              // 本轮自动搜索的 startedAt（换轮即重置）
  let scanDumpLoaded = false;
  let lastDumpSig = '';
  let dumpTimer = null;

  let selectedCards = new Set();
  let isPanelExpanded = true;   // 默认展开，否则用户找不到按钮
  let debugBar = null;
  let debugLogEl = null;
  let debugStateEl = null;

  // ==================== 全局日志系统 ====================

  // 所有日志存入内存数组 + 页面调试条 + console + storage
  const _logs = [];

  function bossLog(msg, type) {
    type = type || 'info';
    const ts = new Date().toLocaleTimeString();
    const entry = { ts, msg, type };

    // 1. console
    const prefix = type === 'error' ? '❌' : type === 'warn' ? '⚠️' : '';
    console.log('[BossFilter] ' + prefix + ' ' + msg);

    // 2. 内存
    _logs.push(entry);
    if (_logs.length > 200) _logs.shift();

    // 3. 页面底部调试条
    if (debugLogEl) {
      debugLogEl.textContent = `[${ts}] ${msg}`;
      debugLogEl.className = 'bfp-debug-log bfp-debug-' + type;
    }

    // 4. 面板日志区（如果展开）
    addLogToPanel(msg, type);

    // 5. chrome.storage（每 5 条 flush 一次，减少写入但别丢关键日志）
    if (_logs.length % 5 === 0) flushLogs();
  }

  /** 立刻把内存日志写进 storage —— 任务结束/异常前必须调，否则最后几条会丢 */
  function flushLogs() {
    try {
      const p = chrome.storage.local.set({ _bossDebugLogs: _logs.slice(-100) });
      if (p && typeof p.catch === 'function') p.catch(() => { });
    } catch (e) { }
  }

  function addLogToPanel(msg, type) {
    const logEl = document.getElementById('bfp-log');
    if (!logEl) return;
    const line = document.createElement('div');
    line.className = 'bfp-log-line bfp-log-' + type;
    line.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;
    while (logEl.children.length > 50) logEl.firstChild.remove();
  }

  function bossErr(msg) { bossLog(msg, 'error'); }
  function bossWarn(msg) { bossLog(msg, 'warn'); }

  function injectDebugBar() {
    if (!document.body) return;          // 极端情况下 body 还没建好，直接跳过
    if (document.getElementById('boss-debug-bar')) return;

    let version = '';
    try { version = ' v' + chrome.runtime.getManifest().version; } catch (e) {}

    debugBar = document.createElement('div');
    debugBar.id = 'boss-debug-bar';
    debugBar.innerHTML = `
      <div class="bfp-debug-bar">
        <span class="bfp-debug-status" id="bfp-debug-status">⏳ 初始化...</span>
        <span id="bfp-debug-state">卡片:0 匹配:0 选中:0</span>
        <span class="bfp-debug-log" id="bfp-debug-msg">等待中...</span>
        <button id="bfp-export-diag" style="background:#E74C3C;color:#FFF;border:none;padding:2px 8px;border-radius:3px;cursor:pointer;font-size:11px;white-space:nowrap" title="点击复制诊断报告">📋 导出诊断</button>
      </div>
    `;
    document.body.appendChild(debugBar);
    debugLogEl = document.getElementById('bfp-debug-msg');
    debugStateEl = document.getElementById('bfp-debug-state');
    const statusEl = document.getElementById('bfp-debug-status');
    if (statusEl) statusEl.textContent = '✅ 插件就绪' + version;

    // 导出诊断按钮
    const exportBtn = document.getElementById('bfp-export-diag');
    if (exportBtn) exportBtn.addEventListener('click', () => {
      const diag = autoDiagnose();
      const text = JSON.stringify(diag, null, 2);
      navigator.clipboard.writeText(text).then(() => {
        bossLog('📋 诊断报告已复制到剪贴板！请粘贴发给我');
      }).catch(() => {
        // 降级：下载文件
        const blob = new Blob([text], {type: 'application/json'});
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'boss-diag-' + Date.now() + '.json';
        a.click();
        bossLog('📥 诊断报告已下载，请发送该文件');
      });
    });
  }

  function updateDebugBar() {
    if (!debugStateEl) return;
    const matched = allCards.filter(c => c.matched).length;
    const pending = allCards.filter(c => c.needsDeepScan).length;
    debugStateEl.textContent = '卡片:' + allCards.length + ' 匹配:' + matched + ' 待扫:' + pending + ' 选中:' + selectedCards.size;
  }

  // ==================== 自动诊断 ====================

  function autoDiagnose() {
    bossWarn('=== 0卡片自动诊断开始 ===');

    const report = {
      url: window.location.href,
      hostname: window.location.hostname,
      pathname: window.location.pathname,
      documentTitle: document.title,
      bodyClass: document.body.className,
      totalLi: document.querySelectorAll('li').length,
      totalElements: document.querySelectorAll('*').length,
      selectorResults: {},
      liWithClassJob: [],
      allLiClasses: [],
      possibleContainers: []
    };

    // 1. 测试每个选择器
    for (const [key, selectors] of Object.entries(BossFilter.SELECTORS)) {
      if (key === 'hrActivity') {
        report.selectorResults[key] = {};
        for (const sel of selectors.elementSelectors) {
          try {
            const n = document.querySelectorAll(sel).length;
            report.selectorResults[key][sel] = n;
          } catch(e) { report.selectorResults[key][sel] = 'ERROR: ' + e.message; }
        }
      } else if (key === 'detailUrlPattern') {
        continue; // regex, skip
      } else if (typeof selectors[0] === 'string') {
        report.selectorResults[key] = {};
        for (const sel of selectors) {
          try {
            const n = document.querySelectorAll(sel).length;
            report.selectorResults[key][sel] = n;
          } catch(e) { report.selectorResults[key][sel] = 'ERROR: ' + e.message; }
        }
      }
    }

    // 2. 收集所有 li 元素类名
    // ★ 定义处就转成真数组：querySelectorAll 返回的 NodeList 没有 filter/map/slice，
    //   以前在下面某处直接 allLis.filter(...) 就会抛
    //   「Uncaught TypeError: allLis.filter is not a function」。
    //   在这里统一转换，后续任何用法都安全。
    const allLis = Array.from(document.querySelectorAll('li'));
    const classSet = new Set();
    allLis.forEach(li => {
      const cls = (li.className || '').toString();
      if (cls) classSet.add(cls);
      if (/job|card|post|position|recruit/i.test(cls)) {
        report.liWithClassJob.push({
          className: cls,
          textContent: (li.textContent || '').slice(0, 100)
        });
      }
    });
    report.allLiClasses = Array.from(classSet).sort();

    // 3. 查找可能的列表容器
    const containers = document.querySelectorAll('ul, [class*="list"], [class*="result"], [class*="main"]');
    containers.forEach(c => {
      const lis = c.querySelectorAll('li');
      if (lis.length >= 3) {
        report.possibleContainers.push({
          tagName: c.tagName,
          className: (c.className || '').toString(),
          childLiCount: lis.length,
          htmlSnippet: c.outerHTML.slice(0, 500)
        });
      }
    });

    // 4. 启发式扫描所有 li 元素
    const liHeuristic = [];
    allLis.forEach(li => {
      const score = BossFilter._scoreJobCard(li);
      if (score >= 30) {
        liHeuristic.push({
          score,
          tagName: li.tagName,
          className: (li.className || '').toString(),
          textContent: (li.textContent || '').slice(0, 100)
        });
      }
    });
    liHeuristic.sort((a, b) => b.score - a.score);
    report.heuristicLiScan = liHeuristic.slice(0, 10);

    // 5. 尝试解析 top 3 卡片
    report.parsedCards = [];
    if (liHeuristic.length > 0) {
      // allLis 已是真数组（见上方定义处的 Array.from），这里直接 filter
      const top3 = allLis.filter(li => BossFilter._scoreJobCard(li) >= 60).slice(0, 3);
      top3.forEach(li => {
        const parsed = BossFilter.parseJobCard(li);
        report.parsedCards.push({
          title: parsed.title,
          company: parsed.company,
          salaryText: parsed.salaryText,
          salary: parsed.salary,
          location: parsed.location,
          hrText: parsed.hrText,
          tags: parsed.tags,
          allText: parsed.allText.slice(0, 200)
        });
      });
    }

    // 6. 页面全部 HTML 前 5000 字符（找线索）
    report.htmlHead = document.body.innerHTML.slice(0, 5000);

    // 保存
    try {
      chrome.storage.local.set({ _bossAutoDiagnose: report });
      bossLog('诊断报告已保存到 chrome.storage.local._bossAutoDiagnose');
    } catch(e) {
      bossErr('保存诊断失败: ' + e.message);
    }

    bossWarn('=== 诊断完成 ===');
    bossWarn('发现 ' + allLis.length + ' 个 li 元素，类名种类: ' + classSet.size);
    bossWarn('job相关 li: ' + report.liWithClassJob.length + ' 个');
    bossWarn('启发式扫描: ' + liHeuristic.length + ' 个候选, 最高分: ' + (liHeuristic[0]?.score || 0));
    if (report.parsedCards.length > 0) {
      bossLog('解析结果: ' + JSON.stringify(report.parsedCards.map(c => c.title)));
    }
    if (report.liWithClassJob.length > 0) {
      bossLog('job li 类名: ' + JSON.stringify(report.liWithClassJob.map(l => l.className)));
    }
    // 打印所有 li 类名（帮助确定真实选择器）
    bossLog('所有 li 类名 (前30): ' + JSON.stringify(report.allLiClasses.slice(0, 30)));

    return report;
  }

  // ==================== 初始化 ====================

  /**
   * 扩展上下文是否还活着？
   *
   * 扩展被「重新加载 / 更新 / 移除」后，已经打开的页面里残留的 content script
   * 会与扩展失联：所有 chrome.* 调用抛
   *   "Extension context invalidated"
   *   "Could not establish connection. Receiving end does not exist."
   * 而脚本本身还在跑，于是旧代码继续报错、刷屏。
   *
   * 这时唯一正确的做法是提示用户刷新页面，而不是硬撑。
   */
  function isExtensionAlive() {
    try {
      if (typeof chrome === 'undefined') return false;
      // 没有 runtime 对象 → 可能是测试/非扩展环境，没法判断，宽松放行
      if (!chrome.runtime) return true;
      // runtime 在但 id 没了 → 扩展被重载/移除，上下文已失效
      return !!chrome.runtime.id;
    } catch (e) {
      return false;
    }
  }

  /** 上下文已失效 → 在页面上留个提示，然后不再做事 */
  function bailIfContextDead() {
    if (isExtensionAlive()) return false;
    try {
      const bar = document.getElementById('bfp-debug-msg');
      if (bar) {
        bar.textContent = '⚠️ 扩展已更新或重新加载，请关闭本页标签后重新打开 BOSS 页面（仅刷新可能不够）';
        bar.style.color = '#ff4d4f';
      }
      const st = document.getElementById('bfp-debug-status');
      if (st) { st.textContent = '⚠️ 需要刷新页面'; st.style.color = '#ff4d4f'; }
    } catch (e) { }
    // 把残留的定时器/监听都停掉，避免继续报错
    try { window.__bossContextDead = true; } catch (e) { }
    return true;
  }

  async function init() {
    // ★ 最先检查扩展上下文。
    //   扩展重载后旧脚本会一直报 "Extension context invalidated"，
    //   与其刷一堆错，不如直接提示用户刷新页面。
    if (bailIfContextDead()) {
      console.warn('[BossFilter] 扩展上下文已失效，请关闭标签页后重新打开 BOSS 页面');
      return;
    }

    // ★ 先注入调试条，再读配置。
    //   顺序很重要：读配置是异步的，万一它卡住/报错，调试条也必须已经在页面上。
    injectDebugBar();

    try {
      config = await BossStorage.getConfig();
    } catch (e) {
      bossErr('读取配置失败，改用默认配置: ' + (e && e.message));
      try { config = JSON.parse(JSON.stringify(BossStorage.DEFAULTS)); } catch (e2) { config = null; }
    }
    // 把配置交给节奏控制器（防风控）
    try { if (window.BossPacer) BossPacer.setConfig(config); } catch (e) { }

    if (!config) {
      paintSentinel('⚠️ 配置为空，插件未生效');
      return;
    }
    // ★ 已投递历史存在 chrome.storage.local（不属于配置），
    //   筛选用的是同步的 isContacted，所以这里必须先把它挂到 config 上。
    try {
      await BossFilter.hydrateAppliedJobs(config);
    } catch (e) {
      bossErr('读取已投递历史失败: ' + (e && e.message));
    }
    BossFilter.config = config;

    // ★ 读回淘汰明细落盘；本轮自动搜索的 startedAt 变了就重置（避免两轮混在一起）
    let dumpRun = 0;
    try {
      if (window.BossAutoSearch && BossAutoSearch.loadTask) {
        const t = await BossAutoSearch.loadTask();
        dumpRun = (t && t.startedAt) || 0;
      }
    } catch (e) {}
    await loadScanDump(dumpRun);

    paintSentinel('运行中');

    // 岗位详情页：只负责执行「投递」，不注入列表页的面板
    if (window.BossDetailApply && window.BossDetailApply.isDetailPage()) {
      bossLog('当前是岗位详情页，只执行投递逻辑');
      document.getElementById('bfp-debug-status').textContent = '✅ 详情页模式';
      window.BossDetailApply.checkAndRun().catch(e => console.warn('[BossFilter] 详情页执行失败', e));
      return;
    }

    // 注入控制面板
    injectPanel();

    // 监听DOM变化
    startObserver();

    // 监听popup消息
    chrome.runtime.onMessage.addListener(handleMessage);

    // 初始扫描
    setTimeout(scanAndFilter, 1000);

    // 注意：这里必须用全局的 EXT_VERSION（第 14 行定义），
    // 不要用局部变量 version —— 它只在 injectDebugBar() 内部存在，
    // 写错会抛 "ReferenceError: version is not defined" 导致整个 init 挂掉。
    bossLog('插件已就绪 ' + EXT_VERSION + '，当前状态:' + (config.enabled ? '启用' : '暂停'));
    bossLog('当前页面: ' + location.hostname + location.pathname);

    // 结果计数
    updateResultsBadge();

    // 有进行中的「自动搜索」任务 → 接管本页继续筛选收集
    if (window.BossAutoSearch && await BossAutoSearch.hasActiveTask()) {
      bossLog('检测到进行中的自动搜索任务，本页继续筛选…');
      // ★ 页面是跳转过来的，DOM 已重建 → 必须把按钮切回「停止」态，
      //   否则用户在新页面上看不到任何停止入口。
      setSearchBtn(true);
      setTimeout(runAutoSearchOnPage, 1500);
    }
  }

  // ==================== 消息处理 ====================

  function handleMessage(msg, sender, sendResponse) {
    switch (msg.action) {
      // 探活：popup 用它判断内容脚本到底有没有跑起来（走消息通道，不依赖 scripting 注入）
      case 'ping':
        sendResponse({
          pong: true,
          version: EXT_VERSION,
          panel: !!document.getElementById('boss-filter-panel'),
          cardCount: allCards.length,
        });
        break;
      case 'refreshConfig':
        config = msg.config;
        BossFilter.config = config;
        scanAndFilter(true);
        sendResponse({ ok: true });
        break;
      case 'toggleEnabled':
        config.enabled = msg.enabled;
        BossFilter.config = config;
        scanAndFilter(true);
        sendResponse({ ok: true });
        break;
      case 'getStatus':
        sendResponse({
          enabled: config.enabled,
          cardCount: allCards.length,
          matchedCount: allCards.filter(c => c.matched).length
        });
        break;
    }
  }

  // ==================== 控制面板 ====================

  function injectPanel() {
    if (panelEl) return;

    panelEl = document.createElement('div');
    panelEl.id = 'boss-filter-panel';
    panelEl.innerHTML = `
      <div class="bfp-toggle" id="bfp-toggle">
        <span class="bfp-icon">🎯</span>
        <span class="bfp-badge" id="bfp-badge">0</span>
      </div>
      <div class="bfp-body" id="bfp-body" style="display:block">
        <div class="bfp-header">
          <span class="bfp-title">BOSS筛选投递</span>
          <span class="bfp-status" id="bfp-status">就绪</span>
        </div>
        <div class="bfp-stats">
          <div class="bfp-stat-row">
            <span>匹配岗位</span>
            <strong id="bfp-matched">0</strong>
          </div>
          <div class="bfp-stat-row">
            <span>待扫描</span>
            <strong id="bfp-pending">0</strong>
          </div>
          <div class="bfp-stat-row">
            <span>已选中</span>
            <strong id="bfp-selected">0</strong>
          </div>
          <div class="bfp-stat-row">
            <span>今日投递</span>
            <strong id="bfp-applied-today">0</strong>
          </div>
          <div class="bfp-stat-row bfp-stat-auto" id="bfp-auto-row" style="display:none">
            <span>自动投递进度</span>
            <strong id="bfp-auto-count">0 / 0</strong>
          </div>
        </div>
        <div class="bfp-actions">
          <button class="bfp-btn bfp-btn-search" id="bfp-auto-search">
            🔎 自动搜索并筛选
          </button>
          <button class="bfp-btn bfp-btn-stop bfp-btn-stop-search" id="bfp-stop-search" style="display:none">
            ⏹ 停止自动搜索
          </button>
          <button class="bfp-btn bfp-btn-results" id="bfp-view-results">
            📋 查看筛选结果 (<span id="bfp-results-badge">0</span>)
          </button>
          <button class="bfp-btn bfp-btn-auto" id="bfp-auto-apply">
            ⚡ 当前页自动投递
          </button>
          <button class="bfp-btn bfp-btn-stop" id="bfp-stop-auto" style="display:none">
            ⏹ 停止自动投递
          </button>
          <button class="bfp-btn bfp-btn-select" id="bfp-select-all">☑ 全选匹配</button>
          <button class="bfp-btn bfp-btn-deselect" id="bfp-deselect-all">☐ 取消全选</button>
          <button class="bfp-btn bfp-btn-scan" id="bfp-deep-scan">🔍 深度扫描</button>
          <button class="bfp-btn bfp-btn-stop" id="bfp-stop-scan" style="display:none">⏹ 停止扫描</button>
          <button class="bfp-btn bfp-btn-apply" id="bfp-start-apply" disabled>
            🚀 投递已勾选岗位（先点上面的「全选匹配」）
          </button>
          <button class="bfp-btn bfp-btn-stop" id="bfp-stop-apply" style="display:none">
            ⏹ 停止
          </button>
        </div>
        <div class="bfp-progress" id="bfp-progress" style="display:none">
          <div class="bfp-progress-bar">
            <div class="bfp-progress-fill" id="bfp-progress-fill"></div>
          </div>
          <div class="bfp-progress-text" id="bfp-progress-text"></div>
        </div>
        <div class="bfp-log" id="bfp-log"></div>
      </div>
    `;
    document.body.appendChild(panelEl);

    // 事件绑定
    document.getElementById('bfp-toggle').addEventListener('click', togglePanel);
    document.getElementById('bfp-select-all').addEventListener('click', selectAll);
    document.getElementById('bfp-deselect-all').addEventListener('click', deselectAll);
    document.getElementById('bfp-deep-scan').addEventListener('click', startDeepScan);
    document.getElementById('bfp-stop-scan').addEventListener('click', stopDeepScan);
    document.getElementById('bfp-start-apply').addEventListener('click', startBatchApply);
    document.getElementById('bfp-stop-apply').addEventListener('click', stopBatchApply);
    document.getElementById('bfp-auto-apply').addEventListener('click', startAutoApply);
    document.getElementById('bfp-stop-auto').addEventListener('click', stopAutoApply);
    document.getElementById('bfp-auto-search').addEventListener('click', startAutoSearch);
    document.getElementById('bfp-stop-search').addEventListener('click', stopAutoSearch);
    document.getElementById('bfp-view-results').addEventListener('click', openResultsPanel);
  }

  function togglePanel() {
    isPanelExpanded = !isPanelExpanded;
    document.getElementById('bfp-body').style.display = isPanelExpanded ? 'block' : 'none';
    document.getElementById('bfp-toggle').classList.toggle('expanded', isPanelExpanded);
  }

  // ==================== DOM监听 ====================

  function startObserver() {
    if (observer) observer.disconnect();

    observer = new MutationObserver((mutations) => {
      let hasNewCards = false;

      for (const mut of mutations) {
        for (const node of mut.addedNodes) {
          if (node.nodeType !== 1) continue;
          // 检查是否新增了岗位卡片
          if (node.querySelector) {
            const cards = BossFilter.queryAll(BossFilter.SELECTORS.jobCard, node);
            if (cards.length > 0) {
              hasNewCards = true;
            }
          }
          // 直接就是卡片
          const cardSelectors = BossFilter.SELECTORS.jobCard;
          for (const sel of cardSelectors) {
            try {
              if (node.matches && node.matches(sel)) {
                hasNewCards = true;
                break;
              }
            } catch(e) {}
          }
        }
      }

      if (hasNewCards) {
        // 防抖：200ms内多次变化只触发一次
        clearTimeout(observer._debounce);
        observer._debounce = setTimeout(scanAndFilter, 200);
      }
    });

    // 观察整个body的子节点变化
    observer.observe(document.body, {
      childList: true,
      subtree: true
    });
  }

  // ==================== 扫描与筛选 ====================

  /**
   * 卡片签名：数量 + 首尾岗位链接。
   * 无限滚动只会追加，所以「数量 + 尾卡」不变就说明还是同一批卡片。
   */
  function scanSignature(rawCards) {
    if (!rawCards.length) return '0';
    const pick = (el) => {
      try {
        const a = el.querySelector('a[href*="/job_detail/"],a[href*="/job/"]');
        return a ? (a.getAttribute('href') || '') : '';
      } catch (e) { return ''; }
    };
    return rawCards.length + '#' + pick(rawCards[0]) + '#' + pick(rawCards[rawCards.length - 1]);
  }

  /** 当前卡片的详情页链接（用来判断节点是否被复用） */
  function scanCardHref(card) {
    try {
      const a = card.querySelector('a[href*="/job_detail/"],a[href*="/job/"]');
      return a ? (a.getAttribute('href') || '') : '';
    } catch (e) { return ''; }
  }

  // ==================== 淘汰明细落盘（调试用） ====================

  /** 初始化时读回上一次的落盘，按 jobId 合并；换了新一轮自动搜索就重置 */
  function loadScanDump(runStartedAt) {
    return new Promise(resolve => {
      try {
        chrome.storage.local.get(SCAN_DUMP_KEY, got => {
          try {
            const d = got && got[SCAN_DUMP_KEY];
            const oldRun = (d && d.runStartedAt) || 0;
            const newRun = runStartedAt || 0;
            // 新一轮（startedAt 变了）→ 清空旧数据，避免两轮混在一起
            if (newRun && oldRun !== newRun) {
              scanDumpMap = new Map();
              scanDumpRun = newRun;
            } else {
              if (d && Array.isArray(d.cards)) {
                scanDumpMap = new Map(d.cards.map(c => [c.jobId, c]).filter(([k]) => k));
              }
              if (newRun) scanDumpRun = newRun;
            }
          } catch (e) {}
          scanDumpLoaded = true;
          resolve();
        });
      } catch (e) {
        scanDumpLoaded = true;
        resolve();
      }
    });
  }

  /** 写进落盘的配置快照（不含 360 条 appliedJobs，避免把文件撑大） */
  function scanDumpConfig() {
    if (!config) return null;
    const keys = [
      'searchKeywords', 'keywords', 'jobType', 'experience', 'education', 'location',
      'hrActivity', 'salary', 'titleBlocklist', 'techStackExclude', 'companyBlacklist',
      'excludeOutsourcing', 'excludeHeadhunter', 'skipContacted', 'checkDetailApplied', 'collect',
    ];
    const out = {};
    for (const k of keys) {
      if (config[k] !== undefined) out[k] = config[k];
    }
    out.appliedCount = Array.isArray(config.appliedJobs) ? config.appliedJobs.length : 0;
    return out;
  }

  /** 把本次扫描结果合并进落盘（每页一次；同签名不重复写） */
  function saveScanDump(sig) {
    if (!scanDumpLoaded || !config) return;
    if (sig && sig === lastDumpSig) return;
    lastDumpSig = sig || '';

    const now = Date.now();
    let query = '';
    try { query = new URLSearchParams(location.search).get('query') || ''; } catch (e) {}
    const pageUrl = location.pathname + location.search;

    for (const c of allCards) {
      if (!c || !c.jobId) continue;
      scanDumpMap.set(c.jobId, {
        jobId: c.jobId,
        title: c.title || '',
        company: c.company || '',
        salaryText: c.salaryText || '',
        salary: c.salary || null,
        location: c.location || '',
        tags: c.tags || [],
        jobType: c.jobType || null,
        experience: c.experience || null,
        education: c.education || null,
        hrActivity: c.hrActivity || null,
        matched: !!c.matched,
        needsDeepScan: !!c.needsDeepScan,
        reason: c.matchReason || '',
        href: c.jobDetailUrl || '',
        query,
        pageUrl,
        scannedAt: now,
      });
    }

    // 超出上限：丢最早写入的
    while (scanDumpMap.size > SCAN_DUMP_MAX) {
      const first = scanDumpMap.keys().next().value;
      scanDumpMap.delete(first);
    }

    const payload = {
      version: 1,
      updatedAt: now,
      runStartedAt: scanDumpRun,
      count: scanDumpMap.size,
      lastPage: pageUrl,
      lastQuery: query,
      config: scanDumpConfig(),
      cards: [...scanDumpMap.values()],
    };
    try {
      chrome.storage.local.set({ [SCAN_DUMP_KEY]: payload });
    } catch (e) {}
  }

  /** 清除落盘（用户点「清除全部」时一起清） */
  function clearScanDump() {
    scanDumpMap = new Map();
    lastDumpSig = '';
    try { chrome.storage.local.remove(SCAN_DUMP_KEY); } catch (e) {}
  }

  function scanAndFilter(force) {
    if (!config.enabled) {
      // 关闭筛选时恢复所有卡片
      restoreAllCards();
      updatePanel();
      return;
    }

    // 解析所有岗位卡片
    const rawCards = BossFilter.findJobCards();

    // ★ 去重：同一批卡片在 5 秒内被重复触发扫描时直接跳过。
    //   实际一页会被扫 2~3 次（MutationObserver 防抖 + nextPage 的 rescan + collectOnce 的 rescan）。
    const sig = scanSignature(rawCards);
    const now = Date.now();
    if (!force && sig === lastScanSig && now - lastScanAt < 5000 && allCards.length === rawCards.length) {
      return;
    }
    lastScanSig = sig;
    lastScanAt = now;

    bossLog('scanAndFilter: 找到 ' + rawCards.length + ' 个原始卡片');

    if (rawCards.length === 0) {
      bossWarn('!!! 未找到任何岗位卡片，触发自动诊断 !!!');
      const diag = autoDiagnose();
      bossWarn('诊断: ' + diag.totalLi + '个li, ' + diag.liWithClassJob.length + '个含job类名');
    }

    // ★ 增量解析：只解析新出现的节点，老节点复用缓存。
    //   节点的详情页链接变了（列表复用 DOM）才重新解析。
    allCards = rawCards.map(card => {
      const href = scanCardHref(card);
      let c = parseCache.get(card);
      if (!c || c._href !== href) {
        c = BossFilter.parseJobCard(card);
        c._href = href;
        parseCache.set(card, c);
      }
      return c;
    });

    // 应用筛选（层1卡片级过滤 + 层2关键词标记needsDeepScan）
    BossFilter.filter(allCards);
    const matchedCount = allCards.filter(c => c.matched).length;
    const needsScanCount = allCards.filter(c => c.needsDeepScan).length;
    bossLog('筛选结果: ' + matchedCount + ' 直接匹配, ' + needsScanCount + ' 待深度扫描, ' + allCards.length + ' 总计');

    // ★ 淘汰分布：告诉用户「到底是哪一层筛得最狠」
    //   条件一多就容易筛空，没有这个统计只能靠猜。
    try {
      const killed = allCards.filter(c => !c.matched && !c.needsDeepScan);
      if (killed.length) {
        const dist = {};
        for (const c of killed) {
          // 取原因前缀（去掉冒号后的细节），比如「薪资低于下限: ...」→「薪资低于下限」
          const raw = String(c.matchReason || '未标注').trim();
          const key = raw.split(/[:：]/)[0].replace(/（.*$/, '').trim() || '未标注';
          dist[key] = (dist[key] || 0) + 1;
        }
        const top = Object.entries(dist).sort((a, b) => b[1] - a[1]).slice(0, 6);
        bossLog('淘汰分布: ' + top.map(([k, v]) => `${k}×${v}`).join('  |  '));
      }
    } catch (e) { }
    if (matchedCount === 0 && needsScanCount === 0 && allCards.length > 0) {
      const reasons = allCards.slice(0, 3).map(c => c.matchReason).filter(Boolean);
      bossWarn('前3条不匹配原因: ' + JSON.stringify(reasons));
    }

    // 更新DOM显示
    applyVisualFilter();

    // 更新统计
    updateStats();

    // 更新面板
    updatePanel();
    updateDebugBar();

    // ★ 淘汰明细落盘（招聘分析用；只写本地）
    saveScanDump(sig);

    // 清除重新选择
    selectedCards.clear();
    updateSelectedDisplay();

    // 自动触发深度扫描（如果有待扫描的卡片）
    //
    // ★ 自动搜索运行期间**不要**挂这个定时器：
    //   collectAllPages 自己会调 hooks.deepScan()，两边同时跑会互相打断
    //   （日志里「第 N 组重启 2 次」以及任务结束后深扫还在跑，都是这个竞态）。
    const autoSearchRunning = !!(window.BossAutoSearch && BossAutoSearch.isRunning);
    if (needsScanCount > 0 && !autoSearchRunning) {
      bossLog('⏳ ' + needsScanCount + ' 个岗位需要深度扫描JD关键词，3秒后自动开始...');
      setTimeout(autoStartDeepScan, 3000);
    }
  }

  function applyVisualFilter() {
    allCards.forEach(card => {
      if (card.matched) {
        card.el.style.display = '';
        card.el.style.opacity = '';
        card.el.classList.add('bfp-matched');
        card.el.classList.remove('bfp-hidden', 'bfp-pending');
      } else if (card.needsDeepScan) {
        // 待深度扫描 — 半透明 + 黄色左边框
        card.el.style.display = '';
        card.el.style.opacity = '0.6';
        card.el.classList.add('bfp-pending');
        card.el.classList.remove('bfp-matched', 'bfp-hidden');
      } else {
        // 确认不匹配
        card.el.style.display = '';
        card.el.style.opacity = '0.25';
        card.el.classList.remove('bfp-matched', 'bfp-pending');
        card.el.classList.add('bfp-hidden');
      }

      // 更新HR活跃度标签
      updateHrBadge(card);
    });

    // 注入勾选框（为匹配的卡片）
    injectCheckboxes();
  }

  function restoreAllCards() {
    allCards.forEach(card => {
      card.el.style.display = '';
      card.el.style.opacity = '';
      card.el.classList.remove('bfp-matched', 'bfp-hidden', 'bfp-pending');
      const checkbox = card.el.querySelector('.bfp-checkbox');
      if (checkbox) checkbox.remove();
      const badge = card.el.querySelector('.bfp-hr-badge');
      if (badge) badge.remove();
    });
  }

  /** 为匹配的卡片注入勾选框 */
  function injectCheckboxes() {
    allCards.forEach((card, idx) => {
      if (!card.matched) return;

      let checkbox = card.el.querySelector('.bfp-checkbox');
      if (checkbox) return;

      checkbox = document.createElement('div');
      checkbox.className = 'bfp-checkbox';
      checkbox.title = '选中此岗位进行批量投递';
      checkbox.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleCardSelection(card);
      });

      card.el.style.position = card.el.style.position || 'relative';
      card.el.appendChild(checkbox);
    });
  }

  /** 更新HR活跃度标签 */
  function updateHrBadge(card) {
    let badge = card.el.querySelector('.bfp-hr-badge');
    if (!card.matched) {
      if (badge) badge.remove();
      return;
    }

    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'bfp-hr-badge';
      card.el.style.position = card.el.style.position || 'relative';
      card.el.appendChild(badge);
    }

    const levelMap = {
      today: { text: '今日活跃', color: '#2ECC71' },
      yesterday: { text: '昨日活跃', color: '#F39C12' },
      three_days: { text: '3日内', color: '#E67E22' },
      week: { text: '本周', color: '#95A5A6' },
      month: { text: '半月', color: '#BDC3C7' },
      unknown: { text: '未知', color: '#BDC3C7' }
    };
    const info = levelMap[card.hrActivity.level] || levelMap.unknown;
    badge.textContent = info.text;
    badge.style.backgroundColor = info.color;
  }

  // ==================== 选择逻辑 ====================

  function toggleCardSelection(card) {
    if (selectedCards.has(card.jobId)) {
      selectedCards.delete(card.jobId);
      card.el.querySelector('.bfp-checkbox').classList.remove('checked');
    } else {
      selectedCards.add(card.jobId);
      card.el.querySelector('.bfp-checkbox').classList.add('checked');
    }
    updateSelectedDisplay();
  }

  function selectAll() {
    // 完整状态 dump
    const dump = {
      page: window.location.href,
      enabled: config.enabled,
      allCards: allCards.length,
      matched: allCards.filter(c => c.matched).length,
      selected: selectedCards.size,
      keywords: config.keywords,
      location: config.location,
      companyBlacklist: config.companyBlacklist,
      firstCard: allCards.length > 0 ? {
        title: allCards[0].title,
        company: allCards[0].company,
        location: allCards[0].location,
        hrActivity: allCards[0].hrActivity,
        matched: allCards[0].matched,
        matchReason: allCards[0].matchReason,
        salaryText: allCards[0].salaryText
      } : null,
      allTextSamples: allCards.slice(0, 2).map(c => c.allText ? c.allText.slice(0, 200) : '')
    };
    bossLog('=== selectAll 状态 dump ===');
    bossLog(JSON.stringify(dump, null, 2));
    // 持久化到 storage 方便查看
    try { chrome.storage.local.set({ _bossLastDump: dump }); } catch(e) {}

    if (allCards.length === 0) {
      bossWarn('全选失败: allCards 为空，未检测到岗位卡片');
      addLogToPanel('⚠️ 未检测到岗位卡片 — 请确认当前在BOSS直聘搜索/推荐页面', 'warn');
      updateDebugBar();
      return;
    }

    let selected = 0;
    allCards.forEach(card => {
      if (card.matched) {
        selectedCards.add(card.jobId);
        const cb = card.el.querySelector('.bfp-checkbox');
        if (cb) cb.classList.add('checked');
        selected++;
      }
    });

    if (selected === 0) {
      bossWarn('全选结果: 0 个匹配岗位');
      addLogToPanel('⚠️ 没有匹配的岗位 — 请调整筛选条件或使用「🔍 深度扫描」', 'warn');
    } else {
      bossLog('全选成功: ' + selected + ' 个岗位');
      addLogToPanel('☑ 已选中 ' + selected + ' 个匹配岗位', 'info');
    }

    updateSelectedDisplay();
    updateDebugBar();
  }

  function deselectAll() {
    selectedCards.clear();
    allCards.forEach(card => {
      const cb = card.el.querySelector('.bfp-checkbox');
      if (cb) cb.classList.remove('checked');
    });
    updateSelectedDisplay();
  }

  function updateSelectedDisplay() {
    const count = selectedCards.size;
    const btn = document.getElementById('bfp-start-apply');
    const countEl = document.getElementById('bfp-apply-count');
    const selectedEl = document.getElementById('bfp-selected');

    if (countEl) countEl.textContent = count;
    if (selectedEl) selectedEl.textContent = count;
    if (btn) {
      btn.disabled = count === 0 || BossApply.isRunning;
      // 让「为什么按不动」一眼可见
      btn.textContent = count === 0
        ? '🚀 投递已勾选岗位（先点上面的「全选匹配」）'
        : `🚀 投递已勾选岗位 (${count})`;
    }
  }

  // ==================== 深度扫描 ====================

  /** 自动触发深度扫描（不需用户点按钮） */
  async function autoStartDeepScan() {
    if (BossJdScanner.isRunning) return;
    const toScan = allCards.filter(c => c.needsDeepScan);
    if (toScan.length === 0) {
      bossLog('无需深度扫描的卡片');
      return;
    }

    bossLog('🔍 自动开始深度扫描 ' + toScan.length + ' 个岗位的JD...');

    // UI 切换为扫描模式（静默，不清空日志）
    const scanBtn = document.getElementById('bfp-deep-scan');
    const stopBtn = document.getElementById('bfp-stop-scan');
    const progressDiv = document.getElementById('bfp-progress');
    const statusEl = document.getElementById('bfp-status');
    if (scanBtn) scanBtn.style.display = 'none';
    if (stopBtn) stopBtn.style.display = 'block';
    if (progressDiv) progressDiv.style.display = 'block';
    if (statusEl) statusEl.textContent = '自动扫描JD中...';

    addLog('🔍 自动扫描 ' + toScan.length + ' 个岗位的完整JD...', 'info');

    await BossJdScanner.deepScan(
      toScan,
      (current, total, title, status) => {
        updateScanProgress(current, total, title, status);
      },
      (scanned, total, newMatches) => {
        onScanComplete(scanned, total, newMatches);
      }
    );
  }

  async function startDeepScan() {
    if (BossJdScanner.isRunning) return;

    const toScan = allCards.filter(c => c.needsDeepScan);
    if (toScan.length === 0) {
      // 没有待扫描的，检查是否有未匹配的
      const unmatched = allCards.filter(c => !c.matched);
      if (unmatched.length === 0) {
        addLog('✅ 所有岗位已匹配，无需深度扫描', 'success');
        return;
      }
      // 有未匹配但没有标记needsDeepScan的（可能是其他原因被过滤），强制扫描
      unmatched.forEach(c => c.needsDeepScan = true);
    }

    const scanList = allCards.filter(c => c.needsDeepScan);

    // UI 切换为扫描模式
    document.getElementById('bfp-deep-scan').style.display = 'none';
    document.getElementById('bfp-stop-scan').style.display = 'block';
    document.getElementById('bfp-progress').style.display = 'block';
    document.getElementById('bfp-status').textContent = '深度扫描中...';
    document.getElementById('bfp-log').innerHTML = '';
    document.getElementById('bfp-start-apply').disabled = true;

    addLog(`🔍 开始扫描 ${scanList.length} 个岗位的完整JD...`, 'info');

    await BossJdScanner.deepScan(
      scanList,
      // progress callback
      (current, total, title, status) => {
        updateScanProgress(current, total, title, status);
      },
      // complete callback
      (scanned, total, newMatches) => {
        onScanComplete(scanned, total, newMatches);
      }
    );
  }

  function stopDeepScan() {
    BossJdScanner.stop();
    document.getElementById('bfp-status').textContent = '停止中...';
  }

  function updateScanProgress(current, total, title, status) {
    const fill = document.getElementById('bfp-progress-fill');
    const text = document.getElementById('bfp-progress-text');
    if (fill) fill.style.width = ((current / total) * 100) + '%';
    if (text) text.textContent = `${current}/${total}`;

    const isNew = status.includes('新匹配') || status.includes('✅');
    const isFail = status.includes('fail') || status.includes('error');
    addLog(
      `${isNew ? '🆕' : isFail ? '⚠️' : '📄'} [${current}/${total}] ${title} — ${status}`,
      isNew ? 'success' : isFail ? 'error' : 'info'
    );
  }

  function onScanComplete(scanned, total, newMatches) {
    document.getElementById('bfp-deep-scan').style.display = 'block';
    document.getElementById('bfp-stop-scan').style.display = 'none';
    document.getElementById('bfp-status').textContent = '扫描完成';

    if (newMatches.length > 0) {
      addLog(`🎉 深度扫描完成！JD中命中关键词 ${newMatches.length} 个岗位`, 'success');
      // 重新应用视觉筛选
      applyVisualFilter();
      updatePanel();
      updateDebugBar();
      selectedCards.clear();
      updateSelectedDisplay();
    } else {
      addLog(`📊 扫描 ${scanned} 个岗位JD，无新增匹配`, 'info');
      applyVisualFilter();
      updatePanel();
      updateDebugBar();
    }

    document.getElementById('bfp-start-apply').disabled = false;

    setTimeout(() => {
      document.getElementById('bfp-progress').style.display = 'none';
    }, 3000);
  }

  // ==================== 批量投递 ====================

  async function startBatchApply() {
    if (BossApply.isRunning) return;
    if (selectedCards.size === 0) {
      addLog('⚠️ 请先勾选要投递的岗位', 'warn');
      return;
    }

    // 获取选中的卡片对象
    const selectedCardObjs = allCards.filter(c => selectedCards.has(c.jobId));

    // 二次确认
    const confirmed = confirm(
      `确定要批量投递 ${selectedCardObjs.length} 个岗位吗？\n\n` +
      `打招呼语：${config.apply.greeting}\n` +
      `间隔：${intervalLabel(config)}\n` +
      `\n投递期间请勿切换页面！`
    );
    if (!confirmed) return;

    // UI 切换为投递模式
    document.getElementById('bfp-start-apply').style.display = 'none';
    document.getElementById('bfp-stop-apply').style.display = 'block';
    document.getElementById('bfp-progress').style.display = 'block';
    document.getElementById('bfp-status').textContent = '投递中...';
    document.getElementById('bfp-log').innerHTML = '';

    // 执行投递
    await BossApply.batchApply(
      selectedCardObjs,
      // progress callback
      (current, total, title, status) => {
        updateProgress(current, total, title, status);
      },
      // complete callback
      (applied, total, stopped) => {
        onBatchComplete(applied, total, stopped);
      }
    );
  }

  function stopBatchApply() {
    BossApply.stop();
    document.getElementById('bfp-status').textContent = '停止中...';
  }

  // ==================== 自动驾驶：搜索 → 筛选 → 投递 → 翻页 ====================

  function setupAutoPilotHooks() {
    BossAutoPilot.hooks = {
      getCards: async () => allCards,
      rescan: async () => { scanAndFilter(true); updateDebugBar(); },   // ★ 强制重扫，别被 5 秒去重挡住
      deepScan: async () => {
        const pending = allCards.filter(c => c.needsDeepScan);
        if (pending.length === 0) return;
        await BossJdScanner.deepScan(pending, () => {}, () => {});
        // 深扫顺带发现的「已沟通」岗位 → 落进本地记录，下一轮零成本跳过
        for (const c of allCards) {
          if (c.applied === true && c.jobId) {
            try { await BossStorage.addAppliedJob(c.jobId, false); } catch (e) {}
          }
        }
        applyVisualFilter();
        updatePanel();
      },
      log: (msg, type) => { addLog(msg, type); if (type === 'warn' || type === 'error' || type === 'success') flushLogs(); },
      progress: (done, limit, text) => {
        const row = document.getElementById('bfp-auto-row');
        const cnt = document.getElementById('bfp-auto-count');
        if (row) row.style.display = 'flex';
        if (cnt) cnt.textContent = limit > 0 ? `${done} / ${limit}` : `已投 ${done}`;
        const fill = document.getElementById('bfp-progress-fill');
        const ptext = document.getElementById('bfp-progress-text');
        if (fill && limit) fill.style.width = Math.min(100, (done / limit) * 100) + '%';
        if (ptext) ptext.textContent = text || '';
      },
      onFinish: (state) => {
        document.getElementById('bfp-auto-apply').style.display = 'block';
        document.getElementById('bfp-stop-auto').style.display = 'none';
        document.getElementById('bfp-status').textContent = '自动投递结束';
        addLog(`🏁 自动投递结束 — 成功 ${state.applied} / 跳过 ${state.skipped} / 失败 ${state.failed}，共处理 ${state.pages} 页`, 'success');
        updateStats();
      },
    };
  }

  /**
   * 开始自动投递
   * @param {object} [opts]
   * @param {boolean} [opts.silent] 自动流程调用时为 true：跳过所有 confirm 弹窗
   */
  async function startAutoApply(opts = {}) {
    if (BossAutoPilot.isRunning) return;
    const silent = opts.silent === true;

    const limit = Number(config.apply.maxPerSession) || 0;   // 0 = 不限
    const dailyLimit = Number(config.apply.dailyLimit) || 0; // 0 = 不限
    const dailyDone = await BossStorage.getDailyCount();     // 跨天自动归零
    const grep = config.keywords.include.length ? config.keywords.include.join(' / ') : '(未设关键词)';

    // 上次跑到一半被打断（刷新/关闭页面）→ 询问是否续跑
    //   自动流程里不问：直接从新的状态开始跑，避免无人值守时卡在弹窗上
    let resume = false;
    if (!silent && await BossAutoPilot.hasResumable()) {
      const prev = await BossAutoPilot.loadState();
      resume = confirm(
        `检测到上次的自动投递没有跑完：\n\n` +
        `已成功投递 ${prev.applied} 个，失败 ${prev.failed} 个，已处理 ${prev.processed.length} 个岗位。\n\n` +
        `点「确定」继续上次的进度（跳过已处理过的岗位）\n` +
        `点「取消」重新开始一轮`
      );
    }

    if (!silent) {
      const confirmed = confirm(
        '开始自动投递？\n\n' +
        `求职类型：${jtLabel(config)}\n` +
        `工作经验：${expLabel(config)}\n` +
      `学历要求：${eduLabel(config)}\n` +
        `薪资范围：${salaryLabel(config)}\n` +
        `岗位关键词：${grep}${config.keywords.titleOnly ? '（仅标题）' : ''}\n` +
        `职能过滤：${filterLabel(config)}\n` +
        `工作地点：${locationLabel(config)}\n` +
        `排除公司：${config.companyBlacklist.length ? config.companyBlacklist.join('、') : '无'}\n` +
        `排除外包：${config.excludeOutsourcing === false ? '关' : '开'}\n` +
        `过滤猎头：${config.excludeHeadhunter === false ? '关' : '开'}\n` +
        `已沟通过滤：${contactedLabel(config)}\n` +
        `投递上限：${limit > 0 ? limit + ' 个（本轮）' : '本轮不限'} / ${dailyLimit > 0 ? dailyLimit + ' 个（每日）' : '每日不限'}\n` +
        `今日已投：${dailyDone}${dailyLimit > 0 ? ' / ' + dailyLimit : ''}\n` +
        `投递间隔：${intervalLabel(config)}\n\n` +
        '插件会自动：筛选当前页 → 读 JD 复核 → 逐个投递 → 自动翻页，直到没有更多结果或触发风控。\n\n' +
        '⚠️ 期间请不要关闭本标签页。确认开始？'
      );
      if (!confirmed) return;
    }

    setupAutoPilotHooks();

    document.getElementById('bfp-auto-apply').style.display = 'none';
    document.getElementById('bfp-stop-auto').style.display = 'block';
    document.getElementById('bfp-progress').style.display = 'block';
    document.getElementById('bfp-progress-fill').style.width = '0%';
    document.getElementById('bfp-status').textContent = '自动投递中...';
    document.getElementById('bfp-log').innerHTML = '';
    const row = document.getElementById('bfp-auto-row');
    if (row) row.style.display = 'flex';

    bossLog('=== 启动自动投递 ===');
    const r = await BossAutoPilot.start(config, resume);
    if (!r.ok) {
      addLog('⚠️ 启动失败：' + r.reason, 'error');
      document.getElementById('bfp-auto-apply').style.display = 'block';
      document.getElementById('bfp-stop-auto').style.display = 'none';
    }
  }

  function stopAutoApply() {
    BossAutoPilot.stop('用户点击停止');
    try { if (typeof BossApply !== 'undefined' && BossApply.stop) BossApply.stop(); } catch (e) { }
    // 结果面板的「一键投递」也用这个按钮停
    try { resultsApplying = false; } catch (e) { }

    // 立即给反馈，别让用户以为按钮没生效
    const btn = document.getElementById('bfp-stop-auto');
    if (btn) { btn.disabled = true; btn.textContent = '⏹ 正在停止…'; }
    document.getElementById('bfp-status').textContent = '正在停止（当前这个岗位处理完就停，最多几秒）…';
    addLog('收到停止指令，正在收尾…', 'warn');
  }

  // ==================== 自动搜索 → 汇总结果 → 手动一键投递 ====================

  function setupAutoSearchHooks() {
    BossAutoSearch.hooks = {
      getCards: async () => allCards,
      rescan: async () => { scanAndFilter(true); updateDebugBar(); },   // ★ 强制重扫，别被 5 秒去重挡住
      deepScan: async () => {
        const pending = allCards.filter(c => c.needsDeepScan);
        if (pending.length === 0) return;
        await BossJdScanner.deepScan(pending, () => {}, () => {});
        // 深扫顺带发现的「已沟通」岗位 → 落进本地记录，下一轮零成本跳过
        for (const c of allCards) {
          if (c.applied === true && c.jobId) {
            try { await BossStorage.addAppliedJob(c.jobId, false); } catch (e) {}
          }
        }
        applyVisualFilter();
        updatePanel();
      },
      // 详情页复核「是否已沟通」：命中的直接淘汰，并记进本地记录（下次零成本）
      verifyContacted: async (cards) => {
        if (typeof BossJdScanner === 'undefined' || !BossJdScanner.verifyApplied) return [];
        const contacted = await BossJdScanner.verifyApplied(
          cards,
          (i, total, title, state) => {
            const ptext = document.getElementById('bfp-progress-text');
            if (ptext) ptext.textContent = `已沟通复核 ${i}/${total} — ${String(title || '').slice(0, 16)} ${state}`;
          },
          () => {}
        );
        for (const c of contacted) {
          c.matched = false;
          c.matchReason = '已沟通过（详情页标记）';
          try { await BossStorage.addAppliedJob(c.jobId, false); } catch (e) {}
        }
        applyVisualFilter();
        updatePanel();
        return contacted;
      },
      log: (msg, type) => { addLog(msg, type); if (type === 'warn' || type === 'error' || type === 'success') flushLogs(); },
      progress: (text) => {
        const ptext = document.getElementById('bfp-progress-text');
        const prog = document.getElementById('bfp-progress');
        if (prog) prog.style.display = text ? 'block' : 'none';
        if (ptext) ptext.textContent = text || '';
        if (text) document.getElementById('bfp-status').textContent = '筛选中...';
      },
      onFinished: (results) => {
        setSearchBtn(false);
        const st = document.getElementById('bfp-status');
        if (st) st.textContent = '筛选完成';
        const prog = document.getElementById('bfp-progress');
        if (prog) prog.style.display = 'none';
        updateResultsBadge();
        renderResultsPanel(results);
        // ★ 筛完就自动投：不用再手动点「查看筛选结果」
        maybeAutoApplyAfterSearch(results);
      },
    };
  }

  /**
   * 自动搜索结束后，按配置自动开始投递
   *
   * 触发条件：
   *   · config.apply.autoApplyAfterSearch 为真（默认开）
   *   · 确实筛到了岗位
   *   · 今日额度还有剩余
   * 投递时会跳过确认框（无人值守），但面板上仍显示进度并保留停止按钮。
   */
  async function maybeAutoApplyAfterSearch(results) {
    const list = Array.isArray(results) ? results : [];
    if (!list.length) return;
    if (config.apply.autoApplyAfterSearch === false) {
      addLog('已筛出 ' + list.length + ' 个岗位（自动投递已关闭，请手动点「查看筛选结果」）', 'info');
      return;
    }
    if (BossAutoPilot.isRunning) return;   // 已经在投了

    const dailyLimit = Number(config.apply.dailyLimit) || 0;
    const dailyDone = await BossStorage.getDailyCount().catch(() => 0);
    const remain = dailyLimit > 0 ? dailyLimit - dailyDone : 0;

    if (dailyLimit > 0 && remain <= 0) {
      addLog(`今日已投 ${dailyDone}/${dailyLimit}，不再自动投递`, 'warn');
      return;
    }

    addLog(`筛出 ${list.length} 个岗位，自动开始投递${dailyLimit > 0 ? `（今日还可投 ${remain} 个）` : ''}…`, 'success');
    // 自动流程不弹 confirm，直接跑
    await startAutoApply({ silent: true });
  }

  /**
   * 切换「自动搜索 ⇄ 停止自动搜索」两个按钮的显隐
   *
   * ★ 为什么要有独立的停止按钮：
   *   原来是把同一个按钮的文字改成「⏹ 停止自动搜索」。但自动搜索会
   *   `location.href` **整页跳转**到下一组，页面重载后面板重新注入，
   *   按钮又变回「🔎 自动搜索并筛选」—— 用户就再也找不到停止入口了。
   *   现在用两个独立按钮，并且页面加载时会根据任务状态正确回显。
   */
  function setSearchBtn(running) {
    const searchBtn = document.getElementById('bfp-auto-search');
    const stopBtn = document.getElementById('bfp-stop-search');
    if (searchBtn) {
      searchBtn.style.display = running ? 'none' : 'block';
      // ★ 运行时 runAutoSearchOnPage 会把搜索按钮 disabled=true，
      //   停止后必须解除，否则按钮回来了却点不动。
      searchBtn.disabled = false;
    }
    if (stopBtn) {
      stopBtn.style.display = running ? 'block' : 'none';
      stopBtn.disabled = false;
    }

    // 顶部状态与进度条一起联动，避免出现「按钮说停了，进度条还在转」
    const st = document.getElementById('bfp-status');
    if (st && running) st.textContent = '自动搜索中…';
    const prog = document.getElementById('bfp-progress');
    if (prog && running) prog.style.display = 'block';
  }

  /** 停止自动搜索（独立按钮 / 旧入口复用） */
  async function stopAutoSearch() {
    if (window.BossAutoSearch) await BossAutoSearch.requestStop();
    setSearchBtn(false);
    const st = document.getElementById('bfp-status');
    if (st) st.textContent = '已停止';
    const prog = document.getElementById('bfp-progress');
    if (prog) prog.style.display = 'none';
    addLog('⏹ 已停止自动搜索', 'warn');
  }


  async function startAutoSearch() {
    // 再点一次 = 停止（防止用户被卡在无限流程里出不来）
    const already = BossAutoSearch.isRunning || await BossAutoSearch.hasActiveTask().catch(() => false);
    if (already) {
      await stopAutoSearch();
      return;
    }

    const tasks = BossAutoSearch.buildTasks(config);
    if (tasks.length === 0) {
      addLog('⚠️ 没有可用的搜索条件，请先在插件弹窗里设置关键词或城市', 'warn');
      return;
    }

    const preview = tasks.slice(0, 12).map(t => `  · ${t.city || '不限城市'} ｜ ${t.keyword || '不限关键词'}`).join('\n');
    const more = tasks.length > 12 ? `\n  …共 ${tasks.length} 组` : '';

    // ★ 本轮目标：今日剩余额度（每日上限 - 今日已投）
    //   够数就停止搜索，不再把所有关键词组都跑一遍
    const dailyLimit = Number(config.apply.dailyLimit) || 0;
    const dailyDone = await BossStorage.getDailyCount().catch(() => 0);
    const remain = dailyLimit > 0 ? Math.max(0, dailyLimit - dailyDone) : 0;
    const targetText = remain > 0
      ? `本轮目标：筛出 ${remain} 个（今日还可投 ${remain} 个）`
      : '本轮不设目标数量（每日不限）';

    const confirmed = confirm(
      '开始自动搜索并筛选？\n\n' +
      `插件会依次搜索以下条件：\n${preview}${more}\n\n` +
      `筛选规则：\n` +
      `  求职类型：${jtLabel(config)}\n` +
      `  工作经验：${expLabel(config)}\n` +
      `  学历要求：${eduLabel(config)}\n` +
      `  薪资范围：${salaryLabel(config)}\n` +
      `  岗位关键词：${config.keywords.include.join(' / ') || '(不限制)'}${config.keywords.titleOnly ? '（仅标题）' : ''}\n` +
      `  职能过滤：${filterLabel(config)}\n` +
      `  排除公司：${config.companyBlacklist.length ? config.companyBlacklist.join('、') : '无'}\n` +
      `  排除外包：${config.excludeOutsourcing === false ? '关' : '开'}\n` +
      `  过滤猎头：${config.excludeHeadhunter === false ? '关' : '开'}\n` +
      `  HR活跃度：${config.hrActivity.enabled ? config.hrActivity.minLevel : '关闭'}\n` +
      `  工作地点：${locationLabel(config)}\n` +
      `  已沟通过滤：${contactedLabel(config)}\n\n` +
      `${targetText}\n` +
      (config.apply.autoApplyAfterSearch !== false
        ? '筛够目标后会自动开始投递（间隔 ' + intervalLabel(config) + '）\n\n'
        : '筛完只汇总结果，需要你手动点「查看筛选结果」再投递\n\n') +
      '⚠️ 过程中页面会自动跳转和翻页，请不要手动操作浏览器。\n\n' +
      '确认开始？'
    );
    if (!confirmed) return;

    setupAutoSearchHooks();

    // 把目标数传给搜索编排器（0 = 不设目标）
    config._targetCount = remain;

    setSearchBtn(true);
    const st = document.getElementById('bfp-status');
    if (st) st.textContent = '筛选中...';
    const logEl = document.getElementById('bfp-log');
    if (logEl) logEl.innerHTML = '';
    const prog = document.getElementById('bfp-progress');
    if (prog) prog.style.display = 'block';
    const fill = document.getElementById('bfp-progress-fill');
    if (fill) fill.style.width = '0%';

    const r = await BossAutoSearch.start(config);
    if (!r.ok) {
      addLog('⚠️ 启动失败：' + r.reason, 'error');
      setSearchBtn(false);
    }
    // 成功的话这里马上就会跳转，后面的活由下一个页面的 init 接手
  }

  /** 页面加载后：如果有进行中的自动搜索任务就继续跑 */
  async function runAutoSearchOnPage() {
    // 全部判空：这个函数可能在页面正在跳转时被调用，DOM 随时可能没了
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    const btn0 = document.getElementById('bfp-auto-search');
    if (btn0) btn0.disabled = true;
    setTxt('bfp-status', '筛选中...');
    const prog0 = document.getElementById('bfp-progress');
    if (prog0) prog0.style.display = 'block';
    setupAutoSearchHooks();
    try {
      await BossAutoSearch.runOnPage(config);
    } catch (e) {
      bossErr('自动搜索失败: ' + e.message);
      await BossAutoSearch.abort(e.message);
    } finally {
      // 任务已不在进行中（跑完 / 中止 / 跳走）→ 恢复按钮状态
      const stillActive = await BossAutoSearch.hasActiveTask().catch(() => false);
      if (!stillActive) {
        setSearchBtn(false);
        const st = document.getElementById('bfp-status');
        if (st && st.textContent === '筛选中...') st.textContent = '就绪';
        const prog = document.getElementById('bfp-progress');
        if (prog) prog.style.display = 'none';
        updateResultsBadge();
      }
    }
  }

  async function updateResultsBadge() {
    const results = window.BossAutoSearch ? await BossAutoSearch.loadResults() : [];
    const badge = document.getElementById('bfp-results-badge');
    if (badge) badge.textContent = results.length;
    return results;
  }

  async function openResultsPanel() {
    if (!window.BossAutoSearch) return;
    const results = await BossAutoSearch.loadResults();
    if (results.length === 0) {
      addLog('还没有筛选结果，先点「🔎 自动搜索并筛选」', 'warn');
      return;
    }
    renderResultsPanel(results);
  }

  // ---- 结果面板 ----

  let resultsPanelEl = null;
  const resultsSelected = new Set();
  let resultsApplying = false;

  function renderResultsPanel(results) {
    if (!resultsPanelEl) {
      resultsPanelEl = document.createElement('div');
      resultsPanelEl.id = 'bfp-results-panel';
      document.body.appendChild(resultsPanelEl);
    }

    resultsSelected.clear();
    results.forEach((r, i) => resultsSelected.add(r.jobId));

    const rows = results.map((r, i) => `
      <label class="bfp-res-item" data-idx="${i}">
        <input type="checkbox" class="bfp-res-cb" data-id="${escAttr(r.jobId)}" checked>
        <span class="bfp-res-main">
          <span class="bfp-res-title">${escHtml(r.title || '(无标题)')}<span class="bfp-res-salary">${escHtml(r.salaryText || '')}</span></span>
          <span class="bfp-res-sub">${escHtml(r.company || '')} ｜ ${escHtml(r.location || '')}</span>
        </span>
        <span class="bfp-res-kw">${escHtml(r.keyword || '')}</span>
      </label>
    `).join('');

    resultsPanelEl.innerHTML = `
      <div class="bfp-res-head">
        <span class="bfp-res-head-title">筛选结果 · <b id="bfp-res-count">${results.length}</b> 个岗位</span>
        <span class="bfp-res-close" id="bfp-res-close">✕</span>
      </div>
      <div class="bfp-res-toolbar">
        <button class="bfp-res-btn" id="bfp-res-all">全选</button>
        <button class="bfp-res-btn" id="bfp-res-none">取消全选</button>
        <button class="bfp-res-btn bfp-res-clear" id="bfp-res-clear">🗑 清除全部</button>
        <span class="bfp-res-tip">勾选后点右下角投递</span>
      </div>
      <div class="bfp-res-list" id="bfp-res-list">${rows || '<div class="bfp-res-empty">没有筛到岗位，换个关键词或放宽条件试试</div>'}</div>
      <div class="bfp-res-foot">
        <span class="bfp-res-progress" id="bfp-res-progress"></span>
        <button class="bfp-res-apply" id="bfp-res-apply">🚀 一键投递 (<span id="bfp-res-sel">${results.length}</span>)</button>
      </div>
    `;
    resultsPanelEl.style.display = 'flex';

    // 事件
    document.getElementById('bfp-res-close').addEventListener('click', () => {
      resultsPanelEl.style.display = 'none';
    });
    document.getElementById('bfp-res-all').addEventListener('click', () => {
      resultsPanelEl.querySelectorAll('.bfp-res-cb').forEach(cb => { cb.checked = true; resultsSelected.add(cb.dataset.id); });
      updateResultsSelCount();
    });
    document.getElementById('bfp-res-none').addEventListener('click', () => {
      resultsPanelEl.querySelectorAll('.bfp-res-cb').forEach(cb => { cb.checked = false; resultsSelected.delete(cb.dataset.id); });
      updateResultsSelCount();
    });
    resultsPanelEl.querySelectorAll('.bfp-res-cb').forEach(cb => {
      cb.addEventListener('change', () => {
        if (cb.checked) resultsSelected.add(cb.dataset.id); else resultsSelected.delete(cb.dataset.id);
        updateResultsSelCount();
      });
    });
    document.getElementById('bfp-res-apply').addEventListener('click', () => applyResultsFromPanel(results));
    document.getElementById('bfp-res-clear').addEventListener('click', clearAllResults);
  }

  /**
   * 清除所有筛选结果
   *
   * 用户反馈：结果累积下来后没办法重新筛选。虽然「重新点自动搜索」也会清空，
   * 但有时候只是想先把旧结果扔掉，或者在任务被中断后收拾现场。
   *
   * ★ 如果自动搜索还在跑，先把它停掉再清 —— 否则刚清空，
   *   正在跑的那一轮 advance() 又会把结果写回来。
   */
  async function clearAllResults() {
    const ok = confirm(
      '清除所有筛选结果？\n\n' +
      '清空后需要重新点「🔎 自动搜索并筛选」。\n' +
      '已投递记录、今日计数不受影响。'
    );
    if (!ok) return;
    if (resultsApplying) {
      addLog('投递进行中，先停止投递再清除结果', 'warn');
      return;
    }

    // 自动搜索还在跑 → 先停，避免清完又被写回来
    if (window.BossAutoSearch) {
      const active = BossAutoSearch.isRunning ||
        await BossAutoSearch.hasActiveTask().catch(() => false);
      if (active) {
        await BossAutoSearch.requestStop();
        setSearchBtn(false);
        const p = document.getElementById('bfp-progress');
        if (p) p.style.display = 'none';
      }
      await BossAutoSearch.clearResults();
      clearScanDump();
    }

    resultsSelected.clear();
    if (resultsPanelEl) {
      resultsPanelEl.style.display = 'none';
      resultsPanelEl.innerHTML = '';
    }
    await updateResultsBadge();
    const st = document.getElementById('bfp-status');
    if (st) st.textContent = '就绪';
    addLog('🗑 已清除所有筛选结果，可以重新筛选了', 'warn');
  }

  function updateResultsSelCount() {
    const el = document.getElementById('bfp-res-sel');
    if (el) el.textContent = resultsSelected.size;
  }

  /** 从结果面板投递（结果对象是纯数据，不依赖当前页面 DOM） */
  async function applyResultsFromPanel(allResults) {
    if (resultsApplying) return;

    const toApply = allResults.filter(r => resultsSelected.has(r.jobId));
    if (toApply.length === 0) { alert('请先勾选要投递的岗位'); return; }

    // 手动投递：勾了多少就投多少，不设数量上限（节奏由间隔控制）
    const cap = Number(config.apply.maxPerSession) || 0;
    const list = cap > 0 ? toApply.slice(0, cap) : toApply;

    const ok = confirm(
      `投递 ${list.length} 个岗位？\n\n` +
      `打招呼语：${config.apply.greeting}\n` +
      `间隔：${intervalLabel(config)}\n\n` +
      (toApply.length > list.length ? `（超过单次上限 ${cap}，本次只投前 ${list.length} 个）\n\n` : '') +
      '⚠️ 投递期间不要操作浏览器，会逐个打开岗位详情页。\n\n确认开始？'
    );
    if (!ok) return;

    resultsApplying = true;
    await BossApply.init();

    const progEl = document.getElementById('bfp-res-progress');
    const btn = document.getElementById('bfp-res-apply');
    if (btn) btn.disabled = true;

    let done = 0, failed = 0;
    let dailyLimit2 = Number(config.apply.dailyLimit) || 0;
    let dailyDone = await BossStorage.getDailyCount();
    let stoppedByDaily = false;

    for (let i = 0; i < list.length; i++) {
      const r = list[i];

      // 每日上限（跨天自动归零）
      if (dailyLimit2 > 0 && dailyDone >= dailyLimit2) {
        addLog(`今日投递已达上限（${dailyDone}/${dailyLimit2}），停止`, 'warn');
        stoppedByDaily = true;
        break;
      }

      if (progEl) progEl.textContent = `${i + 1}/${list.length} — ${r.title.slice(0, 18)}`;
      addLog(`投递中 (${i + 1}/${list.length})：${r.title}（今日 ${dailyDone}${dailyLimit2 ? '/' + dailyLimit2 : ''}）`, 'info');

      const already = await BossStorage.isApplied(r.jobId);
      if (already) { addLog(`跳过（已投过）：${r.title}`, 'info'); continue; }

      // ★ 先占坑再投：超时/结果不明时宁可少投，也绝不重复投
      await BossStorage.addAppliedJob(r.jobId, true);
      dailyDone++;

      const res = await BossApply.applyOne(r);
      if (res.success) {
        if (res.already) {
          if (res.keepMark) {
            // 同一 HR 换新职位 → 弹「已沟通过，是否继续沟通」→ 已跳过
            // 保留占坑，下次筛选不再重复触发
            addLog(`已沟通过（已跳过，不再重复尝试）：${r.title}`, 'info');
          } else {
            // 详情页说早就聊过了 → 退回乐观计数
            await BossStorage.unmarkAppliedJob(r.jobId);
            dailyDone--;
            addLog(`已是沟通状态（未占用今日额度）：${r.title}`, 'info');
          }
        } else {
          done++;
          addLog(`✅ 已投递：${r.title}`, 'success');
        }
      } else if (res.ambiguous) {
        failed++;
        addLog(`⚠️ 结果不明（已记为已投，避免重复投递）：${r.title} — ${res.reason}`, 'warn');
      } else {
        await BossStorage.unmarkAppliedJob(r.jobId);
        dailyDone--;
        failed++;
        addLog(`❌ 失败：${r.title} — ${res.reason}`, 'error');
      }

      if (progEl) progEl.textContent = `已完成 ${i + 1}/${list.length}（成功 ${done}，失败 ${failed}）`;

      if (i < list.length - 1) {
        // ★ 走统一节奏（防风控），并且可被「停止」打断
        const legacy = Math.floor(Math.random() * ((config.apply.intervalMax - config.apply.intervalMin + 1) * 1000)) + config.apply.intervalMin * 1000;
        const ms = (typeof BossPacer !== 'undefined' && BossPacer) ? BossPacer.ms('apply', legacy) : legacy;
        if (typeof BossPacer !== 'undefined' && BossPacer && BossPacer.sleepInterruptible) {
          await BossPacer.sleepInterruptible(ms, () => !resultsApplying);
        } else {
          await new Promise(res => setTimeout(res, ms));
        }
      }
    }

    resultsApplying = false;
    if (btn) btn.disabled = false;
    if (progEl) progEl.textContent = `完成：成功 ${done}，失败 ${failed}`
      + (stoppedByDaily ? `（今日已达上限 ${dailyDone}/${dailyLimit2}）` : '');
    addLog(`🏁 投递结束 — 成功 ${done} / 失败 ${failed}` + (stoppedByDaily ? '（今日已达上限）' : ''), 'success');
    updateStats();
  }

  /** 投递间隔的中文描述（min===max 时不显示「1-1 秒」这种） */
  function intervalLabel(cfg) {
    const a = Number(cfg && cfg.apply && cfg.apply.intervalMin) || 1;
    const b = Number(cfg && cfg.apply && cfg.apply.intervalMax) || a;
    return a === b ? `${a} 秒` : `${a}-${b} 秒（随机）`;
  }

  /** 学历的中文描述 */
  function eduLabel(cfg) {
    const e = (cfg && cfg.education) || {};
    if (!e.enabled) return '不限';
    const levels = (typeof EDUCATION_LEVELS !== 'undefined') ? EDUCATION_LEVELS : [];
    const mine = levels.find(l => l.code === e.level);
    return mine ? `${mine.label}（过滤更高要求）` : '不限';
  }

  /** 职能/技术栈过滤的中文描述 */
  function filterLabel(cfg) {
    const parts = [];
    const bl = (cfg && cfg.titleBlocklist) || {};
    parts.push(bl.enabled === false ? '职能黑名单关' : '职能黑名单开');
    const ts = (cfg && cfg.techStackExclude) || {};
    if (ts.enabled && Array.isArray(ts.stacks) && ts.stacks.length) {
      const stacks = (typeof TECH_STACKS !== 'undefined') ? TECH_STACKS : [];
      const labels = ts.stacks.map(code => (stacks.find(s => s.code === code) || {}).label || code);
      parts.push('排除 ' + labels.join('/'));
    } else {
      parts.push('技术栈不限');
    }
    if (cfg && cfg.keywords && cfg.keywords.titleOnly) parts.push('关键词只匹配标题');
    return parts.join('，');
  }

  /** 工作地点的中文描述（含「只限实习」） */
  function locationLabel(cfg) {
    const loc = (cfg && cfg.location) || {};
    if (!loc.enabled || !(loc.cities || []).length) return '不限';
    const base = loc.cities.join('/');
    return loc.internOnly ? base + '（仅实习岗）' : base;
  }

  /** 工作经验的中文描述 */
  function expLabel(cfg) {
    const e = (cfg && cfg.experience) || {};
    if (e.enabled === false) return '不限';
    const levels = (typeof EXPERIENCE_LEVELS !== 'undefined') ? EXPERIENCE_LEVELS : [];
    const picked = (e.values || []).filter(c => levels.some(l => l.code === c));
    if (picked.length === 0) return '不限（未勾选档位）';
    if (picked.length === levels.length) return '不限';
    return picked.map(c => (levels.find(l => l.code === c) || {}).label || c).join('/');
  }

  /** 求职类型的中文描述 */
  function jtLabel(cfg) {
    const jt = cfg.jobType || {};
    if (!jt.enabled) return '不限';
    return jt.value === 'intern' ? '只要实习' : '只要全职';
  }

  /** 薪资范围的中文描述（单位感知：实习按 元/天，全职按 K/月） */
  function salaryLabel(cfg) {
    const s = (cfg && cfg.salary) || {};
    if (!s.enabled) return '不限';

    const fmt = (bucket, unit) => {
      const min = Number(bucket && bucket.min) || 0;
      const max = Number(bucket && bucket.max) || 0;
      if (!min && !max) return `不限${unit}`;
      return `${min}~${max || '不限'}${unit}`;
    };

    // 两套区间同时生效，都展示出来
    return `日薪 ${fmt(s.day, '元/天')} ／ 月薪 ${fmt(s.month, 'K/月')}`;
  }

  /** 已沟通过滤的中文描述 */
  function contactedLabel(cfg) {
    if (cfg.skipContacted === false) return '不过滤';
    return cfg.checkDetailApplied
      ? '过滤已沟通（含详情页逐条复核）'
      : '过滤已沟通（用本地投递记录）';
  }

  function escHtml(s) {
    return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function escAttr(s) { return escHtml(s); }

  function updateProgress(current, total, title, status) {
    const fill = document.getElementById('bfp-progress-fill');
    const text = document.getElementById('bfp-progress-text');

    if (fill) fill.style.width = ((current / total) * 100) + '%';
    if (text) text.textContent = `${current}/${total}`;

    const iconMap = {
      applied: '✅',
      skipped: '⏭️',
      processing: '🔄',
      failed: '❌',
      error: '❌'
    };

    const icon = iconMap[status.split(':')[0]] || '⏳';
    addLog(`${icon} [${current}/${total}] ${title} — ${status}`, status.startsWith('failed') || status.startsWith('error') ? 'error' : 'info');
  }

  function onBatchComplete(applied, total, stopped) {
    document.getElementById('bfp-start-apply').style.display = 'block';
    document.getElementById('bfp-stop-apply').style.display = 'none';
    document.getElementById('bfp-status').textContent = stopped ? '已停止' : '完成';

    addLog(stopped
      ? `⏹ 已停止，共投递 ${applied}/${total} 个岗位`
      : `🎉 批量投递完成！成功 ${applied}/${total} 个岗位`, 'success');

    // 更新已投递计数
    updatePanel();

    // 3秒后隐藏进度条
    setTimeout(() => {
      document.getElementById('bfp-progress').style.display = 'none';
    }, 3000);
  }

  // ==================== 辅助 ====================

  function updatePanel() {
    const matched = allCards.filter(c => c.matched).length;
    const pending = allCards.filter(c => c.needsDeepScan).length;
    const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setText('bfp-matched', matched);
    setText('bfp-pending', pending);
    setText('bfp-badge', matched);
    updateSelectedDisplay();

    // 「今日投递」= 真正的今日计数（存在 local，跨天自动归零）。
    // 以前这里读的是 stats.totalApplied（历史累计，永不重置），标签和数字对不上。
    // 必须判空：回调触发时页面可能已经跳走、面板已被移除
    BossStorage.getDailyCount().then(n => {
      const el = document.getElementById('bfp-applied-today');
      if (el) el.textContent = n;
    }).catch(() => {});
  }

  function updateStats() {
    const matched = allCards.filter(c => c.matched).length;
    BossStorage.updateConfig({
      stats: {
        totalFiltered: matched,
        lastUsed: Date.now()
      }
    });
  }

  function addLog(msg, type) {
    // 统一走 bossLog（console + 调试条 + 面板）
    bossLog(msg, type);
  }

  // ==================== 启动 ====================

  function boot() {
    Promise.resolve()
      .then(init)
      .catch(e => {
        const msg = (e && e.message) || String(e);
        paintSentinel('❌ 启动失败', msg);
        console.error('[BossFilter] 启动失败:', e);
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
