/**
 * 一键运行全部测试
 *
 *   node test/run-all.js
 *
 * 包含：
 *   1. 逻辑测试     run-test.js         — filter.js 筛选算法（含 class 混淆 / 结构信号兜底）
 *   2. 集成测试     integration-test.js — 加载真实 content.js 全套脚本跑完整链路
 *   3. 真实DOM测试  real-dom-test.js    — 用真实 BOSS 列表页导出的卡片验证解析与筛选
 *   4. 深度扫描测试 deepscan-test.js    — fetch 详情页读 JD → 关键词复核 的完整链路
 *   5. 自动驾驶测试 autopilot-test.js   — 筛选→投递→翻页 主循环与安全阀
 *   6. 自动搜索测试 auto-search-test.js — 关键词×城市编排、去重、续跑、超时
 *   7. 求职类型测试 jobtype-test.js     — 实习/全职判定 + 配置迁移
 *   8. 自愈注入测试 selfheal-test.js    — SW 补注入逻辑 + 文件清单与 manifest 一致性
 *   9. 薪资/已沟通   salary-contacted-test.js — 日薪↔月薪单位感知 + 已沟通过滤
 *  10. 工作经验测试  experience-test.js     — 经验档位多选 + 服务端 experience 参数 + 迁移
 */
const path = require('path');
const { spawnSync } = require('child_process');

// 依赖 jsdom：优先用本机 node_modules，找不到则提示
let nodePath = process.env.NODE_PATH || '';
try { require('jsdom'); } catch (e) {
  const fallback = path.join(process.env.USERPROFILE || process.env.HOME || '', '.workbuddy', 'binaries', 'node', 'workspace', 'node_modules');
  if (require('fs').existsSync(path.join(fallback, 'jsdom'))) {
    nodePath = nodePath ? fallback + path.delimiter + nodePath : fallback;
  } else {
    console.error('缺少依赖 jsdom。请先安装：');
    console.error('  npm install jsdom');
    console.error('或设置 NODE_PATH 指向已安装 jsdom 的 node_modules 目录。');
    process.exit(1);
  }
}

/**
 * 测试套件清单
 *   [名称, 文件名, 依赖的数据文件（可选）]
 *
 * ★ 第三列是「本机真实快照」。出于隐私，真实 BOSS 页面快照不随仓库分发，
 *   所以 clone 下来的仓库里这些文件不存在 —— 此时该套件会被**跳过**并说明原因，
 *   而不是判为失败。想跑真实 DOM 测试的话，自己从页面上导出快照放回 test/ 即可。
 */
const suites = [
  ['逻辑测试', 'run-test.js'],
  ['集成测试', 'integration-test.js'],
  ['真实DOM测试', 'real-dom-test.js', ['real-list-snapshot.html']],
  ['深度扫描测试', 'deepscan-test.js', ['real-list-snapshot.html']],
  ['自动驾驶测试', 'autopilot-test.js'],
  ['自动搜索测试', 'auto-search-test.js'],
  ['求职类型测试', 'jobtype-test.js'],
  ['自愈注入测试', 'selfheal-test.js'],
  ['薪资/已沟通测试', 'salary-contacted-test.js'],
  ['工作经验测试', 'experience-test.js'],
  ['去重/每日上限测试', 'dedup-daily-test.js'],
  ['停止/间隔测试', 'autosearch-stop-test.js'],
  ['自动搜索循环修复测试', 'autosearch-loop-test.js'],
  ['外包/间隔设置测试', 'outsourcing-test.js'],
  ['猎头/地点测试', 'headhunter-location-test.js'],
  ['学历筛选测试', 'education-test.js'],
  ['清除结果测试', 'clear-results-test.js'],
  ['私用区字符/无效卡片测试', 'private-chars-test.js'],
  ['投递心跳/假成功修复测试', 'apply-ack-test.js'],
  ['已沟通过弹窗处理测试', 'dup-dialog-test.js'],
  ['职能/技术栈过滤测试', 'title-filters-test.js'],
  ['搜索词匹配岗位名称测试', 'keywords-fromsearch-test.js'],
  ['翻页上限测试', 'page-limit-test.js'],
  ['NodeList 误用防护测试', 'nodelist-guard-test.js'],
  ['扩展可加载性测试', 'extension-loadable-test.js'],
  ['薪资双区间/筛满即止测试', 'dual-salary-autofill-test.js'],
  ['薪资区间语义测试', 'salary-range-semantics-test.js'],
  ['操作节奏测试', 'pacing-test.js'],
  ['可中断停止测试', 'interruptible-stop-test.js'],
  ['卡片已沟通标记测试', 'card-applied-mark-test.js'],
  ['popup界面测试', 'popup-experience-ui.js'],
];

let failedSuites = 0;
let skippedSuites = 0;
for (const [name, file, deps] of suites) {
  // 依赖的本机数据缺失 → 跳过（不算失败）
  const missing = (deps || []).filter(d => !require('fs').existsSync(path.join(__dirname, d)));
  if (missing.length) {
    console.log(`\n跳过「${name}」：缺少本机数据 ${missing.join(', ')}（真实快照不随仓库分发）`);
    skippedSuites++;
    continue;
  }

  const r = spawnSync(process.execPath, [path.join(__dirname, file)], {
    stdio: 'inherit',
    env: { ...process.env, NODE_PATH: nodePath },
  });
  if (r.status !== 0) failedSuites++;
}

console.log('\n' + '#'.repeat(64));
if (failedSuites === 0) {
  console.log(' 全部测试套件通过 ✅' + (skippedSuites ? `（跳过 ${skippedSuites} 个依赖本机数据的套件）` : ''));
} else console.log(' 有 ' + failedSuites + ' 个测试套件失败 ❌');
console.log('#'.repeat(64) + '\n');
process.exit(failedSuites === 0 ? 0 : 1);
