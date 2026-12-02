/**
 * education-test.js — 「按我的学历过滤更高要求」测试
 *
 * 需求：设置里填自己的学历，过滤要求比它更高的岗位。
 *   例：我是本科 → 要求「硕士 / 博士」的淘汰；「本科 / 大专 / 学历不限」的保留。
 *
 * 真实数据依据：BOSS 卡片 tag-list 里就有「本科」「硕士」「大专」这类原文
 * （test/real-list-snapshot.html 实测：本科×11、硕士×2、大专×1）。
 *
 * 覆盖：
 *   A. 学历档位表（顺序 / rank / 白名单）
 *   B. detectEducation 从标签与整卡文本认档位
 *   C. checkEducation：高于我→淘汰，不高于→放行，不限/认不出→放行
 *   D. applyFilter 端到端
 *   E. 配置默认值与迁移
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

function boot(html) {
  const dom = new JSDOM(html || '<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: 'https://www.zhipin.com/web/geek/jobs?query=agent',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  return {
    F: vm.runInContext('BossFilter', ctx),
    levels: vm.runInContext('EDUCATION_LEVELS', ctx),
    codes: vm.runInContext('EDUCATION_CODES', ctx),
    byCode: vm.runInContext('EDUCATION_BY_CODE', ctx),
    ctx,
  };
}

const CARD = (tag, title = 'Agent 工程师') => `
<li class="job-card-box">
  <div class="job-info">
    <div class="job-title"><a class="job-name" href="/job_detail/${encodeURIComponent(title)}.html">${title}</a>
      <span class="job-salary"></span></div>
    <ul class="tag-list"><li>经验不限</li><li>${tag}</li></ul>
  </div>
  <div class="job-card-footer">
    <a class="boss-info"><span class="boss-name">某公司</span></a>
    <span class="company-location"> 杭州·西湖区 </span>
  </div>
</li>`;

const BASE = {
  enabled: true,
  keywords: { mode: 'or', include: [], exclude: [] },
  companyBlacklist: [],
  excludeOutsourcing: false,
  excludeHeadhunter: false,
  jobType: { enabled: false },
  hrActivity: { enabled: false, minLevel: 'any' },
  location: { enabled: false, cities: [], districts: [], internOnly: false },
  salary: { enabled: false },
  skipContacted: false,
  experience: { enabled: false, values: [] },
};

(async () => {
  // ============================================================
  console.log('\n【A】学历档位表');
  {
    const { levels, codes } = boot();

    assert(levels.length === 8, '共 8 个档位', String(levels.length));
    assert(levels.map(l => l.rank).join(',') === '0,1,2,3,4,5,6,7', 'rank 连续递增',
      levels.map(l => l.rank).join(','));
    assert(codes.join(',') === 'none,junior,secondary,high,college,bachelor,master,phd',
      '编码顺序符合学历从低到高', codes.join(','));

    const labels = levels.map(l => l.label).join(',');
    assert(labels === '学历不限,初中及以下,中专/中技,高中,大专,本科,硕士,博士',
      '档位文案与 BOSS 筛选栏一致', labels);
    assert(levels.find(l => l.code === 'none').rank === 0, '「学历不限」rank=0');
    assert(levels.find(l => l.code === 'bachelor').rank === 5, '本科 rank=5');
    assert(levels.find(l => l.code === 'master').rank === 6, '硕士 rank=6');
  }

  // ============================================================
  console.log('\n【B】detectEducation 认档位');
  {
    const { F } = boot();

    // 标签精确匹配（真实卡片的形态）
    for (const [tags, want] of [
      [['本科'], 'bachelor'],
      [['硕士'], 'master'],
      [['大专'], 'college'],
      [['博士'], 'phd'],
      [['高中'], 'high'],
      [['中专/中技'], 'secondary'],
      [['初中及以下'], 'junior'],
      [['学历不限'], 'none'],
    ]) {
      const got = F.detectEducation(tags, tags.join(' '));
      assert((got ? got.code : null) === want, `标签「${tags[0]}」→ ${want}`, got ? got.code : 'null');
    }

    // 真实卡片形态：经验不限 + 本科
    const r = F.detectEducation(['经验不限', '本科'], '经验不限 本科');
    assert(r && r.code === 'bachelor', '真实卡片「经验不限 / 本科」→ 本科', r && r.code);

    // 「X及以上」写法
    const up = F.detectEducation([], '要求本科及以上学历');
    assert(up && up.code === 'bachelor', '整卡文本「本科及以上」→ 本科', up && up.code);

    // 整卡文本兜底
    const t1 = F.detectEducation([], '岗位要求：硕士学历，3年经验');
    assert(t1 && t1.code === 'master', '兜底：整卡文本「硕士」→ 硕士', t1 && t1.code);

    const t2 = F.detectEducation([], '学历不限，欢迎投递');
    assert(t2 && t2.code === 'none', '兜底：整卡文本「学历不限」→ 不限', t2 && t2.code);

    // 认不出
    assert(F.detectEducation(['经验不限'], '经验不限') === null, '只有经验标签 → 认不出');
    assert(F.detectEducation([], '') === null, '空文本 → 认不出');
  }

  // ============================================================
  console.log('\n【C】checkEducation：只淘汰「要求更高」的');
  {
    const { F } = boot();
    const cfgBachelor = { education: { enabled: true, level: 'bachelor' } };
    // 造一个「岗位学历要求」对象，label 用中文（与真实解析结果一致）
    const LABELS = { none: '学历不限', junior: '初中及以下', secondary: '中专/中技', high: '高中', college: '大专', bachelor: '本科', master: '硕士', phd: '博士' };
    const RANKS = { none: 0, junior: 1, secondary: 2, high: 3, college: 4, bachelor: 5, master: 6, phd: 7 };
    const need = (code) => ({ education: { code, label: LABELS[code], rank: RANKS[code] } });

    assert(F.checkEducation(need('master'), cfgBachelor).pass === false, '要求硕士 > 我本科 → 淘汰');
    assert(/学历要求过高/.test(F.checkEducation(need('master'), cfgBachelor).reason), '原因写明「学历要求过高」',
      F.checkEducation(need('master'), cfgBachelor).reason);
    assert(/学历要求过高：硕士（我的学历：本科）/.test(F.checkEducation(need('master'), cfgBachelor).reason),
      '原因带岗位要求与我的学历', F.checkEducation(need('master'), cfgBachelor).reason);

    assert(F.checkEducation(need('phd'), cfgBachelor).pass === false, '要求博士 > 我本科 → 淘汰');
    assert(F.checkEducation(need('bachelor'), cfgBachelor).pass === true, '要求本科 = 我本科 → 放行');
    assert(F.checkEducation(need('college'), cfgBachelor).pass === true, '要求大专 < 我本科 → 放行');
    assert(F.checkEducation(need('none'), cfgBachelor).pass === true, '学历不限 → 放行');

    // 认不出 / 没写
    assert(F.checkEducation({}, cfgBachelor).pass === true, '岗位没解析出学历 → 放行（失败放行）');
    assert(F.checkEducation({ education: null }, cfgBachelor).pass === true, 'education=null → 放行');

    // 关掉开关
    assert(F.checkEducation(need('phd'), { education: { enabled: false, level: 'bachelor' } }).pass === true,
      '关闭学历筛选 → 博士岗也放行');

    // 我是博士 → 全部放行
    const cfgPhd = { education: { enabled: true, level: 'phd' } };
    for (const c of ['master', 'bachelor', 'phd']) {
      assert(F.checkEducation(need(c), cfgPhd).pass === true, `我是博士：要求 ${c} → 放行`);
    }

    // 我是大专 → 本科岗淘汰
    const cfgCollege = { education: { enabled: true, level: 'college' } };
    assert(F.checkEducation(need('bachelor'), cfgCollege).pass === false, '我是大专：要求本科 → 淘汰');
  }

  // ============================================================
  console.log('\n【D】applyFilter 端到端');
  {
    const html = `<!DOCTYPE html><html><body><ul>
      ${CARD('大专', '大专岗')}
      ${CARD('本科', '本科岗')}
      ${CARD('硕士', '硕士岗')}
      ${CARD('博士', '博士岗')}
      ${CARD('学历不限', '不限岗')}
    </ul></body></html>`;

    const { F } = boot(html);
    const cards = F.findJobCards().map(c => F.parseJobCard(c));
    F.config = { ...BASE, education: { enabled: true, level: 'bachelor' } };
    F.filter(cards);

    const by = t => cards.find(c => c.title === t);
    assert(by('大专岗').matched === true, '大专岗 → 保留（低于我）');
    assert(by('本科岗').matched === true, '本科岗 → 保留（等于我）');
    assert(by('硕士岗').matched === false, '硕士岗 → 淘汰（高于我）');
    assert(by('博士岗').matched === false, '博士岗 → 淘汰（高于我）');
    assert(by('不限岗').matched === true, '学历不限 → 保留');
    assert(/学历要求过高/.test(by('硕士岗').matchReason), '淘汰原因写明学历过高', by('硕士岗').matchReason);
    assert(/我的学历：本科/.test(by('硕士岗').matchReason), '原因里带我的学历', by('硕士岗').matchReason);

    // 换成硕士 → 硕士岗放行，博士岗仍淘汰
    const { F: F2 } = boot(html);
    const cards2 = F2.findJobCards().map(c => F2.parseJobCard(c));
    F2.config = { ...BASE, education: { enabled: true, level: 'master' } };
    F2.filter(cards2);
    assert(cards2.find(c => c.title === '硕士岗').matched === true, '我是硕士 → 硕士岗保留');
    assert(cards2.find(c => c.title === '博士岗').matched === false, '我是硕士 → 博士岗仍淘汰');

    // 关掉 → 全保留
    const { F: F3 } = boot(html);
    const cards3 = F3.findJobCards().map(c => F3.parseJobCard(c));
    F3.config = { ...BASE, education: { enabled: false, level: 'bachelor' } };
    F3.filter(cards3);
    assert(cards3.every(c => c.matched), '关闭学历筛选 → 全部保留');
  }

  // ============================================================
  console.log('\n【E】配置默认值与迁移');
  {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      runScripts: 'outside-only', url: 'https://www.zhipin.com/',
    });
    const ctx = dom.getInternalVMContext();
    dom.window.console.log = () => {};
    const sync = {};
    dom.window.chrome = {
      storage: {
        sync: {
          get: (k, cb) => cb(k === null ? { ...sync } : Object.fromEntries(
            [].concat(k).filter(x => x in sync).map(x => [x, sync[x]]))),
          set: (o, cb) => { Object.assign(sync, o); cb && cb(); },
        },
        local: { get: (k, cb) => cb({}), set: (o, cb) => { cb && cb(); } },
      },
    };
    vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
    const S = vm.runInContext('Storage', ctx);

    const cfg = await S.getConfig();
    assert(cfg.education !== undefined, '有 education 配置');
    assert(cfg.education.enabled === false, '学历筛选默认关闭（没选就不该乱杀）', String(cfg.education.enabled));
    assert(cfg.education.level === 'bachelor', '默认学历 = 本科', cfg.education.level);

    // 旧配置（schema 11）→ 迁移补上
    Object.assign(sync, {
      _schema: 11,
      apply: { greeting: 'hi', intervalMin: 1, intervalMax: 1, maxPerSession: 0, dailyLimit: 150, autoApplyAfterSearch: true },
      salary: { enabled: false, unit: 'both', day: { min: 0, max: 0 }, month: { min: 0, max: 0 } },
      keywords: { mode: 'or', include: [], exclude: [] },
      jobType: { enabled: false, value: 'intern' },
      experience: { enabled: true, values: ['101'] },
      location: { enabled: false, cities: [], districts: [], internOnly: false },
      stats: { totalFiltered: 0, totalApplied: 0, lastUsed: null },
    });
    const cfg2 = await S.getConfig();
    assert(cfg2._schema === 15, 'schema 推进到 15', String(cfg2._schema));
    assert(cfg2.education && cfg2.education.enabled === false, 'v11→v12：补上 education（默认关）');

    // 用户已设置过 → 不被覆盖
    Object.assign(sync, { _schema: 11, education: { enabled: true, level: 'master' } });
    const cfg3 = await S.getConfig();
    assert(cfg3.education.enabled === true && cfg3.education.level === 'master',
      '用户设置的（硕士 / 开启）保持不变', JSON.stringify(cfg3.education));

    // 脏值 → 回默认
    Object.assign(sync, { _schema: 12, education: { enabled: true, level: '研究生' } });
    const cfg4 = await S.getConfig();
    assert(cfg4.education.level === 'bachelor', '非法学历编码 → 回默认本科', cfg4.education.level);
  }

  console.log('\n' + '-'.repeat(56));
  if (failed === 0) console.log(`\x1b[32m学历筛选测试: ${passed} 通过, 0 失败\x1b[0m`);
  else console.log(`\x1b[31m学历筛选测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
