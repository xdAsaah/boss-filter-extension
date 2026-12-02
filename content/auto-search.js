/**
 * 自动搜索编排器 — 自动完成搜索 → 筛选 → 汇总结果
 *
 * 用户视角：
 *   点面板上的「自动搜索并筛选」→ 插件自己把该搜的关键词/城市全搜一遍、
 *   逐个筛选（含读完整 JD 复核关键词）、自动翻页 → 最后列出所有筛出来的岗位，
 *   用户看一眼，点「一键投递」。
 *
 * 实现方式：
 *   1. 把「关键词 × 城市」展开成搜索任务队列，存进 chrome.storage.local
 *   2. 直接改 location.href 跳到 BOSS 搜索页（整页加载最稳，SPA 内部路由不可靠）
 *   3. 页面加载后 content script 检测到有进行中的任务 → 继续跑当前这一组
 *   4. 单组内：筛选 → 读 JD 复核 → 自动翻页收集（复用 BossAutoPilot 的 collect 模式）
 *   5. 一组跑完 → 汇总去重存 storage → 跳到下一组
 *   6. 全部跑完 → 标记完成，页面弹出「筛选结果」面板
 *
 * 结果对象是纯数据（可序列化），投递时不需要原始 DOM，
 * 直接用 jobDetailUrl 开详情页投递即可。
 */
const BossAutoSearch = {
  TASK_KEY: '_bossSearchTask',
  RESULT_KEY: '_bossSearchResults',

  TASK_TTL: 60 * 60 * 1000,      // 任务超过 1 小时视为失效
  MAX_RESULTS: 300,              // 汇总结果上限
  // 单个搜索组最多翻多少页（默认值；实际以 config.collect.maxPagesPerTask 为准）
  // ★ 0 = 不限：一直翻到「卡片数不再增长」或「达到目标数量」为止
  MAX_PAGE_PER_TASK: 50,

  isRunning: false,
  stopRequested: false,   // 用户点了「停止自动搜索」

  /**
   * 是否已被要求停止
   *
   * ★ 光靠 storage 里的 task.active 是不够的：
   *   collectAllPages 是个长循环（逐页收集、每页还可能读 JD），
   *   它只在**开始前**读一次 task.active，跑到一半再改 storage 根本打断不了它。
   *   所以这里用一个内存标志，让循环每一轮都能立刻看到。
   */
  shouldStop() {
    return this.stopRequested === true;
  },

  /** 供 UI 轮询：自动搜索是否正在跑 */
  isActive() {
    return this.isRunning;
  },

  /** 用户点「停止自动搜索」 */
  async requestStop() {
    this.stopRequested = true;
    await this.abort('用户手动停止');
  },
  hooks: {
    getCards: async () => [],
    rescan: async () => {},
    deepScan: async () => {},
    verifyContacted: async () => [],   // 详情页复核「是否已沟通」→ 返回已沟通卡片
    log: (m, t) => {},
    progress: (text) => {},
    onFinished: (results) => {},
  },

  /**
   * 城市名 → BOSS 城市编码
   * 表里没有的城市会退化成「不加 city 参数」（用 BOSS 默认城市），不会报错
   */
  CITY_CODES: {
    '全国': '100010000',
    '北京': '101010100', '上海': '101020100', '天津': '101030100', '重庆': '101040100',
    '哈尔滨': '101050100', '长春': '101060100', '沈阳': '101070100', '大连': '101070200',
    '呼和浩特': '101080100', '石家庄': '101090100', '太原': '101100100', '西安': '101110100',
    '济南': '101120100', '青岛': '101120200', '郑州': '101180100', '南京': '101190100',
    '无锡': '101190200', '苏州': '101190400', '合肥': '101220100', '武汉': '101200100',
    '杭州': '101210100', '宁波': '101210400', '长沙': '101250100', '南昌': '101240100',
    '福州': '101230100', '厦门': '101230200', '广州': '101280100', '深圳': '101280600',
    '东莞': '101281600', '佛山': '101280800', '南宁': '101300100', '海口': '101310100',
    '成都': '101270100', '贵阳': '101260100', '昆明': '101290100', '兰州': '101160100',
    '银川': '101170100', '西宁': '101150100', '乌鲁木齐': '101130100', '拉萨': '101140100',
  },

  /**
   * 求职类型 → BOSS 搜索 URL 的 jobType 参数
   * 取自 BOSS 前端筛选器：1901=全职 1902=实习 1903=兼职
   *
   * ★ 这是「服务端筛选」：把参数拼进 URL 后，BOSS 只返回该类型的岗位，
   *   不再需要靠本地解析薪资单位去猜（猜错就是整页误杀）。
   */
  JOB_TYPE_CODES: { intern: '1902', fulltime: '1901' },

  /** 从配置里取 jobType 参数；未启用 / 未知类型返回 ''（不拼该参数） */
  jobTypeCode(config) {
    const jt = config && config.jobType;
    if (!jt || !jt.enabled) return '';
    return this.JOB_TYPE_CODES[jt.value] || '';
  },

  /**
   * 工作经验 → BOSS 搜索 URL 的 experience 参数
   *
   * ★ BOSS 的 experience 是**单值**参数（不是逗号分隔的多选）。
   *   所以多选时不能拼成一个参数，而是「一个档位搜一轮」，结果合并去重。
   *   这与 jobType 多选的处理方式一致（见 buildTasks）。
   *
   * 档位编码表见 utils/storage.js 的 EXPERIENCE_LEVELS（实测得出）。
   */
  experienceCodes(config) {
    const e = config && config.experience;
    if (!e || !e.enabled) return [];
    const vals = Array.isArray(e.values) ? e.values : [];
    const order = (typeof EXPERIENCE_ORDER !== 'undefined') ? EXPERIENCE_ORDER : null;
    const cleaned = order ? vals.filter(v => order.includes(v)) : vals.slice();
    // 按 BOSS 筛选栏顺序排列，保证任务队列顺序稳定、可断点续跑
    if (order) cleaned.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return cleaned;
  },

  // ==================== storage ====================
  _get(keys) {
    return new Promise(r => { try { chrome.storage.local.get(keys, r); } catch (e) { r({}); } });
  },
  _set(obj) {
    return new Promise(r => { try { chrome.storage.local.set(obj, r); } catch (e) { r(); } });
  },

  // ==================== 任务构造 ====================

  /**
   * 把「关键词 × 城市 × 求职类型 × 工作经验」展开成搜索任务队列
   *
   * ★ BOSS 的 jobType / experience 都是**单值**参数，不支持逗号多选。
   *   所以多选时展开成多轮搜索，结果在 advance() 里按 jobId 合并去重。
   *   单值时退化成 1 轮，与旧行为完全一致（向后兼容）。
   */
  buildTasks(config) {
    const search = (config.searchKeywords || []).filter(Boolean);
    const filterKw = ((config.keywords && config.keywords.include) || []).filter(Boolean);
    const useKw = search.length ? search : (filterKw.length ? filterKw : ['']);

    const cities = (config.location.enabled && (config.location.cities || []).length)
      ? config.location.cities.filter(Boolean)
      : [''];

    // ★ 求职类型 / 工作经验 都交给 BOSS 服务端筛，各自展开成多轮
    const jtCode = this.jobTypeCode(config);
    const jobTypes = jtCode ? [jtCode] : [''];
    const exps = this.experienceCodes(config);
    const experiences = exps.length ? exps : [''];

    const tasks = [];
    for (const kw of useKw) {
      for (const city of cities) {
        for (const jobType of jobTypes) {
          for (const experience of experiences) {
            tasks.push({ keyword: kw, city, jobType, experience, done: false });
          }
        }
      }
    }
    return tasks;
  },

  /** 单个任务对应的搜索 URL */
  urlFor(task) {
    const parts = [];
    if (task.keyword) parts.push('query=' + encodeURIComponent(task.keyword));
    const code = this.CITY_CODES[task.city];
    if (code) parts.push('city=' + code);
    // ★ 求职类型：拼上后 BOSS 只返回该类型岗位（如 jobType=1902 只返回实习）
    if (task.jobType) parts.push('jobType=' + task.jobType);
    // ★ 工作经验：单值参数，如 experience=103（1年以内）
    if (task.experience) parts.push('experience=' + task.experience);
    return 'https://www.zhipin.com/web/geek/jobs' + (parts.length ? '?' + parts.join('&') : '');
  },

  /** 当前页面是否就是某个任务的搜索页 */
  currentKeyword() {
    try {
      const u = new URL(location.href);
      return u.searchParams.get('query') || '';
    } catch (e) { return ''; }
  },

  // ==================== 状态 ====================

  /** 跳转到某个 URL（单独抽出来，方便测试时替换） */
  _navigate(url) {
    try { location.href = url; } catch (e) { /* 某些环境不允许，忽略 */ }
  },

  async loadTask() { return (await this._get([this.TASK_KEY]))[this.TASK_KEY] || null; },
  async loadResults() { return (await this._get([this.RESULT_KEY]))[this.RESULT_KEY] || []; },
  async saveTask(t) { await this._set({ [this.TASK_KEY]: t }); },

  async clearResults() { await this._set({ [this.RESULT_KEY]: [] }); },

  /** 是否有进行中的自动搜索（页面加载后需要续跑） */
  async hasActiveTask() {
    const t = await this.loadTask();
    return !!(t && t.active && (Date.now() - t.startedAt) < this.TASK_TTL);
  },

  // ==================== 结果收集 ====================

  /** 把一张卡片转成可序列化的结果对象 */
  toResult(card, task) {
    return {
      jobId: card.jobId,
      title: card.title || '',
      company: card.company || '',
      location: (card.location || '').trim(),
      salaryText: card.salaryText || '',
      jobDetailUrl: card.jobDetailUrl || '',
      jdText: (card.jdText || '').slice(0, 2000),
      keyword: task.keyword || '',
      city: task.city || '',
      addedAt: Date.now(),
    };
  },

  /**
   * 当前是不是「岗位搜索/列表页」
   * 被 BOSS 踢到登录页（/web/user/）或用户跳到别处时，必须停止续跑，
   * 否则会变成「页面跳走 → 新页面又续跑 → 又跳走」的无限刷新。
   */
  isJobListPage() {
    try {
      const p = location.pathname;
      if (p.includes('/job_detail/')) return false;
      return /^\/web\/geek\/job/.test(p);
    } catch (e) { return false; }
  },

  /** 合并新结果（按 jobId 去重），返回 [合并后的数组, 新增条数] */
  mergeResults(oldList, newList) {
    const seen = new Set(oldList.map(r => r.jobId));
    const added = [];
    for (const r of newList) {
      if (!r.jobId || seen.has(r.jobId)) continue;
      seen.add(r.jobId);
      oldList.push(r);
      added.push(r);
    }
    return [oldList.slice(0, this.MAX_RESULTS), added];
  },

  // ==================== 主流程 ====================

  /**
   * 开始一轮自动搜索（在列表页调用）
   * @param {object} config
   */
  async start(config) {
    const tasks = this.buildTasks(config);
    if (tasks.length === 0) return { ok: false, reason: '没有可用的搜索条件' };

    // ★ 新一轮开始，清掉上一轮可能残留的停止标志
    this.stopRequested = false;

    // ★ 本轮目标数量：够了就停，不用把所有关键词都搜一遍
    //   由调用方（content.js）按「今日剩余额度」算好传进来；
    //   没传就退化成 MAX_RESULTS（保持旧行为）。
    const want = Number(config && config._targetCount) || 0;
    const targetCount = want > 0 ? Math.min(want, this.MAX_RESULTS) : this.MAX_RESULTS;

    const task = {
      active: true,
      startedAt: Date.now(),
      tasks,
      taskIndex: 0,
      totalCollected: 0,
      targetCount,
    };

    await this.saveTask(task);
    await this.clearResults();

    this.log(
      `自动搜索开始：${tasks.length} 组条件（${tasks.map(t => (t.city ? t.city + '·' : '') + (t.keyword || '不限')).join(' / ')}）` +
      `，目标 ${targetCount} 个`,
      'success'
    );

    // 跳到第一组
    this._navigate(this.urlFor(tasks[0]));
    return { ok: true, total: tasks.length };
  },

  /**
   * 页面加载后调用：如果有进行中的任务，就跑当前这一组
   * @returns {boolean} 是否接管了本页
   */
  async runOnPage(config) {
    const task = await this.loadTask();
    if (!task || !task.active) return false;
    if (Date.now() - task.startedAt > this.TASK_TTL) {
      task.active = false;
      await this.saveTask(task);
      this.log('自动搜索任务已超时，跳过', 'warn');
      return false;
    }

    // ★ 只在自己该待的页面续跑。
    //   如果被 BOSS 踢到登录页 / 用户跳到别处，立刻中止任务。
    //   否则会变成「页面跳走 → 新页面又续跑 → 又跳走」的无限刷新。
    if (!this.isJobListPage()) {
      this.log(`当前页面不是岗位列表页（${location.pathname}），自动搜索已中止`, 'warn');
      await this.abort('离开了岗位列表页');
      this.hooks.progress('');
      return true;
    }

    // 定位当前页对应哪一组
    let idx = task.taskIndex;
    const curKw = this.currentKeyword();
    if (task.tasks[idx] && task.tasks[idx].keyword && curKw && task.tasks[idx].keyword !== curKw) {
      // URL 对不上（用户手动跳走了），按 URL 重新定位到「还没做过」的那一组
      const found = task.tasks.findIndex(t => t.keyword === curKw && !t.done);
      if (found >= 0) idx = found;
    }
    const cur = task.tasks[idx] || task.tasks[0];
    task.taskIndex = idx;

    // ★ 防死循环：同一组反复重启超过 3 次 → **跳过这一组**，继续后面的组
    //
    //   旧逻辑是直接 abort 整轮，后果很严重：某组卡住会导致后面所有组都不跑了。
    //   实测事故：4 组任务只跑完第 1 组（19 个），第 2 组反复重启 4 次后整轮中止，
    //   剩下 2 组（ai应用）根本没搜 —— 用户看到「搜了一轮才 19 个」。
    //
    //   现在改成：跳过出问题的那一组，把剩下的组跑完。
    task.attempts = task.attempts || {};
    const akey = String(idx);
    task.attempts[akey] = (task.attempts[akey] || 0) + 1;

    // ★ 无进展检测：**只在真的反复重来时**才判定卡住
    //
    //   踩过的坑：上一版用 attempts >= 2 判定，结果 6 个组全被跳过、筛出 0 个。
    //   原因：「这组没筛到东西」和「这组卡住了」是两回事 —— 筛选条件严的时候
    //   某组收集 0 个是正常的，不该被当成故障。
    //
    //   现在：同一组被重新进入 ≥4 次、且累计结果一直没涨，才判定卡住。
    //   正常切组时每组只进入 1 次，不会误伤。
    task.progressMarks = task.progressMarks || {};
    const lastMark = Number(task.progressMarks[akey]) || 0;
    const nowTotal = Number(task.totalCollected) || 0;
    const noProgress = task.attempts[akey] >= 6 && nowTotal <= lastMark;
    await this.saveTask(task);

    if (noProgress || task.attempts[akey] > 7) {
      const why = noProgress
        ? `第 ${idx + 1} 组重新进入 ${task.attempts[akey]} 次且结果没有增加`
        : `第 ${idx + 1} 组反复重启 ${task.attempts[akey]} 次`;
      this.log(`${why}，跳过该组继续后面的搜索`, 'warn');
      task.tasks[idx].done = true;
      task.tasks[idx].skipped = true;

      const nextIdx = task.tasks.findIndex(t => !t.done);
      if (nextIdx >= 0) {
        task.taskIndex = nextIdx;
        await this.saveTask(task);
        const next = task.tasks[nextIdx];
        this.log(`前往下一组：${next.city || '不限'} · ${next.keyword || '不限'}`, 'info');
        await BossAutoPilot.sleep(this._pace('page', 1200));
        this._navigate(this.urlFor(next));
        return true;
      }

      // 所有组都处理完了（有些是跳过的）→ 正常收尾
      task.active = false;
      task.finishedAt = Date.now();
      await this.saveTask(task);
      this.isRunning = false;
      const merged = await this.loadResults();
      this.log(`全部任务已处理（部分分组被跳过），共筛出 ${merged.length} 个岗位`, 'warn');
      this.hooks.progress('');
      this.hooks.onFinished(merged);
      return true;
    }

    // 记录本次开始时的累计值，下次重启时用来判断「有没有进展」
    task.progressMarks[akey] = nowTotal;
    await this.saveTask(task);

    this.isRunning = true;
    this.log(
      `[${idx + 1}/${task.tasks.length}] 正在筛选：${cur.city || '不限城市'} · ${cur.keyword || '不限关键词'}` +
      `（第 ${task.attempts[akey]} 次进入本组，taskIndex=${idx}，exp=${cur.experience || '-'}）`,
      'info'
    );
    // 记录当前 URL，便于判断是不是被重定向到了别的搜索词
    this.log(`  当前 URL: ${String(location.href).slice(0, 140)}`, 'info');
    this.log(`  期望 URL: ${String(this.urlFor(cur)).slice(0, 140)}`, 'info');
    this.hooks.progress(`第 ${idx + 1}/${task.tasks.length} 组：${cur.city || '不限'} · ${cur.keyword || '不限'} — 筛选并翻页收集中…`);

    // 等页面渲染出岗位
    const ok = await this.waitForCards(15000);
    if (!ok) {
      this.log('这一组没有加载出岗位，跳过', 'warn');
      return await this.advance(task, config, []);
    }

    // 复用 auto-pilot 的 collect 模式：筛选 → 深扫 → 翻页收集
    const collected = await this.collectAllPages(
      config, cur,
      Number(task.totalCollected) || 0,
      Number(task.targetCount) || this.MAX_RESULTS
    );

    return await this.advance(task, config, collected);
  },

  /**
   * 在当前搜索页收集所有页的匹配岗位
   *
   * @param {object} config
   * @param {object} taskItem 当前这组搜索条件
   * @param {number} already 之前几组已经收集到的总数
   * @param {number} target  本轮目标数量（够了就提前收工）
   */
  async collectAllPages(config, taskItem, already = 0, target = 0) {
    const collected = [];
    // 本组已收集的 jobId（去重用）—— 无限滚动会把老卡片重复返回
    const seenIds = new Set();

    // ★ 把「本页 URL 已按该求职类型服务端筛选过」告诉筛选器：
    //   此时本地 jobType 判定降级为只记录不淘汰，避免把 BOSS 已筛出的实习岗又杀一遍。
    if (config) config._serverJobType = (taskItem && taskItem.jobType) || '';
    //   工作经验同理：URL 带 experience 时服务端已筛过，本地不再二次淘汰
    if (config) config._serverExperience = (taskItem && taskItem.experience) || '';

    // 单页收集
    const collectOnce = async () => {
      await this.hooks.rescan();
      let cards = await this.hooks.getCards();

      if (cards.some(c => c.needsDeepScan)) {
        this.log(`读 JD 复核 ${cards.filter(c => c.needsDeepScan).length} 个岗位…`, 'info');
        await this.hooks.deepScan();
        cards = await this.hooks.getCards();
      }

      let hit = cards.filter(c => c.matched && !c.needsDeepScan);

      // ★ 已沟通复核（可选，默认关）：BOSS 列表卡片上没有任何已沟通标记，
      //   只有详情页才有。开了这个才会发现「用户手动聊过」的岗位。
      if (config && config.checkDetailApplied && hit.length > 0) {
        this.hooks.progress(`${taskItem.city || '不限'} · ${taskItem.keyword || '不限'} — 复核 ${hit.length} 个岗位是否已沟通…`);
        const contacted = await this.hooks.verifyContacted(hit);
        if (contacted && contacted.length) {
          this.log(`已沟通复核：剔除 ${contacted.length} 个聊过的岗位`, 'warn');
          hit = hit.filter(c => !contacted.some(x => x === c));
        }
      }

      // ★ 按 jobId 去重后再累加。
      //   BOSS 是无限滚动，getCards() 返回的是**累积的**卡片列表，
      //   每翻一页都会把之前所有命中重新返回一遍。
      //   旧代码无条件 push，导致 collected 被灌水（真实 11 个却记成 160），
      //   还会让 MAX_RESULTS(300) 提前触发，把页数上限顶掉。
      let added = 0;
      for (const c of hit) {
        const r = this.toResult(c, taskItem);
        if (seenIds.has(r.jobId)) continue;
        seenIds.add(r.jobId);
        collected.push(r);
        added++;
      }
      return added;
    };

    let page = 0;
    let lastCount = 0;
    // ★ 枯竭检测：连续多少页一个新岗位都没收到。
    //   已投 400+ 之后，同一个搜索词很快就只剩重复岗位，
    //   与其把 25 页滚完，不如早点换下一个搜索词，覆盖面更广。
    let zeroStreak = 0;
    const ZERO_STREAK_LIMIT = 6;
    // 目标：本组收集 + 之前已收集 达到 target 就收工
    const goal = target > 0 ? target : this.MAX_RESULTS;
    const reached = () => (already + collected.length) >= goal;

    // ★ 单组最多翻多少页：由配置决定，0 = 不限
    //   设为 0 时只能靠「卡片数不再增长」「达到目标」「用户停止」来结束。
    //   注意：BOSS 列表是无限滚动，翻到底后卡片数会稳定不变 → 会自然停下。
    const cfgCollect = (config && config.collect) || {};
    const rawMax = Number(cfgCollect.maxPagesPerTask);
    const maxPages = Number.isFinite(rawMax) && rawMax >= 0
      ? rawMax
      : this.MAX_PAGE_PER_TASK;
    const unlimitedPages = maxPages === 0;
    if (page === 0) {
      this.log(
        unlimitedPages
          ? `本组翻页不限页数（翻到没有新卡片为止）`
          : `本组最多翻 ${maxPages} 页`,
        'info'
      );
    }

    while ((unlimitedPages || page < maxPages) && collected.length < this.MAX_RESULTS && !reached()) {
      // ★ 停止检查点：用户点「停止」后立刻跳出，不再翻页
      if (this.shouldStop()) {
        this.log('已停止自动搜索，结束本组收集', 'warn');
        break;
      }

      const n = await collectOnce();
      page++;

      if (n === 0) zeroStreak++; else zeroStreak = 0;
      this.hooks.progress(`${taskItem.city || '不限'} · ${taskItem.keyword || '不限'} — 已收集 ${already + collected.length}/${goal}（第 ${page} 页）`);
      this.log(`第 ${page} 页：本页命中 ${n} 个，累计 ${already + collected.length}/${goal} 个`, 'info');

      // ★ 达到目标 → 立刻收工，不再翻页
      if (reached()) {
        this.log(`已收集 ${already + collected.length} 个，达到目标 ${goal} 个，停止搜索`, 'success');
        break;
      }

      // ★ 连续多页没有新岗位 → 这个词基本枯竭了，换下一个搜索词
      if (zeroStreak >= ZERO_STREAK_LIMIT) {
        this.log(
          `连续 ${zeroStreak} 页没有新岗位，「${taskItem.keyword || '不限'}」这个词基本搜完了，换下一个`,
          'info'
        );
        break;
      }

      // 停止检查点：翻页前
      if (this.shouldStop()) break;

      // 翻页（复用 auto-pilot 的翻页能力）
      // ★ nextPage 现在会等「卡片数稳定」再返回，这里不再额外固定 sleep(1500)。
      const more = await BossAutoPilot.nextPage();
      if (!more) break;

      // 停止检查点：翻页等待后
      if (this.shouldStop()) break;

      const total = (await this.hooks.getCards()).length;
      if (total === lastCount) break;
      lastCount = total;

      // ★ 页面保护：BOSS 是无限滚动，翻页会把所有卡片都堆在 DOM 里。
      //   翻到上千张时页面极可能 OOM 崩溃，表现是「content script 突然消失」，
      //   收集结果全丢、任务状态卡住。到阈值就主动收手。
      const MAX_DOM_CARDS = 2000;
      if (total > MAX_DOM_CARDS) {
        this.log(
          `页面已累积 ${total} 张卡片，继续翻页可能让浏览器卡死，本组提前结束` +
          `（可把「单组最多翻页数」调小到 20~30 避免这种情况）`,
          'warn'
        );
        break;
      }
    }

    // 终止原因说明（帮用户判断是"真到底了"还是"被页数上限截断"）
    if (!unlimitedPages && page >= maxPages && collected.length < this.MAX_RESULTS && !reached()) {
      this.log(
        `本组已到页数上限（${maxPages} 页），停止翻页 —— 想继续扫可在设置里调大「单组最多翻页数」或设为 0（不限）`,
        'warn'
      );
    }

    return collected;
  },

  /** 取一次操作间隔（毫秒）：走全局节奏，custom 模式回落到默认值 */
  _pace(kind, fallback) {
    try {
      if (typeof BossPacer !== 'undefined' && BossPacer) {
        const v = BossPacer.ms(kind, null);
        if (v !== null) return v;
      }
    } catch (e) { }
    return fallback;
  },

  /** 一组跑完 → 存结果 → 进入下一组 或 收尾 */
  async advance(task, config, collected) {
    const old = await this.loadResults();
    const [merged, added] = this.mergeResults(old, collected);
    task.totalCollected = merged.length;

    // ★ 标记「当前这组」完成时不要盲信 task.taskIndex。
    //   taskIndex 可能因为 URL 重新定位 / 页面重载而错乱，一旦指到已完成的组，
    //   tasks[taskIndex].done 就永远停在旧值，findIndex(!done) 会一直返回同一组
    //   → 反复跳同一个 URL → 无限重启循环（实测事故就是这么来的）。
    //   这里用「taskIndex 指向的组还没完成就用它，否则退回第一个未完成的组」。
    let curIdx = task.taskIndex;
    if (!task.tasks[curIdx] || task.tasks[curIdx].done) {
      const fallback = task.tasks.findIndex(t => !t.done);
      if (fallback >= 0) curIdx = fallback;
    }
    if (task.tasks[curIdx]) task.tasks[curIdx].done = true;
    task.taskIndex = curIdx;

    await this._set({ [this.RESULT_KEY]: merged });
    this.log(`本组新增 ${added.length} 个（去重后累计 ${merged.length} 个）`, 'success');

    // ★ 已经够数了 → 不再搜剩下的关键词组，直接收尾（调用方会接着自动投递）
    const goal = Number(task.targetCount) || 0;
    if (goal > 0 && merged.length >= goal) {
      task.active = false;
      task.finishedAt = Date.now();
      await this.saveTask(task);
      this.isRunning = false;
      if (config) config._serverJobType = '';
      if (config) config._serverExperience = '';
      this.log(`🎯 已筛够 ${merged.length} 个（目标 ${goal}），停止搜索`, 'success');
      this.hooks.progress('');
      this.hooks.onFinished(merged);
      return true;
    }

    // ★ 用户已点停止 → 收尾，但**不再跳下一组**（否则页面会继续被带着跑）
    if (this.shouldStop()) {
      task.active = false;
      task.aborted = true;
      task.finishedAt = Date.now();
      await this.saveTask(task);
      this.isRunning = false;
      if (config) config._serverJobType = '';
      if (config) config._serverExperience = '';
      this.log(`⏹ 已停止自动搜索。本次已筛出 ${merged.length} 个岗位`, 'warn');
      this.hooks.progress('');
      this.hooks.onFinished(merged);
      return true;
    }

    // 还有下一组 → 跳过去
    const nextIdx = task.tasks.findIndex(t => !t.done);
    if (nextIdx >= 0) {
      task.taskIndex = nextIdx;
      await this.saveTask(task);
      const next = task.tasks[nextIdx];
      this.log(`前往下一组：${next.city || '不限'} · ${next.keyword || '不限'}`, 'info');
      await BossAutoPilot.sleep(this._pace('page', 1500));
      this._navigate(this.urlFor(next));
      return true;   // 接管了页面（即将跳走）
    }

    // 全部跑完
    task.active = false;
    task.finishedAt = Date.now();
    await this.saveTask(task);
    this.isRunning = false;
    if (config) config._serverJobType = '';   // ★ 清掉临时标记，避免影响后续手动筛选
    if (config) config._serverExperience = '';
    this.log(`🎉 自动搜索完成！共筛出 ${merged.length} 个岗位`, 'success');
    this.hooks.progress('');
    this.hooks.onFinished(merged);
    return true;
  },

  /** 等岗位上架 */
  async waitForCards(timeout = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const cards = await this.hooks.getCards();
      if (cards && cards.length > 0) return true;
      await this.hooks.rescan();
      await BossAutoPilot.sleep(1000);
    }
    return false;
  },

  /** 中止当前任务 */
  async abort(reason) {
    const task = await this.loadTask();
    if (task) {
      task.active = false;
      task.aborted = true;
      await this.saveTask(task);
    }
    this.isRunning = false;
    this.log('自动搜索已中止' + (reason ? '：' + reason : ''), 'warn');
  },

  log(msg, type) { this.hooks.log(msg, type || 'info'); }
};

if (typeof window !== 'undefined') window.BossAutoSearch = BossAutoSearch;
