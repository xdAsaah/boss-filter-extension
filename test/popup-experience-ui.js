/**
 * 打开真实 popup.html，验证「工作经验」多选 UI 的渲染与读写
 * 用 JSDOM 模拟 chrome.storage，跑真实的 popup.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'popup', 'popup.html'), 'utf8');
const STORAGE_JS = fs.readFileSync(path.join(ROOT, 'utils', 'storage.js'), 'utf8');
const POPUP_JS = fs.readFileSync(path.join(ROOT, 'popup', 'popup.js'), 'utf8');

let passed = 0, failed = 0;
function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  \x1b[32m✓\x1b[0m ' + label); }
  else { failed++; console.log('  \x1b[31m✗ ' + label + '\x1b[0m' + (detail ? '  → ' + detail : '')); }
}

(async () => {
  const store = {
    _schema: 6,
    enabled: true,
    searchKeywords: ['agent'],
    keywords: { mode: 'or', include: [], exclude: [] },
    jobType: { enabled: true, value: 'intern' },
    companyBlacklist: ['外包'],
    experience: { enabled: true, values: ['101', '108', '102', '103'] },
    salary: { enabled: false, unit: 'auto', day: { min: 100, max: 400 }, month: { min: 0, max: 100 } },
    apply: { greeting: 'hi', intervalMin: 3, intervalMax: 6, maxPerSession: 0, dailyLimit: 200 },
    stats: { totalFiltered: 0, totalApplied: 0, lastUsed: null },
  };
  // 已投递历史与今日计数在 local（数据层）。date 留空 → getDailyCount 会视作跨天归零。
  const localStore = { bossData: { appliedJobs: ['J1', 'J2', 'J3'], daily: { date: '', count: 3 } } };

  const dom = new JSDOM(HTML, {
    runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://www.zhipin.com/',
  });
  const w = dom.window;
  w.console.log = () => {}; w.console.warn = () => {}; w.console.error = () => {};

  w.chrome = {
    storage: {
      sync: {
        get: (k, cb) => cb(k === null ? { ...store } : Object.fromEntries(
          [].concat(k).filter(x => x in store).map(x => [x, store[x]]))),
        set: (o, cb) => { Object.assign(store, o); cb && cb(); },
      },
      local: {
        get: (k, cb) => cb(k === null ? { ...localStore } : Object.fromEntries(
          [].concat(k).filter(x => x in localStore).map(x => [x, localStore[x]]))),
        set: (o, cb) => { Object.assign(localStore, o); cb && cb(); },
      },
    },
    tabs: { query: (q, cb) => cb([]), sendMessage: () => {} },
    permissions: { request: async () => true },
    scripting: { executeScript: async () => [{ result: {} }], insertCSS: async () => {} },
    runtime: { getManifest: () => ({ version: '1.5.2' }) },
  };
  w.self = w;

  const ctx = dom.getInternalVMContext();
  vm.runInContext(STORAGE_JS, ctx, { filename: 'storage.js' });
  vm.runInContext(POPUP_JS, ctx, { filename: 'popup.js' });

  // 触发 DOMContentLoaded（popup.js 的入口）
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await new Promise(r => setTimeout(r, 400));

  const doc = w.document;
  const box = doc.getElementById('experienceBox');

  console.log('\n【UI】工作经验多选渲染');
  assert(!!box, '存在 #experienceBox 容器');
  const labels = [...box.querySelectorAll('label')];
  assert(labels.length === 8, '渲染出 8 个档位', String(labels.length));

  const texts = labels.map(l => l.querySelector('span').textContent);
  assert(texts.join(',') === '经验不限,在校生,应届生,1年以内,1-3年,3-5年,5-10年,10年以上',
    '档位文案与 BOSS 一致', texts.join(','));

  const checked = labels.filter(l => l.querySelector('input').checked).map(l => l.querySelector('span').textContent);
  assert(checked.join(',') === '经验不限,在校生,应届生,1年以内',
    '默认勾选 = 无经验要求 + 1年以内', checked.join(','));

  const onCount = labels.filter(l => l.classList.contains('on')).length;
  assert(onCount === 4, '选中项带 .on 高亮类', String(onCount));

  assert(doc.getElementById('toggleExperience').checked === true, '总开关默认开启');

  const badge = labels[4].querySelector('.exp-min');
  assert(badge && badge.textContent === '≥1年', '1-3年 标出下界 ≥1年', badge && badge.textContent);

  console.log('\n【UI】快捷按钮');
  doc.getElementById('expAll').click();
  await new Promise(r => setTimeout(r, 60));
  assert([...box.querySelectorAll('input')].filter(c => c.checked).length === 8, '「全选」→ 8 个全勾');

  doc.getElementById('expNone').click();
  await new Promise(r => setTimeout(r, 60));
  assert([...box.querySelectorAll('input')].filter(c => c.checked).length === 0, '「全不选」→ 0 个勾选');
  assert(/一个档位都没勾/.test(doc.getElementById('experienceHint').textContent), '全不选时给出警示', doc.getElementById('experienceHint').textContent);

  doc.getElementById('expDefault').click();
  await new Promise(r => setTimeout(r, 60));
  const back = [...box.querySelectorAll('input')].filter(c => c.checked).map(c => c.value);
  assert(back.join(',') === '101,108,102,103', '「排除 1 年以上」→ 回到默认 4 档', back.join(','));

  console.log('\n【UI】保存回 storage');
  // 改成只留「经验不限」+「1-3年」
  [...box.querySelectorAll('label')].forEach(l => {
    const cb = l.querySelector('input');
    const want = cb.value === '101' || cb.value === '104';
    if (cb.checked !== want) { cb.checked = want; cb.dispatchEvent(new w.Event('change')); }
  });
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 400));

  assert(store.experience !== undefined, '保存后 store 里有 experience');
  assert(store.experience.values.join(',') === '101,104', '保存的档位 = 101,104', store.experience.values.join(','));
  assert(store.experience.enabled === true, '开关状态一并保存');
  assert(store.companyBlacklist.join(',') === '外包', '其它配置未被破坏');

  assert(store.apply.dailyLimit === 150, '每日上限默认 150 被保存', String(store.apply.dailyLimit));

  console.log('\n【UI】每日上限');
  const dailyInput = doc.getElementById('applyDailyLimit');
  assert(!!dailyInput, '存在「每日上限」输入框');
  assert(dailyInput.value === '150', '读配置回填 150', dailyInput.value);
  assert(doc.getElementById('dailyLimitLabel').textContent === '150', '右侧标签显示 150');
  dailyInput.value = '50';
  dailyInput.dispatchEvent(new w.Event('input'));
  await new Promise(r => setTimeout(r, 80));
  assert(doc.getElementById('dailyLimitLabel').textContent === '50', '改值后标签实时跟随', doc.getElementById('dailyLimitLabel').textContent);
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.apply.dailyLimit === 50, '每日上限改动被保存', String(store.apply.dailyLimit));

  console.log('\n【UI】排除外包公司');
  const outCb = doc.getElementById('toggleExcludeOutsourcing');
  assert(!!outCb, '存在「排除外包公司」勾选项');
  assert(outCb.checked === true, '默认勾选（推荐开启）');
  assert(store.excludeOutsourcing === true, '保存后配置里 excludeOutsourcing = true',
    String(store.excludeOutsourcing));
  outCb.checked = false;
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.excludeOutsourcing === false, '取消勾选后被保存为 false', String(store.excludeOutsourcing));

  console.log('\n【UI】投递间隔（单输入框）');
  const iv = doc.getElementById('applyInterval');
  assert(!!iv, '存在「投递间隔」输入框');
  assert(!doc.getElementById('applyIntervalMin'), '旧的「最小」输入框已移除');
  assert(!doc.getElementById('applyIntervalMax'), '旧的「最大」输入框已移除');
  iv.value = '7';
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.apply.intervalMin === 7 && store.apply.intervalMax === 7,
    '填 7 秒 → 保存为固定 7-7', `${store.apply.intervalMin}-${store.apply.intervalMax}`);

  // 空值 / 0 → 回到默认 1 秒
  iv.value = '';
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.apply.intervalMin === 1 && store.apply.intervalMax === 1,
    '清空 → 回到默认 1 秒', `${store.apply.intervalMin}-${store.apply.intervalMax}`);

  console.log('\n【UI】薪资双区间');
  const salaryEnabled = doc.getElementById('toggleSalary');
  salaryEnabled.checked = true;
  doc.getElementById('salaryDayMin').value = '150';
  doc.getElementById('salaryDayMax').value = '300';
  doc.getElementById('salaryMonthMin').value = '15';
  doc.getElementById('salaryMonthMax').value = '30';
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));

  assert(store.salary.unit === 'both', '保存 unit = both（两套同时生效）', store.salary.unit);
  assert(store.salary.day.min === 150 && store.salary.day.max === 300,
    '日薪区间 150-300 被保存', JSON.stringify(store.salary.day));
  assert(store.salary.month.min === 15 && store.salary.month.max === 30,
    '月薪区间 15-30 被保存', JSON.stringify(store.salary.month));
  assert(!doc.getElementById('salaryUnit'), '旧的「计价单位」下拉已移除');
  assert(!doc.getElementById('salaryMin'), '旧的单组输入框已移除');

  // 留空 = 该单位不限制
  doc.getElementById('salaryDayMin').value = '';
  doc.getElementById('salaryDayMax').value = '';
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.salary.day.min === 0 && store.salary.day.max === 0,
    '日薪留空 → 0,0（该单位不限制）', JSON.stringify(store.salary.day));
  assert(store.salary.month.min === 15, '月薪区间不受影响', JSON.stringify(store.salary.month));

  console.log('\n【UI】筛满自动投递');
  const autoCb = doc.getElementById('toggleAutoApplyAfterSearch');
  assert(!!autoCb, '存在「筛满就自动投递」勾选项');
  assert(autoCb.checked === true, '默认勾选');
  assert(store.apply.autoApplyAfterSearch === true, '保存后为 true', String(store.apply.autoApplyAfterSearch));
  autoCb.checked = false;
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.apply.autoApplyAfterSearch === false, '取消勾选后被保存为 false', String(store.apply.autoApplyAfterSearch));

  console.log('\n【UI】过滤猎头');
  const hhCb = doc.getElementById('toggleExcludeHeadhunter');
  assert(!!hhCb, '存在「过滤猎头」勾选项');
  assert(hhCb.checked === true, '默认勾选');
  assert(store.excludeHeadhunter === true, '保存后 excludeHeadhunter = true', String(store.excludeHeadhunter));
  hhCb.checked = false;
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.excludeHeadhunter === false, '取消勾选后被保存为 false', String(store.excludeHeadhunter));
  // 与外包开关相互独立
  assert(store.excludeOutsourcing === false && store.excludeHeadhunter === false,
    '外包与猎头是两个独立字段', `外包=${store.excludeOutsourcing} 猎头=${store.excludeHeadhunter}`);

  console.log('\n【UI】地点只限实习');
  doc.getElementById('toggleLocation').checked = true;
  doc.getElementById('locationCities').value = '杭州';
  const locInternCb = doc.getElementById('toggleLocationInternOnly');
  assert(!!locInternCb, '存在「地点限制只对实习岗生效」勾选项');
  assert(locInternCb.checked === false, '默认不勾选');
  locInternCb.checked = true;
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.location.internOnly === true, '勾选后被保存为 true', String(store.location.internOnly));
  assert(store.location.cities.join(',') === '杭州', '城市一并保存', store.location.cities.join(','));

  console.log('\n【UI】学历筛选');
  const eduCb = doc.getElementById('toggleEducation');
  const eduSel = doc.getElementById('educationLevel');
  assert(!!eduCb, '存在「学历」开关');
  assert(!!eduSel, '存在学历下拉');
  assert(eduCb.checked === false, '默认关闭（没选就不该乱杀）');
  assert(eduSel.value === 'bachelor', '默认选中本科', eduSel.value);
  const eduOpts = [...eduSel.options].map(o => o.textContent);
  assert(eduOpts.join(',') === '初中及以下,中专/中技,高中,大专,本科,硕士,博士',
    '下拉选项与 BOSS 学历档位一致', eduOpts.join(','));
  eduCb.checked = true;
  eduSel.value = 'master';
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.education.enabled === true, '开启后被保存', String(store.education.enabled));
  assert(store.education.level === 'master', '选择的硕士被保存', store.education.level);

  console.log('\n【UI】职能 / 技术栈过滤');
  const ktCb = doc.getElementById('toggleKeywordTitleOnly');
  const blCb = doc.getElementById('toggleTitleBlocklist');
  const blExtra = doc.getElementById('titleBlocklistExtra');
  const tsCb = doc.getElementById('toggleTechStackExclude');
  const tsBox = doc.getElementById('techStackBox');

  assert(!!ktCb, '存在「关键词只匹配标题」勾选项');
  assert(ktCb.checked === false, '默认不勾选');
  assert(!!blCb, '存在「排除非技术职能」勾选项');
  assert(blCb.checked === true, '职能黑名单默认开启');
  assert(!!tsCb, '存在「排除指定技术栈」勾选项');
  assert(tsCb.checked === false, '技术栈排除默认关闭');

  assert(!!tsBox, '存在技术栈复选框容器');
  const stackLabels = [...tsBox.querySelectorAll('label span')].map(x => x.textContent);
  assert(stackLabels.length === 7, '渲染出 7 个技术栈选项', String(stackLabels.length));
  assert(stackLabels.join(',') === 'Golang,Java,C/C++,.NET/C#,PHP,前端,运维/SRE',
    '技术栈选项内容正确', stackLabels.join(','));

  // 勾选 Golang + Java，开关键词只匹配标题，保存
  ktCb.checked = true;
  blCb.checked = true;
  blExtra.value = '管培生, 实习生招募';
  tsCb.checked = true;
  const golangCb = [...tsBox.querySelectorAll('input')].find(c => c.value === 'golang');
  const javaCb = [...tsBox.querySelectorAll('input')].find(c => c.value === 'java');
  golangCb.checked = true; golangCb.dispatchEvent(new w.Event('change'));
  javaCb.checked = true; javaCb.dispatchEvent(new w.Event('change'));

  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));

  assert(store.keywords.titleOnly === true, '关键词只匹配标题被保存', String(store.keywords.titleOnly));
  assert(store.titleBlocklist.enabled === true, '职能黑名单开启被保存');
  assert(store.titleBlocklist.extra.join(',') === '管培生,实习生招募',
    '自定义追加词被保存', store.titleBlocklist.extra.join(','));
  assert(store.techStackExclude.enabled === true, '技术栈排除开启被保存');
  assert(store.techStackExclude.stacks.join(',') === 'golang,java',
    '勾选的技术栈被保存', store.techStackExclude.stacks.join(','));

  console.log('\n【UI】单组翻页上限');
  const mp = doc.getElementById('collectMaxPages');
  assert(!!mp, '存在「单组最多翻几页」输入框');
  assert(mp.value === '50', '默认回填 50', mp.value);
  mp.value = '0';
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.collect && store.collect.maxPagesPerTask === 0,
    '填 0（不限）被保存', JSON.stringify(store.collect));
  mp.value = '80';
  doc.getElementById('btnSave').click();
  await new Promise(r => setTimeout(r, 300));
  assert(store.collect.maxPagesPerTask === 80, '填 80 被保存', JSON.stringify(store.collect));

  console.log('\n' + '-'.repeat(56));
  console.log(failed === 0
    ? `\x1b[32mpopup UI 测试: ${passed} 通过, 0 失败\x1b[0m`
    : `\x1b[31mpopup UI 测试: ${passed} 通过, ${failed} 失败\x1b[0m`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error('ERR', e.message, e.stack); process.exit(1); });
