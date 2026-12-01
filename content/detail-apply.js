/**
 * 详情页投递执行器
 *
 * 为什么需要它：
 *   真实 BOSS 列表页的岗位卡片里 **没有**「立即沟通」按钮，
 *   卡片本身点了也不会展开页内详情（实测点击 .job-info 无反应，
 *   只有 a.job-name 会跳到 /job_detail/xxx.html）。
 *   所以投递必须先进入详情页，而详情页是另一个页面上下文。
 *
 * 协作方式（列表页 ↔ 详情页）：
 *   1. 列表页把任务写进 chrome.storage.local._bossApplyTask，然后 window.open 详情页
 *   2. 详情页的 content script 读到任务 → 点「立即沟通」→ 填招呼语 → 发送
 *   3. 把结果写进 _bossApplyResult，列表页轮询读取
 */
const BossDetailApply = {
  TASK_KEY: '_bossApplyTask',
  RESULT_KEY: '_bossApplyResult',
  // ★ 心跳：详情页 content script 一启动就写这个，证明「我拿到了任务、开始干活了」
  //   列表页用它区分「详情页根本没起来」和「起来了但处理超时」——
  //   前者是失败（可重试），后者才是结果不明（要保留占坑防重复投）。
  ACK_KEY: '_bossApplyAck',
  TASK_TTL: 90 * 1000,

  /** 详情页选择器（真实页面已验证） */
  S: {
    chatBtn: ['a.btn-startchat', '.btn-startchat', 'a.op-btn-chat', '[class*="startchat"]'],
    appliedFlag: ['.side-popper', '.has-chatted', '[class*="applied"]'],
    chatInput: ['#chat-input', '.chat-input', 'textarea[class*="chat"]', '[contenteditable="true"]'],
    sendBtn: ['.btn-send', '[class*="btn-send"]', '.send-btn'],
    confirmBtn: ['span.btn-sure-v2', '.btn-sure-v2', '[class*="sure-v2"]'],
    // 「已沟通过，是否就新职位继续沟通」的确认框（BOSS 的温馨提示弹窗）
    dupDialog: [
      '.dialog-container', '.boss-dialog', '.dialog-wrap', '.dialog-box',
      '[class*="dialog"]', '[class*="modal"]', '[class*="popup"]',
    ],
  },

  /**
   * 检测「您与该 Boss 已沟通过，是否就新职位继续沟通？」确认框
   *
   * 触发场景：同一个 HR 之前聊过别的岗位，再点「立即沟通」时 BOSS 会弹这个，
   * 让你确认「更换沟通职位将通知 Boss」。
   * 不处理的话会卡在这里，最后被当成「结果不明」→ 岗位被误记为已投。
   *
   * @returns {Element|null} 命中的对话框元素
   */
  detectDupDialog() {
    let cands;
    try {
      cands = document.querySelectorAll(this.S.dupDialog.join(','));
    } catch (e) { return null; }

    for (const el of cands) {
      if (!el || !el.offsetWidth && !el.offsetHeight) {
        // 不可见的跳过（但保留 textContent 判断的兜底）
      }
      const raw = el.textContent || '';
      if (!raw || raw.length > 500) continue;
      const t = raw.replace(/\s+/g, '');
      // 必须同时含「已沟通过」和「继续沟通 / 沟通新职位」这类特征
      if (/已沟通过/.test(t) && /(继续沟通|沟通新职位|更换沟通)/.test(t)) return el;
    }
    return null;
  },

  /** 在对话框里点「取消」（不出来就按 ESC），返回是否点到 */
  clickDupDialogCancel(dlg) {
    const scope = dlg || document;
    let els = [];
    try {
      els = [...scope.querySelectorAll('button, a, span, div')];
    } catch (e) { els = []; }

    for (const el of els) {
      if (el.children && el.children.length > 0) continue;   // 只点叶子节点
      const t = (el.textContent || '').trim();
      if (t === '取消' || t === '关闭' || t === 'cancel' || t === 'Cancel') {
        try { el.click(); return true; } catch (e) { }
      }
    }
    try {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
    } catch (e) { }
    return false;
  },

  /** 轮询等待重复沟通弹窗出现 */
  async waitDupDialog(timeout = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const d = this.detectDupDialog();
      if (d) return d;
      await this.sleep(250);
    }
    return null;
  },


  sleep(ms) { return new Promise(r => setTimeout(r, ms)); },

  _query(selectors, parent = document) {
    for (const sel of selectors) {
      try {
        const el = parent.querySelector(sel);
        if (el) return el;
      } catch (e) {}
    }
    return null;
  },

  _storageGet(keys) {
    return new Promise(r => { try { chrome.storage.local.get(keys, r); } catch (e) { r({}); } });
  },
  _storageSet(obj) {
    return new Promise(r => { try { chrome.storage.local.set(obj, r); } catch (e) { r(); } });
  },
  _storageRemove(keys) {
    return new Promise(r => { try { chrome.storage.local.remove(keys, r); } catch (e) { r(); } });
  },

  isDetailPage() {
    return /\/job_detail\//.test(location.pathname);
  },

  /**
   * 入口：在详情页运行时调用。
   * 有匹配的待办任务就执行，返回 true 表示接管了本页。
   */
  async checkAndRun() {
    if (!this.isDetailPage()) return false;

    const st = await this._storageGet([this.TASK_KEY]);
    const task = st[this.TASK_KEY];
    if (!task) return false;

    // 过期任务直接丢弃
    if (!task.ts || Date.now() - task.ts > this.TASK_TTL) {
      await this._storageRemove([this.TASK_KEY]);
      return false;
    }

    // 非本任务对应的岗位，不处理（避免误伤用户手动打开的页面）
    const taskPath = (task.url || '').split('?')[0];
    if (taskPath && !location.href.startsWith(taskPath)) {
      // ★ 这里也要写结果，否则列表页会一直等到超时，
      //   最后被误判成「结果不明」→ 岗位被当成已投，实际没投。
      await this._storageSet({
        [this.RESULT_KEY]: {
          jobId: task.jobId, url: location.href, success: false,
          reason: '详情页 URL 与任务不匹配（可能被重定向）', ts: Date.now(),
        },
      });
      await this._storageRemove([this.TASK_KEY]);
      return true;
    }

    // ★ 先写心跳：告诉列表页「详情页真的跑起来了」
    await this._storageSet({ [this.ACK_KEY]: { jobId: task.jobId, ts: Date.now() } });

    await this.run(task);
    return true;
  },

  /** 执行一次投递 */
  async run(task) {
    const result = { jobId: task.jobId, url: location.href, success: false, reason: '', ts: Date.now() };

    try {
      await this.sleep(1200); // 等页面 hydrate

      // 1. 已经投递过 → 直接算成功但标记跳过
      const flag = this._query(this.S.appliedFlag);
      if (flag && /已投递|已沟通/.test(flag.textContent || '')) {
        result.success = true;
        result.reason = 'already';
        return await this.finish(task, result);
      }

      // 1.5 页面加载时就挂着「已沟通过」确认框（上次操作的残留）→ 先关掉
      {
        const dup0 = this.detectDupDialog();
        if (dup0) {
          this.clickDupDialogCancel(dup0);
          await this.sleep(500);
          result.success = true;
          result.reason = 'dup_contact';
          result.dupContact = true;
          return await this.finish(task, result);
        }
      }

      // 2. 找「立即沟通」按钮
      const btn = await this.waitFor(this.S.chatBtn, 10000);
      if (!btn) {
        result.reason = '找不到「立即沟通」按钮';
        return await this.finish(task, result);
      }

      const btnText = (btn.textContent || '').trim();
      if (/已沟通|已投递/.test(btnText)) {
        result.success = true;
        result.reason = 'already';
        return await this.finish(task, result);
      }

      btn.click();
      await this.sleep(2500);

      // 3.5 ★ 点击后可能弹出「您与该 Boss 已沟通过，是否就新职位继续沟通？」
      //     这是同一个 HR 换岗位时的温馨提示。按用户偏好：**跳过**（点「取消」），
      //     不再为「沟通新职位」打扰对方，也避免卡在这里直到超时。
      { // 缩小作用域，避免变量外泄
        const dup = await this.waitDupDialog(2500);
        if (dup) {
          const okCancel = this.clickDupDialogCancel(dup);
          await this.sleep(500);
          result.success = true;
          result.reason = 'dup_contact';
          result.dupContact = true;
          console.log('[BossDetailApply] 检测到「已沟通过」确认框，已跳过', okCancel ? '（点了取消）' : '（按 ESC）');
          return await this.finish(task, result);
        }
      }

      // 3. 找聊天输入框（可能在本页，也可能在同源 iframe 里）
      const input = await this.waitForIncludingFrames(this.S.chatInput, 8000);

      // 即使找不到输入框，点击「立即沟通」本身已经建立了会话
      if (!input) {
        result.success = true;
        result.reason = 'connected_no_greeting';
        return await this.finish(task, result);
      }

      // 4. 填招呼语
      const greeting = task.greeting || '您好，我对该岗位很感兴趣，期待进一步沟通。';
      try {
        input.focus();
        if (input.isContentEditable) {
          input.textContent = greeting;
        } else {
          input.value = greeting;
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {}

      await this.sleep(600);

      // 5. 二次确认弹窗（有就点）
      const confirm = this._query(this.S.confirmBtn);
      if (confirm) { confirm.click(); await this.sleep(600); }

      // 6. 发送
      const send = this._query(this.S.sendBtn);
      if (send) {
        send.click();
        await this.sleep(1000);
        result.success = true;
        result.reason = 'sent';
      } else {
        // 没有发送按钮就按 Enter
        try {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
          await this.sleep(800);
          result.success = true;
          result.reason = 'sent_enter';
        } catch (e) {
          result.success = true;
          result.reason = 'connected_no_send';
        }
      }
    } catch (e) {
      result.reason = 'error:' + e.message;
    }

    return await this.finish(task, result);
  },

  /** 写回结果并尝试关闭标签页 */
  async finish(task, result) {
    result.jobId = task.jobId;
    await this._storageSet({ [this.RESULT_KEY]: result });
    await this._storageRemove([this.TASK_KEY]);
    // 由列表页负责关掉这个标签页；这里兜底自己关（若窗口由脚本打开）
    if (task.autoClose) {
      setTimeout(() => { try { window.close(); } catch (e) {} }, 1500);
    }
    return result;
  },

  /** 在 document + 同源 iframe 中查找元素 */
  async waitForIncludingFrames(selectors, timeout) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const el = this._query(selectors);
      if (el) return el;
      for (const f of document.querySelectorAll('iframe')) {
        try {
          const d = f.contentDocument;
          if (!d) continue;
          const inner = this._query(selectors, d);
          if (inner) return inner;
        } catch (e) {}
      }
      await this.sleep(300);
    }
    return null;
  },

  async waitFor(selectors, timeout) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const el = this._query(selectors);
      if (el && el.offsetWidth > 0) return el;
      await this.sleep(250);
    }
    return this._query(selectors); // 兜底：即使不可见也返回
  }
};

if (typeof window !== 'undefined') window.BossDetailApply = BossDetailApply;
