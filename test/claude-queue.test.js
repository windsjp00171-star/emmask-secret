require('./helpers/env');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

// 假資料庫：支援 'meta->claude->>status' 這種 JSON 路徑條件
const db = { notes: [], bot_state: [] };
let nextId = 1;
const read = (r, k) => k.split(/->>?/).reduce((v, p) => (v == null ? undefined : v[p]), r);
function table(name) {
  const f = [];
  let op = 'select';
  let payload;
  const rows = () => (db[name] || []).filter(r => f.every(([k, v]) => read(r, k) === v));
  const run = () => {
    if (op === 'insert') { const row = { id: `n${nextId++}`, is_done: false, ...payload }; db[name].push(row); return [row]; }
    if (op === 'upsert') { db[name] = db[name].filter(r => r.key !== payload.key).concat(payload); return [payload]; }
    const hit = rows();
    if (op === 'update') hit.forEach(r => Object.assign(r, payload));
    if (op === 'delete') db[name] = db[name].filter(r => !hit.includes(r));
    return hit;
  };
  const o = {
    eq(k, v) { f.push([k, v]); return o; },
    single: () => Promise.resolve({ data: run()[0] || null, error: null }),
    then: (ok, bad) => Promise.resolve({ data: run(), error: null }).then(ok, bad),
  };
  o.maybeSingle = o.single;
  for (const m of ['select', 'limit', 'order', 'not', 'gte', 'lte', 'in', 'is', 'neq', 'ilike', 'gt', 'lt']) o[m] = () => o;
  for (const m of ['insert', 'update', 'delete', 'upsert']) o[m] = (p) => { op = m; payload = p; return o; };
  return o;
}
const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports, loaded: true, id: path, filename: path, children: [], paths: [] }; };
stub('../lib/supabase.js', { from: table });
let ai = {};
stub('../lib/classifier.js', { classify: async () => ({ ...ai }) });
const pushed = [];
let pushError = null;
stub('../lib/line.js', { pushMessage: async (m) => { if (pushError) throw pushError; pushed.push(m); } });

const mods = require('../lib/modules.js');
const { dispatch, handlePostback, buildReminderFlex } = require('../lib/commands.js');
const { notifyDone } = require('../lib/claude-queue.js');

const enable = (ids) => {
  db.bot_state = [{ key: 'modules', value: { enabled: ids }, expires_at: null }];
  mods._test.setCurrent(ids);
};
beforeEach(() => {
  db.notes = [];
  pushed.length = 0;
  pushError = null;
  enable(mods.ALL_IDS.filter(id => id !== 'memory'));
  ai = { type: 'note', project: null, content: '改週報頁', due_date: null, reply: '記下了。', for_claude: true };
});
const status = () => db.notes[0].meta && db.notes[0].meta.claude && db.notes[0].meta.claude.status;

test('要動手做的事：進佇列、存成待辦、回一句說明', async () => {
  const reply = await dispatch('幫我把週報那頁改一下');
  assert.equal(status(), 'queued');
  assert.equal(db.notes[0].type, 'task');
  assert.match(JSON.stringify(reply), /這筆我丟給 Claude 了/);
});

test('自己要做的事：不進佇列，但卡片上可以按「交給 Claude」', async () => {
  ai = { type: 'task', content: '買牛奶', reply: '記下了。', for_claude: false };
  const reply = await dispatch('幫我記得買牛奶');
  assert.equal(status(), undefined);
  assert.match(JSON.stringify(reply), /act=toclaude/);
});

test('回「不是」：收回剛剛那一筆，不會多存一筆', async () => {
  await dispatch('幫我把週報那頁改一下');
  const reply = await dispatch('不是');
  assert.match(reply, /留給你自己做/);
  assert.equal(status(), undefined);
  assert.equal(db.notes.length, 1);
});

test('剛剛沒有交辦：「不是」照一般訊息處理', async () => {
  ai = { type: 'note', content: '不是', reply: '筆記存好了。', for_claude: false };
  await dispatch('不是');
  assert.equal(db.notes.length, 1);
});

test('按鈕交辦與收回，meta 其他內容要留著', async () => {
  db.notes = [{ id: 'a', type: 'reminder', content: '改報名頁', is_done: false, meta: { voice: true } }];
  await handlePostback('act=toclaude&id=a');
  assert.equal(status(), 'queued');
  assert.equal(db.notes[0].meta.voice, true);
  await handlePostback('act=notclaude&id=a');
  assert.deepEqual(db.notes[0].meta, { voice: true });
});

test('提醒卡片有「交給 Claude」；模組關掉就沒有，也不會進佇列', async () => {
  const note = { id: 'a', type: 'reminder', content: '改報名頁', due_date: new Date().toISOString() };
  assert.match(JSON.stringify(buildReminderFlex(note)), /act=toclaude/);
  enable(mods.PRESETS.all.ids);
  assert.doesNotMatch(JSON.stringify(buildReminderFlex(note)), /act=toclaude/);
  await dispatch('幫我把週報那頁改一下');
  assert.equal(status(), undefined);
  assert.match(await dispatch('佇列'), /沒有開啟/);
});

test('「交給 Claude …」直接進佇列；「佇列」列得出來，完成的不列', async () => {
  await dispatch('交給 Claude 修好登入頁');
  assert.equal(db.notes[0].content, '修好登入頁');
  assert.match(await dispatch('佇列'), /有 1 件\n1\. 修好登入頁/);
  db.notes[0].is_done = true;
  assert.match(await dispatch('佇列'), /空的/);
});

test('做完通知：只發一次，附上結果', async () => {
  db.notes = [{ id: 'a', content: '改報名頁', meta: { voice: true, claude: { status: 'done', result: '改好了' } } }];
  assert.equal(await notifyDone(), 1);
  assert.equal(await notifyDone(), 0);
  assert.deepEqual(pushed, ['✅ Claude 做完了：改報名頁\n改好了']);
  assert.equal(db.notes[0].meta.voice, true);
});

test('LINE 拒收：留著下次再發；逾時則不重發', async () => {
  db.notes = [{ id: 'a', content: '改報名頁', meta: { claude: { status: 'done' } } }];
  pushError = Object.assign(new Error('429'), { statusCode: 429 });
  await assert.rejects(notifyDone());
  assert.equal(status(), 'done');
  pushError = new Error('timeout');
  await assert.rejects(notifyDone());
  assert.equal(status(), 'notified');
});
