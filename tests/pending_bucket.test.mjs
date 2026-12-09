// 属性测试：yuketang.js 的 pendingAutoStart 分桶逻辑。
// 跑法：node tests/pending_bucket.test.mjs
const fs = await import('node:fs/promises');
const src = await fs.readFile('/Users/songsong/code/yuketang-jiaoben/yuketang.js', 'utf8');
const start = src.indexOf('const Store = {');
const end = src.indexOf('\n  };\n', start);
const storeSrc = src.slice(start, end + 5);

const data = new Map();
const localStorage = {
  getItem: (k) => (data.has(k) ? data.get(k) : null),
  setItem: (k, v) => data.set(k, String(v)),
  removeItem: (k) => data.delete(k),
};
const Config = { storageKeys: { pendingAutoStart: 'p' } };
const Utils = { safeJSONParse: (v, f) => { try { return JSON.parse(v); } catch { return f; } } };
const body = storeSrc.replace(/^const Store = /, '').replace(/;\s*$/, '');
const Store = eval('(' + body + ')');

const assert = (cond, name) => { if (!cond) { console.error('FAIL', name); process.exitCode = 1; } else { console.log('ok', name); } };
const KEY = 'p';
const now = Date.now();

// 1. 旧版单条格式迁移
localStorage.setItem(KEY, JSON.stringify({ classroomId: 'A', returnUrl: '/a', ts: now }));
assert(Store.getPendingAutoStart().classroomId === 'A', '旧格式读取');
assert(Store.getPendingAutoStart('A').returnUrl === '/a', '旧格式按课程读取');

// 2. 两门课并行互不覆盖
Store.setPendingAutoStart('A', '/a');
Store.setPendingAutoStart('B', '/b');
assert(Store.getPendingAutoStart('A').returnUrl === '/a', 'A 的 returnUrl 保留');
assert(Store.getPendingAutoStart('B').returnUrl === '/b', 'B 的 returnUrl 保留');
const raw = JSON.parse(localStorage.getItem(KEY));
assert(raw.A && raw.B, '分桶存两条');

// 3. 30 分钟过期清理
localStorage.setItem(KEY, JSON.stringify({ A: { classroomId: 'A', returnUrl: '/a', ts: now - 31 * 60 * 1000 }, B: { classroomId: 'B', returnUrl: '/b', ts: now } }));
assert(Store.getPendingAutoStart('A') === null, '过期条目不可读');
assert(Store.getPendingAutoStart('B') !== null, '未过期条目可读');
assert(!JSON.parse(localStorage.getItem(KEY)).A, '过期条目被清理');

// 4. 按课程清理
Store.setPendingAutoStart('A', '/a');
Store.clearPendingAutoStart('A');
assert(Store.getPendingAutoStart('A') === null, 'A 已清理');
assert(Store.getPendingAutoStart('B') !== null, 'B 不受影响');

// 5. 全清
Store.clearPendingAutoStart();
assert(localStorage.getItem(KEY) === null, '全清');

// 6. 空 classroomId 不写入
Store.setPendingAutoStart('');
assert(localStorage.getItem(KEY) === null, '空 classroomId 不写入');