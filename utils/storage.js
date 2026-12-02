/**
 * BOSS直聘插件 — 配置持久化模块
 *
 * 存储分工（重要，别搞混）：
 *   · chrome.storage.sync  —— **只存配置**（设置面板里那些开关和数值）
 *     sync 的配额很紧：单 item 8KB、总量 100KB、还有写频率限制，
 *     所以「已投递历史」这类会无限增长的数据绝不能放这儿（见下）。
 *   · chrome.storage.local —— **存数据**：已投递/已沟通历史、每日计数
 *     local 配额大得多（默认 10MB，unlimitedStorage 后不限），
 *     且写失败不占 sync 配额，不会因为历史涨大而把配置一起写坏。
 *
 * 为什么要把 appliedJobs 从 sync 挪到 local：
 *   旧实现在 sync 里存 appliedJobs，并且只保留最近 1000 条。
 *   两个后果：
 *     1. 聊过 1000+ 之后，最早的记录被 splice 丢掉 → 那些岗位会被**重复投递**
 *     2. 1000 条 jobId 逼近 sync 单 item 8KB 上限，超了会**静默写失败** → 去重记录丢失
 *   现在历史放 local 且不再截断，上面两个洞一起堵上。
 */
const Storage = {
  /** local 里存「数据」的 key */
  DATA_KEY: 'bossData',

  // 默认配置
  DEFAULTS: {
    enabled: true,
    // 用于在 BOSS 上「搜索」的关键词（插件会真的拿这些词去搜）
    // 留空时退化为用 keywords.include 当搜索词
    searchKeywords: [],
    // 关键词筛选（用于过滤岗位：卡片文本 + 完整 JD）
    keywords: {
      mode: 'or',        // 'and' | 'or'
      include: [],       // 必须包含的关键词
      exclude: [],       // 排除的关键词
      // 只匹配**岗位标题**，不看整卡和 JD。
      // 开启后「AI 运营」「AI 产品」这类标题不含关键词的岗会被直接筛掉。
      titleOnly: false,
      // ★ 用「搜索关键词」匹配岗位名称（默认开）
      //   目的：不用再单独维护一份岗位关键词。
      //   搜索词会先去掉「开发 / 工程师 / 实习生」等岗位后缀，
      //   例如搜「agent开发」→ 用「agent」去匹配标题，能命中「Agent Harness（实习生）」。
      //   keywords.include 仍然作为**补充词**一起参与匹配（不想填可以留空）。
      fromSearch: true
    },
    // 非技术职能黑名单（默认开）：标题命中「产品经理/运营/销售…」即淘汰
    titleBlocklist: {
      enabled: true,
      extra: []          // 用户追加的自定义词
    },
    // 技术栈排除（默认关）：标题命中用户勾选的技术栈即淘汰
    techStackExclude: {
      enabled: false,
      stacks: []         // ['golang','java','cpp','dotnet','php','frontend','ops']
    },
    // 求职类型（岗位本身的性质，不该混进关键词里）
    jobType: {
      enabled: false,
      value: 'intern'    // 'intern' 实习 | 'fulltime' 全职
    },
    // 学历筛选：填自己的学历，过滤「要求比这更高」的岗位
    //   例：我本科 → 要求「硕士/博士」的岗位被淘汰；「本科及以下 / 不限」保留
    //   档位表见下方 EDUCATION_LEVELS
    education: {
      enabled: false,        // 默认关了才安全：没填学历时不该乱杀
      level: 'bachelor'      // 我的学历：'none'|'junior'|'secondary'|'high'|'college'|'bachelor'|'master'|'phd'
    },
    // 工作经验（BOSS 真实档位，可多选）
    //   默认只保留「无经验要求或 1 年以内」→ 排除 1-3年 及以上
    experience: {
      enabled: true,
      values: ['101', '108', '102', '103']   // 经验不限 / 在校生 / 应届生 / 1年以内
    },
    // 排除公司（匹配公司名，模糊包含）
    companyBlacklist: [],
    // 排除外包 / 人力中介公司（默认开）
    //   命中规则见下方 OUTSOURCING_* 两张表：特征词 + 知名外包公司名单
    excludeOutsourcing: true,
    // 过滤猎头 / 招聘中介（默认开）—— 与「排除外包」是**两个独立开关**
    //   外包 = 你去甲方驻场、合同签在外包公司；猎头 = 中介替甲方招人。
    //   有人接受外包但不接受猎头，所以拆开控制。
    excludeHeadhunter: true,
    // 已沟通过滤：搜索推荐很容易反复推同一批岗位，默认剔掉聊过的
    skipContacted: true,        // 用本地投递记录排除已沟通岗位（零成本，默认开）
    checkDetailApplied: false,  // 额外逐条拉详情页确认「已沟通」（能覆盖手动聊过的，但慢）
    // HR活跃度（默认关闭：列表页拿不到活跃度文字时容易误杀整页岗位）
    hrActivity: {
      enabled: false,
      minLevel: 'today'  // 'today' | 'three_days' | 'week' | 'any'
    },
    // 工作地点
    location: {
      enabled: false,
      cities: [],        // ['北京', '上海', ...]
      districts: [],     // ['朝阳区', '浦东新区', ...]
      // 地点限制只对**实习岗**生效（全职岗不限地点）
      //   场景：实习要通勤、必须本地；全职可以投外地/远程。
      //   判定不出岗位类型的，一律不限（失败放行）。
      internOnly: false
    },
    // 薪资：日薪 / 月薪两套阈值**同时生效**
    //   日薪岗（实习）按 day 阈值判，月薪岗（全职）按 month 阈值判，互不干扰。
    //   unit = 'both' 时两套都接受；也可强制只认某一单位。
    salary: {
      enabled: false,
      unit: 'both',            // 'both'（默认，两种都收）| 'day' | 'month' | 'auto'
      day:   { min: 100, max: 400 },   // 实习日薪，单位：元/天
      month: { min: 0,   max: 100 }    // 全职月薪，单位：K/月
    },
    // 收集设置
    collect: {
      // 单个搜索组最多翻多少页。0 = 不限（一直翻到没有新卡片为止）
      // 20 页对 BOSS 的无限滚动来说太少了，经常在扫到目标数量前就被截断。
      maxPagesPerTask: 50
    },
    // 操作节奏（防风控）
    // preset 决定整体速度；'custom' 时才回落到 apply.intervalMin/Max
    //   slow   : 翻页 4~8s、深扫 2.5~4s、投递 8~15s
    //   normal : 翻页 2.5~5s、深扫 1.5~2.8s、投递 4~9s   （默认）
    //   fast   : 翻页 1.5~2.5s、深扫 0.8~1.7s、投递 1~3s
    pacing: {
      preset: 'normal',
      // 检测到风控信号（_security_check / 验证码 / 访问频繁）后自动加倍等待
      autoSlowdown: true
    },
    // 投递设置
    apply: {
      greeting: '您好，我对该岗位很感兴趣，期待进一步沟通。',
      // 投递间隔(秒)。默认 1 秒 —— 用户要求更快。
      // ⚠️ 间隔越短、越固定，越像脚本。1 秒是「能接受的下限」，
      //    风控靠每日上限 + BOSS 自己的次数限制兜底。
      intervalMin: 1,   // 最小值
      intervalMax: 1,   // 最大值（设成和 min 一样 = 固定间隔）
      // 单次最大投递数。0 = 不限：节奏完全交给间隔控制。
      maxPerSession: 0,
      // 每日投递上限（按本地日期，跨天自动归零）。0 = 不限。
      // ★ 与 maxPerSession 的区别：maxPerSession 是「这一轮跑多少」，
      //   关掉面板再点一次就重置；dailyLimit 是「今天一共投多少」，
      //   跨天才会重置 —— 这才是能真正兜住 BOSS 每日沟通额度的那道闸。
      //   公开资料：BOSS 免费账号约 40-100 沟通/天，会员 50-200；次日 0 点重置。
      dailyLimit: 150,
      // 筛满就自动投：自动搜索收集到「今日还可投的数量」时停止搜索，
      // 并立刻接着自动投递，不用再手动点「查看筛选结果」。
      autoApplyAfterSearch: true
    },
    // 统计（totalApplied 是历史累计；今日计数在 local 的 DATA_KEY 里）
    stats: {
      totalFiltered: 0,
      totalApplied: 0,
      lastUsed: null
    }
  },

  async get(keys) {
    return new Promise((resolve) => {
      chrome.storage.sync.get(keys, (result) => {
        resolve(result);
      });
    });
  },

  async set(items) {
    return new Promise((resolve) => {
      chrome.storage.sync.set(items, resolve);
    });
  },

  // ==================== chrome.storage.local（数据层） ====================
  //
  // 与配置分开：这里的东西会随使用无限增长，必须放 local。

  _localGet(keys) {
    return new Promise((resolve) => {
      try { chrome.storage.local.get(keys, (r) => resolve(r || {})); }
      catch (e) { resolve({}); }
    });
  },

  _localSet(obj) {
    return new Promise((resolve) => {
      try { chrome.storage.local.set(obj, () => resolve(true)); }
      catch (e) { resolve(false); }
    });
  },

  /** 读出整个数据对象（已投递历史 + 每日计数） */
  async getData() {
    const st = await this._localGet([this.DATA_KEY]);
    const d = st[this.DATA_KEY] || {};
    return {
      appliedJobs: Array.isArray(d.appliedJobs) ? d.appliedJobs : [],
      daily: (d.daily && typeof d.daily === 'object') ? d.daily : { date: '', count: 0 },
      ...d,
    };
  },

  async setData(patch) {
    const cur = await this.getData();
    const next = { ...cur, ...patch };
    return await this._localSet({ [this.DATA_KEY]: next });
  },

  /** 本地日期 YYYY-MM-DD（按用户所在时区，不用 UTC —— 否则晚上投的会算到第二天） */
  today() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  },

  /**
   * 今日已投递数 —— **跨天自动归零**
   *
   * 之前面板上的「今日投递」读的是 stats.totalApplied（历史累计，永不重置），
   * 标签和数字对不上。现在有了独立的每日计数，日期一变就归零。
   *
   * @param {object} [data] 可传入已读好的 data，省一次 IO
   */
  async getDailyCount(data) {
    const d = data || await this.getData();
    const today = this.today();
    if (!d.daily || d.daily.date !== today) {
      // 跨天了（或从没记过）→ 归零并落盘
      await this.setData({ daily: { date: today, count: 0 } });
      return 0;
    }
    return Number(d.daily.count) || 0;
  },

  /** 原子地给今日计数 +1，返回新值 */
  async bumpDailyCount() {
    const d = await this.getData();
    const today = this.today();
    const cur = (d.daily && d.daily.date === today) ? (Number(d.daily.count) || 0) : 0;
    const next = cur + 1;
    await this.setData({ daily: { date: today, count: next } });
    return next;
  },

  /** 配置版本号，用于一次性迁移 */
  SCHEMA: 16,

  /** 获取完整配置（合并默认值 + 必要的迁移） */
  async getConfig() {
    const raw = (await this.get(null)) || {};
    const config = deepMerge(this.DEFAULTS, raw);
    if (raw._schema !== this.SCHEMA) {
      return await this._migrate(config, raw);
    }
    // 每次读取都清洗一遍：脏的 experience 编码绝不能流到 URL 构造器。
    // （迁移只在 schema 变化时跑一次，挡不住后续被写进来的坏值）
    this.sanitizeExperience(config);
    if (typeof config.excludeOutsourcing !== 'boolean') {
      config.excludeOutsourcing = this.DEFAULTS.excludeOutsourcing;
    }
    this.sanitizeEducation(config);
    // 关键词/黑名单的脏值清洗（非迁移路径也要保证类型正确）
    if (!config.keywords || typeof config.keywords !== 'object') config.keywords = { ...this.DEFAULTS.keywords };
    if (typeof config.keywords.titleOnly !== 'boolean') config.keywords.titleOnly = this.DEFAULTS.keywords.titleOnly;
    if (typeof config.keywords.fromSearch !== 'boolean') config.keywords.fromSearch = this.DEFAULTS.keywords.fromSearch;
    if (!config.pacing || typeof config.pacing !== 'object') config.pacing = { ...this.DEFAULTS.pacing };
    if (!['slow', 'normal', 'fast', 'custom'].includes(config.pacing.preset)) {
      config.pacing.preset = this.DEFAULTS.pacing.preset;
    }
    if (typeof config.pacing.autoSlowdown !== 'boolean') {
      config.pacing.autoSlowdown = this.DEFAULTS.pacing.autoSlowdown;
    }
    if (!config.collect || typeof config.collect !== 'object') config.collect = { ...this.DEFAULTS.collect };
    if (!(Number(config.collect.maxPagesPerTask) >= 0)) {
      config.collect.maxPagesPerTask = this.DEFAULTS.collect.maxPagesPerTask;
    }
    if (!config.titleBlocklist || typeof config.titleBlocklist !== 'object') {
      config.titleBlocklist = { enabled: this.DEFAULTS.titleBlocklist.enabled, extra: [] };
    }
    if (typeof config.titleBlocklist.enabled !== 'boolean') config.titleBlocklist.enabled = this.DEFAULTS.titleBlocklist.enabled;
    if (!Array.isArray(config.titleBlocklist.extra)) config.titleBlocklist.extra = [];
    if (!config.techStackExclude || typeof config.techStackExclude !== 'object') {
      config.techStackExclude = { enabled: this.DEFAULTS.techStackExclude.enabled, stacks: [] };
    }
    if (typeof config.techStackExclude.enabled !== 'boolean') config.techStackExclude.enabled = this.DEFAULTS.techStackExclude.enabled;
    if (!Array.isArray(config.techStackExclude.stacks)) config.techStackExclude.stacks = [];
    else config.techStackExclude.stacks = config.techStackExclude.stacks.filter(s => TECH_STACK_CODES.includes(s));
    return config;
  },

  /**
   * 清洗 education 配置 —— 保证 level 只含白名单编码。
   * @returns {boolean} 是否有改动
   */
  sanitizeEducation(config) {
    if (!config) return false;
    if (!config.education || typeof config.education !== 'object') {
      config.education = {
        enabled: this.DEFAULTS.education.enabled,
        level: this.DEFAULTS.education.level,
      };
      return true;
    }
    let changed = false;
    if (typeof config.education.enabled !== 'boolean') {
      config.education.enabled = this.DEFAULTS.education.enabled;
      changed = true;
    }
    if (!EDUCATION_CODES.includes(config.education.level)) {
      config.education.level = this.DEFAULTS.education.level;
      changed = true;
    }
    return changed;
  },

  /**
   * 清洗 experience 配置 —— 就地修正，保证 values 只含白名单编码。
   * @returns {boolean} 是否有改动
   */
  sanitizeExperience(config) {
    if (!config) return false;
    if (!config.experience || typeof config.experience !== 'object') {
      config.experience = {
        enabled: this.DEFAULTS.experience.enabled,
        values: this.DEFAULTS.experience.values.slice(),
      };
      return true;
    }
    let changed = false;
    if (typeof config.experience.enabled !== 'boolean') {
      config.experience.enabled = this.DEFAULTS.experience.enabled;
      changed = true;
    }
    if (!Array.isArray(config.experience.values)) {
      config.experience.values = this.DEFAULTS.experience.values.slice();
      return true;
    }
    // 去重 + 只留白名单编码
    const cleaned = [...new Set(config.experience.values.filter(v => EXPERIENCE_ORDER.includes(v)))];
    if (cleaned.length !== config.experience.values.length) {
      config.experience.values = cleaned;
      changed = true;
    }
    return changed;
  },

  /**
   * 一次性配置迁移
   * v1 → v2：「实习 / 全职」这类**岗位类型词**以前被塞在关键词里，
   *         会被当成 JD 关键词去匹配（结果是把非实习岗位也当成命中）。
   *         现在抽出来变成独立的「求职类型」筛选条件。
   * v2 → v3：薪资筛选从「只有一个 K/月 区间」拆成
   *         「日薪（元/天，实习）/ 月薪（K/月，全职）」两套独立阈值，
   *         旧的 min/max 语义是 K/月 → 搬进 month。
   * v3 → v4：单次投递上限的默认值 50 → 0（0 = 不限）。
   *         用户明确表示：已有 3-6 秒随机间隔，数量上限是多余的。
   *         只在值仍停留在历史默认值 50 时迁移，用户自己改过的其它值保持不动。
   * v4 → v5：新增「工作经验」多选筛选，默认只保留「无经验要求 / 1年以内」
   *         （即排除 1-3年 及以上）。旧配置没有这个字段 → 补上默认值。
   * v5 → v6：appliedJobs 从 sync 搬到 local；新增 apply.dailyLimit。
   * v6 → v7：工作经验编码从两位（01/08/02…）修正为 BOSS 真实的三位
   *         （101/108/102…）。★ 这是 bug 修复：两位码拼进 URL 是无效值，
   *         会让 BOSS 返回 0 条岗位，表现为「一个岗都不显示」。
   * v7 → v8：投递间隔默认值 3-6 秒 → 1 秒（用户要求更快）。
   * v8 → v9：新增「排除外包公司」（默认开）；投递间隔改为单个数值
   *         （UI 只让用户填一个数，内部仍存 intervalMin/Max 以保持兼容）。
    // v9 → v10：薪资改成日薪/月薪两套阈值**同时生效**（unit='both'）；
    //           每日上限 200 → 150；新增「筛满自动投递」。
    // v10 → v11：猎头从「排除外包」里拆成独立开关（excludeHeadhunter，默认开）；
    //           工作地点新增 internOnly（地点限制只对实习岗生效）。
   * v11 → v12：新增学历筛选（education：填自己的学历，过滤要求更高的岗位）。
   * v12 → v13：新增「非技术职能黑名单」（titleBlocklist，默认开）、
   *           「技术栈排除」（techStackExclude，默认关）、
   *           岗位关键词「只匹配标题」（keywords.titleOnly）。
   * v13 → v14：新增 keywords.fromSearch（默认开）——
   *           直接用「搜索关键词」（去岗位后缀后）匹配岗位名称，不用再单独维护岗位关键词。
   * v15 → v16：新增 pacing（操作节奏预设 + 风控自动降速）——
   *           投递默认 1 秒/个太激进，实测已出现 _security_check 风控标记。
   * v14 → v15：新增 collect.maxPagesPerTask（默认 50，0 = 不限）——
   *           原来硬编码 20 页，无限滚动列表经常在达标前就被截断。
   */
  async _migrate(config, raw) {
    const TYPE_WORDS = {
      intern: ['实习', '实习生', '暑期实习', '日常实习', '校招', '应届生'],
      fulltime: ['全职', '正式员工'],
    };
    let changed = false;

    const include = (config.keywords.include || []).map(s => String(s).trim()).filter(Boolean);
    if (include.length > 0) {
      const kept = [];
      for (const kw of include) {
        let matchedType = null;
        for (const [type, words] of Object.entries(TYPE_WORDS)) {
          if (words.includes(kw)) { matchedType = type; break; }
        }
        if (matchedType) {
          if (!config.jobType || !config.jobType.enabled) {
            config.jobType = { enabled: true, value: matchedType };
          }
          changed = true;
        } else {
          kept.push(kw);
        }
      }
      if (changed) config.keywords.include = kept;
    }

    // 搜索关键词：优先用「去掉类型词后剩下的」，空了再退回原始列表
    if (!config.searchKeywords || config.searchKeywords.length === 0) {
      const kept = (config.keywords.include || []).filter(Boolean);
      const original = ((raw.keywords && raw.keywords.include) || []).filter(Boolean);
      config.searchKeywords = kept.length ? kept : original;
    }

    // v2 → v3：薪资阈值拆成「日薪 / 月薪」两套
    const rawSalary = (raw && raw.salary) || {};
    if (rawSalary.day === undefined && rawSalary.month === undefined) {
      // 旧结构 { min, max } 的语义是 K/月
      config.salary.month = {
        min: Number(rawSalary.min) || 0,
        max: rawSalary.max === undefined ? 100 : Number(rawSalary.max) || 0,
      };
      changed = true;
    }
    // 清掉扁平字段，避免两套结构同时存在时产生歧义
    delete config.salary.min;
    delete config.salary.max;
    if (!config.salary.unit) config.salary.unit = 'auto';
    if (typeof config.skipContacted !== 'boolean') config.skipContacted = true;
    if (typeof config.checkDetailApplied !== 'boolean') config.checkDetailApplied = false;

    // v3 → v4：单次投递上限 —— 默认值 50 → 0（不限）
    if (!config.apply) config.apply = {};
    if (Number(config.apply.maxPerSession) === 50) {
      config.apply.maxPerSession = 0;   // 仍是历史默认值 → 跟随新默认「不限」
      changed = true;
    }
    if (!(Number(config.apply.maxPerSession) >= 0)) {
      config.apply.maxPerSession = 0;   // NaN / 负数 → 归零（不限）
      changed = true;
    }

    // v6 → v7：把旧的两位经验码（'01'…）修正成 BOSS 真实的三位码（'101'…）。
    // ★ 必须在 sanitizeExperience 之前做 —— 否则两位码会被当成脏值直接滤掉，
    //   用户的勾选就被清空了（虽然「空 = 不筛」不会误杀，但丢了设置）。
    if (config.experience && Array.isArray(config.experience.values)) {
      const fixed = config.experience.values.map(v => EXPERIENCE_CODE_V6[v] || v);
      if (fixed.join(',') !== config.experience.values.join(',')) {
        config.experience.values = fixed;
        changed = true;
      }
    }

    // v4 → v5：工作经验多选。旧配置没有该字段 → 用默认值补齐。
    // 清洗逻辑复用 sanitizeExperience，避免两处规则漂移。
    if (this.sanitizeExperience(config)) changed = true;

    // v5 → v6：
    //   a) appliedJobs 从 sync 搬到 local 的 DATA_KEY（sync 配额撑不住长历史）
    //   b) 新增 apply.dailyLimit（默认 200）
    const legacyJobs = Array.isArray(config.appliedJobs) ? config.appliedJobs : [];
    if (legacyJobs.length > 0 || 'appliedJobs' in config) {
      const data = await this.getData();
      // 合并：local 里已有的 + 从 sync 搬来的，去重
      const merged = [...new Set([...(data.appliedJobs || []), ...legacyJobs])];
      await this.setData({ appliedJobs: merged });
      changed = true;
    }
    delete config.appliedJobs;   // 从 sync 配置里彻底移除

    if (!(Number(config.apply.dailyLimit) >= 0)) {
      config.apply.dailyLimit = this.DEFAULTS.apply.dailyLimit;
      changed = true;
    }

    // v7 → v8：投递间隔默认值 3-6 秒 → 1 秒（用户要求更快）。
    //   只在值仍停留在历史默认「3 / 6」时迁移；用户手动调过的其它值保持不动。
    if (Number(config.apply.intervalMin) === 3 && Number(config.apply.intervalMax) === 6) {
      config.apply.intervalMin = this.DEFAULTS.apply.intervalMin;
      config.apply.intervalMax = this.DEFAULTS.apply.intervalMax;
      changed = true;
    }
    // 兜底：非法值归到默认
    if (!(Number(config.apply.intervalMin) > 0)) {
      config.apply.intervalMin = this.DEFAULTS.apply.intervalMin;
      changed = true;
    }
    if (!(Number(config.apply.intervalMax) >= Number(config.apply.intervalMin))) {
      config.apply.intervalMax = Math.max(Number(config.apply.intervalMin) || 1, this.DEFAULTS.apply.intervalMax);
      changed = true;
    }

    // v8 → v9：新增「排除外包公司」（默认开）
    if (typeof config.excludeOutsourcing !== 'boolean') {
      config.excludeOutsourcing = this.DEFAULTS.excludeOutsourcing;
      changed = true;
    }

    // v9 → v10：
    //   a) 薪资改成两套阈值同时生效（unit → 'both'）
    //   b) 每日上限 200 → 150（只在仍是历史默认 200 时改，用户自定义的不动）
    //   c) 新增 autoApplyAfterSearch（默认开）
    if (!config.salary || typeof config.salary !== 'object') config.salary = {};
    if (config.salary.unit !== 'both') {
      // 旧配置可能选过「只认日薪 / 只认月薪」。用户现在要的是两者同时生效，
      // 且 day/month 两套阈值本身都保留着，所以直接切到 both 不丢数据。
      config.salary.unit = 'both';
      changed = true;
    }
    if (Number(config.apply.dailyLimit) === 200) {
      config.apply.dailyLimit = this.DEFAULTS.apply.dailyLimit;   // 150
      changed = true;
    }
    if (typeof config.apply.autoApplyAfterSearch !== 'boolean') {
      config.apply.autoApplyAfterSearch = this.DEFAULTS.apply.autoApplyAfterSearch;
      changed = true;
    }

    // v10 → v11：猎头独立开关 + 地点「只限实习」
    if (typeof config.excludeHeadhunter !== 'boolean') {
      config.excludeHeadhunter = this.DEFAULTS.excludeHeadhunter;
      changed = true;
    }
    if (!config.location || typeof config.location !== 'object') config.location = {};
    if (typeof config.location.internOnly !== 'boolean') {
      config.location.internOnly = this.DEFAULTS.location.internOnly;
      changed = true;
    }

    // v11 → v12：学历筛选。旧配置没有该字段 → 补默认（关闭 + 本科）
    // 清洗逻辑复用 sanitizeEducation，避免两处规则漂移。
    if (this.sanitizeEducation(config)) changed = true;

    // v12 → v13：职能黑名单 / 技术栈排除 / 关键词只匹配标题
    if (!config.keywords || typeof config.keywords !== 'object') config.keywords = {};
    if (typeof config.keywords.titleOnly !== 'boolean') {
      config.keywords.titleOnly = this.DEFAULTS.keywords.titleOnly;
      changed = true;
    }
    // v13 → v14：用搜索词匹配岗位名称
    if (typeof config.keywords.fromSearch !== 'boolean') {
      config.keywords.fromSearch = this.DEFAULTS.keywords.fromSearch;
      changed = true;
    }

    // v15 → v16：操作节奏
    if (!config.pacing || typeof config.pacing !== 'object') {
      config.pacing = { preset: this.DEFAULTS.pacing.preset, autoSlowdown: this.DEFAULTS.pacing.autoSlowdown };
      changed = true;
    }

    // v14 → v15：单组最多翻页数（默认 50，0 = 不限）
    if (!config.collect || typeof config.collect !== 'object') config.collect = {};
    if (!(Number(config.collect.maxPagesPerTask) >= 0)) {
      config.collect.maxPagesPerTask = this.DEFAULTS.collect.maxPagesPerTask;
      changed = true;
    }
    if (!config.titleBlocklist || typeof config.titleBlocklist !== 'object') {
      config.titleBlocklist = {
        enabled: this.DEFAULTS.titleBlocklist.enabled,
        extra: [],
      };
      changed = true;
    }
    if (!config.techStackExclude || typeof config.techStackExclude !== 'object') {
      config.techStackExclude = {
        enabled: this.DEFAULTS.techStackExclude.enabled,
        stacks: [],
      };
      changed = true;
    }

    config._schema = this.SCHEMA;
    try { await this.set(config); } catch (e) { /* 写失败不影响本次使用 */ }
    return config;
  },

  /** 更新配置部分字段 */
  async updateConfig(partial) {
    const current = await this.getConfig();
    const merged = deepMerge(current, partial);
    await this.set(merged);
    return merged;
  },

  /**
   * 记一条「已沟通过」岗位
   *
   * 这个列表同时承担两个职责：
   *   1. 投递去重（不要再投一遍）
   *   2. 搜索推荐去重 —— 已沟通过的岗位不该再出现在筛选结果里
   *      （BOSS 的搜索推荐很容易反复推同一批岗位）
   *
   * ★ 存在 chrome.storage.local，**不再截断**。
   *   旧实现在 sync 里只留 1000 条，聊多了早期记录会被丢掉 → 重复投递。
   *
   * @param {string} jobId
   * @param {boolean} countStat 是否计入统计。
   *        插件真的投成功 → true（同时 +1 每日计数）；
   *        只是详情页复核发现「早就聊过了」→ false（没投递，不该刷统计）
   */
  async addAppliedJob(jobId, countStat = true) {
    if (!jobId) return { added: false };
    const data = await this.getData();
    const list = data.appliedJobs || [];
    if (list.includes(jobId)) return { added: false };   // 幂等：重复记不报错也不加计数

    list.push(jobId);

    const patch = { appliedJobs: list };
    if (countStat) {
      // 今日计数 +1（跨天已在 getDailyCount/bumpDailyCount 里保证正确）
      const today = this.today();
      const cur = (data.daily && data.daily.date === today) ? (Number(data.daily.count) || 0) : 0;
      patch.daily = { date: today, count: cur + 1 };
    }
    await this.setData(patch);

    // 历史累计统计仍在 sync 的配置里（只是个数字，不会涨大）
    if (countStat) {
      try {
        const config = await this.getConfig();
        config.stats.totalApplied = (config.stats.totalApplied || 0) + 1;
        config.stats.lastUsed = Date.now();
        await this.set({ stats: config.stats });
      } catch (e) { /* 统计写失败不影响去重 */ }
    }
    return { added: true };
  },

  /** 检查是否已投递 / 已沟通 */
  async isApplied(jobId) {
    if (!jobId) return false;
    const data = await this.getData();
    return (data.appliedJobs || []).includes(jobId);
  },

  /** 批量查询：一次 IO 判一批 jobId，避免逐个读 storage */
  async filterApplied(jobIds) {
    const data = await this.getData();
    const set = new Set(data.appliedJobs || []);
    return (jobIds || []).filter(id => set.has(id));
  },

  /**
   * 撤销一条「已投递」占坑（只用于**明确失败**的场景）
   *
   * 背景：投递是「先占坑再投」的（见 auto-pilot.js）。只有确认会话没建立
   * （比如根本没找到「立即沟通」按钮）才回滚；超时这种结果不明的**不能回滚**，
   * 否则就会重复投递。
   *
   * @param {string} jobId
   * @param {boolean} countStat 是否同时把统计与每日计数 -1
   */
  async unmarkAppliedJob(jobId, countStat = true) {
    if (!jobId) return { removed: false };
    const data = await this.getData();
    const list = data.appliedJobs || [];
    const idx = list.indexOf(jobId);
    if (idx < 0) return { removed: false };

    list.splice(idx, 1);
    const patch = { appliedJobs: list };
    if (countStat) {
      const today = this.today();
      if (data.daily && data.daily.date === today) {
        patch.daily = { date: today, count: Math.max(0, (Number(data.daily.count) || 0) - 1) };
      }
    }
    await this.setData(patch);

    if (countStat) {
      try {
        const config = await this.getConfig();
        config.stats.totalApplied = Math.max(0, (config.stats.totalApplied || 0) - 1);
        await this.set({ stats: config.stats });
      } catch (e) { /* 忽略 */ }
    }
    return { removed: true };
  },

  /** 取全部历史（给「清空记录」和迁移用） */
  async getAppliedJobs() {
    return (await this.getData()).appliedJobs || [];
  },

  /** 清空已投递/已沟通历史（今日计数一并归零） */
  async clearAppliedJobs() {
    return await this.setData({
      appliedJobs: [],
      daily: { date: this.today(), count: 0 },
    });
  }
};

/**
 * BOSS「工作经验」筛选档位 —— 真实页面实测（test/exp-probe.js）
 *
 * 顺序即 BOSS 筛选栏的显示顺序，code 是**服务端 experience 参数的真实值**。
 * 实测编码：101=经验不限 102=应届生 103=1年以内 104=1-3年
 *          105=3-5年   106=5-10年 107=10年以上 108=在校生
 *
 * ⚠️ 这三个数字容易踩坑：URL 里必须拼 `experience=101`，
 *    拼成 `experience=01` 是无效值，BOSS 会返回 **0 条岗位**。
 *
 * minYears = 该档位的**区间下界**（年）。null 表示「无经验要求」。
 * 「排除 1 年以上」的判定就基于它：minYears >= 1 的档位被排除，
 * 即 1-3年(1) / 3-5年(3) / 5-10年(5) / 10年以上(10) 全部排除。
 */
const EXPERIENCE_LEVELS = [
  { code: '101', label: '经验不限', minYears: null },
  { code: '108', label: '在校生',   minYears: null },
  { code: '102', label: '应届生',   minYears: null },
  { code: '103', label: '1年以内',  minYears: 0 },
  { code: '104', label: '1-3年',    minYears: 1 },
  { code: '105', label: '3-5年',    minYears: 3 },
  { code: '106', label: '5-10年',   minYears: 5 },
  { code: '107', label: '10年以上', minYears: 10 },
];

/** 只允许这些编码进入配置 / URL，防脏值 */
const EXPERIENCE_ORDER = EXPERIENCE_LEVELS.map(l => l.code);

/** 编码 → 档位定义 */
const EXPERIENCE_BY_CODE = EXPERIENCE_LEVELS.reduce((m, l) => (m[l.code] = l, m), {});

/** 默认保留的档位：无经验要求 + 1年以内（即排除 1-3年 及以上） */
const EXPERIENCE_DEFAULT = EXPERIENCE_LEVELS.filter(l => l.minYears === null || l.minYears < 1).map(l => l.code);

/**
 * 旧版两位码 → 真实三位码
 * v6 及以前把 code 写成 '01'/'08'/'02'…，直接拼进 URL 是无效值，
 * 会让 BOSS 返回 0 条岗位（「一个岗都不显示」就是这个原因）。
 * 规律：三位码 = '1' + 两位码。
 */
const EXPERIENCE_CODE_V6 = { '01': '101', '08': '108', '02': '102', '03': '103',
  '04': '104', '05': '105', '06': '106', '07': '107' };

/**
 * 外包 / 人力中介公司的识别依据（默认开启「排除外包公司」时生效）
 *
 * 判定很保守：**只匹配公司名**，命中任意一项即淘汰。
 * 宁可漏掉几个外包，也不要误杀正经公司 —— 所以不用「信息」「科技」
 * 这类过于宽泛的词，只保留明确指向外包 / 人力派遣的字眼。
 */
const OUTSOURCING_PATTERNS = [
  '外包', '劳务', '派遣', '中介',
  '人力资源', '人力服务', '人才服务', '人力资本',
  'BPO', 'RPO', '人力外包', '劳务派遣',
];

/**
 * 知名外包 / 人力外包公司（公司名包含即命中）
 *
 * 这些公司常年大批量外派到甲方驻场，岗位描述往往和实际工作不符，
 * 是求职者最常想过滤掉的一类。名单不追求完整，覆盖最常见的即可。
 *
 * ★ 「猎头」相关公司不在这里 —— 见下方 HEADHUNTER_*，两者是独立开关。
 */
const OUTSOURCING_COMPANIES = [
  '中软国际', '中软', '软通动力', '软通', '文思海辉', '文思', '博彦',
  '法本', '佰钧成', '中电金信', '神州数码', '亚信', '纬创', '润和',
  '中科软', '亿达信息', '新致软件', '宝信', '东软', '太极股份',
  '德科', '上海外服', 'FESCO', '易才',
];

/**
 * 猎头 / 招聘中介的识别依据（独立于「外包」开关）
 *
 * 猎头和外包是两回事：外包是「你去甲方驻场，合同签在外包公司」，
 * 猎头是「中介替甲方招人，岗位其实是甲方的」。有人接受外包但不接受猎头。
 *
 * 判定同样只看公司名，保守匹配。
 */
const HEADHUNTER_PATTERNS = [
  '猎头', '猎聘', '招聘服务', '人才推荐', '人才寻访', '人才咨询',
  '人才中介', '招聘中介', '人才招聘',
];

/** 知名猎头 / 招聘服务公司 */
const HEADHUNTER_COMPANIES = [
  '锐仕方达', '科锐', '万宝盛华', '任仕达', '米高蒲志', '瀚纳仕',
  '光辉国际', '海德思哲', '罗盛', '伯乐', '嘉驰', '展动力', '沃锐',
  '猎上网', 'CGP', '仲望咨询', '华德士', '安拓', '大瀚',
];

/**
 * BOSS「学历要求」档位 —— 真实筛选栏文案（test/exp-probe.js 实测）
 *
 * rank 是学历高低序号，用于「岗位要求是否高于我的学历」的比较。
 * rank=0 表示「不限」，任何岗位都放行。
 *
 * 实测筛选栏：不限 / 初中及以下 / 中专/中技 / 高中 / 大专 / 本科 / 硕士 / 博士
 */
const EDUCATION_LEVELS = [
  { code: 'none',      label: '学历不限',    rank: 0 },
  { code: 'junior',    label: '初中及以下',  rank: 1 },
  { code: 'secondary', label: '中专/中技',   rank: 2 },
  { code: 'high',      label: '高中',        rank: 3 },
  { code: 'college',   label: '大专',        rank: 4 },
  { code: 'bachelor',  label: '本科',        rank: 5 },
  { code: 'master',    label: '硕士',        rank: 6 },
  { code: 'phd',       label: '博士',        rank: 7 },
];

/** 合法学历编码白名单 */
const EDUCATION_CODES = EDUCATION_LEVELS.map(l => l.code);

/** 编码 → 档位 */
const EDUCATION_BY_CODE = EDUCATION_LEVELS.reduce((m, l) => (m[l.code] = l, m), {});

/**
 * 「非技术职能」黑名单（默认开启，**只匹配岗位标题**）
 *
 * 场景：用「agent开发」去 BOSS 搜索，BOSS 按语义把「AI 产品经理」
 *       「ai运营」「AI 销售」也返回回来。这些岗位名里带 AI，但职能不对口。
 *
 * 只认标题、不看 JD —— JD 里出现「与产品经理协作」不该误杀开发岗。
 * 用户可以在设置里关掉，或追加自定义词。
 */
const TITLE_BLOCKLIST = [
  '产品经理', '产品助理', '产品专员', '产品专家',
  '产品运营', '产品设计', '产品策划',
  '运营', '内容运营', '用户运营', '社群运营', '活动运营',
  '用户增长', '增长黑客', '投放', '推广',
  '市场', '品牌', '公关', '营销',
  '销售', '商务', 'BD', '渠道', '客户经理', '客户成功',
  '设计师', '视觉设计', '交互设计', 'UI设计', 'UX', '美工',
  '测试', 'QA', '质量保证',
  '实施', '售前', '售后', '客服', '技术支持',
  '行政', '人事', 'HR', '财务', '法务', '招聘',
  // BOSS 的导航入口 / 广告位，不是真实岗位（有真实的 job_detail 链接，只能靠标题识别）
  '由此进入', '查看更多', '点击查看', '点击进入', '招聘专场',
];

/**
 * 技术栈识别（默认**不启用**，由用户自己勾选要排除哪些）
 *
 * 只在标题里匹配，避免 JD 里一句「了解 Java 优先」把 AI 岗误杀。
 * re 用正则而非字符串，是为了处理 go/java 这种容易误匹配的短词。
 */
const TECH_STACKS = [
  { code: 'golang', label: 'Golang', re: /\bgolang\b|\bgo语言\b|\bgo\s*开发|\bgo\b/i },
  { code: 'java', label: 'Java', re: /\bjava\b(?!script)/i },
  { code: 'cpp', label: 'C/C++', re: /c\+\+|\bcpp\b|\bc语言\b/i },
  { code: 'dotnet', label: '.NET/C#', re: /\.net\b|c#|csharp/i },
  { code: 'php', label: 'PHP', re: /\bphp\b/i },
  { code: 'frontend', label: '前端', re: /前端|vue|react|angular/i },
  { code: 'ops', label: '运维/SRE', re: /运维|sre|devops/i },
];

/** 技术栈编码白名单 */
const TECH_STACK_CODES = TECH_STACKS.map(s => s.code);

/** 简单深合并 */
function deepMerge(target, source) {
  const result = { ...target };
  for (const key in source) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      result[key] = deepMerge(target[key] || {}, source[key]);
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

// 同时暴露到 window 供 content script 使用
if (typeof window !== 'undefined') {
  window.BossStorage = Storage;
}

/**
 * BossPacer — 全局操作节奏控制（防风控）
 *
 * 背景：BOSS 有行为风控。实测投递 1 秒/个时会跳到 `...?_security_check=xxx`，
 *      也就是安全校验页；再快就可能直接封号。
 *
 * 设计：
 *   1. 按 pacing.preset 给出随机区间（不是固定间隔 —— 机械的等距节拍更可疑）
 *   2. 检测到风控信号后自动加倍/四倍等待（autoSlowdown，默认开）
 *   3. 所有模块统一走这里，避免各处硬编码 sleep 数字跟不上
 *
 * 用法：
 *   BossPacer.setConfig(config);              // content.js 读到配置后调用一次
 *   await sleep(BossPacer.ms('apply'));       // 投递
 *   await sleep(BossPacer.ms('scan'));        // 读 JD
 *   await sleep(BossPacer.ms('page'));        // 翻页
 */
const BossPacer = {
  config: null,

  PRESETS: {
    slow: { page: [4000, 8000], scan: [2500, 4000], apply: [8000, 15000] },
    normal: { page: [2500, 5000], scan: [1500, 2800], apply: [4000, 9000] },
    fast: { page: [1500, 2500], scan: [800, 1700], apply: [1000, 3000] },
  },

  // 风控等级：0 正常 → 1 已告警 → 2 严重
  _risk: 0,

  setConfig(cfg) {
    this.config = cfg || null;
  },

  /** 命中风控信号 → 后续所有操作放慢 */
  markRisk(level) {
    const next = typeof level === 'number' ? level : this._risk + 1;
    this._risk = Math.max(0, Math.min(2, next));
  },

  resetRisk() { this._risk = 0; },

  get riskLevel() { return this._risk; },

  /**
   * 取某个动作的随机等待毫秒数
   * @param {'page'|'scan'|'apply'} kind
   * @param {number} fallback preset='custom' 时用这个值（调用方自己的配置）
   */
  /**
   * 可中断等待 —— 用户点「停止」后最多 200ms 就响应
   *
   * 为什么必须这样：投递间隔按节奏可能长达 16~36 秒（风控降速时）。
   * 原来的 `await sleep(interval)` 是纯等待，中途不检查停止标志，
   * 用户点了停止要等这一觉睡完才有反应 —— 表现就是「半天没反应」。
   *
   * @param {number} ms 总等待时长
   * @param {() => boolean} shouldStop 返回 true 表示应立即中止
   * @returns {Promise<boolean>} true=睡满，false=被中断
   */
  async sleepInterruptible(ms, shouldStop) {
    const total = Math.max(0, Number(ms) || 0);
    const end = Date.now() + total;
    const STEP = 200;
    while (Date.now() < end) {
      if (typeof shouldStop === 'function' && shouldStop()) return false;
      const left = end - Date.now();
      await new Promise(r => setTimeout(r, Math.max(0, Math.min(STEP, left))));
    }
    return !(typeof shouldStop === 'function' && shouldStop());
  },

  ms(kind, fallback) {
    const cfg = this.config || {};
    const pacing = cfg.pacing || {};
    const preset = pacing.preset || 'normal';

    // custom：尊重调用方自己的 intervalMin/Max 等设置
    if (preset === 'custom') return fallback;

    const table = this.PRESETS[preset] || this.PRESETS.normal;
    let [min, max] = table[kind] || table.page;

    // 风控自动降速
    if (pacing.autoSlowdown !== false && this._risk > 0) {
      const factor = this._risk === 1 ? 2 : 4;
      min *= factor;
      max *= factor;
    }

    // ±20% 抖动，避免固定节拍
    const jitter = 0.8 + Math.random() * 0.4;
    const v = (min + Math.random() * (max - min)) * jitter;
    return Math.round(Math.max(300, v));
  },
};

if (typeof window !== 'undefined') {
  window.BossPacer = BossPacer;
}

