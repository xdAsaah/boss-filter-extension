/**
 * experience-test.js — 「工作经验」多选筛选测试
 *
 * 背景：用户要求「排除 1 年以上的岗位」。
 *       BOSS 真实档位（test/exp-probe.js 实测）按「区间下界」分成：
 *         无经验要求：不限 / 在校生 / 应届生          → 保留
 *         下界 0 年 ：1年以内                        → 保留
 *         下界 >=1年：1-3年 / 3-5年 / 5-10年 / 10年以上 → 排除
 *       服务端编码 experience：101/108/102/103 保留，104~107 排除。
 *
 * 覆盖：
 *   1. EXPERIENCE_LEVELS 档位表本身（顺序、编码、下界）
 *   2. detectExperience 从真实卡片标签认档位
 *   3. applyFilter 按勾选淘汰 / 失败放行
 *   4. 服务端已筛（_serverExperience）时本地只记录不淘汰
 *   5. auto-search 的 experienceCodes / buildTasks / urlFor 多选展开
 *   6. 配置迁移 v4 → v5
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const FILTER_JS = fs.readFileSync(path.join(ROOT, 'content', 'filter.js'), 'utf8');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');
const AUTOSEARCH_JS = fs.readFileSync(path.join(ROOT, 'content', 'auto-search.js'), 'utf8');

let passed = 0, failed = 0;
const failures = [];
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; failures.push(label); console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

/** 起一个带 storage.js + filter.js 的页面上下文 */
function boot(html, url) {
  const dom = new JSDOM(html, {
    runScripts: 'outside-only', pretendToBeVisual: true,
    url: url || 'https://www.zhipin.com/web/geek/jobs?query=agent',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  dom.window.console.warn = () => {};
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  vm.runInContext(FILTER_JS, ctx, { filename: 'filter.js' });
  return {
    dom,
    ctx,
    filter: vm.runInContext('BossFilter', ctx),
    levels: vm.runInContext('EXPERIENCE_LEVELS', ctx),
    order: vm.runInContext('EXPERIENCE_ORDER', ctx),
    byCode: vm.runInContext('EXPERIENCE_BY_CODE', ctx),
    def: vm.runInContext('EXPERIENCE_DEFAULT', ctx),
    storage: vm.runInContext('Storage', ctx),
  };
}

const CARD = ({ title = 'Agent 工程师', tags = ['经验不限'], salary = '' } = {}) => `
<li class="job-card-box">
  <div class="job-info">
    <div class="job-title"><a class="job-name" href="/job_detail/abc123.html">${title}</a>
      <span class="job-salary">${salary}</span></div>
    <ul class="tag-list">${tags.map(t => `<li>${t}</li>`).join('')}</ul>
  </div>
  <div class="job-card-footer">
    <a class="boss-info"><span class="boss-name">某公司</span></a>
    <span class="company-location"> 杭州·西湖区 </span>
  </div>
</li>`;

// ============================================================
console.log('\n【T1】档位表：顺序 / 编码 / 下界');
{
  const { levels, order, byCode, def } = boot('<!DOCTYPE html><html><body></body></html>');

  assert(levels.length === 8, '共 8 个档位', String(levels.length));
  assert(order.join(',') === '101,108,102,103,104,105,106,107', '编码顺序符合 BOSS 筛选栏', order.join(','));

  // 实测编码：101=经验不限 102=应届生 103=1年以内 104=1-3年 105=3-5年 106=5-10年 107=10年以上 108=在校生
  assert(byCode['101'].label === '经验不限', '101 = 经验不限');
  assert(byCode['108'].label === '在校生', '108 = 在校生');
  assert(byCode['102'].label === '应届生', '102 = 应届生');
  assert(byCode['103'].label === '1年以内', '103 = 1年以内');
  assert(byCode['104'].label === '1-3年', '104 = 1-3年');
  assert(byCode['105'].label === '3-5年', '105 = 3-5年');
  assert(byCode['106'].label === '5-10年', '106 = 5-10年');
  assert(byCode['107'].label === '10年以上', '107 = 10年以上');

  assert(byCode['101'].minYears === null, '经验不限无下界');
  assert(byCode['103'].minYears === 0, '1年以内下界 0');
  assert(byCode['104'].minYears === 1, '1-3年下界 1  ← 关键：应被排除');
  assert(byCode['105'].minYears === 3, '3-5年下界 3');
  assert(byCode['107'].minYears === 10, '10年以上下界 10');

  assert(def.join(',') === '101,108,102,103', '默认集合 = 101/108/102/103', def.join(','));

  // ★ 关键回归：编码必须是三位数。两位码拼进 URL 会让 BOSS 返回 0 条岗位
  assert(levels.every(l => /^10[1-8]$/.test(l.code)),
    '所有编码都是 BOSS 真实的三位码（10x）', levels.map(l => l.code).join(','));

  const excluded = levels.filter(l => !def.includes(l.code));
  assert(excluded.every(l => l.minYears >= 1), '被排除的档位下界全部 >= 1 年',
    excluded.map(l => `${l.label}:${l.minYears}`).join(' '));
  assert(excluded.length === 4, '恰好排除 4 个档位（1-3年 / 3-5年 / 5-10年 / 10年以上）', String(excluded.length));
}

// ============================================================
console.log('\n【T2】detectExperience 从真实标签认档位');
{
  const { filter } = boot('<!DOCTYPE html><html><body></body></html>');

  const cases = [
    [['经验不限'], '101'], [['在校/应届'], '102'], [['在校生'], '108'], [['应届生'], '102'],
    [['1年以内'], '103'], [['1-3年'], '104'], [['3-5年'], '105'], [['5-10年'], '106'], [['10年以上'], '107'],
  ];
  for (const [tags, want] of cases) {
    const got = filter.detectExperience(tags, tags.join(' '));
    assert((got ? got.code : null) === want, `标签 ${tags[0]} → ${want || '认不出'}`,
      got ? got.code : 'null');
  }

  // 真实快照里的形态：标签是「1-3年」+「本科」
  const r = filter.detectExperience(['1-3年', '本科'], '1-3年 本科');
  assert(r && r.code === '104', '真实卡片「1-3年 / 本科」→ 1-3年', r && r.code);

  // 认不出 → null（调用方放行）
  assert(filter.detectExperience(['本科', '硕士'], '本科 硕士') === null, '只有学历标签 → 认不出');
  assert(filter.detectExperience([], '') === null, '空标签 → 认不出');

  // 整卡文本兜底
  const t1 = filter.detectExperience([], '要求 3-5年 经验 本科');
  assert(t1 && t1.code === '105', '兜底：整卡文本「3-5年」→ 105', t1 && t1.code);
  const t2 = filter.detectExperience([], '经验不限，欢迎投递');
  assert(t2 && t2.code === '101', '兜底：整卡文本「经验不限」→ 101', t2 && t2.code);
}

// ============================================================
console.log('\n【T3】applyFilter 按勾选淘汰 / 失败放行');
{
  const html = `<!DOCTYPE html><html><body><ul>
    ${CARD({ title: 'A岗', tags: ['经验不限'] })}
    ${CARD({ title: 'B岗', tags: ['1年以内'] })}
    ${CARD({ title: 'C岗', tags: ['1-3年'] })}
    ${CARD({ title: 'D岗', tags: ['3-5年'] })}
    ${CARD({ title: 'E岗', tags: ['本科'] })}
  </ul></body></html>`;
  const { dom, filter } = boot(html);
  const cards = filter.findJobCards().map(c => filter.parseJobCard(c));

  const cfg = {
    enabled: true,
    keywords: { mode: 'or', include: [], exclude: [] },
    companyBlacklist: [],
    jobType: { enabled: false },
    hrActivity: { enabled: false, minLevel: 'any' },
    location: { enabled: false, cities: [], districts: [] },
    salary: { enabled: false },
    skipContacted: false,
    experience: { enabled: true, values: ['101', '108', '102', '103'] },
  };
  filter.config = cfg;
  filter.filter(cards);

  const by = t => cards.find(c => c.title === t);
  assert(by('A岗').matched === true, '经验不限 → 保留');
  assert(by('B岗').matched === true, '1年以内 → 保留');
  assert(by('C岗').matched === false, '1-3年 → 淘汰（下界=1 年）');
  assert(by('D岗').matched === false, '3-5年 → 淘汰');
  assert(by('E岗').matched === true, '认不出经验 → 放行（失败不误杀）✅');
  assert(/工作经验不符/.test(by('C岗').matchReason), '淘汰原因写明「工作经验不符」', by('C岗').matchReason);
  assert(/1-3年/.test(by('C岗').matchReason), '原因里带档位名', by('C岗').matchReason);
  assert(/1年以内/.test(by('C岗').matchReason), '原因里列出允许的档位', by('C岗').matchReason);

  // 全选 → 都不淘汰
  filter.config = { ...cfg, experience: { enabled: true, values: ['101', '108', '102', '103', '104', '105', '106', '107'] } };
  filter.filter(cards);
  assert(cards.every(c => c.matched), '全选 8 档 → 一个都不淘汰');

  // 一个都不勾 → 不筛（避免全杀）
  filter.config = { ...cfg, experience: { enabled: true, values: [] } };
  filter.filter(cards);
  assert(cards.every(c => c.matched), '一个档位都没勾 → 不筛（不会全杀）✅');

  // ★ 配置残留旧版两位码 → 不能变成「全杀」
  //   （两位码与档位表完全不匹配，如果直接做 Set 比对，所有卡片都会判「经验不符」）
  filter.config = { ...cfg, experience: { enabled: true, values: ['01', '08', '02', '03'] } };
  filter.filter(cards);
  assert(cards.every(c => c.matched),
    '配置残留两位码 → 按「不筛」处理，不会全杀 ✅',
    cards.filter(c => !c.matched).map(c => c.title + ':' + c.matchReason).join(' | '));

  // 新旧混用：只要有一个合法码就按合法的筛
  filter.config = { ...cfg, experience: { enabled: true, values: ['01', '101'] } };
  filter.filter(cards);
  assert(by('A岗').matched === true, '混合编码：合法码 101 → 经验不限通过');
  assert(by('C岗').matched === false, '混合编码：1-3年 仍被淘汰（说明筛选没失效）');

  // 关掉开关 → 不筛
  filter.config = { ...cfg, experience: { enabled: false, values: ['101'] } };
  filter.filter(cards);
  assert(cards.every(c => c.matched), '关闭经验筛选 → 不筛');
}

// ============================================================
console.log('\n【T4】服务端已筛（_serverExperience）→ 本地只记录不淘汰');
{
  const html = `<!DOCTYPE html><html><body><ul>${CARD({ title: 'C岗', tags: ['1-3年'] })}</ul></body></html>`;
  const { dom, filter } = boot(html, 'https://www.zhipin.com/web/geek/jobs?experience=103');
  const cards = filter.findJobCards().map(c => filter.parseJobCard(c));

  filter.config = {
    enabled: true,
    keywords: { mode: 'or', include: [], exclude: [] },
    companyBlacklist: [],
    jobType: { enabled: false },
    hrActivity: { enabled: false, minLevel: 'any' },
    location: { enabled: false, cities: [], districts: [] },
    salary: { enabled: false },
    skipContacted: false,
    experience: { enabled: true, values: ['101', '108', '102', '103'] },
    _serverExperience: '103',
  };
  filter.filter(cards);
  assert(cards[0].matched === true, 'URL 已带 experience → 本地不淘汰（服务端说了算）✅');
  assert(cards[0].serverScreenedExperience === true, '标记 serverScreenedExperience=true');
}

// ============================================================
console.log('\n【T5】auto-search：多选展开 + URL 拼参');
{
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://www.zhipin.com/web/geek/jobs',
  });
  const ctx = dom.getInternalVMContext();
  dom.window.console.log = () => {};
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  vm.runInContext(AUTOSEARCH_JS, ctx, { filename: 'auto-search.js' });
  const AS = vm.runInContext('BossAutoSearch', ctx);

  const base = {
    searchKeywords: ['agent'],
    keywords: { mode: 'or', include: [], exclude: [] },
    jobType: { enabled: false, value: 'intern' },
    location: { enabled: true, cities: ['杭州'] },
  };

  // 默认 4 个档位 → 4 轮搜索
  const cfg4 = { ...base, experience: { enabled: true, values: ['101', '108', '102', '103'] } };
  const codes = AS.experienceCodes(cfg4);
  assert(codes.join(',') === '101,108,102,103', 'experienceCodes 按筛选栏顺序返回', codes.join(','));

  const tasks = AS.buildTasks(cfg4);
  assert(tasks.length === 4, '4 个档位 → 展开成 4 个任务（每个各搜一轮）', String(tasks.length));
  assert(tasks.every(t => t.experience), '每个任务都带 experience');
  assert(tasks.map(t => t.experience).join(',') === '101,108,102,103', '任务顺序稳定', tasks.map(t => t.experience).join(','));

  const u = AS.urlFor({ keyword: 'agent', city: '杭州', experience: '103' });
  assert(u.includes('experience=103'), 'URL 拼上 experience=103', u);
  assert(u.includes('query=agent'), 'URL 仍带 query', u);
  assert(u.includes('city=101210100'), 'URL 仍带 city', u);

  // jobType × experience 交叉展开
  const cfgX = {
    ...base,
    jobType: { enabled: true, value: 'intern' },
    experience: { enabled: true, values: ['101', '103'] },
  };
  const tx = AS.buildTasks(cfgX);
  assert(tx.length === 2, '单类型 × 2 档位 → 2 个任务', String(tx.length));
  assert(tx.every(t => t.jobType === '1902'), '每个任务都带 jobType=1902');

  // 未启用 / 空 → 不拼参数，退化成 1 个任务（向后兼容）
  const tOff = AS.buildTasks({ ...base, experience: { enabled: false, values: ['101'] } });
  assert(tOff.length === 1, '未启用经验筛选 → 1 个任务', String(tOff.length));
  assert(!tOff[0].experience, '未启用 → task.experience 为空', JSON.stringify(tOff[0].experience));

  const tEmpty = AS.buildTasks({ ...base, experience: { enabled: true, values: [] } });
  assert(tEmpty.length === 1, '勾 0 个档位 → 1 个任务（不筛）', String(tEmpty.length));
  assert(!tEmpty[0].experience, '勾 0 个 → 不拼 experience');

  const u0 = AS.urlFor({ keyword: 'agent', city: '杭州' });
  assert(!u0.includes('experience='), '旧 task 无 experience → URL 不含该参数（向后兼容）', u0);

  // 脏值必须被过滤掉
  const dirty = AS.experienceCodes({ experience: { enabled: true, values: ['101', 'xx', '99', '103'] } });
  assert(dirty.join(',') === '101,103', '脏编码被过滤，只留合法档位', dirty.join(','));
}

// ============================================================
console.log('\n【T6】配置迁移 v4 → v5');
{
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://www.zhipin.com/',
  });
  const ctx = dom.getInternalVMContext();
  const store = {};
  const localStore = {};
  dom.window.chrome = {
    storage: {
      sync: {
        get: (k, cb) => cb(k === null ? { ...store } : Object.fromEntries(Object.keys(store).filter(x => [].concat(k).includes(x)).map(x => [x, store[x]]))),
        set: (o, cb) => { Object.assign(store, o); cb && cb(); },
      },
      local: {
        get: (k, cb) => cb(k === null ? { ...localStore } : Object.fromEntries(Object.keys(localStore).filter(x => [].concat(k).includes(x)).map(x => [x, localStore[x]]))),
        set: (o, cb) => { Object.assign(localStore, o); cb && cb(); },
      },
    },
  };
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  const Storage = vm.runInContext('Storage', ctx);

  (async () => {
    // 旧配置：schema 4，没有 experience 字段
    Object.assign(store, {
      _schema: 4,
      enabled: true,
      searchKeywords: ['agent'],
      keywords: { mode: 'or', include: [], exclude: [] },
      jobType: { enabled: true, value: 'fulltime' },
      companyBlacklist: [],
      salary: { enabled: false, unit: 'auto', day: { min: 100, max: 400 }, month: { min: 0, max: 100 } },
      apply: { greeting: 'hi', intervalMin: 3, intervalMax: 6, maxPerSession: 0 },
      appliedJobs: [],
      stats: { totalFiltered: 0, totalApplied: 0, lastUsed: null },
    });

    const cfg = await Storage.getConfig();
    assert(cfg.experience !== undefined, 'v4 → v5：补上 experience 字段');
    assert(cfg.experience.enabled === true, '经验筛选默认开启');
    assert(cfg.experience.values.join(',') === '101,108,102,103', '默认集合 = 101/108/102/103', cfg.experience.values.join(','));
    assert(cfg._schema === 10, 'schema 推进到 10', String(cfg._schema));
    assert(cfg.jobType.value === 'fulltime', '其它配置不受影响');

    // 再读一次：应稳定（幂等），且不再重复迁移
    const cfg2 = await Storage.getConfig();
    assert(cfg2.experience.values.join(',') === '101,108,102,103', '重复读取结果稳定');

    // 用户在最新 schema 上自定义过 → 不被覆盖
    store._schema = 9;
    store.experience = { enabled: false, values: ['101', '104'] };
    const cfg3 = await Storage.getConfig();
    assert(cfg3.experience.values.join(',') === '101,104', '用户自定义的档位保持不变', cfg3.experience.values.join(','));
    assert(cfg3.experience.enabled === false, '用户关掉的开关保持关闭');

    // 脏值清理：非法编码被剔除
    store.experience = { enabled: true, values: ['101', 'zzz', '107'] };
    const cfg4 = await Storage.getConfig();
    assert(cfg4.experience.values.join(',') === '101,107', '非法编码被清理', cfg4.experience.values.join(','));

    // 重复编码去重
    store.experience = { enabled: true, values: ['101', '101', '103'] };
    const cfg5 = await Storage.getConfig();
    assert(cfg5.experience.values.join(',') === '101,103', '重复编码去重', cfg5.experience.values.join(','));

    // values 不是数组 → 回默认
    store.experience = { enabled: true, values: 'nonsense' };
    const cfg6 = await Storage.getConfig();
    assert(cfg6.experience.values.join(',') === '101,108,102,103', 'values 非数组 → 回默认集合', cfg6.experience.values.join(','));

    // 清掉开关
    store.experience = { enabled: false, values: ['101'] };
    const cfg7 = await Storage.getConfig();
    assert(cfg7.experience.enabled === false, '关闭状态被保留');

    // ---------- v6 → v7：两位码修正为三位码（「一个岗都不显示」的根因） ----------
    store._schema = 6;
    store.experience = { enabled: true, values: ['01', '08', '02', '03'] };
    const cfg8 = await Storage.getConfig();
    assert(cfg8.experience.values.join(',') === '101,108,102,103',
      'v6 两位码自动迁成三位码', cfg8.experience.values.join(','));
    assert(cfg8._schema === 10, '迁移后 schema = 10', String(cfg8._schema));

    // 全部 8 档都要能迁
    store._schema = 6;
    store.experience = { enabled: true, values: ['01', '08', '02', '03', '04', '05', '06', '07'] };
    const cfg9 = await Storage.getConfig();
    assert(cfg9.experience.values.join(',') === '101,108,102,103,104,105,106,107',
      '8 个档位全部正确迁移', cfg9.experience.values.join(','));

    // 已经是三位码的（新装用户）→ 原样不动
    store._schema = 6;
    store.experience = { enabled: true, values: ['101', '104'] };
    const cfgA = await Storage.getConfig();
    assert(cfgA.experience.values.join(',') === '101,104', '已是三位码 → 原样保留', cfgA.experience.values.join(','));

    console.log('\n' + '-'.repeat(56));
    if (failed === 0) console.log(`\x1b[32m工作经验测试: ${passed} 通过, 0 失败\x1b[0m`);
    else console.log(`\x1b[31m工作经验测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
    process.exit(failed === 0 ? 0 : 1);
  })();
}
