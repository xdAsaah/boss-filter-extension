/**
 * JD深度扫描器 — 抓取完整职位描述用于关键词复核
 *
 * 【重要设计变更】
 * 旧实现是「点击卡片 → 等详情面板渲染 → 读文本 → 关面板」。
 * 实测在真实 BOSS 列表页上这条路走不通：卡片里的 <a class="job-name">
 * 是普通链接，点下去会直接跳转到详情页（当前页面上下文被销毁），
 * 面板根本不会出现。
 *
 * 新实现改用 fetch 直接拉取岗位详情页 HTML，再用 DOMParser 解析。
 * 优点：
 *   1. 不点击、不跳转、不丢列表状态
 *   2. 每个岗位一次请求，速度快且稳定
 *   3. 顺带能读到详情页的「已投递」标记，避免重复投递
 *
 * 已验证的详情页结构：
 *   职位描述正文 → .job-sec-text
 *   沟通按钮     → a.btn.btn-startchat（文字「立即沟通」）
 *   已投递标记   → .side-popper（文字「已投递」）
 */
const BossJdScanner = {
  isRunning: false,
  stopRequested: false,
  scannedCount: 0,
  totalCount: 0,
  onProgress: null,
  onComplete: null,

  /** 详情页 JD 内容选择器（已用真实页面验证过） */
  JD_SELECTORS: [
    '.job-sec-text',
    '.job-detail-section .text',
    '.job-detail .text',
    '.job-sec .text',
    '.job-detail',
  ],

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  },

  /** 请求间隔：读文本比投递轻，间隔可以短一些但要随机 */
  randomInterval() {
    // 读 JD 是高频请求，最容易触发风控 → 走全局节奏
    try {
      if (typeof BossPacer !== 'undefined' && BossPacer) {
        const v = BossPacer.ms('scan', null);
        if (v !== null) return v;
      }
    } catch (e) {}
    return 800 + Math.floor(Math.random() * 900);
  },

  /** 把卡片上的相对链接补成完整 URL */
  absoluteUrl(card) {
    if (card.jobDetailUrl) return card.jobDetailUrl;
    if (card.el) {
      const a = card.el.querySelector('a[href*="job_detail"]');
      if (a && a.href) return a.href;
    }
    return '';
  },

  /**
   * 拉取并解析一个岗位详情页
   * @returns {{text:string, applied:boolean, doc:Document|null, error?:string}}
   */
  async fetchDetail(url) {
    try {
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) return { text: '', applied: false, doc: null, error: 'HTTP ' + res.status };
      const html = await res.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');

      let text = '';
      for (const sel of this.JD_SELECTORS) {
        const el = doc.querySelector(sel);
        if (el) {
          const t = (el.textContent || '').trim();
          if (t.length > text.length) text = t;
        }
        if (text.length > 50) break;
      }

      // 是否已投递
      let applied = false;
      const flag = doc.querySelector('.side-popper, .has-chatted, [class*="applied"]');
      if (flag && /已投递|已沟通/.test(flag.textContent || '')) applied = true;
      // 详情页里也可能出现「继续沟通」= 已经聊过
      const btn = doc.querySelector('a.btn-startchat, .btn-startchat');
      if (btn && /继续沟通/.test(btn.textContent || '')) applied = true;

      return { text, applied, doc };
    } catch (e) {
      return { text: '', applied: false, doc: null, error: e.message };
    }
  },

  /** 在主文档里提取 JD（兼容旧接口，兜底用） */
  extractJdText() {
    for (const sel of this.JD_SELECTORS) {
      try {
        const el = document.querySelector(sel);
        if (el) {
          const t = (el.textContent || '').trim();
          if (t.length > 30) return t;
        }
      } catch (e) {}
    }
    return '';
  },

  /**
   * 主扫描流程
   * @param {Array} cards     要扫描的卡片（需含 jobDetailUrl / el）
   * @param {Function} progressCb (index, total, title, msg)
   * @param {Function} completeCb (scanned, total, newMatches)
   */
  async deepScan(cards, progressCb, completeCb) {
    if (this.isRunning) return;

    this.isRunning = true;
    this.stopRequested = false;
    this.scannedCount = 0;
    this.totalCount = cards.length;
    this.onProgress = progressCb;
    this.onComplete = completeCb;

    const newMatches = [];
    const total = cards.length;
    const cfg = BossFilter.config;

    for (let i = 0; i < cards.length; i++) {
      if (this.stopRequested) break;

      const card = cards[i];
      const url = this.absoluteUrl(card);

      if (!url) {
        this._notify('progress', i + 1, total, card.title, 'skip:无详情链接');
        this.scannedCount++;
        continue;
      }

      this._notify('progress', i + 1, total, card.title, '拉取 JD...');

      const detail = await this.fetchDetail(url);

      if (detail.error) {
        // 拉取失败：不改判，保留原状态（失败放行，避免误杀）
        this._notify('progress', i + 1, total, card.title, 'fail:' + detail.error);
      } else {
        card.applied = detail.applied;

        // ★ 详情页说「已投递 / 继续沟通」→ 直接判为已沟通，不再进结果
        //   （applyFilter 是在深扫之前跑的，这里发现的信息必须回填一次）
        if (card.applied && cfg && cfg.skipContacted !== false) {
          card.matched = false;
          card.needsDeepScan = false;
          card.matchReason = '已沟通过（详情页标记）';
          this._notify('progress', i + 1, total, card.title, '已沟通过 → 跳过');
          this.scannedCount++;
          if (i < cards.length - 1 && !this.stopRequested) {
            await this.sleep(this.randomInterval());
          }
          continue;
        }

        if (detail.text && detail.text.length > 30) {
          card.jdText = detail.text;
          // JD 文本并入匹配范围（只加一次）
          if (!card.allText.includes(detail.text.slice(0, 40).toLowerCase())) {
            card.allText = `${card.allText} ${detail.text.toLowerCase()}`;
          }

          const before = card.matched;
          BossFilter.recheckKeywords(card, cfg);

          if (!before && card.matched) {
            newMatches.push(card);
            this._notify('progress', i + 1, total, card.title, '✅ JD 命中关键词！');
          } else if (card.matched) {
            this._notify('progress', i + 1, total, card.title, '已匹配(JD已确认)');
          } else {
            this._notify('progress', i + 1, total, card.title, 'JD 无关键词');
          }
        } else {
          // 拿不到 JD 正文：不判死，保持原结果
          card.needsDeepScan = false;
          this._notify('progress', i + 1, total, card.title, 'skip:无 JD 正文');
        }
      }

      this.scannedCount++;

      if (i < cards.length - 1 && !this.stopRequested) {
        await this.sleep(this.randomInterval());
      }
    }

    this.isRunning = false;
    this._notify('complete', this.scannedCount, total, newMatches);
  },

  /** 只扫描「卡片没命中关键词、需要读 JD 复核」的岗位 */
  async scanUnmatched(cards, progressCb, completeCb) {
    const toScan = cards.filter(c => c.needsDeepScan);
    if (toScan.length === 0) {
      if (completeCb) completeCb(0, 0, []);
      return;
    }
    return this.deepScan(toScan, progressCb, completeCb);
  },

  /**
   * 只做「是否已沟通」复核 —— 不读 JD、不改匹配结果
   *
   * 为什么必须走详情页：
   *   BOSS 搜索结果列表的卡片上**没有任何已沟通标记**
   *   （真实快照里卡片只有 job-card-box/job-name/job-salary/boss-name…），
   *   「已投递 / 继续沟通」只存在于详情页。所以想覆盖「用户手动聊过的岗位」，
   *   只能逐条拉详情页。本地投递记录（appliedJobs）是零成本的，但只覆盖插件自己投过的。
   *
   * @param {Array}    cards      待复核卡片（需含 jobDetailUrl 或 el）
   * @param {Function} progressCb (index, total, title, state)
   * @param {Function} completeCb (scanned, total, contactedCards)
   * @returns {Promise<Array>} 判定为「已沟通」的卡片
   */
  async verifyApplied(cards, progressCb, completeCb) {
    const list = (cards || []).filter(Boolean);
    const contacted = [];
    let scanned = 0;

    this.stopRequested = false;

    for (let i = 0; i < list.length; i++) {
      if (this.stopRequested) break;

      const card = list[i];
      const url = this.absoluteUrl(card);
      if (!url) {
        scanned++;
        if (progressCb) progressCb(i + 1, list.length, card.title, 'skip:无详情链接');
        continue;
      }

      const detail = await this.fetchDetail(url);
      if (detail.error) {
        // 拉取失败：保持原判（失败放行，绝不能因为网络问题把岗位误杀）
        if (progressCb) progressCb(i + 1, list.length, card.title, 'fail:' + detail.error);
      } else {
        card.applied = !!detail.applied;
        if (card.applied) contacted.push(card);
        if (progressCb) progressCb(i + 1, list.length, card.title, card.applied ? '已沟通' : '未沟通');
      }

      scanned++;
      if (i < list.length - 1 && !this.stopRequested) {
        await this.sleep(this.randomInterval());
      }
    }

    if (completeCb) completeCb(scanned, list.length, contacted);
    return contacted;
  },

  /** 扫描全部卡片（JD 全量复核） */
  async scanAll(cards, progressCb, completeCb) {
    return this.deepScan(cards.slice(), progressCb, completeCb);
  },

  stop() {
    this.stopRequested = true;
  },

  _notify(type, ...args) {
    if (type === 'progress' && this.onProgress) {
      this.onProgress(...args);
    } else if (type === 'complete' && this.onComplete) {
      this.onComplete(...args);
    }
  }
};
