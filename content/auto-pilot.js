/**
 * 自动驾驶模式 — 自动搜索 → 自动筛选 → 自动投递 → 自动翻页
 *
 * 目标：用户设好条件、点一次「开始自动投递」，剩下全自动跑完。
 *
 * 主循环：
 *   1. 等当前页岗位卡片就绪
 *   2. 跑筛选引擎（关键词/排除公司/HR/地点/薪资）
 *   3. 对「待深扫」的岗位批量 fetch 详情页读 JD，再复核关键词
 *   4. 对匹配且未投递过的岗位逐个投递（跨标签页交接，见 detail-apply.js）
 *   5. 本页处理完 → 自动翻页 → 回到 1
 *   6. 没有更多结果 / 触发风控 / 用户手动停 → 停止
 *
 * 安全阀：
 *   - 投递数量上限（config.apply.maxPerSession，**0 = 不限**，默认不限）
 *     —— 用户明确表示：有 3-6 秒随机间隔在，数量上限是多余的；
 *        真正的止损来自下面几条 + BOSS 自己的每日沟通上限
 *   - 每单之间 3-6 秒随机间隔
 *   - 识别到「今日沟通人数已达上限」→ 立即停
 *   - 连续失败 5 次 → 自动停
 *   - 识别到安全验证 / 登录页 → 立即停
 *   - 整轮运行硬超时 2 小时
 *
 * 状态持久化在 chrome.storage.local._bossAutoRun，页面刷新后可以续跑。
 */
const BossAutoPilot = {
  RUN_KEY: '_bossAutoRun',
  MAX_HARD_TIMEOUT: 2 * 60 * 60 * 1000,
  MAX_CONSECUTIVE_FAIL: 5,
  PAGE_WAIT_MS: 12000,        // 翻页后等待新卡片的最长时间

  isRunning: false,
  stopRequested: false,
  state: null,

  /** 由 content.js 注入的钩子 */
  hooks: {
    getCards: async () => [],       // 返回当前页已解析的卡片数组
    rescan: async () => {},         // 触发一次扫描+筛选
    deepScan: async () => {},       // 对 needsDeepScan 的卡片做 JD 深扫
    log: (msg, type) => {},         // 日志
    progress: (done, limit, text) => {}, // 进度回调
    onFinish: (state) => {},        // 结束回调
  },

  // ==================== storage ====================
  _get(keys) {
    return new Promise(r => { try { chrome.storage.local.get(keys, r); } catch (e) { r({}); } });
  },
  _set(obj) {
    return new Promise(r => { try { chrome.storage.local.set(obj, r); } catch (e) { r(); } });
  },

  sleep(ms) { return new Promise(r => setTimeout(r, ms)); },

  log(msg, type) { this.hooks.log(msg, type || 'info'); },

  async loadState() {
    const st = await this._get([this.RUN_KEY]);
    return st[this.RUN_KEY] || null;
  },
  async saveState() {
    if (this.state) await this._set({ [this.RUN_KEY]: this.state });
  },
  async clearState() {
    this.state = null;
    await this._set({ [this.RUN_KEY]: null });
  },

  /** 是否有一个「中断但未结束」的运行（页面刷新后可续跑） */
  async hasResumable() {
    const s = await this.loadState();
    return !!(s && s.active && s.autoResume);
  },

  // ==================== 生命周期 ====================

  /**
   * 开始自动投递
   * @param {object} config 插件配置
   */
  async start(config, resume = false) {
    if (this.isRunning) return { ok: false, reason: '已经在运行中' };

    await BossApply.init();
    // maxPerSession <= 0 → limit = 0，表示「不限数量」：
    // 节奏交给 3-6 秒随机间隔，止损交给 BOSS 的「今日沟通人数已达上限」+ 连续失败熔断 + 硬超时
    const cap = Number(config.apply.maxPerSession) || 0;
    const limit = cap > 0 ? Math.floor(cap) : 0;

    // 续跑：沿用上次未完成运行的计数与已处理列表，避免重复投递
    const prev = await this.loadState();
    const carry = (resume && prev && prev.active) ? prev : null;

    this.state = {
      active: true,
      autoResume: true,
      startedAt: carry ? carry.startedAt : Date.now(),
      limit,
      applied: carry ? (carry.applied || 0) : 0,
      skipped: carry ? (carry.skipped || 0) : 0,
      failed: carry ? (carry.failed || 0) : 0,
      pages: carry ? (carry.pages || 0) : 0,
      processed: carry ? (carry.processed || []) : [],   // 本次已处理的 jobId
      lastMessage: '',
    };
    this.stopRequested = false;
    this.isRunning = true;
    await this.saveState();

    this.log(
      carry
        ? `继续上次的自动投递（已投 ${this.state.applied}${limit ? `，上限 ${limit}` : '，不限数量'}）`
        : `开始自动投递${limit ? `，上限 ${limit} 个` : '，不限数量'}`,
      'success'
    );

    // 异步跑主循环
    this.runLoop(config).catch(e => {
      this.log('自动投递异常: ' + e.message, 'error');
      this.finish('error');
    });

    return { ok: true, limit };
  },

  /** 请求停止 */
  async stop(reason) {
    if (!this.isRunning && !this.state) return;
    this.stopRequested = true;
    await BossApply.stop();
    await BossJdScanner.stop();
    this.log('收到停止指令' + (reason ? '（' + reason + '）' : ''), 'warn');
  },

  /** 收尾 */
  async finish(reason) {
    this.isRunning = false;
    this.stopRequested = false;
    if (this.state) {
      this.state.active = false;
      this.state.autoResume = false;
      this.state.finishedAt = Date.now();
      this.state.finishReason = reason;
      await this.saveState();
    }
    const s = this.state || { applied: 0, limit: 0, skipped: 0, failed: 0, pages: 0 };
    this.log(`自动投递结束：成功 ${s.applied} / 跳过 ${s.skipped} / 失败 ${s.failed}（${reason}）`, 'success');
    this.hooks.onFinish(s);
  },

  // ==================== 主循环 ====================

  async runLoop(config) {
    const hardDeadline = Date.now() + this.MAX_HARD_TIMEOUT;
    let consecutiveFail = 0;
    let emptyRounds = 0;

    // ★ 每日上限：读一次「今天已经投了多少」，跨天会自动归零
    const dailyLimit = Number(config.apply.dailyLimit) || 0;   // 0 = 不限
    let dailyDone = await BossStorage.getDailyCount();
    if (dailyLimit > 0) {
      this.log(`今日已投 ${dailyDone}/${dailyLimit}（每日上限，跨天自动归零）`, 'info');
      if (dailyDone >= dailyLimit) {
        this.log(`今日投递已达上限（${dailyDone}/${dailyLimit}），明天再来`, 'warn');
        await this.finish('今日投递已达上限');
        return;
      }
    }

    while (!this.stopRequested) {
      // 硬超时
      if (Date.now() > hardDeadline) { await this.finish('超时'); return; }
      // 上限（limit = 0 表示不限数量）
      if (this.state.limit > 0 && this.state.applied >= this.state.limit) { await this.finish('达到投递上限'); return; }
      // 每日上限
      if (dailyLimit > 0 && dailyDone >= dailyLimit) { await this.finish('今日投递已达上限'); return; }
      // 风控
      if (this.detectBlock()) { await this.finish('触发安全验证，已停止'); return; }

      // 1) 确保卡片就绪
      let cards = await this.hooks.getCards();
      if (!cards || cards.length === 0) {
        await this.hooks.rescan();
        await this.sleep(1200);
        cards = await this.hooks.getCards();
      }
      if (!cards || cards.length === 0) {
        emptyRounds++;
        if (emptyRounds >= 3) { await this.finish('页面上找不到岗位卡片'); return; }
        await this.sleep(2000);
        continue;
      }
      emptyRounds = 0;

      // 2) 关键词没命中的走 JD 深扫复核
      if (cards.some(c => c.needsDeepScan)) {
        this.log('有 ' + cards.filter(c => c.needsDeepScan).length + ' 个岗位需要读 JD 复核…', 'info');
        await this.hooks.deepScan();
        await this.sleep(800);
        cards = await this.hooks.getCards();
      }

      // 3) 本页待投递（匹配 + 没处理过 + 没投过）
      const todo = cards.filter(c =>
        c.matched &&
        !c.needsDeepScan &&
        !this.state.processed.includes(c.jobId) &&
        !c.applied
      );

      if (todo.length === 0) {
        this.log('本页没有新的可投岗位，尝试翻页…', 'info');
      } else {
        this.log(`本页发现 ${todo.length} 个可投岗位`, 'info');
      }

      // 4) 逐个投递
      for (const card of todo) {
        if (this.stopRequested) break;
        // 会话上限（limit = 0 表示不限数量）
        if (this.state.limit > 0 && this.state.applied >= this.state.limit) break;
        // 每日上限
        if (dailyLimit > 0 && dailyDone >= dailyLimit) {
          this.log(`今日投递已达上限（${dailyDone}/${dailyLimit}），本轮结束`, 'warn');
          await this.finish('今日投递已达上限');
          return;
        }
        if (this.detectBlock()) { await this.finish('触发安全验证，已停止'); return; }

        this.state.processed.push(card.jobId);
        await this.saveState();

        // 已投递过（不在本次记录里但历史上投过）
        const already = await BossStorage.isApplied(card.jobId);
        if (already) {
          this.state.skipped++;
          this.log(`跳过（历史已投递）：${card.title}`, 'info');
          this.hooks.progress(this.state.applied, this.state.limit, `跳过 ${card.title}`);
          continue;
        }

        this.log(
          `投递中 ${this.state.limit > 0 ? `(${this.state.applied + 1}/${this.state.limit})` : `(第 ${this.state.applied + 1} 个)`}：${card.title}`,
          'info'
        );
        this.hooks.progress(this.state.applied, this.state.limit, card.title);

        // ★★ 防重复投递的关键：**先占坑，再投**
        //
        // 旧写法是「等 applyOne 返回成功后再写记录」。问题在于 applyOne 有 45s 超时，
        // 一旦超时，BOSS 那边的会话其实**已经建立了**，但本地没记 → 下一轮又投一次。
        //
        // 现在改成：进入投递前就把 jobId 记进「已投递」名单（乐观占坑）。
        // 超时/异常时宁可「少投一个」也不能「重复投」—— 重复投会被 BOSS 当骚扰，
        // 而漏投一个岗位的代价只是少一次机会。
        // 只有明确失败（按钮找不到等，说明没建立会话）才回滚这个占坑。
        await BossStorage.addAppliedJob(card.jobId, true);
        this.state.applied++;
        dailyDone++;
        await this.saveState();

        const res = await BossApply.applyOne(card);

        if (res.success) {
          if (res.already) {
            if (res.keepMark) {
              // 同一 HR 换新职位，弹出「已沟通过，是否继续沟通」→ 已跳过。
              // 保留占坑：下次筛选直接排除，不再重复触发这个弹窗。
              this.state.skipped++;
              consecutiveFail = 0;
              this.log(`已沟通过（已跳过，不再重复尝试）：${card.title}`, 'info');
            } else {
              // 详情页说早就聊过了 → 没真的投出去，把刚才乐观加的计数退回来
              this.state.applied--;
              dailyDone--;
              this.state.skipped++;
              this.log(`已经是沟通过的状态：${card.title}`, 'info');
            }
          } else {
            consecutiveFail = 0;
            this.log(`✅ 已投递：${card.title}（今日 ${dailyDone}${dailyLimit ? '/' + dailyLimit : ''}）`, 'success');
          }
        } else if (res.ambiguous) {
          // 超时 / 结果不明：会话很可能已经建立 → **保留占坑**，不再重投
          consecutiveFail++;
          this.log(`⚠️ 结果不明（已记为已投，避免重复投递）：${card.title} — ${res.reason}`, 'warn');
        } else {
          // 明确失败（没建立会话）→ 回滚占坑，下次还能投
          await BossStorage.unmarkAppliedJob(card.jobId);
          this.state.applied--;
          dailyDone--;
          this.state.failed++;
          consecutiveFail++;
          this.log(`❌ 失败：${card.title} — ${res.reason}`, 'error');
        }

        await this.saveState();
        this.hooks.progress(this.state.applied, this.state.limit, card.title);

        // 会话上限（limit = 0 表示不限数量）
        if (this.state.limit > 0 && this.state.applied >= this.state.limit) break;

        // 连续失败保护
        if (consecutiveFail >= this.MAX_CONSECUTIVE_FAIL) {
          this.log(`连续失败 ${consecutiveFail} 次，自动停止`, 'error');
          await this.finish('连续失败过多');
          return;
        }

        // 随机间隔，模拟人工
        if (!this.stopRequested) {
          const ms = this.randomInterval(config);
          this.log(`等待 ${(ms / 1000).toFixed(1)} 秒…（点「停止」可随时中断）`, 'info');
          await this._sleepOrStop(ms);
        }
      }

      if (this.stopRequested) break;
      if (this.state.limit > 0 && this.state.applied >= this.state.limit) { await this.finish('达到投递上限'); return; }

      // 5) 翻页
      const more = await this.nextPage();
      this.state.pages++;
      await this.saveState();
      if (!more) { await this.finish('没有更多结果了'); return; }

      await this.sleep(2000);
    }

    await this.finish(this.stopRequested ? '手动停止' : '结束');
  },

  randomInterval(config) {
    const min = (config.apply.intervalMin || 1) * 1000;
    const max = (config.apply.intervalMax || 1) * 1000;
    return Math.floor(Math.random() * (max - min + 1)) + min;
  },

  // ==================== 风控检测 ====================

  /** 可中断等待：点「停止」后 200ms 内就醒 */
  async _sleepOrStop(ms) {
    try {
      if (typeof BossPacer !== 'undefined' && BossPacer && BossPacer.sleepInterruptible) {
        return await BossPacer.sleepInterruptible(ms, () => this.stopRequested);
      }
    } catch (e) { }
    return await this.sleep(ms);
  },

  detectBlock() {
    const text = document.body ? (document.body.textContent || '') : '';

    // ★ 软风控信号：URL 上带了 _security_check（实测出现过 ?_security_check=1_xxx）。
    //   这时候页面还能用，但已经说明行为被标记了 —— 只降速，不中断。
    if (/[?&]_security_check=/.test(location.search)) {
      try {
        if (typeof BossPacer !== 'undefined' && BossPacer) {
          if (BossPacer.riskLevel === 0) {
            BossPacer.markRisk(1);
            this.log('⚠️ 检测到 BOSS 安全校验标记（_security_check），已自动放慢操作节奏', 'warn');
          }
        }
      } catch (e) { }
    }

    // 硬风控：必须停
    if (/今日沟通人数已达上限|沟通人数已达上限|明天再试/.test(text)) return true;
    if (/请完成安全验证|滑动验证|验证码校验|访问过于频繁|操作过于频繁/.test(text)) return true;
    if (/\/web\/user\//.test(location.pathname)) return true;   // 被踢到登录页
    return false;
  },

  // ==================== 翻页 ====================

  _cardCount() {
    try { return document.querySelectorAll('li.job-card-box').length; } catch (e) { return 0; }
  },

  /**
   * 找「下一页」按钮 —— **非常保守**
   *
   * 血泪教训：之前用 'a[class*="next"]' / '.ui-icon-arrow-right' 这类宽泛选择器，
   * 结果点到了页面上的普通链接，整个页面被导航走 →
   * 页面重载后又检测到未完成的任务 → 又点 → 无限刷新，用户看到的就是「一直是 0」。
   *
   * 所以现在只认「文本严格等于下一页 + href 不是真实地址」的元素。
   * 找不到就走滚动加载（BOSS 列表本来就是无限滚动）。
   */
  _findNextButton() {
    const TEXTS = ['下一页', '下页', 'next', 'Next', '›', '»'];
    let els;
    try { els = document.querySelectorAll('a, button, li, span, div'); } catch (e) { return null; }

    for (const el of els) {
      const txt = (el.textContent || '').trim();
      if (!TEXTS.includes(txt)) continue;

      // 必须看起来是分页控件：href 为空 / javascript:; / #，不能是真链接
      const href = el.getAttribute ? (el.getAttribute('href') || '') : '';
      if (href && !/^(javascript:|#|$)/i.test(href)) continue;

      // 不能是禁用态
      if (el.disabled) continue;
      if (/disabled/i.test(String(el.className || ''))) continue;
      if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') continue;

      // 必须是个小元素（分页按钮），不能包住一大片内容
      if ((el.textContent || '').length > 12) continue;

      return el;
    }
    return null;
  },

  /**
   * 翻到下一页
   * 策略 A：点「下一页」按钮（严格匹配）
   * 策略 B：滚到底触发懒加载
   * @returns {boolean} 是否有新内容；如果页面被意外导航走，返回 false 并标记
   */
  async nextPage() {
    const before = this._cardCount();
    const urlBefore = location.href;

    // 策略 A：按钮
    const btn = this._findNextButton();

    if (btn) {
      // 注意：scrollIntoView 和 click 必须分开 try，
      // 否则 scrollIntoView 抛错会把 click 一起吞掉（某些环境没有这个方法）
      try { if (typeof btn.scrollIntoView === 'function') btn.scrollIntoView({ block: 'center' }); } catch (e) {}
      await this.sleep(300);
      try {
        btn.click();
        this.log('点击了「下一页」', 'info');
      } catch (e) {
        this.log('点击下一页失败：' + e.message, 'warn');
      }
    } else {
      // 策略 B：滚动到底（BOSS 列表多为滚动加载）
      try {
        window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' });
        window.dispatchEvent(new Event('scroll'));
        this.log('已滚动到页面底部，等待加载…', 'info');
      } catch (e) {}
    }

    // 等待新卡片出现
    // ★ 轮询 150ms，等「卡片数连续两次不再增长」再返回，而不是固定死等。
    //   以前是 500ms 轮询 + 命中后 sleep(800)，正常页面白等 1 秒多。
    const deadline = Date.now() + this.PAGE_WAIT_MS;
    let lastSeen = before;
    let stable = 0;
    while (Date.now() < deadline) {
      if (this.stopRequested) return false;
      if (this.detectBlock()) return false;
      // 页面被导航走了 → 说明点错了东西，立刻收手（否则会变成无限刷新）
      if (this._urlChanged(urlBefore)) return false;
      const now = this._cardCount();
      if (now > before) {
        if (now === lastSeen) {
          stable++;
        } else {
          lastSeen = now;
          stable = 0;
        }
        // 连续 2 次（约 300ms）数量不再增长 → 这一批加载完了
        if (stable >= 2) {
          this.log(`新加载 ${now - before} 个岗位（共 ${now}）`, 'info');
          await this.hooks.rescan();
          return true;
        }
      }
      await this.sleep(150);
    }

    // 再兜底一次：滚动
    try {
      for (let i = 0; i < 3; i++) {
        window.scrollBy(0, 1200);
        await this.sleep(400);
      }
      window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' });
    } catch (e) {}

    if (this._urlChanged(urlBefore)) return false;

    const after = this._cardCount();
    if (after > before) {
      this.log(`新加载 ${after - before} 个岗位（共 ${after}）`, 'info');
      await this.hooks.rescan();
      return true;
    }

    return false;
  },

  /** 页面 URL 是否被改掉了（相对某个基准） */
  _urlChanged(baseline) {
    try { return location.href !== baseline; } catch (e) { return false; }
  }
};

if (typeof window !== 'undefined') window.BossAutoPilot = BossAutoPilot;
