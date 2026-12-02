/**
 * BOSS批量投递执行器
 *
 * 选择器参考 JobPilot 海投助手：
 *   CHAT_BTN:    a.op-btn-chat
 *   CHAT_INPUT:  #chat-input
 *   SEND_BUTTON: .btn-send
 *   CONFIRM_SEND: span.btn-sure-v2
 */
const BossApply = {
  config: null,
  isRunning: false,
  stopRequested: false,
  appliedCount: 0,
  totalCount: 0,
  onProgress: null,
  onComplete: null,

  /** 选择器配置（与filter.js保持一致） */
  SELECTORS: {
    // 列表页的沟通按钮（新版本列表页可能直接有沟通按钮）
    listChatBtn: [
      'a.op-btn-chat',
      '[class*="op-btn-chat"]'
    ],
    // 详情页的"立即沟通"按钮
    detailChatBtn: [
      'a.btn-startchat',
      '.btn-startchat',
      'a.op-btn-chat',
      '[class*="start-chat"]'
    ],
    // 沟通弹窗/页面加载后的聊天输入框
    chatInput: [
      '#chat-input',
      '.chat-input textarea',
      '[class*="chat-input"] textarea',
      'textarea[placeholder*="请输入"]',
      'textarea[placeholder*="消息"]',
      '[contenteditable="true"]'
    ],
    // 发送按钮
    sendBtn: [
      '.btn-send',
      '[class*="btn-send"]',
      'button:contains("发送")',
      '.send-btn'
    ],
    // "确认发送" 按钮（部分页面要求二次确认）
    confirmBtn: [
      'span.btn-sure-v2',
      '.btn-sure-v2',
      '[class*="sure-v2"]',
      'span:contains("确认")'
    ],
    // 弹窗关闭按钮
    closeBtn: [
      '.dialog-close',
      '[class*="dialog"] .icon-close',
      '[class*="close"]'
    ],
    // 弹窗遮罩
    dialogMask: [
      '.dialog-mask',
      '[class*="mask"]',
      '[class*="overlay"]'
    ],
    // 详情面板
    detailPanel: [
      '.job-detail',
      '.dialog-container',
      '[class*="job-detail"]',
      '.side-detail',
      '.job-banner'
    ],
    // 限制提示（"今日沟通人数已达上限"）
    limitHint: [
      'p:contains("已达上限")',
      'p:contains("上限")',
      '[class*="limit"]'
    ]
  },

  /** 初始化 */
  async init() {
    this.config = await BossStorage.getConfig();
  },

  /** 延时 */
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  },

  /** 可中断等待：点「停止」后 200ms 内就醒，不用等完整间隔 */
  async _sleepOrStop(ms) {
    try {
      if (typeof BossPacer !== 'undefined' && BossPacer && BossPacer.sleepInterruptible) {
        return await BossPacer.sleepInterruptible(ms, () => this.stopRequested);
      }
    } catch (e) { }
    return await this.sleep(ms);
  },

  randomInterval() {
    // ★ 优先用全局节奏（防风控）；自定义模式下回落到 intervalMin/Max
    try {
      if (typeof BossPacer !== 'undefined' && BossPacer) {
        const v = BossPacer.ms('apply', null);
        if (v !== null) return v;
      }
    } catch (e) {}

    const min = (this.config.apply.intervalMin || 1) * 1000;
    const max = (this.config.apply.intervalMax || 1) * 1000;
    return Math.floor(Math.random() * (max - min + 1)) + min;
  },

  /** 通用安全查询 */
  query(selectors, parent = document) {
    const arr = Array.isArray(selectors) ? selectors : [selectors];
    for (const sel of arr) {
      try {
        const el = parent.querySelector(sel);
        if (el && this._isVisible(el)) return el;
      } catch(e) {}
    }
    return null;
  },

  _isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' &&
           style.visibility !== 'hidden' &&
           style.opacity !== '0' &&
           el.offsetWidth > 0 &&
           el.offsetHeight > 0;
  },

  /** 查找聊天输入框 */
  findChatInput() {
    return this.query(this.SELECTORS.chatInput);
  },

  /** 查找发送按钮 */
  findSendButton() {
    return this.query(this.SELECTORS.sendBtn);
  },

  /** 查找确认按钮（部分页面需要二次确认） */
  findConfirmButton() {
    return this.query(this.SELECTORS.confirmBtn);
  },

  /** 在卡片中找可点击的目标元素（链�接/按钮） */
  _findClickableTarget(cardEl) {
    // 1. 找岗位标题链接
    const links = cardEl.querySelectorAll('a');
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const ka = a.getAttribute('ka') || '';
      if (/job_detail|jobdetail/i.test(href) || ka.startsWith('job_detail')) {
        return a;
      }
    }
    // 2. 找任何有意义的链接（非纯数字/金额）
    for (const a of links) {
      const txt = a.textContent.trim();
      if (txt.length >= 2 && !/^\d/.test(txt)) return a;
    }
    // 3. 找 job-title/job-name 类名的元素
    const titleEl = cardEl.querySelector('[class*="job-name"], [class*="job-title"], [class*="jobName"]');
    if (titleEl) return titleEl;
    // 4. 直接点卡片本身
    return cardEl;
  },

  /** 查找"立即沟通"按钮 */
  findDetailChatBtn() {
    return this.query(this.SELECTORS.detailChatBtn);
  },

  /** 批量投递入口 */
  async batchApply(cards, progressCb, completeCb) {
    if (this.isRunning) {
      console.warn('[BossApply] 已有投递任务在运行');
      return;
    }

    await this.init();
    this.isRunning = true;
    this.stopRequested = false;
    this.appliedCount = 0;
    // maxPerSession <= 0 视为不限，全部投完
    const cap = Number(this.config.apply.maxPerSession) || 0;
    this.totalCount = cap > 0 ? Math.min(cards.length, cap) : cards.length;
    this.onProgress = progressCb;
    this.onComplete = completeCb;

    const toApply = cards.slice(0, this.totalCount);

    for (let i = 0; i < toApply.length; i++) {
      if (this.stopRequested) {
        this._notify('stopped');
        break;
      }

      const card = toApply[i];
      this._notify('progress', i + 1, this.totalCount, card.title, 'processing');

      try {
        // 检查是否已投递
        const applied = await BossStorage.isApplied(card.jobId);
        if (applied) {
          this._notify('progress', i + 1, this.totalCount, card.title, 'skipped');
          continue;
        }

        // 检查每日上限提示
        if (this.checkDailyLimit()) {
          this._notify('progress', i + 1, this.totalCount, card.title, 'failed:今日沟通上限');
          this.stopRequested = true;
          break;
        }

        // 执行单岗位投递
        const result = await this.applyOne(card);
        if (result.success) {
          await BossStorage.addAppliedJob(card.jobId);
          this.appliedCount++;
          this._notify('progress', i + 1, this.totalCount, card.title, 'applied');
        } else {
          this._notify('progress', i + 1, this.totalCount, card.title, 'failed:' + result.reason);
        }
      } catch(e) {
        this._notify('progress', i + 1, this.totalCount, card.title, 'error:' + e.message);
      }

      // 随机间隔
      if (i < toApply.length - 1 && !this.stopRequested) {
        await this._sleepOrStop(this.randomInterval());
      }
    }

    this.isRunning = false;
    this._notify('complete', this.appliedCount, this.totalCount);
  },

  /** 检查是否触发每日沟通上限 */
  checkDailyLimit() {
    const text = document.body.textContent || '';
    return /今日沟通人数已达上限|已达上限|明天再试/.test(text);
  },

  // ---------- chrome.storage.local 小工具 ----------
  _storageGet(keys) {
    return new Promise(r => { try { chrome.storage.local.get(keys, r); } catch (e) { r({}); } });
  },
  _storageSet(obj) {
    return new Promise(r => { try { chrome.storage.local.set(obj, r); } catch (e) { r(); } });
  },
  _storageRemove(keys) {
    return new Promise(r => { try { chrome.storage.local.remove(keys, r); } catch (e) { r(); } });
  },

  /** 取出岗位详情链接 */
  _detailUrl(card) {
    if (card.jobDetailUrl) return card.jobDetailUrl;
    if (card.el) {
      const a = card.el.querySelector('a[href*="job_detail"]');
      if (a && a.href) return a.href;
    }
    return '';
  },

  /**
   * 投递单个岗位
   *
   * 真实页面限制：列表卡片的「立即沟通」按钮不存在，
   * 卡片点击也不会展开页内详情，必须先进入 /job_detail/xxx.html。
   * 所以这里采用「开新标签页 + chrome.storage 交接任务」的方式，
   * 由 content/detail-apply.js 在详情页完成实际点击。
   */
  async applyOne(card) {
    const url = this._detailUrl(card);
    if (!url) return { success: false, reason: '找不到岗位详情链接' };

    const DetailApply = window.BossDetailApply;
    const TASK_KEY = DetailApply ? DetailApply.TASK_KEY : '_bossApplyTask';
    const RESULT_KEY = DetailApply ? DetailApply.RESULT_KEY : '_bossApplyResult';
    const ACK_KEY = DetailApply ? DetailApply.ACK_KEY : '_bossApplyAck';

    // 清掉上一次的任务/结果/心跳，避免读到脏数据
    await this._storageRemove([RESULT_KEY, ACK_KEY]);

    // 下发任务
    await this._storageSet({
      [TASK_KEY]: {
        jobId: card.jobId,
        url,
        greeting: this.config.apply.greeting,
        autoClose: true,
        ts: Date.now(),
      }
    });

    const win = window.open(url, '_blank');
    if (!win) {
      await this._storageRemove([TASK_KEY]);
      return { success: false, reason: '新标签页被拦截，请允许本网站弹出窗口' };
    }

    // 尽量让详情页在前台执行：后台标签的定时器会被浏览器节流甚至丢弃，
    // 这正是「详情页一直不写回结果」的常见原因。
    try { win.focus(); } catch (e) {}

    // ★ 第一步：等心跳。详情页 content script 起来后会写 ACK。
    //   等不到就说明详情页根本没执行 —— 这是**失败**，不是「结果不明」，
    //   必须让调用方回滚占坑，否则岗位会被永久当成已投、今日计数还会虚增。
    const acked = await this.waitForAck(ACK_KEY, card.jobId, 15000);
    if (!acked) {
      try { if (win && !win.closed) win.close(); } catch (e) {}
      await this._storageRemove([TASK_KEY, ACK_KEY]);
      return {
        success: false,
        reason: '详情页未启动（标签页被后台节流/丢弃，或内容脚本未注入）',
      };
    }

    // ★ 第二步：详情页已经开干，等它写回结果
    const res = await this.waitForResult(card.jobId, 60000);

    try { if (win && !win.closed) win.close(); } catch (e) {}

    // 详情页确实执行了、但结果没回来 → 才算是「结果不明」。
    // 这种情况会话很可能已经建立，所以保留占坑、不重投。
    if (!res) return { success: false, ambiguous: true, started: true, reason: '详情页处理超时（结果不明）' };
    if (res.reason === 'already') return { success: true, reason: 'already', already: true };
    // ★ 同一 HR 换新职位 → 弹出「已沟通过，是否继续沟通」→ 已跳过（点了取消）。
    //   keepMark=true：保留「已投递」占坑，下次筛选直接跳过，不再重复触发这个弹窗。
    if (res.reason === 'dup_contact') {
      return { success: true, reason: 'dup_contact', already: true, keepMark: true };
    }
    return { success: !!res.success, reason: res.reason || '' };
  },

  /** 等详情页的心跳（证明内容脚本真的跑起来了） */
  async waitForAck(ackKey, jobId, timeout = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (this.stopRequested) return false;
      const st = await this._storageGet([ackKey]);
      const a = st[ackKey];
      if (a && a.jobId === jobId) return true;
      await this.sleep(300);
    }
    return false;
  },

  /** 轮询详情页写回的结果 */
  async waitForResult(jobId, timeout = 45000) {
    const KEY = window.BossDetailApply ? BossDetailApply.RESULT_KEY : '_bossApplyResult';
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (this.stopRequested) return null;
      const st = await this._storageGet([KEY]);
      const r = st[KEY];
      if (r && r.jobId === jobId) {
        await this._storageRemove([KEY]);
        return r;
      }
      await this.sleep(500);
    }
    return null;
  },

  /** 等待元素出现 */
  async waitForElement(selectors, timeout = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const el = this.query(selectors);
      if (el) return el;
      await this.sleep(200);
    }
    return null;
  },

  /** 关闭详情面板 */
  async closeDetailPanel() {
    // 1. 点击关闭按钮
    const closeBtn = this.query(this.SELECTORS.closeBtn);
    if (closeBtn) {
      closeBtn.click();
      return;
    }
    // 2. 点击遮罩
    const mask = this.query(this.SELECTORS.dialogMask);
    if (mask) {
      mask.click();
      return;
    }
    // 3. fallback: 按 ESC
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
  },

  /** 停止投递 */
  stop() {
    this.stopRequested = true;
  },

  _notify(type, ...args) {
    if (type === 'progress' && this.onProgress) {
      this.onProgress(...args);
    } else if (type === 'complete' && this.onComplete) {
      this.onComplete(...args);
    } else if (type === 'stopped' && this.onComplete) {
      this.onComplete(this.appliedCount, this.totalCount, true);
    }
  }
};