const supabase = require('../../lib/supabase');

const { dashboardAuth: authCheck } = require('../../lib/auth');
const { bulletinRoster } = require('../../lib/bulletin');

// Supabase 一次最多回 1000 筆（約三季的服事表），分頁讀完，不然最新的一季會不見
const PAGE = 1000;
async function fetchAll(build) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) return { error };
    rows.push(...data);
    if (data.length < PAGE) return { data: rows };
  }
}

// 同一天同一職位有多人，最後用 id 排序，分頁才不會漏掉或重複
const allRows = () => supabase.from('worship_schedule').select('*').order('service_date').order('role').order('id');

module.exports = async function handler(req, res) {
  // /api/bulletin/weekly（給行政系統讀的，密碼跟後台分開）由 vercel.json 轉過來。
  // 不另開檔案：Vercel 免費方案一次部署最多 12 支函式，現在剛好 12 支。
  if (req.query && req.query.bulletin) return bulletinRoster(req, res);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-dashboard-token');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!authCheck(req, res)) return;

  if (req.method === 'GET') {
    // 後台待辦頁要顯示「下一次服事」：只回主人自己的（名字在伺服器端，不必讓前端知道）
    if (req.query.mine && !process.env.WORSHIP_MY_NAME) return res.status(200).json([]);
    const { data, error } = await fetchAll(() => {
      let query = allRows();
      if (req.query.date) query = query.eq('service_date', req.query.date);
      if (req.query.person) query = query.eq('person_name', req.query.person);
      if (req.query.mine) query = query.eq('person_name', process.env.WORSHIP_MY_NAME);
      if (req.query.from) query = query.gte('service_date', req.query.from);
      return query;
    });
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json(data);
  }

  if (req.method === 'POST') {
    // 批次設定：一次匯入多格（每格先刪該日期+職位的舊資料再寫入，可重複貼上）
    if (Array.isArray(req.body.bulkSet)) {
      for (const c of req.body.bulkSet) {
        if (!c.service_date || !c.role) continue;
        const { error: delErr } = await supabase.from('worship_schedule')
          .delete().eq('service_date', c.service_date).eq('role', c.role);
        if (delErr) return res.status(500).json({ error: delErr.message });
        const rows = (c.names || []).filter(Boolean)
          .map(n => ({ service_date: c.service_date, role: c.role, person_name: n }));
        if (rows.length) {
          const { error: insErr } = await supabase.from('worship_schedule').insert(rows);
          if (insErr) return res.status(500).json({ error: insErr.message });
        }
      }
      const { data, error } = await fetchAll(allRows);
      if (error) return res.status(500).json({ error: error.message });
      return res.status(200).json({ ok: true, all: data });
    }

    const { service_date, role, person_name, notes } = req.body;
    if (!service_date || !role || !person_name) return res.status(400).json({ error: 'service_date, role, person_name required' });
    const { data, error } = await supabase.from('worship_schedule')
      .insert({ service_date, role, person_name, notes: notes || null })
      .select().single();
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json(data);
  }

  if (req.method === 'PUT') {
    // 整格設定：刪掉該日期+職位的所有人，再寫入新名單（行內編輯用）
    const { service_date, role, names } = req.body;
    if (!service_date || !role || !Array.isArray(names)) {
      return res.status(400).json({ error: 'service_date, role, names[] required' });
    }
    const { error: delErr } = await supabase.from('worship_schedule')
      .delete().eq('service_date', service_date).eq('role', role);
    if (delErr) return res.status(500).json({ error: delErr.message });

    const rows = names.filter(Boolean).map(n => ({ service_date, role, person_name: n }));
    let inserted = [];
    if (rows.length) {
      const { data, error } = await supabase.from('worship_schedule').insert(rows).select();
      if (error) return res.status(500).json({ error: error.message });
      inserted = data;
    }
    return res.status(200).json({ ok: true, rows: inserted });
  }

  if (req.method === 'PATCH') {
    const { id, person_name, notes } = req.body;
    if (!id) return res.status(400).json({ error: 'id required' });
    const { error } = await supabase.from('worship_schedule')
      .update({ person_name, notes, updated_at: new Date().toISOString() }).eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ ok: true });
  }

  if (req.method === 'DELETE') {
    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'id required' });
    const { error } = await supabase.from('worship_schedule').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ ok: true });
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
