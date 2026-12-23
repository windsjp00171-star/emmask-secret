require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');

// 假資料庫跟 Supabase 一樣：一次最多回 1000 筆
const rows = Array.from({ length: 2300 }, (_, id) => ({ id }));
const supabasePath = require.resolve('../lib/supabase');
require.cache[supabasePath] = {
  id: supabasePath, filename: supabasePath, loaded: true,
  exports: {
    from() {
      const q = { select: () => q, order: () => q, range: async (a, b) => ({ data: rows.slice(a, Math.min(b + 1, a + 1000)), error: null }) };
      return q;
    },
  },
};
const handler = require('../api/worship/schedule');

test('服事表超過 1000 筆時全部讀得到', async () => {
  process.env.DASHBOARD_TOKEN = 'dash';
  const res = { setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ method: 'GET', query: {}, headers: { 'x-dashboard-token': 'dash' } }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.length, 2300);
});
