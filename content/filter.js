/**
 * BOSS筛选引擎 — 智能岗位卡片发现 + 多维度筛选
 *
 * 核心设计：不依赖固定 CSS class 名，采用启发式特征评分发现岗位卡片。
 * 无论 BOSS直聘 DOM 怎么变化，只要卡片里有薪资+岗位名+公司名就一定能找到。
 */
const BossFilter = {
  config: null,

  // ==================== 启发式特征检测器 ====================

  /** 薪资文本模式 */
  SALARY_PATTERNS: [
    /(\d+)[kK千]\s*[-~至到]\s*(\d+)[kK千]/,
    /(\d+)\s*[-~至到]\s*(\d+)\s*[kK千]/,
    /(\d{4,5})\s*[-~至到]\s*(\d{4,5})/,
    /(\d+)元?\s*[-~至到]\s*(\d+)元?\/[天日月年]/,
    /薪资[：:]\s*\d+/,
  ],

  /** 公司名特征（结尾常见后缀关键词） */
  COMPANY_SUFFIX: [
    '科技', '信息', '网络', '软件', '数据', '智能', '云计算',
    '技术', '集团', '公司', '有限', '股份', '互联', '数字',
    '金融', '教育', '医疗', '传媒', '文化', '咨询', '服务',
  ],

  /** 工作地点特征（常见城市+区名） */
  COMMON_CITIES: [
    '北京', '上海', '广州', '深圳', '杭州', '成都', '武汉', '南京',
    '西安', '重庆', '苏州', '天津', '长沙', '郑州', '东莞', '青岛',
    '合肥', '佛山', '宁波', '昆明', '沈阳', '济南', '无锡', '厦门',
    '福州', '温州', '大连', '石家庄', '哈尔滨', '长春', '南昌',
    '贵阳', '南宁', '太原', '珠海', '中山', '惠州', '常州',
    '朝阳', '海淀', '丰台', '浦东', '徐汇', '天河', '南山', '福田',
    '滨江', '西湖', '余杭', '拱墅', '上城', '萧山', '武侯', '高新',
  ],

  /** 已知选择器（优先尝试，命中后用其快速路径） */
  SELECTORS: {
    /** 岗位详情链接 — 最可靠的结构信号，卡片必然包含 */
    detailLink: [
      'a[href*="job_detail"]',
      'a[href*="jobdetail"]',
      'a[ka*="job_detail"]',
      'a[data-url*="job_detail"]',
      'a[href*="/job/"]',
    ],
    jobCard: [
      'li.job-card-box',
      'li.job-card-wrapper',
      '[class*="job-card"]',
    ],
    jobList: [
      '.search-job-result',
      '.job-list-box',
      '[class*="job-list"]',
      'ul[class*="job-list"]',
    ],
    detailPanel: [
      '.job-detail',
      '.dialog-container',
      '[class*="job-detail"]',
      '.side-detail',
      '.job-banner',
      '.detail-box',
    ],

    /* ===== 以下为「真实页面对照抓取」验证过的选择器 ===== */
    // 列表卡片内的字段
    cardTitle: ['a.job-name', '.job-name', '.job-title .job-name'],
    cardSalary: ['.job-salary', '.salary', '[class*="salary"]'],
    cardCompany: ['.boss-name', '.company-name a', '.company-name', 'h3.name a'],
    cardLocation: ['.company-location', '.job-area-wrapper .job-area', '.job-area'],
    cardTags: ['ul.tag-list li', '.tag-list li', '.job-card-tags li', '.tag-list span'],
    // HR 在线标记（列表页用图标而非文字）
    hrOnline: ['.boss-online-icon', '[class*="online-icon"]', '[class*="online"]'],
    // 详情页
    detailTitle: ['.job-banner .name', '.name h1', '.name'],
    detailSalary: ['.job-banner .salary', '.salary'],
    detailJdText: ['.job-sec-text', '.job-detail-section .text', '.job-detail .text', '.job-detail'],
    detailBossInfo: ['.job-boss-info', '.boss-info-attr'],
    // 详情页「立即沟通」按钮（已投递时旁边会有 .side-popper 提示）
    chatBtn: ['a.btn-startchat', '.btn-startchat', 'a[class*="startchat"]', '.op-btn-chat'],
    appliedFlag: ['.side-popper', '.has-chatted', '[class*="applied"]'],
    // 聊天弹窗
    chatInput: ['#chat-input', '.chat-input', 'textarea[class*="chat"]'],
    chatSend: ['.btn-send', '[class*="btn-send"]', '.send-btn'],
  },

  // ==================== 智能卡片发现 ====================

  /**
   * 多层级智能扫描，按可靠性排序：
   *   L1: 详情链接结构信号 —— 岗位卡片必然含 /job_detail/ 链接（最稳定，不依赖 class）
   *   L2: 已知选择器快速匹配
   *   L3: 启发式扫描所有 li 元素
   *   L4: 启发式扫描所有 div 元素
   *   L5: 全文档扫描（兜底）
   */
  findJobCards() {
    // L1: 详情链接结构信号（最可靠）
    const byLinks = this._findByDetailLinks();
    if (byLinks.length > 0) {
      console.log('[BossFilter] L1命中: 详情链接扫描 → ' + byLinks.length + '个卡片');
      return byLinks;
    }

    // L2: 已知选择器
    for (const sel of this.SELECTORS.jobCard) {
      try {
        const cards = document.querySelectorAll(sel);
        if (cards.length > 0) {
          console.log('[BossFilter] L2命中: ' + sel + ' → ' + cards.length + '个卡片');
          return Array.from(cards);
        }
      } catch(e) {}
    }

    // L3: 启发式扫描 li 元素
    const liCards = this._heuristicScan('li');
    if (liCards.length > 0) {
      console.log('[BossFilter] L3命中: li启发式扫描 → ' + liCards.length + '个卡片');
      return liCards;
    }

    // L4: 启发式扫描 div 元素（限定在列表容器内）
    const container = this._findListContainer();
    const parent = container || document;
    const divCards = this._heuristicScan('div', parent);
    if (divCards.length > 0) {
      console.log('[BossFilter] L4命中: div启发式扫描 → ' + divCards.length + '个卡片');
      return divCards;
    }

    // L5: 全文档扫描任意元素
    console.log('[BossFilter] L5兜底: 全文档启发式扫描');
    return this._heuristicScan('*');
  },

  /**
   * L1 核心策略：通过 /job_detail/ 链接反推岗位卡片容器
   *
   * BOSS直聘的岗位卡片无论 class 怎么变，都必然包含一个指向岗位详情的链接。
   * 从每个链接向上找"最像卡片"的祖先节点：
   *   - 优先取 <li>（卡片的标准边界）
   *   - 否则取向上 8 层内得分最高的祖先
   *   - 文本量 >1500 视为列表容器，停止上溯
   */
  _findByDetailLinks() {
    const LINKS = this.SELECTORS.detailLink;
    let links = [];
    for (const sel of LINKS) {
      try {
        const found = document.querySelectorAll(sel);
        if (found.length > 0) { links = Array.from(found); break; }
      } catch(e) {}
    }
    if (links.length === 0) return [];

    // 排除插件自身注入的节点
    links = links.filter(a => !a.closest('#boss-filter-panel, #boss-debug-bar'));

    const picked = [];
    const seen = new Set();

    for (const a of links) {
      let el = a;
      let liHit = null;
      let best = null;
      let bestScore = -Infinity;

      for (let depth = 0; depth < 8 && el && el !== document.documentElement; depth++) {
        if (el.id === 'boss-filter-panel' || el.id === 'boss-debug-bar') break;
        const len = (el.textContent || '').length;
        if (len > 1500) break;                    // 已经上溯到列表容器了
        const s = this._scoreJobCard(el);
        if (s > bestScore) { bestScore = s; best = el; }
        if (el.tagName === 'LI') { liHit = el; break; }   // li 是卡片的标准边界
        el = el.parentElement;
      }

      const chosen = liHit || best;
      if (chosen && !seen.has(chosen)) {
        seen.add(chosen);
        picked.push(chosen);
      }
    }

    // 去重嵌套（父子关系只保留一个）
    const dedup = this._deduplicateCards(picked.map(el => ({ el, score: this._scoreJobCard(el) })));
    return dedup.map(x => x.el);
  },

  /** 启发式扫描：在指定标签类型的元素中寻找岗位卡片 */
  _heuristicScan(tagName, parent = document) {
    const candidates = parent.querySelectorAll(tagName);
    const scored = [];

    for (const el of candidates) {
      const score = this._scoreJobCard(el);
      if (score >= 60) {
        scored.push({ el, score });
      }
    }

    // 去重：排除嵌套（子元素的父元素也在列表中时，取父元素）
    const filtered = this._deduplicateCards(scored);
    console.log('[BossFilter] _heuristicScan(' + tagName + '): ' + candidates.length + '个元素 → ' + scored.length + '个候选 → ' + filtered.length + '个卡片');

    return filtered.map(s => s.el);
  },

  /** 对单个元素打分：它有多像岗位卡片？满分 100 */
  _scoreJobCard(el) {
    const text = (el.textContent || '').trim();
    let score = 0;
    let reasons = [];

    // 1. 包含薪资模式 (+40)
    if (this.SALARY_PATTERNS.some(p => p.test(text))) {
      score += 40;
      reasons.push('salary');
    }

    // 2. 含公司名特征 (+30)
    if (this.COMPANY_SUFFIX.some(s => text.includes(s))) {
      score += 30;
      reasons.push('company');
    }

    // 3. 含工作地点 (+15)
    if (this.COMMON_CITIES.some(c => text.includes(c))) {
      score += 15;
      reasons.push('location');
    }

    // 4. 含岗位类型关键词 (+10)
    const jobKeywords = ['实习', '全职', '兼职', '应届', '在校', '经验', '学历', '本科', '大专', '硕士', '博士',
      '前端', '后端', '全栈', '算法', '数据', '产品', '运营', '设计', '测试', '开发', '工程', '架构',
      'Python', 'Java', 'Go', 'React', 'Vue', 'Node', 'AI', 'Agent', 'LLM', '大模型'];
    const matchCount = jobKeywords.filter(k => text.includes(k)).length;
    score += Math.min(matchCount * 2, 10);
    if (matchCount > 0) reasons.push('jobKeywords:' + matchCount);

    // 5. 元素本身是 li 或含卡片类名 (+5)
    if (el.tagName === 'LI') score += 5;
    const cls = (el.className || '').toString();
    if (/\bcard\b|\bjob\b|\bpost\b|\bitem\b/i.test(cls)) score += 5;

    // 6. 惩罚：太小（<200字符）或太大（>5000字符）的文本块
    if (text.length < 30) score -= 30;
    if (text.length > 5000) score -= 20;

    // 7. 惩罚：嵌套太深可能是列表容器而非卡片
    if (el.querySelectorAll('li').length > 3) score -= 20;

    // 调试日志
    if (score >= 50 && score < 90) {
      console.log('[BossFilter] _score:' + score + ' reasons:' + reasons.join(',') + ' tag:' + el.tagName + ' text:' + text.slice(0, 80));
    }

    return score;
  },

  /** 去重：如果有父子关系，保留父元素 */
  _deduplicateCards(scored) {
    // 按得分降序
    scored.sort((a, b) => b.score - a.score);

    const result = [];
    for (const item of scored) {
      // 检查是否已被已选元素的祖先或后代覆盖
      const isDuplicate = result.some(existing =>
        existing.el.contains(item.el) || item.el.contains(existing.el)
      );
      if (!isDuplicate) {
        result.push(item);
      }
    }
    return result;
  },

  /** 寻找可能包含岗位卡片的列表容器 */
  _findListContainer() {
    // 尝试已知选择器
    for (const sel of this.SELECTORS.jobList) {
      try {
        const el = document.querySelector(sel);
        if (el) return el;
      } catch(e) {}
    }
    // 启发式：找包含最多 li 的元素（排除 body/html/ul/ol 本身过大）
    let bestEl = null;
    let bestCount = 0;
    const containers = document.querySelectorAll('div, section, main, article');
    for (const el of containers) {
      const liCount = el.querySelectorAll('li').length;
      if (liCount > bestCount && liCount >= 3) {
        bestCount = liCount;
        bestEl = el;
      }
    }
    return bestEl;
  },

  // ==================== 卡片解析 ====================

  /** 智能解析单个岗位卡片 */
  /**
   * 把 BOSS 自定义字体渲染出来的「私用区字符」还原成 ASCII 数字
   *
   * ★ 这是一个必须处理的反爬细节：
   *   BOSS 把薪资等数字用自定义字体渲染，DOM 里存的不是 "300" 而是
   *   U+E033 U+E031 U+E031 这类私用区码位。textContent 拿到的是这些字符，
   *   正则 /(\d+)/ 完全匹配不到 → parseSalary 返回 min=0 → 薪资筛选静默失效。
   *
   *   实测映射（test/salary-dom-probe.js + 真实数据）：
   *     U+E031 → '0'   U+E032 → '1'   ……   U+E03A → '9'
   *   即 code - 0xE031 + 0x30。
   *
   * 未知的私用区字符保持原样，避免误伤。
   */
  normalizePrivateChars(s) {
    const str = String(s == null ? '' : s);
    if (!/[\uE000-\uF8FF]/.test(str)) return str;
    return str.replace(/[\uE000-\uF8FF]/g, (ch) => {
      const code = ch.codePointAt(0);
      if (code >= 0xE031 && code <= 0xE03A) {
        return String.fromCharCode(0x30 + (code - 0xE031));
      }
      return ch;
    });
  },

  parseJobCard(card) {
    if (card._bossParsed) return card._bossParsed;

    // ★ 先还原私用区数字，否则薪资/经验标签里的数字全变空白
    const text = this.normalizePrivateChars(card.textContent || '').trim();

    // 从内部链接找岗位详情 URL
    const links = card.querySelectorAll('a');
    let jobDetailUrl = '';
    for (const a of links) {
      const href = a.href || '';
      // ★ 只认真正的详情页链接；javascript:; / # / 空 都不算。
      //   不限定 jobId 字符集（BOSS 可能用 URL 编码，测试里也会出现 %xx）。
      if (/\/job_detail\//.test(href) && !/^javascript:/i.test(href)) {
        jobDetailUrl = href;
        break;
      }
      const ka = a.getAttribute('ka') || '';
      const du = a.getAttribute('data-url') || '';
      if (ka.startsWith('job_detail') || /\/job_detail\//.test(du)) {
        jobDetailUrl = du || href;
        if (jobDetailUrl) break;
      }
    }

    // ---- 提取各字段：真实选择器优先，启发式兜底 ----
    // （真实 BOSS 列表卡片的字段都带稳定的语义 class，优先走它们，命中率与准确率都更高）
    const S = this.SELECTORS;

    let title = this.getText(S.cardTitle, card);
    if (!title) title = this._extractJobTitle(card, text);

    // 薪资优先取专用元素；拿不到就在整卡文本里用「薪资正则」抠片段。
    // ★ 绝不要把整卡文本直接丢给 parseSalary —— 卡片里的「1-3年」「5天/周」
    //   会被区间正则当成薪资，既污染 salaryText 又可能把岗位误杀。
    // ★ 专用元素里的数字是私用区字符，必须归一化后再解析。
    let salaryText = this.normalizePrivateChars(this.getText(S.cardSalary, card));
    if (!salaryText) salaryText = this._extractSalary(text);
    const salary = this.parseSalary(salaryText);

    let company = this.getText(S.cardCompany, card);
    if (!company) company = this._extractCompany(card, text);

    let location = this.getText(S.cardLocation, card);
    if (!location) location = this._extractLocation(card, text);

    // 标签优先取 tag-list，避免把薪资/公司名混进标签
    let tags = this._pickAllText(S.cardTags, card);
    if (tags.length === 0) tags = this._extractTags(card);

    // 求职类型：实习 / 全职（看薪资单位、标题、标签，跟 JD 关键词无关）
    const jobType = this.detectJobType({ title, salaryText, tags, fullText: text });

    // 工作经验档位：从卡片标签里认（实测标签就是「经验不限」「1-3年」这类原文）
    const experience = this.detectExperience(tags, text);

    // 学历要求档位：同样从标签里认（「本科」「硕士」「学历不限」）
    const education = this.detectEducation(tags, text);

    // HR 活跃度：列表页只有「在线图标」，没有文字，先看图标
    let hrText = '';
    if (this.query(S.hrOnline, card)) hrText = '在线';
    if (!hrText) hrText = this._extractHrStatus(card, text);
    const hrActivity = this.parseHrActivity(hrText);

    // 岗位ID
    let jobId = card.getAttribute('data-jid') ||
                card.getAttribute('data-jobid') ||
                card.getAttribute('data-id') || '';
    if (!jobId) {
      const m = jobDetailUrl.match(/job[_-]?detail\/([^.?\/]+)/i);
      if (m) jobId = m[1];
    }
    if (!jobId) {
      // 从 DOM 属性中搜索
      for (const attr of card.attributes) {
        if (/id|key/i.test(attr.name) && attr.value.length > 5) {
          jobId = attr.value;
          break;
        }
      }
    }
    if (!jobId) {
      jobId = `${title}_${company}`.replace(/\s+/g, '_').slice(0, 100);
    }

    const allText = [title, company, location, ...tags, text].join(' ').toLowerCase();

    // ★ 检测列表卡片上的「已沟通 / 已投递」标记
    //
    //   为什么需要：appliedJobs 只记录**本插件投过的**，
    //   用户自己在 BOSS 上手动聊过的岗位完全不在里面 ——
    //   于是这些岗位每次搜索都会重新出现（用户反馈「推荐的基本都投了」）。
    //
    //   保守起见只在**短标签节点**上找，不用整卡文本匹配：
    //   JD 摘要里出现「沟通」二字太常见，整卡匹配会大面积误杀。
    let applied = false;
    {
      const attr = card.getAttribute('data-contact') || card.getAttribute('data-chat');
      if (attr === '1' || attr === 'true') applied = true;

      if (!applied) {
        const MARK = /^(已沟通|已投递|继续沟通|已聊过|沟通过)$/;
        const nodes = card.querySelectorAll(
          'span, i, em, b, label, .tag, [class*="tag"], [class*="label"], [class*="status"], [class*="chat"]'
        );
        for (const node of nodes) {
          if (node.children && node.children.length > 0) continue;
          const t = (node.textContent || '').replace(/\s+/g, '');
          if (t && t.length <= 6 && MARK.test(t)) { applied = true; break; }
        }
      }
    }

    const parsed = {
      el: card,
      jobId,
      jobDetailUrl,
      title,
      salaryText,
      salary,
      company,
      location,
      hrText,
      hrActivity,
      jobType,
      experience,
      education,
      tags,
      allText,
      applied,           // ← 卡片上直接带「已沟通」标记时提前拦截
      matched: true,
      matchReason: '',
    };
    card._bossParsed = parsed;
    return parsed;
  },

  /**
   * 从卡片提取岗位标题
   * 打分择优：避免把公司链接/公司名误判成标题（真实页面上卡片里第一个 <a> 往往是公司链接）
   */
  _extractJobTitle(card, fullText) {
    const JOB_WORD_RE = /(工程师|开发|实习|经理|专员|助理|设计师|设计|运营|产品|测试|算法|分析|架构|顾问|总监|主管|专家|研究员|师|员)/;
    const isCompanyClass = (cls) => /company|gongsi|brand|logo/i.test(cls || '');

    const candidates = [];

    // 遍历所有叶子元素，按"像不像岗位标题"打分
    for (const el of card.querySelectorAll('*')) {
      if (el.children.length > 0) continue;                 // 只看叶子节点
      const txt = (el.textContent || '').trim();
      if (txt.length < 2 || txt.length > 40) continue;
      if (/^[\d\s.,¥￥%+\-/]+$/.test(txt)) continue;         // 纯数字/符号（薪资区间等）
      if (this.SALARY_PATTERNS.some(p => p.test(txt))) continue;

      const cls = (el.className || '').toString();
      let score = 0;

      // 类名强提示（最高优先级）
      if (/job-name|job-title|jobName|position-name|positionName/i.test(cls)) score += 80;
      else if (/(^|[-_])title([-_]|$)|(^|[-_])name([-_]|$)/i.test(cls)) score += 30;

      // 公司相关元素重罚
      if (isCompanyClass(cls)) score -= 60;
      if (el.closest && el.closest('[class*="company"],[class*="gongsi"],[class*="brand"]')) score -= 60;

      // 含公司名后缀的长文本罚分
      if (txt.length > 6 && this.COMPANY_SUFFIX.some(s => txt.includes(s))) score -= 40;

      // 岗位词加分
      if (JOB_WORD_RE.test(txt)) score += 25;

      // heading 加分
      if (/^H[1-6]$/.test(el.tagName)) score += 10;

      // 长度适中
      if (txt.length >= 4 && txt.length <= 22) score += 10;

      candidates.push({ txt, score });
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score);
      if (candidates[0].score > 0) return candidates[0].txt;
    }

    // 兜底 1：链接（跳过公司链接）
    for (const a of card.querySelectorAll('a')) {
      const cls = (a.className || '').toString();
      if (isCompanyClass(cls)) continue;
      if (a.closest && a.closest('[class*="company"],[class*="gongsi"]')) continue;
      const txt = (a.textContent || '').trim();
      if (txt.length >= 2 && txt.length <= 30 && !/^[\d(（¥￥]/.test(txt)) return txt;
    }

    // 兜底 2：heading
    const heading = card.querySelector('h1, h2, h3, h4, h5, h6');
    if (heading) {
      const txt = heading.textContent.trim();
      if (txt.length >= 2 && txt.length <= 40) return txt;
    }

    // 兜底 3：取卡片开头一段有意义文本
    const lines = fullText.split(/[\n\r]+/).filter(l => l.trim().length > 0);
    for (const line of lines) {
      const t = line.trim();
      if (t.length >= 2 && t.length <= 30 && !/^\d/.test(t)) return t;
    }

    return fullText.slice(0, 30).trim();
  },

  /** 从文本提取薪资 */
  _extractSalary(text) {
    for (const pattern of this.SALARY_PATTERNS) {
      const m = text.match(pattern);
      if (m) {
        // 找到完整薪资片段的起始位置，提取前后各10字符范围内的文本
        const idx = text.indexOf(m[0]);
        const start = Math.max(0, idx - 5);
        const end = Math.min(text.length, idx + m[0].length + 15);
        return text.slice(start, end).trim();
      }
    }
    return '';
  },

  /** 从卡片提取公司名 */
  _extractCompany(card, text) {
    // 1. 找链接
    const links = card.querySelectorAll('a');
    for (const a of links) {
      const txt = a.textContent.trim();
      if (txt.length >= 3 && txt.length <= 30 &&
          this.COMPANY_SUFFIX.some(s => txt.includes(s))) {
        return txt;
      }
    }

    // 2. 搜索文本中靠近"公司"后缀的前缀
    for (const suffix of this.COMPANY_SUFFIX) {
      const idx = text.indexOf(suffix);
      if (idx >= 0) {
        const before = text.slice(Math.max(0, idx - 30), idx + suffix.length);
        const words = before.split(/[\s\n\r·|｜]+/);
        for (const w of words) {
          const t = w.trim();
          if (t.length >= 3 && t.length <= 30 && t.includes(suffix)) return t;
        }
        return before.trim();
      }
    }

    // 3. 找带公司图标的元素
    const imgs = card.querySelectorAll('img');
    for (const img of imgs) {
      const alt = img.getAttribute('alt') || '';
      if (alt.length >= 2 && alt.length <= 30) return alt;
    }

    return '';
  },

  /** 从卡片提取工作地点 */
  _extractLocation(card, text) {
    for (const city of this.COMMON_CITIES) {
      const idx = text.indexOf(city);
      if (idx >= 0) {
        // 在匹配城市前后取20字符
        const start = Math.max(0, idx - 5);
        const end = Math.min(text.length, idx + city.length + 15);
        return text.slice(start, end).trim();
      }
    }
    return '';
  },

  /** 从卡片提取HR活跃度 */
  _extractHrStatus(card, text) {
    const patterns = [
      /刚刚(活跃|在线|回复)/,
      /今日(活跃|在线)/,
      /昨天(活跃|在线)/,
      /\d+天前(活跃|在线)/,
      /本周(活跃|在线)/,
      /\d+日内(活跃|在线)/,
      /在线/,
      /活跃/,
      /秒前/,
      /分钟前/,
      /小时前/,
    ];
    for (const p of patterns) {
      const m = text.match(p);
      if (m) return m[0];
    }
    return '';
  },

  /** 提取标签 */
  _extractTags(card) {
    const tags = [];
    // 找所有小标签元素（span/small/em/i 等含短文本的）
    const smallEls = card.querySelectorAll('span, small, em, i, label, .tag, [class*="tag"]');
    for (const el of smallEls) {
      const txt = el.textContent.trim();
      if (txt.length >= 2 && txt.length <= 15 &&
          !this.SALARY_PATTERNS.some(p => p.test(txt)) &&
          !this.COMMON_CITIES.some(c => txt.includes(c)) &&
          !this.COMPANY_SUFFIX.some(s => txt === s)) {
        tags.push(txt);
      }
    }
    return [...new Set(tags)].slice(0, 15);
  },

  // ==================== 求职类型判定 ====================

  /**
   * 判定岗位是「实习」还是「全职」
   *
   * 依据真实页面观察：
   *   实习岗位：薪资写成 `150-300元/天`，标签带 `4天/周` `3个月`，标题常含「实习生」
   *   全职岗位：薪资写成 `15-25K` `12-24K·14薪`，标签是 `经验不限` `1-3年` `本科`
   *
   * 判不出来返回 'unknown' —— 调用方对 unknown 一律放行（失败不误杀）
   */
  detectJobType({ title = '', salaryText = '', tags = [] } = {}) {
    const t = String(title);
    const s = String(salaryText);
    const tagStr = (tags || []).join(' ');

    // 1) 薪资单位是最硬的信号（日薪 = 实习，月薪/K = 全职）
    const unit = this.detectSalaryUnit(s);
    if (unit === 'day') return 'intern';
    if (unit === 'month') return 'fulltime';
    if (/[kK]/.test(s) && !/天/.test(s)) return 'fulltime';

    // 2) 标题
    if (/实习/.test(t)) return 'intern';

    // 3) 标签
    if (/\d+\s*天\s*\/\s*周/.test(tagStr)) return 'intern';
    if (/在校|应届/.test(tagStr)) return 'intern';
    if (/经验不限|\d+\s*[-~到]\s*\d+\s*年|\d+\s*年以[上下]/.test(tagStr)) return 'fulltime';

    return 'unknown';
  },

  // ==================== 工作经验 ====================

  /**
   * 从卡片标签里认出「工作经验」档位
   *
   * 实测（test/real-list-snapshot.html）标签原文就是「经验不限」「1-3年」这类，
   * 与 BOSS 筛选栏的档位文案一致，所以直接按文案匹配。
   *
   * 返回 { code, label, minYears } 或 null（认不出 → 调用方放行，失败不误杀）
   *
   * ★ 这里**绝不硬编码档位编码**（101/104…），一律从 EXPERIENCE_LEVELS 反查：
   *   早先版本把 '03'/'04' 这类两位码写死在本函数里，后来编码修正为三位码时
   *   没同步，导致 find 永远匹配不到 → 兜底判定全部返回 null。
   */
  detectExperience(tags, fullText) {
    const LEVELS = (typeof EXPERIENCE_LEVELS !== 'undefined') ? EXPERIENCE_LEVELS : null;
    if (!LEVELS) return null;

    const list = (tags || []).map(t => String(t).trim()).filter(Boolean);
    const s = String(fullText || '');

    // 按文案找档位（不依赖码值）
    const byLabel = (label) => {
      const lv = LEVELS.find(x => x.label === label);
      return lv ? { ...lv } : null;
    };
    /** 按「区间下界」选档位：取 minYears <= years 中最大的那个 */
    const byMinYears = (years) => {
      let best = null;
      for (const lv of LEVELS) {
        if (lv.minYears === null) continue;
        if (lv.minYears <= years && (!best || lv.minYears > best.minYears)) best = lv;
      }
      return best ? { ...best } : null;
    };

    // 1) 标签里精确等于某个档位文案 → 最可信
    for (const lv of LEVELS) {
      if (list.some(t => t === lv.label)) return { ...lv };
    }

    // 2) 标签里「包含」档位文案（标签可能带前后缀，如「需要1-3年」）
    //    长的文案优先，避免「1年以内」被「1-3年」抢先
    const byLen = [...LEVELS].sort((a, b) => b.label.length - a.label.length);
    for (const lv of byLen) {
      if (list.some(t => t.includes(lv.label))) return { ...lv };
    }

    // 3) 整卡文本兜底：只认「N-M年」「N年以上/以内」这类强格式，避免污染
    let m = s.match(/(\d+)\s*[-~到]\s*(\d+)\s*年/);
    if (m) return byMinYears(Number(m[1]));
    m = s.match(/(\d+)\s*年以内/);
    if (m) return byMinYears(0);          // 「1年以内」下界是 0
    m = s.match(/(\d+)\s*年以上/);
    if (m) return byMinYears(Number(m[1]));

    // 4) 特殊合并写法：真实页面出现过「在校/应届」（没有「生」字，包含匹配抓不到）
    if (/在校\s*\/\s*应届/.test(s) || /在校\s*应届/.test(s)) return byLabel('应届生');

    // 5) 最后按关键词认
    if (/经验不限/.test(s)) return byLabel('经验不限');
    if (/在校生/.test(s)) return byLabel('在校生');
    if (/应届生?/.test(s)) return byLabel('应届生');

    return null;
  },

  /**
   * 本次筛选允许的经验档位集合
   * 返回 Set<code>；未启用返回 null（表示不筛）
   *
   * ★ 只认档位表 EXPERIENCE_LEVELS 里真实存在的编码。
   *   配置若残留旧编码（例如旧版两位码 '01'），过滤后可能一个都不剩 ——
   *   这时必须按「不筛」处理，**绝不能变成「全杀」**。
   *   （混用两套编码会让所有卡片都判为「工作经验不符」，表现为一个岗都不显示）
   */
  allowedExperience(cfg) {
    const e = cfg && cfg.experience;
    if (!e || !e.enabled) return null;
    const vals = Array.isArray(e.values) ? e.values : [];
    const valid = (typeof EXPERIENCE_ORDER !== 'undefined')
      ? vals.filter(v => EXPERIENCE_ORDER.includes(v))
      : vals;
    if (valid.length === 0) return null;   // 一个合法档位都没有 = 不筛（避免把人全杀光）
    return new Set(valid);
  },

  /**
   * 这个岗位是否要「跳过地点检查」
   *
   * 只在 location.internOnly = true 时有意义：
   *   实习岗  → 检查地点（返回 false）
   *   全职岗  → 不限地点（返回 true）
   *   判不出  → 不限地点（返回 true，失败放行）
   *
   * ★ 判断岗位是否「实习」的顺序：
   *   1. 卡片自己判定出的 jobType === 'intern' → 是
   *   2. 判定为 'fulltime' → 不是
   *   3. 判不出（unknown）时，看本轮搜索是否已按「实习」筛选
   *      （URL 带 jobType=1902，或配置里就勾了「只要实习」）→ 视为实习
   *      否则视为「不是实习」，不限制地点。
   *   否则会出现：服务端筛出的实习岗因薪资解析失败被判 unknown，
   *   于是地点限制整个失效 —— 那就不符合「实习要本地」的初衷了。
   */
  skipLocationByJobType(card, cfg) {
    const loc = (cfg && cfg.location) || {};
    if (!loc.internOnly) return false;          // 没开「只限实习」→ 正常检查

    if (card.jobType === 'intern') return false;   // 实习 → 要检查
    if (card.jobType === 'fulltime') return true;  // 全职 → 不检查

    // unknown：看本轮搜索是否按实习筛选
    const serverIntern = cfg && cfg._serverJobType === '1902';
    const wantIntern = cfg && cfg.jobType && cfg.jobType.enabled && cfg.jobType.value === 'intern';
    if (serverIntern || wantIntern) return false;  // 本页就是实习岗 → 要检查

    return true;                                   // 真判不出 → 不限地点
  },

  // ==================== 薪资解析 ====================

  /**
   * 判断薪资文本的计价单位
   *
   * 真实页面上两种形态泾渭分明：
   *   实习 → `150-300元/天`   （单位 day，数值就是「元」）
   *   全职 → `15-25K` / `15000-25000元/月`（单位 month，数值归一成「千元/K」）
   * 判不出来一律返回 'unknown' —— 调用方对它放行，绝不误杀。
   */
  detectSalaryUnit(text) {
    const s = String(text || '');
    if (!s) return 'unknown';
    if (/\/\s*天|元\s*天|每天|日薪/.test(s)) return 'day';
    if (/\/\s*小时|每小时|时薪|元\s*\/\s*h/i.test(s)) return 'hour';
    if (/\/\s*月|每月|月薪/.test(s)) return 'month';
    if (/[kK]/.test(s) || /·\s*\d+\s*薪/.test(s)) return 'month';
    return 'unknown';
  },

  /**
   * 解析薪资文本 → { min, max, unit }
   *   unit='day'   → min/max 单位是「元/天」（150-300 就是 150、300）
   *   unit='month' → min/max 单位是「K/月」（15-25K 就是 15、25；15000-25000 会自动 /1000）
   */
  parseSalary(text) {
    if (!text) return { min: 0, max: 0, unit: 'unknown' };
    // ★ 兜底再归一化一次：外部（结果回放、离线分析）可能直接传原始文本过来
    const src = this.normalizePrivateChars(String(text));
    const clean = src.replace(/·\s*\d+\s*薪/g, '').replace(/\s+/g, '');
    const unit = this.detectSalaryUnit(clean);

    let min = 0, max = 0;
    const m = clean.match(/(\d+(?:\.\d+)?)\s*[kK千]?\s*[-~至到]\s*(\d+(?:\.\d+)?)\s*[kK千]?/);
    if (m) {
      min = parseFloat(m[1]);
      max = parseFloat(m[2]);
    } else {
      // 单值形态：`200元/天` / `25元/小时` / `8000元/月`
      // ★ 必须先确认单位，避免把 `5天/周` 这种标签里的数字当成薪资
      if (unit === 'day' || unit === 'hour' || unit === 'month') {
        const single = clean.match(/(\d+(?:\.\d+)?)\s*元?\s*\/?\s*(?:天|小时|月|日)/);
        if (single) min = max = parseFloat(single[1]);
      }
      // K 形态：`20K`
      if (!min) {
        const k = clean.match(/(\d+(?:\.\d+)?)\s*[kK千]/);
        if (k) min = max = parseFloat(k[1]);
      }
    }
    if (!min) return { min: 0, max: 0, unit };

    // 只有「月薪」需要把 15000 这种绝对值归一成 15（K）
    if (unit === 'month') {
      if (min > 1000) min = Math.round(min / 1000);
      if (max > 1000) max = Math.round(max / 1000);
    }
    return { min, max, unit };
  },

  /** 薪资单位的中文标签 */
  salaryUnitLabel(unit) {
    return { day: '元/天', month: 'K/月', hour: '元/小时', unknown: '未知' }[unit] || unit;
  },

  /**
   * 本次筛选应该用哪套薪资阈值
   *   salary.unit = 'auto'（默认）→ 跟随求职类型：实习=日薪、全职=月薪
   *   求职类型也没开 → 退回月薪
   */
  resolveSalaryUnit(cfg) {
    const s = (cfg && cfg.salary) || {};
    if (s.unit === 'day' || s.unit === 'month') return s.unit;
    const jt = cfg && cfg.jobType;
    if (jt && jt.enabled) return jt.value === 'intern' ? 'day' : 'month';
    return 'month';
  },

  /** 取某个单位的阈值；兼容 v2 旧结构 { min, max }（语义是 K/月） */
  salaryLimits(cfg, unit) {
    const s = (cfg && cfg.salary) || {};
    const bucket = s[unit];
    if (bucket && typeof bucket === 'object') {
      return { min: Number(bucket.min) || 0, max: Number(bucket.max) || 0 };
    }
    if (unit === 'month') return { min: Number(s.min) || 0, max: Number(s.max) || 0 };
    return { min: 0, max: 0 };
  },

  /**
   * 薪资是否通过（层1 硬过滤，位置在最后）
   *
   * 设计原则（沿用「失败一律放行」）：
   *   · 没填阈值           → 放行
   *   · 卡片薪资解析不出   → 放行（宁可多留，不可误杀）
   *   · 卡片薪资单位判不出 → 放行
   *   · 单位明确但不一致   → 淘汰（仅限「只认某一单位」的模式）
   *   · 单位一致           → 按上下限比对
   *
   * ★ unit = 'both'（默认）：日薪岗按 day 阈值、月薪岗按 month 阈值，**两套同时生效**。
   *   这样实习（元/天）和全职（K/月）可以各设一个区间，不用二选一。
   *   unit = 'day' / 'month' 保留旧语义：单位不符就直接淘汰。
   */
  checkSalary(card, cfg) {
    const s = (cfg && cfg.salary) || {};
    const sal = (card && card.salary) || {};
    const unit = sal.unit || 'unknown';

    if (!sal.min || sal.min <= 0) return { pass: true };        // 解析不出 → 放行
    if (unit === 'unknown') return { pass: true };              // 单位判不出 → 放行

    const mode = s.unit || 'both';

    // ---- both：按卡片自身的单位挑阈值，两套互不干扰 ----
    if (mode === 'both') {
      // 只处理日薪 / 月薪；时薪等其它单位不参与薪资筛选（失败放行）
      if (unit !== 'day' && unit !== 'month') return { pass: true };
      return this._compareSalary(sal, unit, this.salaryLimits(cfg, unit));
    }

    // ---- 单一单位模式（兼容旧配置 / 高级用法）----
    const wantUnit = this.resolveSalaryUnit(cfg);
    const lim = this.salaryLimits(cfg, wantUnit);
    if (lim.min <= 0 && lim.max <= 0) return { pass: true };

    if (unit !== wantUnit) {
      return {
        pass: false,
        reason: `薪资单位不符：${sal.min}${this.salaryUnitLabel(unit)}（要的是 ${this.salaryUnitLabel(wantUnit)}）`,
      };
    }
    return this._compareSalary(sal, unit, lim);
  },

  /**
   * 按阈值比对薪资区间；阈值全为 0 时放行
   *
   * 语义 = **区间有交集**（用户定的规则）：
   *   我的可接受区间 [lim.min, lim.max]  与  岗位给的区间 [sal.min, sal.max]
   *   只要**有重叠**就通过。
   *
   * 具体表现（以日薪下限 250、上限 400 为例）：
   *   200-250   → 通过（250 正好落在边界上，上限够到我的下限）
   *   150-200   → 淘汰（最高 200 < 我的下限 250）
   *   130-260   → 通过（区间包含 250）
   *   300-500   → 通过（比我要求的更好，不误杀）
   *   500-600   → 淘汰（最低 500 > 我的上限 400）
   *
   * 历史教训（这里改过两次，都翻过车）：
   *   · 用 sal.max < min 判断 → 200-250 因上限 250≥249 被放行，日薪筛选形同失效
   *   · 用 sal.min < min 判断 → 300-500 这种明显更好的岗位反而被误杀
   */
  _compareSalary(sal, unit, lim) {
    const { min, max } = lim || { min: 0, max: 0 };
    if (min <= 0 && max <= 0) return { pass: true };   // 该单位没设阈值 → 放行

    const uLabel = this.salaryUnitLabel(unit);
    const fmt = (v) => String(v);

    const salMin = Number(sal.min) > 0 ? Number(sal.min) : 0;
    const salMax = Number(sal.max) > 0 ? Number(sal.max) : salMin;

    const myMin = min > 0 ? min : 0;
    const myMax = max > 0 ? max : Infinity;

    // 岗位最高薪资都够不到我的下限 → 太低
    if (myMin > 0 && salMax < myMin) {
      return {
        pass: false,
        reason: `薪资低于下限：${fmt(salMin)}-${fmt(salMax)}${uLabel} 达不到 ${fmt(myMin)}${uLabel}`,
      };
    }
    // 岗位最低薪资已经超过我的上限 → 太高
    if (max > 0 && salMin > myMax) {
      return {
        pass: false,
        reason: `薪资高于上限：${fmt(salMin)}${uLabel} > ${fmt(myMax)}${uLabel}`,
      };
    }
    return { pass: true };
  },

  // ==================== 已沟通判定 ====================

  /**
   * 这个岗位是否已经沟通过
   *
   * 两个来源：
   *   1. card.applied —— 详情页 / 深度扫描抓到的「已投递 / 已沟通 / 继续沟通」标记
   *   2. cfg.appliedJobs —— 本插件投递成功后落盘的记录（含「已是沟通状态」的）
   *
   * ★ appliedJobs 现在存在 chrome.storage.local（见 storage.js 顶部说明），
   *   不再属于「配置」。调用方在跑筛选前需要把它挂到 config 上：
   *     config.appliedJobs = await BossStorage.getAppliedJobs()
   *   这里保持同步判定，避免把 filter 变成 async。
   *
   * ⚠️ 本地记录只覆盖「本插件投过的」。用户手动在 BOSS 上聊过的岗位
   *    本地是不知道的，需要开「详情页复核」才会被发现。
   */
  isContacted(card, cfg) {
    if (!card) return false;
    if (card.applied === true) return true;
    const list = (cfg && cfg.appliedJobs) || [];
    if (!list.length || !card.jobId) return false;
    return list.indexOf(card.jobId) >= 0;
  },

  /**
   * 把「已投递历史」挂到 config 上（供同步的 isContacted 使用）
   * 统一入口，避免各处忘记 hydrate。
   */
  async hydrateAppliedJobs(cfg) {
    if (!cfg) return cfg;
    try {
      cfg.appliedJobs = await BossStorage.getAppliedJobs();
    } catch (e) {
      cfg.appliedJobs = cfg.appliedJobs || [];
    }
    return cfg;
  },

  /**
   * 判断一家公司是否属于「外包 / 人力中介」
   *
   * 依据 utils/storage.js 里的两张表：
   *   OUTSOURCING_PATTERNS  —— 特征词（外包/劳务/派遣/人力资源…）
   *   OUTSOURCING_COMPANIES —— 知名外包公司名单
   *
   * ★ 只匹配**公司名**，不看 JD。判定刻意保守：
   *   宁可漏掉几个外包，也不要误杀正经公司（失败放行的老规矩）。
   *
   * @returns {string} 命中的词（用于展示淘汰原因）；未命中返回 ''
   */
  detectOutsourcing(company) {
    const name = String(company || '').trim();
    if (!name) return '';
    const upper = name.toUpperCase();

    const patterns = (typeof OUTSOURCING_PATTERNS !== 'undefined') ? OUTSOURCING_PATTERNS : [];
    for (const p of patterns) {
      if (upper.includes(String(p).toUpperCase())) return p;
    }

    const companies = (typeof OUTSOURCING_COMPANIES !== 'undefined') ? OUTSOURCING_COMPANIES : [];
    for (const c of companies) {
      if (upper.includes(String(c).toUpperCase())) return c;
    }
    return '';
  },

  /**
   * 判断一家公司是否属于「猎头 / 招聘中介」
   *
   * 依据 utils/storage.js 的 HEADHUNTER_* 两张表。
   * 与 detectOutsourcing 是**两套独立规则**，对应两个独立开关：
   *   外包 = 你去甲方驻场、合同签在外包公司
   *   猎头 = 中介替甲方招人，岗位其实是甲方的
   *
   * @returns {string} 命中的词；未命中返回 ''
   */
  detectHeadhunter(company) {
    const name = String(company || '').trim();
    if (!name) return '';
    const upper = name.toUpperCase();

    const patterns = (typeof HEADHUNTER_PATTERNS !== 'undefined') ? HEADHUNTER_PATTERNS : [];
    for (const p of patterns) {
      if (upper.includes(String(p).toUpperCase())) return p;
    }

    const companies = (typeof HEADHUNTER_COMPANIES !== 'undefined') ? HEADHUNTER_COMPANIES : [];
    for (const c of companies) {
      if (upper.includes(String(c).toUpperCase())) return c;
    }
    return '';
  },

  /**
   * 从卡片标签里认出「学历要求」档位
   *
   * 真实卡片的 tag-list 里就有「本科」「硕士」「大专」「学历不限」这类原文。
   * 返回 { code, label, rank } 或 null（认不出 → 调用方放行，失败不误杀）
   *
   * ★ 编码一律从 EDUCATION_LEVELS 反查，不硬编码（吃过经验档位写死码值的亏）。
   */
  detectEducation(tags, fullText) {
    const LEVELS = (typeof EDUCATION_LEVELS !== 'undefined') ? EDUCATION_LEVELS : null;
    if (!LEVELS) return null;

    const list = (tags || []).map(t => String(t).trim()).filter(Boolean);
    const s = String(fullText || '');

    // 1) 标签里精确等于某个档位文案
    for (const lv of LEVELS) {
      if (list.some(t => t === lv.label)) return { ...lv };
    }

    // 2) 标签里「包含」档位文案（长文案优先，避免「本科」被「本科及以上」之类的变体干扰）
    const byLen = [...LEVELS].sort((a, b) => b.label.length - a.label.length);
    for (const lv of byLen) {
      if (list.some(t => t.includes(lv.label))) return { ...lv };
    }

    // 3) 「X及以上」写法：取 X 对应的档位
    for (const lv of byLen) {
      if (new RegExp(lv.label.replace(/[/]/g, '\\/') + '\\s*及\\s*以\\s*上').test(s)) return { ...lv };
    }

    // 4) 整卡文本兜底：只认这几个明确的学历词，避免污染
    const byLen2 = [...LEVELS].filter(l => l.rank > 0).sort((a, b) => b.label.length - a.label.length);
    for (const lv of byLen2) {
      if (s.includes(lv.label)) return { ...lv };
    }
    if (/学历不限|不限学历/.test(s)) {
      const lv = LEVELS.find(x => x.code === 'none');
      return lv ? { ...lv } : null;
    }

    return null;
  },

  /**
   * 这个岗位的学历要求是否**高于**我的学历
   *
   * @param {object} card
   * @param {object} cfg
   * @returns {{pass:boolean, reason?:string, need?:object}}
   *   pass=true  → 放行（要求不高于我 / 不限 / 认不出）
   *   pass=false → 淘汰（要求高于我）
   */
  checkEducation(card, cfg) {
    const edu = (cfg && cfg.education) || {};
    if (!edu.enabled) return { pass: true };

    const LEVELS = (typeof EDUCATION_LEVELS !== 'undefined') ? EDUCATION_LEVELS : [];
    const mine = LEVELS.find(l => l.code === edu.level);
    if (!mine) return { pass: true };              // 我的学历没设/非法 → 不筛

    const need = card && card.education;
    if (!need || typeof need.rank !== 'number') return { pass: true };   // 认不出 → 放行
    if (need.rank <= 0) return { pass: true };                           // 学历不限 → 放行

    if (need.rank > mine.rank) {
      return {
        pass: false,
        need,
        reason: `学历要求过高：${need.label}（我的学历：${mine.label}）`,
      };
    }
    return { pass: true };
  },

  /**
   * 标题命中「非技术职能」黑名单？（产品/运营/销售/设计/测试…）
   *
   * 只匹配岗位标题。场景：用「agent开发」搜索时，BOSS 会按语义把
   * 「AI 产品经理」「ai运营」「AI 销售」也返回回来 —— 标题里带 AI，但职能不对口。
   *
   * @returns {string} 命中的词；未命中返回 ''
   */
  detectTitleBlocklist(title, cfg) {
    const bl = (cfg && cfg.titleBlocklist) || {};
    if (bl.enabled === false) return '';
    const t = String(title || '');
    if (!t) return '';

    const base = (typeof TITLE_BLOCKLIST !== 'undefined') ? TITLE_BLOCKLIST : [];
    const extra = Array.isArray(bl.extra) ? bl.extra.filter(Boolean) : [];
    // 长词优先：「产品经理」应优先于「经理」这类更短的词被记录
    const words = [...new Set([...base, ...extra])].sort((a, b) => b.length - a.length);

    for (const w of words) {
      if (t.includes(w)) return w;
    }
    return '';
  },

  /**
   * 标题命中了用户勾选要排除的技术栈？（Golang / Java / C++ …）
   *
   * @returns {object|null} 命中的技术栈定义；未命中返回 null
   */
  detectTechStack(title, cfg) {
    const ts = (cfg && cfg.techStackExclude) || {};
    if (!ts.enabled) return null;
    const picked = Array.isArray(ts.stacks) ? ts.stacks : [];
    if (!picked.length) return null;

    const t = String(title || '');
    if (!t) return null;
    const stacks = (typeof TECH_STACKS !== 'undefined') ? TECH_STACKS : [];
    for (const s of stacks) {
      if (!picked.includes(s.code)) continue;
      if (s.re.test(t)) return s;
    }
    return null;
  },

  /**
   * 从「搜索关键词」推导出用于匹配岗位名称的词
   *
   * 为什么需要：用户搜的是「agent开发」，但岗位标题往往只写「Agent Harness」
   * 「Agent 工程师」——拿「agent开发」整串去匹配标题一个都命中不了。
   *
   * 做法：去掉岗位后缀（开发 / 工程师 / 实习生 / 岗位 / 专员 / 经理 / 助理 / 方向），
   * 得到核心词再匹配。例如：
   *   「agent开发」   → 「agent开发」+「agent」
   *   「ai应用开发」  → 「ai应用开发」+「ai应用」
   * 原词和去后缀词**都会参与匹配**（任一命中即可）。
   *
   * @returns {string[]} 去重后的匹配词
   */
  deriveTitleKeywords(searchKeywords) {
    const SUFFIX = /(开发工程师|开发|工程师|研发|实习生|岗位|专员|经理|助理|方向|岗)$/;
    const out = [];
    for (const raw of (searchKeywords || [])) {
      const kw = String(raw || '').trim();
      if (!kw) continue;
      out.push(kw);
      // 反复剥后缀（「ai应用开发工程师」→「ai应用」）
      let core = kw;
      for (let i = 0; i < 3; i++) {
        const next = core.replace(SUFFIX, '').trim();
        if (!next || next === core) break;
        core = next;
      }
      if (core && core !== kw && core.length >= 2) out.push(core);
    }
    return [...new Set(out)];
  },

  /**
   * 本次筛选实际使用的关键词列表
   *
   * fromSearch=true（默认）时：搜索词（去后缀）+ 自定义补充词
   * fromSearch=false 时：只用自定义词（旧行为）
   *
   * @returns {{words:string[], fromSearch:boolean}}
   */
  resolveKeywordList(cfg) {
    const kw = (cfg && cfg.keywords) || {};
    const include = Array.isArray(kw.include) ? kw.include.filter(Boolean) : [];
    const search = Array.isArray(cfg && cfg.searchKeywords) ? cfg.searchKeywords.filter(Boolean) : [];

    if (kw.fromSearch === false) return { words: include, fromSearch: false };

    const derived = this.deriveTitleKeywords(search);
    // 合并：搜索词优先，自定义词作为补充
    const words = [...new Set([...derived, ...include])];
    return { words, fromSearch: true };
  },

  // ==================== HR活跃度 ====================

  parseHrActivity(text) {
    if (!text) return { level: 'unknown', score: 0 };
    if (/刚刚|在线|秒前|分钟前/.test(text)) return { level: 'today', score: 100, text };
    if (/今日/.test(text)) return { level: 'today', score: 90, text };
    if (/昨天|1天前/.test(text)) return { level: 'yesterday', score: 70, text };
    if (/2天前|3天前|3日|三天内/.test(text)) return { level: 'three_days', score: 50, text };
    if (/本周|一周内|7天/.test(text)) return { level: 'week', score: 30, text };
    if (/半月|两周|14天|月内/.test(text)) return { level: 'month', score: 10, text };
    if (/活跃/.test(text)) return { level: 'active', score: 40, text };
    return { level: 'unknown', score: 0, text };
  },

  // ==================== 筛选逻辑 ====================

  filter(cards) {
    const cfg = this.config;
    if (!cfg || !cfg.enabled) {
      cards.forEach(c => { c.matched = true; c.matchReason = ''; c.needsDeepScan = false; });
      return cards;
    }
    cards.forEach(card => {
      card.matched = true;
      card.matchReason = '';
      card.needsDeepScan = false;
      this.applyFilter(card, cfg);
    });
    return cards;
  },

  /**
   * 筛选分两层：
   *   层1 — 卡片级硬过滤：已沟通/排除词/排除公司/排除外包/HR/地点/薪资（卡片文本即可判定）
   *   层2 — 关键词匹配：卡片文本命中 → 直接匹配；未命中 → needsDeepScan=true（等深度扫描读JD后再判）
   */
  applyFilter(card, cfg) {
    // ---- 层1：卡片级硬过滤（不通过直接淘汰，不需要深度扫描）----

    // -1. 卡片本身无效：拿不到真正的岗位详情链接。
    //     某些页面上 `[class*="job-card"]` 会误命中详情面板 / 推荐位 / 导航入口，
    //     解析出来的 jobId 是「标题_公司」拼的、链接是空或 javascript:;，
    //     这种必须直接淘汰，否则会污染筛选结果。
    //     判定放宽到「含 /job_detail/ 且不是 javascript:」，避免误杀 URL 编码的链接。
    {
      const u = String(card.jobDetailUrl || '');
      const urlOk = /\/job_detail\//.test(u) && !/^javascript:/i.test(u);
      if (!urlOk) {
        card.matched = false;
        card.matchReason = '无效卡片（不是岗位详情链接）';
        return;
      }
    }

    // 0. 已沟通过（默认开）：搜索推荐很容易反复推同一批岗位，先剔掉聊过的
    if (cfg.skipContacted !== false && this.isContacted(card, cfg)) {
      card.matched = false;
      card.matchReason = card.applied === true ? '已沟通过（页面已标记）' : '已沟通过（本地投递记录）';
      return;
    }

    // 1. 排除关键词
    if (cfg.keywords.exclude.length > 0) {
      const excluded = cfg.keywords.exclude.some(kw =>
        card.allText.includes(kw.toLowerCase())
      );
      if (excluded) {
        card.matched = false;
        card.matchReason = `排除关键词: ${cfg.keywords.exclude.join(', ')}`;
        return;
      }
    }

    // 2. 排除公司
    if (cfg.companyBlacklist && cfg.companyBlacklist.length > 0) {
      const blacklisted = cfg.companyBlacklist.some(b =>
        card.company.toLowerCase().includes(b.toLowerCase())
      );
      if (blacklisted) {
        card.matched = false;
        card.matchReason = `排除公司: ${cfg.companyBlacklist.join(', ')}`;
        return;
      }
    }

    // 2.1 排除外包 / 人力中介公司（默认开）
    //     只认公司名，命中特征词或知名外包名单即淘汰。
    if (cfg.excludeOutsourcing !== false) {
      const hit = this.detectOutsourcing(card.company);
      if (hit) {
        card.matched = false;
        card.matchReason = `排除外包公司: ${card.company}（命中「${hit}」）`;
        return;
      }
    }

    // 2.2 过滤猎头 / 招聘中介（默认开，独立于上面的外包开关）
    if (cfg.excludeHeadhunter !== false) {
      const hit = this.detectHeadhunter(card.company);
      if (hit) {
        card.matched = false;
        card.matchReason = `过滤猎头: ${card.company}（命中「${hit}」）`;
        return;
      }
    }

    // 2.3 非技术职能黑名单（默认开，只看标题）
    //     用「agent开发」搜 BOSS 会把「AI 产品经理」「ai运营」也带回来 —— 职能不对口
    {
      const hit = this.detectTitleBlocklist(card.title, cfg);
      if (hit) {
        card.matched = false;
        card.matchReason = `职能不符: ${card.title}（命中「${hit}」）`;
        return;
      }
    }

    // 2.4 技术栈排除（默认关，只看标题，由用户在设置里勾选）
    {
      const st = this.detectTechStack(card.title, cfg);
      if (st) {
        card.matched = false;
        card.matchReason = `技术栈不符: ${card.title}（命中「${st.label}」）`;
        return;
      }
    }

    // 2.6 求职类型（实习 / 全职）
    //     只认「判定出来的类型」，判不出来（unknown）一律放行，避免误杀。
    //     ★ 若本轮搜索 URL 已带 jobType 参数（BOSS 服务端已按该类型筛过），
    //       本地判定降级为「只记录不淘汰」——否则 BOSS 把实习岗写成月薪时会被整页误杀。
    if (cfg.jobType && cfg.jobType.enabled) {
      const want = cfg.jobType.value;   // 'intern' | 'fulltime'
      const got = card.jobType;
      const serverScreened = !!cfg._serverJobType;   // 服务端已按该类型筛选
      card.serverScreenedJobType = serverScreened;
      if (!serverScreened && got && got !== 'unknown' && got !== want) {
        card.matched = false;
        card.matchReason = want === 'intern'
          ? `不是实习岗（判定为${got === 'fulltime' ? '全职' : got}）`
          : `不是全职岗（判定为${got === 'intern' ? '实习' : got}）`;
        return;
      }
    }

    // 2.7 工作经验（默认只留「无经验要求 / 1年以内」，排除 1-3年 及以上）
    //     ★ 沿用「失败一律放行」：认不出档位 → 放行，绝不误杀。
    //     ★ 本轮搜索 URL 已带 experience 参数时（服务端已筛过），本地降级为只记录不淘汰。
    const expAllowed = this.allowedExperience(cfg);
    if (expAllowed) {
      const lv = card.experience;
      const serverScreened = !!cfg._serverExperience;
      card.serverScreenedExperience = serverScreened;
      if (!serverScreened && lv && !expAllowed.has(lv.code)) {
        card.matched = false;
        card.matchReason = `工作经验不符: ${lv.label}（只要 ${[...expAllowed]
          .map(c => ((typeof EXPERIENCE_BY_CODE !== 'undefined' && EXPERIENCE_BY_CODE[c]) || {}).label || c)
          .join('/')}）`;
        return;
      }
    }

    // 2.8 学历要求：只要「要求高于我学历」的岗位才淘汰
    //     岗位写「学历不限」或认不出学历 → 放行（失败不误杀）
    if (cfg.education && cfg.education.enabled) {
      const r = this.checkEducation(card, cfg);
      if (!r.pass) {
        card.matched = false;
        card.matchReason = r.reason;
        return;
      }
    }

    // 3. HR活跃度
    //    关键：解析不出活跃度时「失败放行」，而不是「失败淘汰」。
    //    列表页 HR 活跃度往往只是个图标（.boss-online-icon），拿不到文字就会是 unknown，
    //    如果按 unknown 淘汰，会导致整页岗位被清空（曾经的 0 匹配事故就是这么来的）。
    if (cfg.hrActivity.enabled && cfg.hrActivity.minLevel !== 'any') {
      const levels = { today: 90, three_days: 50, week: 30, any: 0 };
      const required = levels[cfg.hrActivity.minLevel] || 0;
      const unknown = !card.hrActivity || card.hrActivity.level === 'unknown';
      if (!unknown && card.hrActivity.score < required) {
        card.matched = false;
        card.matchReason = `HR活跃度不足: ${card.hrActivity.level}`;
        return;
      }
    }

    // 4. 工作地点
    //    ★ internOnly：地点限制只对**实习岗**生效，全职岗不限地点
    //      （实习要通勤必须本地；全职可以投外地/远程）
    if (cfg.location.enabled && cfg.location.cities.length > 0) {
      if (this.skipLocationByJobType(card, cfg)) {
        // 该岗位不需要检查地点 → 跳过整段
        card.locationExempt = true;
      } else {
        const cityMatch = cfg.location.cities.some(c =>
          card.location.includes(c)
        );
        if (!cityMatch) {
          card.matched = false;
          card.matchReason = `地点不匹配: ${cfg.location.cities.join(', ')}`;
          return;
        }
        if (cfg.location.districts.length > 0) {
          const districtMatch = cfg.location.districts.some(d =>
            card.location.includes(d)
          );
          if (!districtMatch) {
            card.matched = false;
            card.matchReason = `区域不匹配: ${cfg.location.districts.join(', ')}`;
            return;
          }
        }
      }
    }

    // 5. 薪资范围（单位感知：实习按 元/天，全职按 K/月）
    if (cfg.salary && cfg.salary.enabled) {
      const r = this.checkSalary(card, cfg);
      if (!r.pass) {
        card.matched = false;
        card.matchReason = r.reason;
        return;
      }
    }

    // ---- 层2：关键词匹配 ----
    //
    // ★ fromSearch（默认开）：用「搜索关键词」（去岗位后缀）+ 自定义补充词
    //   作为匹配词，不用再单独维护一份岗位关键词。
    //   注意：fromSearch 只改变**词源**，不改变匹配范围 ——
    //   是否只看标题仍由 titleOnly 决定，否则会连带废掉「读 JD 复核」。

    const keywordInfo = this.resolveKeywordList(cfg);
    const kws = keywordInfo.words;

    if (kws.length > 0) {
      const mode = cfg.keywords.mode;
      const titleOnly = cfg.keywords.titleOnly === true;
      const scope = titleOnly ? String(card.title || '').toLowerCase() : card.allText;

      let cardHasKeyword = false;
      if (mode === 'and') {
        cardHasKeyword = kws.every(kw => scope.includes(kw.toLowerCase()));
      } else {
        cardHasKeyword = kws.some(kw => scope.includes(kw.toLowerCase()));
      }

      if (cardHasKeyword) {
        card.matched = true;
        card.matchReason = titleOnly ? '标题关键词命中' : '卡片关键词命中';
      } else {
        card.matched = false;
        // titleOnly 时不再深扫；否则标记待深扫，用同样的词去匹配 JD
        card.needsDeepScan = !titleOnly;
        card.matchReason = titleOnly
          ? `岗位名称不含关键词: ${kws.join('/')}`
          : '待深度扫描(JD关键词)';
      }
    } else {
      // 没设关键词，层1全过就算匹配
      card.matched = true;
      card.matchReason = '';
    }
  },

  /**
   * 深度扫描后重新评估关键词（JD文本已追加到 card.allText）
   */
  recheckKeywords(card, cfg) {
    if (!card.needsDeepScan) return; // 不需要重查
    card.needsDeepScan = false;

    const keywordInfo = this.resolveKeywordList(cfg);
    const kws = keywordInfo.words;

    if (kws.length === 0) {
      card.matched = true;
      card.matchReason = '';
      return;
    }

    const mode = cfg.keywords.mode;
    let jdHasKeyword = false;
    if (mode === 'and') {
      jdHasKeyword = kws.every(kw =>
        card.allText.includes(kw.toLowerCase())
      );
    } else {
      jdHasKeyword = kws.some(kw =>
        card.allText.includes(kw.toLowerCase())
      );
    }

    if (jdHasKeyword) {
      card.matched = true;
      card.matchReason = 'JD关键词命中 ✅';
    } else {
      card.matched = false;
      card.matchReason = 'JD无关键词';
    }
  },

  // ==================== 通用工具 ====================

  query(selectors, parent = document) {
    const arr = Array.isArray(selectors) ? selectors : [selectors];
    for (const sel of arr) {
      try {
        const el = parent.querySelector(sel);
        if (el) return el;
      } catch(e) {}
    }
    return null;
  },

  queryAll(selectors, parent = document) {
    const arr = Array.isArray(selectors) ? selectors : [selectors];
    for (const sel of arr) {
      try {
        const els = parent.querySelectorAll(sel);
        if (els && els.length > 0) return Array.from(els);
      } catch(e) {}
    }
    return [];
  },

  getText(selectors, parent = document) {
    const el = this.query(selectors, parent);
    // ★ 统一还原私用区数字：标签、薪资、甚至「3天前」这类文本里都可能是私用区字符
    return el ? this.normalizePrivateChars(el.textContent).trim() : '';
  },

  /** 多选择器取所有命中元素的文本数组（去重、去空） */
  _pickAllText(selectors, parent = document) {
    const out = [];
    for (const sel of selectors) {
      let els;
      try { els = parent.querySelectorAll(sel); } catch (e) { continue; }
      if (!els || els.length === 0) continue;
      els.forEach(el => {
        const t = this.normalizePrivateChars(el.textContent || '').trim();
        if (t && t.length <= 20) out.push(t);
      });
      if (out.length > 0) break;   // 命中就不再尝试后面的选择器
    }
    return [...new Set(out)].slice(0, 15);
  },
};
