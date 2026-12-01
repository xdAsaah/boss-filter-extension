/**
 * 内容脚本清单 —— 单一真相源
 *
 * 被三处使用：
 *   1. manifest.json 的 content_scripts（授权后由浏览器自动注入）
 *   2. background/service-worker.js（补注入）
 *   3. popup/popup.js（「授权并注入」按钮）
 *
 * test/selfheal-test.js 会校验这里和 manifest.json 完全一致。
 */
self.BossInjectFiles = {
  js: [
    'utils/storage.js',
    'content/filter.js',
    'content/apply.js',
    'content/jd-scanner.js',
    'content/detail-apply.js',
    'content/auto-pilot.js',
    'content/auto-search.js',
    'content/content.js',
    'content/debug.js',
  ],
  css: ['content/inject.css'],
};
