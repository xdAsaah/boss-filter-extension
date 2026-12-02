/**
 * BOSS筛选 — 诊断模式 (v2: 启发式扫描)
 * 在 BOSS直聘页面打开调试按钮，实时显示智能扫描结果
 */
(async function() {
  'use strict';

  await new Promise(r => setTimeout(r, 500));

  if (!/\/web\/geek\/(job|recommend|chat)/.test(location.pathname)) return;

  // 诊断按钮
  const btn = document.createElement('div');
  btn.id = 'boss-filter-debug-btn';
  btn.innerHTML = '🔍';
  btn.title = 'BOSS筛选 — 诊断模式';
  btn.style.cssText = `
    position: fixed; right: 20px; bottom: 20px; width: 50px; height: 50px;
    border-radius: 50%; background: linear-gradient(135deg, #F39C12, #E67E22);
    color: #FFF; font-size: 22px; line-height: 50px; text-align: center;
    cursor: pointer; box-shadow: 0 4px 16px rgba(243,156,18,0.5);
    z-index: 999999; user-select: none; transition: transform 0.2s;
  `;
  document.body.appendChild(btn);

  // 诊断面板
  const panel = document.createElement('div');
  panel.id = 'boss-filter-debug-panel';
  panel.style.cssText = `
    position: fixed; right: 20px; bottom: 80px; width: 520px; max-height: 80vh;
    overflow-y: auto; background: #1E1E1E; color: #D4D4D4; border-radius: 8px;
    box-shadow: 0 8px 32px rgba(0,0,0,0.4); padding: 16px;
    font-family: 'Consolas', 'Monaco', monospace; font-size: 12px;
    z-index: 999999; display: none; line-height: 1.5;
  `;
  document.body.appendChild(panel);

  btn.addEventListener('click', () => {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
    if (panel.style.display === 'block') runDiagnostic();
  });
  btn.addEventListener('mouseenter', () => btn.style.transform = 'scale(1.1)');
  btn.addEventListener('mouseleave', () => btn.style.transform = 'scale(1)');

  function tag(text, color) {
    return `<span style="color:${color};font-weight:bold;">${text}</span>`;
  }

  function runDiagnostic() {
    panel.innerHTML = '<div style="color:#569CD6;font-size:14px;margin-bottom:10px;">🔍 BOSS筛选 — 智能诊断</div>';

    if (typeof BossFilter === 'undefined') {
      panel.innerHTML += '<div style="color:#E74C3C;">❌ BossFilter 未定义！插件未加载。</div>';
      return;
    }

    // ====== 1. 基础页面信息 ======
    const info = `
      <div style="margin-bottom:8px;padding:8px;background:#252526;border-radius:4px;">
        <span style="color:#9CDCFE">URL:</span> <code style="color:#CE9178;">${location.pathname}</code><br>
        <span style="color:#9CDCFE">Total LI:</span> ${document.querySelectorAll('li').length}
        &nbsp;|&nbsp;
        <span style="color:#9CDCFE">Total Elements:</span> ${document.querySelectorAll('*').length}
      </div>`;
    panel.innerHTML += info;

    // ====== 2. 已知选择器测试 ======
    let html = `<div style="margin-bottom:8px;padding:8px;background:#252526;border-radius:4px;">
      <span style="color:#9CDCFE;font-weight:bold;">📌 已知选择器测试</span><br>`;

    for (const [key, selectors] of Object.entries(BossFilter.SELECTORS)) {
      let matched = null;
      for (const sel of selectors) {
        try {
          const n = document.querySelectorAll(sel).length;
          if (n > 0) { matched = { sel, n }; break; }
        } catch(e) {}
      }
      if (matched) {
        html += `  ${tag('✓', '#2ECC71')} ${key}: <span style="color:#B5CEA8;">${matched.n}个</span> → <code style="color:#CE9178;">${matched.sel}</code><br>`;
      } else {
        html += `  ${tag('✗', '#E74C3C')} ${key}: 无匹配<br>`;
      }
    }
    html += '</div>';
    panel.innerHTML += html;

    // ====== 3. 启发式 li 扫描 ======
    // 转成真数组，避免后续误用数组方法（NodeList 没有 filter/map/slice）
    const allLis = Array.from(document.querySelectorAll('li'));
    const liScores = [];
    allLis.forEach(li => {
      const score = BossFilter._scoreJobCard(li);
      if (score >= 30) {
        liScores.push({ el: li, score, text: (li.textContent || '').trim().slice(0, 80) });
      }
    });
    liScores.sort((a, b) => b.score - a.score);

    let scanHtml = `<div style="margin-bottom:8px;padding:8px;background:#252526;border-radius:4px;">
      <span style="color:#9CDCFE;font-weight:bold;">🧠 启发式扫描结果</span><br>
      <span style="color:#999;">扫描 ${allLis.length} 个 li，得分≥30 的候选: ${liScores.length} 个</span><br>`;

    const top10 = liScores.slice(0, 10);
    if (top10.length > 0) {
      top10.forEach((item, i) => {
        const cls = (item.el.className || '').toString().slice(0, 40);
        scanHtml += `  <span style="color:#569CD6;">#${i + 1}</span> 得分:<span style="color:#F39C12;font-weight:bold;">${item.score}</span> <span style="color:#999;">[${cls}]</span><br>`;
        scanHtml += `  <span style="color:#666;margin-left:12px;">→ ${item.text}</span><br>`;
      });
    } else {
      scanHtml += `  <span style="color:#E74C3C;">⚠️ 无候选！请确认在岗位搜索页面</span><br>`;
    }
    scanHtml += '</div>';
    panel.innerHTML += scanHtml;

    // ====== 4. 卡片解析结果 ======
    const cards = BossFilter.findJobCards();
    let parseHtml = `<div style="margin-bottom:8px;padding:8px;background:#252526;border-radius:4px;">
      <span style="color:#9CDCFE;font-weight:bold;">📋 卡片解析 (${cards.length} 个)</span><br>`;

    if (cards.length > 0) {
      const samples = cards.slice(0, 3);
      samples.forEach((card, i) => {
        const p = BossFilter.parseJobCard(card);
        parseHtml += `
          <div style="margin:4px 0 4px 12px;padding:6px;background:#1E1E1E;border-radius:3px;">
            <span style="color:#DCDCAA;">#${i + 1} ${p.title || '(无标题)'}</span><br>
            <span style="color:#999;">💰${p.salaryText || '-'} 🏢${p.company || '-'} 📍${p.location || '-'}</span><br>
            <span style="color:#666;font-size:10px;">🟢${p.hrText || '-'} ID:${p.jobId.slice(0, 20)}</span>
          </div>`;
      });
    } else {
      parseHtml += `  <span style="color:#E74C3C;">⚠️ 未找到卡片</span><br>`;
      parseHtml += `  <span style="color:#666;">检查: 是否在岗位搜索页面? 是否已登录? 页面是否完全加载?</span><br>`;
    }
    parseHtml += '</div>';
    panel.innerHTML += parseHtml;

    // ====== 5. 提示 ======
    panel.innerHTML += `
      <div style="margin-top:12px;padding:8px;background:#1E3A5F;border-left:3px solid #569CD6;border-radius:4px;">
        <div style="color:#569CD6;font-weight:bold;">💡 说明</div>
        <div style="color:#CCC;margin-top:4px;">
          • 启发式得分≥60 = 确认是岗位卡片<br>
          • 卡片:0 → 可能不在搜索页面或页面未加载完<br>
          • F12 Console 搜索 "BossFilter" 查看详细日志<br>
        </div>
      </div>`;

    // 控制台日志
    console.log('[BossFilter Diagnostic] li总数:', allLis.length);
    console.log('[BossFilter Diagnostic] 启发式候选:', liScores.length);
    console.log('[BossFilter Diagnostic] 找到卡片:', cards.length);
    if (cards.length > 0) {
      console.log('[BossFilter Diagnostic] 第1个卡片:', BossFilter.parseJobCard(cards[0]));
    }
    if (liScores.length > 0) {
      console.log('[BossFilter Diagnostic] Top候选得分:', liScores.slice(0, 5).map(s => ({ score: s.score, text: s.text })));
    }
  }
})();
