require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');

// 最小的假資料庫：worship_schedule 回 rows，bot_state 用 Map 記
let rows = []; let dbError = null; let stateBroken = false;
const states = new Map();
const supabasePath = require.resolve('../lib/supabase');
require.cache[supabasePath] = {
  id: supabasePath, filename: supabasePath, loaded: true,
  exports: {
    from(table) {
      if (table === 'worship_schedule') {
        const c = { select: () => c, order: () => c, in: (_, d) => { c.dates = d; return c; },
          then: ok => ok({ data: dbError ? null : rows.filter(r => c.dates.includes(r.service_date)), error: dbError }) };
        return c;
      }
      return {
        upsert: async (row) => { if (stateBroken) return { error: { message: 'x' } }; states.set(row.key, row); return { error: null }; },
        select: () => ({ eq: (_, k) => ({ maybeSingle: async () => ({ data: states.get(k) || null, error: null }) }) }),
        delete: () => ({ eq: async (_, k) => { states.delete(k); return { error: null }; } }),
      };
    },
  },
};
const pushed = []; let pushError = null;
const linePath = require.resolve('../lib/line');
require.cache[linePath] = { id: linePath, filename: linePath, loaded: true, exports: { pushMessage: async (text, to) => { if (pushError) throw pushError; pushed.push({ text, to }); } } };

const handler = require('../api/worship/schedule');
const { sendBulletinStatus, _test } = require('../lib/bulletin');

const TUE_8 = new Date('2026-12-29T00:01:00Z'); // 台北週二 08:01
const realFetch = global.fetch;
let calls = [];

test.beforeEach(() => {
  rows = []; dbError = null; stateBroken = false; states.clear(); pushed.length = 0; pushError = null; calls = [];
  Object.assign(process.env, { BULLETIN_API_TOKEN: 'roster', BULLETIN_STATUS_URL: 'https://admin.example/', BULLETIN_STATUS_TOKEN: 'status', DASHBOARD_TOKEN: 'dash' });
  delete process.env.BULLETIN_NOTIFY_USER_ID;
});
test.after(() => { global.fetch = realFetch; });

async function get(query, token = 'roster', method = 'GET') {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ method, query: { bulletin: '1', ...query }, headers: token ? { authorization: `Bearer ${token}` } : {} }, res);
  return res;
}

test('服事表 API：只給這週和下週，重複匯入的名字只留一個', async () => {
  rows = [
    { service_date: '2026-12-13', role: '助唱', person_name: '甲' },
    { service_date: '2026-12-13', role: '助唱', person_name: '乙' },
    { service_date: '2026-12-13', role: '助唱', person_name: '甲' },
    { service_date: '2026-12-27', role: '助唱', person_name: '丙' },
  ];
  const r = await get({ sunday: '2026-12-13' });
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.data.weeks, [{ date: '2026-12-13', roles: { 助唱: ['甲', '乙'] } }, { date: '2026-12-20', roles: {} }]);
  assert.equal(r.headers['Cache-Control'], 'no-store');
  assert.equal(r.headers['Access-Control-Allow-Origin'], undefined);
});

test('服事表 API：密碼、日期、資料庫錯誤都不會變成「沒有資料」', async () => {
  assert.equal((await get({ sunday: '2026-12-13' }, 'dash')).code, 401); // 後台密碼在這裡不能用
  assert.equal((await get({ sunday: '2026-12-13', token: 'dash' }, null)).code, 401);
  for (const sunday of ['', 'abc', '2026-02-30', '2026-13-01', '2026-12-14']) assert.equal((await get({ sunday })).code, 400, sunday);
  assert.equal((await get({ sunday: '2026-12-13' }, 'roster', 'DELETE')).code, 405);
  dbError = { message: 'down' };
  assert.equal((await get({ sunday: '2026-12-13' })).code, 500);
  delete process.env.BULLETIN_API_TOKEN;
  assert.equal((await get({ sunday: '2026-12-13' }, '')).code, 404);
});

test('服事表 API 的網址由 vercel.json 轉過來', () => {
  const r = require('../vercel.json').rewrites.find(x => x.source === '/api/bulletin/weekly');
  assert.equal(r.destination, '/api/worship/schedule?bulletin=1');
});

test('只有台北時間週二 8 點後才通知，對的是那一週的主日（含跨年）', () => {
  const at = s => _test.dueSunday(new Date(s));
  assert.equal(at('2026-12-28T23:59:00Z'), null);        // 週二 07:59
  assert.equal(at('2026-12-29T00:00:00Z'), '2027-01-03'); // 週二 08:00
  assert.equal(at('2026-12-29T16:00:00Z'), null);        // 已經週三
});

function reply(bySource) {
  global.fetch = async (url, opt) => {
    calls.push({ url, auth: opt.headers.Authorization });
    const r = bySource[url.match(/status\/(\w+)/)[1]];
    if (r instanceof Error) throw r;
    return { ok: true, status: 200, json: async () => ({ success: true, failed: false, lines: ['✅ 好了'], ...r }) };
  };
}

test('都好了：發一則，同一週不再發', async () => {
  reply({});
  assert.equal(await sendBulletinStatus(TUE_8), true);
  assert.equal(await sendBulletinStatus(new Date('2026-12-29T03:00:00Z')), false);
  assert.equal(pushed.length, 1);
  assert.match(pushed[0].text, /^本週週報資料已整理好（主日 1\/3）/);
  assert.match(pushed[0].text, /https:\/\/admin\.example\/admin\/bulletins\/prepare\?sunday=2027-01-03$/);
  assert.equal(pushed[0].to, undefined);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => c.auth === 'Bearer status' && !c.url.includes('Bearer')));
});

test('有來源失敗：先等一輪再試，還是失敗就寫明是哪一個', async () => {
  reply({ devotion: { failed: true, lines: ['⚠️ 本週靈修進度：抓不到天父日記'] }, roster: new Error('timeout') });
  assert.equal(await sendBulletinStatus(TUE_8), false);
  assert.equal(pushed.length, 0);
  assert.equal(await sendBulletinStatus(TUE_8), true);
  assert.match(pushed[0].text, /有幾項要留意/);
  assert.match(pushed[0].text, /⚠️ 本週靈修進度：抓不到天父日記/);
  assert.match(pushed[0].text, /⚠️ 服事分配：連不到行政系統/);
  assert.equal(await sendBulletinStatus(TUE_8), false);
});

test('記不住「發過了」就不發，免得每 5 分鐘洗版', async () => {
  reply({}); stateBroken = true;
  assert.equal(await sendBulletinStatus(TUE_8), false);
  assert.equal(pushed.length, 0);
});

test('LINE 明確拒收會再試；逾時不重發', async () => {
  reply({});
  pushError = Object.assign(new Error('429'), { statusCode: 429 });
  await assert.rejects(sendBulletinStatus(TUE_8));
  pushError = null;
  assert.equal(await sendBulletinStatus(TUE_8), true);
  states.clear();
  pushError = new Error('timeout');
  await assert.rejects(sendBulletinStatus(TUE_8));
  pushError = null;
  assert.equal(await sendBulletinStatus(TUE_8), false);
});

test('收件人用設定換；沒設定網址就完全不動作', async () => {
  reply({});
  process.env.BULLETIN_NOTIFY_USER_ID = 'U-other';
  await sendBulletinStatus(TUE_8);
  assert.equal(pushed[0].to, 'U-other');
  states.clear(); calls = [];
  delete process.env.BULLETIN_STATUS_URL;
  assert.equal(await sendBulletinStatus(TUE_8), false);
  assert.equal(calls.length, 0);
});
