/**
 * BOSS筛选投递 — Popup 控制器
 */
document.addEventListener('DOMContentLoaded', async () => {
  // --- DOM 引用 ---
  const $toggleEnabled = document.getElementById('toggleEnabled');
  const $statFiltered = document.getElementById('statFiltered');
  const $statApplied = document.getElementById('statApplied');

  // Filter tab
  const $keywordMode = document.querySelectorAll('input[name="keywordMode"]');
  const $searchKeywords = document.getElementById('searchKeywords');
  const $toggleJobType = document.getElementById('toggleJobType');
  const $jobTypeValue = document.getElementById('jobTypeValue');
  const $keywordsInclude = document.getElementById('keywordsInclude');
  const $keywordsExclude = document.getElementById('keywordsExclude');
  const $toggleKeywordFromSearch = document.getElementById('toggleKeywordFromSearch');
  const $toggleKeywordTitleOnly = document.getElementById('toggleKeywordTitleOnly');
  const $toggleTitleBlocklist = document.getElementById('toggleTitleBlocklist');
  const $titleBlocklistExtra = document.getElementById('titleBlocklistExtra');
  const $toggleTechStackExclude = document.getElementById('toggleTechStackExclude');
  const $techStackBox = document.getElementById('techStackBox');
  const $companyBlacklist = document.getElementById('companyBlacklist');
  const $toggleExcludeOutsourcing = document.getElementById('toggleExcludeOutsourcing');
  const $toggleExcludeHeadhunter = document.getElementById('toggleExcludeHeadhunter');
  const $toggleExperience = document.getElementById('toggleExperience');
  const $toggleEducation = document.getElementById('toggleEducation');
  const $educationLevel = document.getElementById('educationLevel');
  const $experienceBox = document.getElementById('experienceBox');
  const $experienceHint = document.getElementById('experienceHint');
  const $expDefault = document.getElementById('expDefault');
  const $expAll = document.getElementById('expAll');
  const $expNone = document.getElementById('expNone');
  const $toggleHrActivity = document.getElementById('toggleHrActivity');
  const $hrMinLevel = document.getElementById('hrMinLevel');
  const $toggleLocation = document.getElementById('toggleLocation');
  const $locationCities = document.getElementById('locationCities');
  const $locationDistricts = document.getElementById('locationDistricts');
  const $toggleLocationInternOnly = document.getElementById('toggleLocationInternOnly');
  const $toggleSalary = document.getElementById('toggleSalary');
  const $salaryDayMin = document.getElementById('salaryDayMin');
  const $salaryDayMax = document.getElementById('salaryDayMax');
  const $salaryMonthMin = document.getElementById('salaryMonthMin');
  const $salaryMonthMax = document.getElementById('salaryMonthMax');
  const $toggleSkipContacted = document.getElementById('toggleSkipContacted');
  const $checkDetailApplied = document.getElementById('checkDetailApplied');
  const $contactedHint = document.getElementById('contactedHint');

  // Apply tab
  const $applyGreeting = document.getElementById('applyGreeting');
  const $applyInterval = document.getElementById('applyInterval');
  const $pacingPreset = document.getElementById('pacingPreset');
  const $toggleAutoSlowdown = document.getElementById('toggleAutoSlowdown');
  const $applyMaxPerSession = document.getElementById('applyMaxPerSession');
  const $collectMaxPages = document.getElementById('collectMaxPages');
  const $applyDailyLimit = document.getElementById('applyDailyLimit');
  const $toggleAutoApplyAfterSearch = document.getElementById('toggleAutoApplyAfterSearch');
  const $dailyCount = document.getElementById('dailyCount');
  const $dailyLimitLabel = document.getElementById('dailyLimitLabel');
  const $dailyStat = document.getElementById('dailyStat');

  // Buttons
  const $btnSave = document.getElementById('btnSave');
  const $btnClearApplied = document.getElementById('btnClearApplied');
  const $toast = document.getElementById('toast');

  // Tabs
  const $tabs = document.querySelectorAll('.tab');
  const $tabContents = document.querySelectorAll('.tab-content');

  // --- 薪资：日薪 / 月薪两套区间**同时显示、同时生效** ---
  //   旧版只有一个「计价单位」下拉 + 一组输入框，切换单位换来换去，等于二选一。
  //   现在两套输入框常驻，日薪岗按 day 区间判、月薪岗按 month 区间判。

  function renderSalaryForm() {
    const s = config.salary || {};
    let day = { min: (s.day && s.day.min) || 0, max: (s.day && s.day.max) || 0 };
    let month = { min: (s.month && s.month.min) || 0, max: (s.month && s.month.max) || 0 };

    // 兼容 v2 旧结构 { min, max }（语义是 K/月）
    if (!s.day && !s.month && (s.min !== undefined || s.max !== undefined)) {
      month = { min: Number(s.min) || 0, max: Number(s.max) || 0 };
    }
    // 没配过日薪时给一个实习常见区间（几百块一天）
    if (!day.min && !day.max) day = { min: 100, max: 400 };

    $salaryDayMin.value = day.min || '';
    $salaryDayMax.value = day.max || '';
    $salaryMonthMin.value = month.min || '';
    $salaryMonthMax.value = month.max || '';
  }

  /** 读取两套区间（0 表示该端不限） */
  function readSalaryRanges() {
    const num = (el) => Math.max(0, parseInt(el.value, 10) || 0);
    return {
      day: { min: num($salaryDayMin), max: num($salaryDayMax) },
      month: { min: num($salaryMonthMin), max: num($salaryMonthMax) },
    };
  }

  // --- 工作经验多选 ---
  //   档位表 EXPERIENCE_LEVELS 定义在 utils/storage.js（实测得出），这里只负责渲染。
  //   选中的档位会被拼成 BOSS 的 experience 参数去搜（每个档位各搜一轮）。

  function renderExperienceBox(selected) {
    const levels = (typeof EXPERIENCE_LEVELS !== 'undefined') ? EXPERIENCE_LEVELS : [];
    const sel = new Set(selected || []);
    $experienceBox.innerHTML = '';
    for (const lv of levels) {
      const lab = document.createElement('label');
      lab.className = 'check-grid-item' + (sel.has(lv.code) ? ' on' : '');
      lab.dataset.code = lv.code;

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = lv.code;
      cb.checked = sel.has(lv.code);

      const txt = document.createElement('span');
      txt.textContent = lv.label;

      lab.appendChild(cb);
      lab.appendChild(txt);

      // 标出这档的「经验下界」，让用户看懂为什么某档被排除
      const badge = document.createElement('span');
      badge.className = 'exp-min';
      badge.textContent = lv.minYears === null ? '无要求' : (lv.minYears === 0 ? '≥0年' : `≥${lv.minYears}年`);
      lab.appendChild(badge);

      cb.addEventListener('change', () => {
        lab.classList.toggle('on', cb.checked);
        syncExperienceHint();
      });
      $experienceBox.appendChild(lab);
    }
    syncExperienceHint();
  }

  function readExperienceSelection() {
    return [...$experienceBox.querySelectorAll('input[type="checkbox"]')]
      .filter(cb => cb.checked).map(cb => cb.value);
  }

  function setExperienceSelection(codes) {
    const want = new Set(codes || []);
    $experienceBox.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      cb.checked = want.has(cb.value);
      const lab = cb.closest('label');
      if (lab) lab.classList.toggle('on', cb.checked);
    });
    syncExperienceHint();
  }

  /** 默认集合 = 无经验要求 + 1年以内（与 storage 的 EXPERIENCE_DEFAULT 同义） */
  function defaultExperienceCodes() {
    const levels = (typeof EXPERIENCE_LEVELS !== 'undefined') ? EXPERIENCE_LEVELS : [];
    return levels.filter(l => l.minYears === null || l.minYears < 1).map(l => l.code);
  }

  function syncExperienceHint() {
    const picked = readExperienceSelection();
    const excluded = ((typeof EXPERIENCE_LEVELS !== 'undefined') ? EXPERIENCE_LEVELS : [])
      .filter(l => !picked.includes(l.code));
    $toggleExperience.checked && picked.length === 0
      ? $experienceHint.textContent = '⚠️ 一个档位都没勾 —— 等于不按经验筛选（保持现状，不拼服务端参数）'
      : $experienceHint.textContent =
          `已选 ${picked.length} 个档位（每个档位各搜一轮，结果合并去重）` +
          (excluded.length ? `；排除：${excluded.map(l => l.label).join('、')}` : '');
  }

  // --- 每日上限：真实今日计数（跨天自动归零） ---
  async function renderDailyStat() {
    const limit = parseInt($applyDailyLimit.value) || 0;
    $dailyLimitLabel.textContent = limit > 0 ? limit : '不限';
    try {
      const n = await BossStorage.getDailyCount();
      $dailyCount.textContent = n;
      if ($dailyStat) {
        $dailyStat.className = 'daily-stat' +
          (limit > 0 && n >= limit ? ' full' : (limit > 0 && n >= limit * 0.8 ? ' near' : ''));
      }
    } catch (e) {
      $dailyCount.textContent = '?';
    }
  }

  // --- 技术栈复选（勾选要排除的技术栈）---
  function renderTechStackBox(selected) {
    const stacks = (typeof TECH_STACKS !== 'undefined') ? TECH_STACKS : [];
    const sel = new Set(selected || []);
    $techStackBox.innerHTML = '';
    for (const s of stacks) {
      const lab = document.createElement('label');
      lab.className = 'check-grid-item' + (sel.has(s.code) ? ' on' : '');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = s.code;
      cb.checked = sel.has(s.code);
      const txt = document.createElement('span');
      txt.textContent = s.label;
      lab.appendChild(cb);
      lab.appendChild(txt);
      cb.addEventListener('change', () => lab.classList.toggle('on', cb.checked));
      $techStackBox.appendChild(lab);
    }
  }

  function readTechStackSelection() {
    return [...$techStackBox.querySelectorAll('input[type="checkbox"]')]
      .filter(cb => cb.checked).map(cb => cb.value);
  }

  // --- 加载配置 ---
  let config = {};
  try {
    config = await BossStorage.getConfig();
  } catch(e) {
    config = BossStorage.DEFAULTS;
  }

  // --- 渲染表单 ---
  function renderForm() {
    $toggleEnabled.checked = config.enabled;

    // Search keywords
    $searchKeywords.value = (config.searchKeywords || []).join(', ');

    // Job type
    const jt = config.jobType || { enabled: false, value: 'intern' };
    $toggleJobType.checked = !!jt.enabled;
    $jobTypeValue.value = jt.value || 'intern';

    // Keywords
    document.querySelector(`input[name="keywordMode"][value="${config.keywords.mode}"]`).checked = true;
    $keywordsInclude.value = config.keywords.include.join(', ');
    $keywordsExclude.value = config.keywords.exclude.join(', ');
    $toggleKeywordTitleOnly.checked = config.keywords.titleOnly === true;
    $toggleKeywordFromSearch.checked = config.keywords.fromSearch !== false;

    // 职能黑名单 / 技术栈
    const bl = config.titleBlocklist || { enabled: true, extra: [] };
    $toggleTitleBlocklist.checked = bl.enabled !== false;
    $titleBlocklistExtra.value = (bl.extra || []).join(', ');
    const ts = config.techStackExclude || { enabled: false, stacks: [] };
    $toggleTechStackExclude.checked = ts.enabled === true;
    renderTechStackBox(ts.stacks || []);
    $companyBlacklist.value = (config.companyBlacklist || []).join(', ');
    $toggleExcludeOutsourcing.checked = config.excludeOutsourcing !== false;
    $toggleExcludeHeadhunter.checked = config.excludeHeadhunter !== false;

    // Experience
    const exp = config.experience || { enabled: true, values: defaultExperienceCodes() };
    $toggleExperience.checked = exp.enabled !== false;
    renderExperienceBox(exp.values && exp.values.length ? exp.values : defaultExperienceCodes());

    // Education
    const edu = config.education || { enabled: false, level: 'bachelor' };
    $toggleEducation.checked = edu.enabled === true;
    $educationLevel.value = edu.level || 'bachelor';

    // HR Activity
    $toggleHrActivity.checked = config.hrActivity.enabled;
    $hrMinLevel.value = config.hrActivity.minLevel;

    // Location
    $toggleLocation.checked = config.location.enabled;
    $locationCities.value = config.location.cities.join(', ');
    $locationDistricts.value = config.location.districts.join(', ');
    $toggleLocationInternOnly.checked = config.location.internOnly === true;

    // Salary
    $toggleSalary.checked = config.salary.enabled;
    renderSalaryForm();

    // 已沟通过滤
    $toggleSkipContacted.checked = config.skipContacted !== false;
    $checkDetailApplied.checked = !!config.checkDetailApplied;
    syncContactedUI();

    // Apply
    $applyGreeting.value = config.apply.greeting;
    // 间隔现在只暴露一个输入框：min===max 时直接显示该值；
    // 老配置若是 min≠max 的范围，显示最小值（并在保存时收敛成固定值）
    if ($pacingPreset) $pacingPreset.value = (config.pacing && config.pacing.preset) || 'normal';
    if ($toggleAutoSlowdown) $toggleAutoSlowdown.checked = !(config.pacing && config.pacing.autoSlowdown === false);
    $applyInterval.value = Number(config.apply.intervalMin) || Number(config.apply.intervalMax) || 1;
    $applyMaxPerSession.value = config.apply.maxPerSession > 0 ? config.apply.maxPerSession : '';
    $applyDailyLimit.value = config.apply.dailyLimit > 0 ? config.apply.dailyLimit : '';
    $toggleAutoApplyAfterSearch.checked = config.apply.autoApplyAfterSearch !== false;

    // Today's count lives in chrome.storage.local (data layer), not in the synced config
    renderDailyStat();

    // 收集设置
    if ($collectMaxPages) {
      const mp = Number(config.collect && config.collect.maxPagesPerTask);
      $collectMaxPages.value = Number.isFinite(mp) ? mp : 50;
    }

    // Stats
    $statFiltered.textContent = config.stats.totalFiltered;
    $statApplied.textContent = config.stats.totalApplied;
  }

  // --- 收集表单 ---
  function collectForm() {
    const keywordMode = document.querySelector('input[name="keywordMode"]:checked').value;
    const salaryRanges = readSalaryRanges();
    const dayRange = salaryRanges.day;
    const monthRange = salaryRanges.month;
    // 投递间隔：用户自己填的秒数。空 / 0 / 非法 → 回到默认 1 秒
    const interval = Math.max(1, parseInt($applyInterval.value, 10) || 1);
    return {
      enabled: $toggleEnabled.checked,
      searchKeywords: parseKeywords($searchKeywords.value),
      jobType: {
        enabled: $toggleJobType.checked,
        value: $jobTypeValue.value
      },
      keywords: {
        mode: keywordMode,
        include: parseKeywords($keywordsInclude.value),
        exclude: parseKeywords($keywordsExclude.value),
        titleOnly: $toggleKeywordTitleOnly.checked,
        fromSearch: $toggleKeywordFromSearch.checked
      },
      collect: {
        maxPagesPerTask: Math.max(0, parseInt($collectMaxPages.value, 10) || 0)
      },
      titleBlocklist: {
        enabled: $toggleTitleBlocklist.checked,
        extra: parseKeywords($titleBlocklistExtra.value)
      },
      techStackExclude: {
        enabled: $toggleTechStackExclude.checked,
        stacks: readTechStackSelection()
      },
      companyBlacklist: parseKeywords($companyBlacklist.value),
      excludeOutsourcing: $toggleExcludeOutsourcing.checked,
      excludeHeadhunter: $toggleExcludeHeadhunter.checked,
      experience: {
        enabled: $toggleExperience.checked,
        values: readExperienceSelection()
      },
      education: {
        enabled: $toggleEducation.checked,
        level: $educationLevel.value
      },
      hrActivity: {
        enabled: $toggleHrActivity.checked,
        minLevel: $hrMinLevel.value
      },
      location: {
        enabled: $toggleLocation.checked,
        cities: parseKeywords($locationCities.value),
        districts: parseKeywords($locationDistricts.value),
        internOnly: $toggleLocationInternOnly.checked
      },
      salary: {
        enabled: $toggleSalary.checked,
        unit: 'both',   // 两套区间同时生效
        day: dayRange.min || dayRange.max ? dayRange : { min: 0, max: 0 },
        month: monthRange.min || monthRange.max ? monthRange : { min: 0, max: 0 }
      },
      skipContacted: $toggleSkipContacted.checked,
      checkDetailApplied: $checkDetailApplied.checked,
      pacing: {
        preset: ($pacingPreset && $pacingPreset.value) || 'normal',
        autoSlowdown: $toggleAutoSlowdown ? $toggleAutoSlowdown.checked : true
      },
      apply: {
        greeting: $applyGreeting.value.trim(),
        // UI 只暴露一个「间隔秒数」，保存时 min/max 都设成同一个值（固定间隔）
        intervalMin: interval,
        intervalMax: interval,
        maxPerSession: parseInt($applyMaxPerSession.value) || 0,   // 0 = 不限
        dailyLimit: parseInt($applyDailyLimit.value) || 0,         // 0 = 不限；跨天自动归零
        autoApplyAfterSearch: $toggleAutoApplyAfterSearch.checked  // 筛满自动投递
      }
    };
  }

  function parseKeywords(str) {
    return str.split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean);
  }

  // --- Toast ---
  function showToast(msg, isError = false) {
    $toast.textContent = msg;
    $toast.className = 'toast show' + (isError ? ' error' : '');
    clearTimeout($toast._timer);
    $toast._timer = setTimeout(() => $toast.className = 'toast', 2000);
  }

  // --- 保存 ---
  $btnSave.addEventListener('click', async () => {
    try {
      const partial = collectForm();
      config = await BossStorage.updateConfig(partial);
      showToast('✅ 设置已保存');

      // 通知 content script 刷新
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab && tab.url && tab.url.includes('zhipin.com')) {
          const _p = chrome.tabs.sendMessage(tab.id, { action: 'refreshConfig', config });
        if (_p && typeof _p.catch === 'function') _p.catch(() => { });
        }
      } catch(e) { /* 页面未加载content script，忽略 */ }
    } catch(e) {
      showToast('保存失败: ' + e.message, true);
    }
  });

  // --- 清空投递记录 ---
  $btnClearApplied.addEventListener('click', async () => {
    if (!confirm('确定要清空所有投递 / 已沟通记录吗？\n\n清空后，已经聊过的岗位会重新出现在筛选结果里，今日投递计数也会归零。此操作不可撤销。')) return;
    // 历史存在 chrome.storage.local（数据层），配置里的只是个累计数字
    await BossStorage.clearAppliedJobs();
    config = await BossStorage.updateConfig({ stats: { totalApplied: 0 } });
    $statApplied.textContent = '0';
    renderDailyStat();
    showToast('已清空投递记录');
  });

  // 每日上限改了要立刻反映到右侧的「今日已投 x / y」
  if ($applyDailyLimit) $applyDailyLimit.addEventListener('input', renderDailyStat);

  // --- Tab 切换 ---
  $tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      $tabs.forEach(t => t.classList.remove('active'));
      $tabContents.forEach(c => c.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById('tab-' + tab.dataset.tab).classList.add('active');
    });
  });

  // --- 实时预览：开关切换时即时生效 ---
  $toggleEnabled.addEventListener('change', async () => {
    config.enabled = $toggleEnabled.checked;
    await BossStorage.updateConfig({ enabled: config.enabled });
    notifyContentScript();
  });

  async function notifyContentScript() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.url && tab.url.includes('zhipin.com')) {
        const _p = chrome.tabs.sendMessage(tab.id, { action: 'toggleEnabled', enabled: config.enabled });
        if (_p && typeof _p.catch === 'function') _p.catch(() => { });
      }
    } catch(e) { /* ignore */ }
  }

  // ==================== 页面注入状态 / 手动注入 ====================
  // 说明：正常情况下浏览器会自动注入内容脚本，用不到这里。
  //       但一旦因为任何原因没注入，这里可以一键补上，不用去猜、也不用重装插件。

  const $injectStatus = document.getElementById('injectStatus');
  const $btnInject = document.getElementById('btnInject');
  const $btnReload = document.getElementById('btnReload');
  const $injectHint = document.getElementById('injectHint');
  const $btnCopyDiag = document.getElementById('btnCopyDiag');

  let lastDiag = null;
  let activeTabCache = null;

  const ZHIPIN_ORIGINS = [
    'https://www.zhipin.com/*',
    'https://zhipin.com/*',
  ];

  function setInjectStatus(text, kind) {
    if (!$injectStatus) return;
    $injectStatus.textContent = text;
    $injectStatus.className = 'inject-status' + (kind ? ' inject-' + kind : '');
  }

  function showHint(show) {
    if ($injectHint) $injectHint.style.display = show ? 'block' : 'none';
  }

  async function getActiveTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      activeTabCache = tab || null;
      return activeTabCache;
    } catch (e) { return null; }
  }

  /**
   * 必须从按钮点击事件里直接调用，保留用户手势。
   * Edge 对已安装的解压扩展可能默认扣留 host_permissions，
   * 但可选权限由 chrome.permissions.request 授权后不会受该默认值影响。
   */
  async function requestHostAccess() {
    if (!chrome.permissions || !chrome.permissions.request) return false;
    try {
      const granted = await chrome.permissions.request({ origins: ZHIPIN_ORIGINS });
      if (granted) {
        await new Promise(resolve => chrome.storage.local.set(
          { _bossHostAccessGranted: true },
          resolve
        ));
      }
      return !!granted;
    } catch (e) {
      console.warn('[BossFilter popup] 授权失败:', e);
      return false;
    }
  }

  /** 收集尽可能多的现场信息，方便定位 */
  async function collectDiag(tab, err) {
    const diag = {
      at: new Date().toLocaleString(),
      extVersion: (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '?',
      tabId: tab ? tab.id : null,
      tabUrl: tab ? tab.url : null,
      tabStatus: tab ? tab.status : null,
      tabDiscarded: tab ? !!tab.discarded : null,
      hasScriptingApi: typeof chrome.scripting !== 'undefined' && !!chrome.scripting.executeScript,
      probeError: err ? (err.name + ': ' + err.message) : null,
      pingResult: null,
      selfProbe: null,
    };
    if (tab && tab.id !== undefined) {
      // 方式 A：给内容脚本发消息（不需要 scripting 权限，走的是消息通道）
      try {
        const pong = await chrome.tabs.sendMessage(tab.id, { action: 'ping' });
        diag.pingResult = pong || 'no-response';
      } catch (e) {
        diag.pingResult = 'ERR ' + e.message;
      }
      // 方式 B：不带 func，注入一段静态探针文件也做不到，只能记下 scripting 结果
    }
    lastDiag = diag;
    console.log('[BossFilter popup] 诊断:', diag);
    return diag;
  }

  async function checkInjection() {
    showHint(false);
    const tab = await getActiveTab();
    if (!tab || tab.id === undefined) { setInjectStatus('拿不到当前标签页'); return false; }

    // 非 BOSS 页面（没 host 权限时 tab.url 为空，也走这里）
    if (!/zhipin\.com/.test(tab.url || '')) {
      setInjectStatus('当前不是 BOSS 页面');
      if ($btnInject) $btnInject.style.display = 'none';
      if ($btnReload) $btnReload.style.display = 'none';
      return false;
    }
    if ($btnInject) $btnInject.style.display = '';
    if ($btnReload) $btnReload.style.display = '';

    let probeErr = null;
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => ({
          booted: !!window.__bossFilterBooted,
          version: document.documentElement.getAttribute('data-boss-ext') || null,
          panel: !!document.getElementById('boss-filter-panel'),
        }),
      });
      const r = (res && res.result) || {};
      if (r.booted || r.version) {
        setInjectStatus('✅ 已注入 v' + (r.version || '?') + (r.panel ? '' : '（面板未建）'), 'ok');
        if ($btnInject) $btnInject.textContent = '重新注入';
        await collectDiag(tab, null);
        return true;
      }
      setInjectStatus('页面里没有插件脚本', 'bad');
      if ($btnInject) $btnInject.textContent = '重新注入';
      await collectDiag(tab, null);
      return false;
    } catch (e) {
      probeErr = e;
    }

    // scripting 被拦住 → 用消息通道再确认一次，并给出可操作的指引
    const diag = await collectDiag(tab, probeErr);

    // 消息通道能通 → 其实脚本在，只是 scripting 被拦
    if (diag.pingResult && diag.pingResult !== 'no-response' &&
        String(diag.pingResult).indexOf('ERR') !== 0) {
      setInjectStatus('✅ 脚本其实在（scripting 被拦，不影响使用）', 'ok');
      return true;
    }

    setInjectStatus('❌ 被浏览器拦住：' + probeErr.message, 'bad');
    setInjectStatus('需要一次站点授权', 'bad');
    if ($btnInject) $btnInject.textContent = '授权并注入';
    showHint(true);
    return false;
  }

  async function injectNow() {
    // request() 必须保留点击手势，所以放在第一个 await。
    const granted = await requestHostAccess();
    const tab = activeTabCache || await getActiveTab();
    if (!tab || tab.id === undefined) return;

    setInjectStatus(granted ? '授权成功，注入中…' : '尝试用临时权限注入…');
    if ($btnInject) $btnInject.disabled = true;

    const files = (self.BossInjectFiles && self.BossInjectFiles.js) || [];
    const css = (self.BossInjectFiles && self.BossInjectFiles.css) || [];

    try {
      if (css.length) {
        try { await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: css }); } catch (e) {}
      }
      let ok = 0;
      const errs = [];
      for (const f of files) {
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [f] });
          ok++;
        } catch (e) {
          errs.push(f + ' → ' + e.message);
        }
      }
      if (errs.length) {
        console.warn('[BossFilter] 注入失败明细:', errs);
        if (!granted) {
          setInjectStatus('需要完成一次站点授权', 'bad');
          showHint(true);
          showToast('请完成浏览器弹出的授权确认；若未弹出，再点一次「授权并注入」', true);
        } else {
          showToast('注入 ' + ok + '/' + files.length + '，有失败项（见控制台）', true);
        }
      } else {
        showToast('✅ 已注入 ' + ok + ' 个脚本，回到页面看看');
      }
      await new Promise(r => setTimeout(r, 700));
      await checkInjection();
    } catch (e) {
      setInjectStatus('❌ 注入失败：' + e.message, 'bad');
      showHint(true);
    } finally {
      if ($btnInject) $btnInject.disabled = false;
    }
  }

  /** 兜底手段：重载页面，让浏览器重新走一遍自动注入 */
  async function reloadTab() {
    const tab = await getActiveTab();
    if (!tab || tab.id === undefined) return;
    try {
      await chrome.tabs.reload(tab.id, { bypassCache: true });
      showToast('已重新加载，等 2-3 秒再打开弹窗看状态');
      window.close();
    } catch (e) {
      showToast('重载失败：' + e.message, true);
    }
  }

  async function copyDiag() {
    const text = JSON.stringify(lastDiag || await collectDiag(await getActiveTab(), null), null, 2);
    try {
      await navigator.clipboard.writeText(text);
      showToast('诊断信息已复制，粘贴发给开发者');
    } catch (e) {
      console.log(text);
      showToast('复制失败，已打印到控制台', true);
    }
  }

  if ($btnInject) $btnInject.addEventListener('click', injectNow);
  if ($btnReload) $btnReload.addEventListener('click', reloadTab);
  if ($btnCopyDiag) $btnCopyDiag.addEventListener('click', copyDiag);
  checkInjection();

  // ==================== 薪资单位联动 / 已沟通过滤 ====================

  function syncContactedUI() {
    const on = $toggleSkipContacted.checked;
    $checkDetailApplied.disabled = !on;
    $contactedHint.style.display = on ? 'block' : 'none';
  }

  // --- 工作经验：三个快捷按钮 + 开关 ---
  if ($expDefault) $expDefault.addEventListener('click', () => setExperienceSelection(defaultExperienceCodes()));
  if ($expAll) $expAll.addEventListener('click', () => {
    setExperienceSelection(((typeof EXPERIENCE_LEVELS !== 'undefined') ? EXPERIENCE_LEVELS : []).map(l => l.code));
  });
  if ($expNone) $expNone.addEventListener('click', () => setExperienceSelection([]));
  if ($toggleExperience) $toggleExperience.addEventListener('change', syncExperienceHint);

  // 这两个开关影响「结果里会不会冒出聊过的岗位」，改完立即生效，不用记得点保存
  async function saveContactedNow() {
    config = await BossStorage.updateConfig({
      skipContacted: $toggleSkipContacted.checked,
      checkDetailApplied: $checkDetailApplied.checked,
    });
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.url && tab.url.includes('zhipin.com')) {
        const _p = chrome.tabs.sendMessage(tab.id, { action: 'refreshConfig', config });
        if (_p && typeof _p.catch === 'function') _p.catch(() => { });
      }
    } catch (e) { /* ignore */ }
  }
  $toggleSkipContacted.addEventListener('change', async () => {
    syncContactedUI();
    await saveContactedNow();
    showToast($toggleSkipContacted.checked ? '已开启已沟通过滤' : '已关闭已沟通过滤');
  });
  $checkDetailApplied.addEventListener('change', async () => {
    await saveContactedNow();
    showToast($checkDetailApplied.checked ? '已开启详情页复核（会慢一些）' : '已关闭详情页复核');
  });

  // 初始渲染
  renderForm();
});
