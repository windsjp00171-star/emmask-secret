const supabase = require('./supabase');
const cards = require('./cards');
const { callGemini, extractJson, isDailyQuotaError, MODEL } = require('./gemini');
const { markExhausted, SHORT: QUOTA_SHORT } = require('./quota');

const ROLE_ORDER = ['信息','領會','助唱','鍵盤','吉他','貝斯','鼓','音控','PPT','導播後製','攝影','兒主破冰敬拜','兒主信息活動','第一堂內場招待','第一堂服務台','第二堂內場招待','第二堂服務台','備註','VIP新人服事','教會禱告會'];

function parseDate(str) {
  const iso = String(str).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return { iso: str, month: Number(iso[2]), day: Number(iso[3]) };
  const m = str.match(/(\d{1,2})[\/\-](\d{1,2})/);
  if (!m) return null;
  const month = parseInt(m[1], 10), day = parseInt(m[2], 10);
  const now = new Date();
  let year = now.getFullYear();
  const d = new Date(year, month - 1, day);
  if (d < new Date(now.getFullYear(), now.getMonth(), now.getDate())) year++;
  return { iso: `${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`, month, day };
}

function shiftIso(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// 前後 3 天內最近的主日（同距離取之後那天）
function pickNearest(iso, candidates) {
  const dist = c => Math.abs(new Date(c) - new Date(iso));
  return candidates.slice().sort((a, b) => dist(a) - dist(b) || a.localeCompare(b))[0] || null;
}

async function findNearestServiceDate(iso) {
  const { data } = await supabase.from('worship_dates').select('service_date')
    .gte('service_date', shiftIso(iso, -3)).lte('service_date', shiftIso(iso, 3));
  return pickNearest(iso, (data || []).map(d => d.service_date).filter(d => d !== iso));
}

async function getScheduleByDate(dateStr, { suggestNearest = true } = {}) {
  const parsed = parseDate(dateStr);
  if (!parsed) return '日期格式不對，請用 7/5 這樣的格式。';

  const { data } = await supabase
    .from('worship_schedule')
    .select('*')
    .eq('service_date', parsed.iso)
    .order('role');

  if (!data || data.length === 0) {
    // 常見是打錯日（例如主日是 10/4 卻打 10/3）：前後 3 天內有主日就直接附上那天的名單。
    // 早安簡報呼叫時會關掉這個（suggestNearest: false），不會把別天的名單放進簡報。
    const near = suggestNearest ? await findNearestServiceDate(parsed.iso) : null;
    if (near) {
      const [, m, dd] = near.split('-').map(Number);
      const wd = new Date(near + 'T00:00:00+08:00').toLocaleDateString('zh-TW', { weekday: 'short', timeZone: 'Asia/Taipei' });
      const detail = await getScheduleByDate(near, { suggestNearest: false });
      const askedWd = new Date(parsed.iso + 'T00:00:00+08:00').toLocaleDateString('zh-TW', { weekday: 'short', timeZone: 'Asia/Taipei' });
      if (!detail.startsWith('找不到')) return `${parsed.month}/${parsed.day} 是${askedWd}啦 😏 ${m}/${dd}（${wd}）才是，服事表在這：\n\n${detail}`;
    }
    return `找不到 ${parsed.month}/${parsed.day} 的服事表，可能尚未排定。`;
  }

  const byRole = {};
  data.forEach(item => {
    if (!byRole[item.role]) byRole[item.role] = [];
    byRole[item.role].push(item.person_name);
  });

  const d = new Date(parsed.iso + 'T00:00:00+08:00');
  const weekday = d.toLocaleDateString('zh-TW', { weekday: 'short', timeZone: 'Asia/Taipei' });
  const lines = [`⛪ ${parsed.month}/${parsed.day}（${weekday}）服事名單`];

  ROLE_ORDER.forEach(role => {
    if (byRole[role]) lines.push(`${role}：${byRole[role].join('、')}`);
  });

  // Any roles not in ROLE_ORDER
  Object.keys(byRole).forEach(role => {
    if (!ROLE_ORDER.includes(role)) lines.push(`${role}：${byRole[role].join('、')}`);
  });

  return lines.join('\n');
}

async function getMySchedule(myName, weeksAhead = 5) {
  if (!myName) return '請在 Vercel 設定 WORSHIP_MY_NAME 環境變數（你在服事表裡的名字）。';

  const now = new Date();
  const todayIso = now.toISOString().split('T')[0];
  const futureIso = new Date(now.getTime() + weeksAhead * 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

  const { data } = await supabase
    .from('worship_schedule')
    .select('*')
    .eq('person_name', myName)
    .gte('service_date', todayIso)
    .lte('service_date', futureIso)
    .order('service_date');

  if (!data || data.length === 0) return `接下來 ${weeksAhead} 週沒有找到 ${myName} 的服事。`;

  const byDate = {};
  data.forEach(item => {
    if (!byDate[item.service_date]) byDate[item.service_date] = [];
    byDate[item.service_date].push(item.role);
  });

  const lines = [`⛪ ${myName} 近期服事（${weeksAhead}週）`];
  const days = Object.entries(byDate).sort().map(([date, roles]) => {
    const d = new Date(date + 'T00:00:00+08:00');
    const label = d.toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric', weekday: 'short', timeZone: 'Asia/Taipei' });
    lines.push(`\n📅 ${label}`);
    roles.forEach(r => lines.push(`• ${r}`));
    return { label, roles };
  });

  // 第一張封面（橘貓＋總次數＋最近一次），往右滑每個日期一張
  const first = days[0];
  const cover = cards.bubble({
    body: [
      cards.poster({
        kicker: `⛪ ${myName} 近期服事`, big: days.length, bigSuffix: '次服事',
        sub: `最近：${first.label}　${first.roles.join('、')}`, scene: 'worship',
      }),
      cards.brandLine(`未來 ${weeksAhead} 週`),
    ],
    footer: [cards.shareButton(lines.join('\n'), '📤 分享我的服事', 'worship')],
  });
  const pages = days.slice(0, 11).map(({ label, roles }) => cards.bubble({
    body: [
      cards.tagChip(`📅 ${label}`, 'brand'),
      ...roles.map(r => ({ type: 'text', text: `• ${r}`, size: 'md', wrap: true, margin: 'md', color: '#3a3a3c' })),
    ],
  }));
  return cards.flex(lines.join(' ').slice(0, 400), [cover, ...pages]);
}

// 整月服事日期（如「8月服事表」）
async function getMonthSchedule(monthNum) {
  const month = parseInt(monthNum, 10);
  if (!month || month < 1 || month > 12) return '請用「8月服事表」這種格式。';
  const year = new Date().getFullYear();
  const pad = n => String(n).padStart(2, '0');
  const start = `${year}-${pad(month)}-01`;
  const endY = month === 12 ? year + 1 : year;
  const endM = month === 12 ? 1 : month + 1;
  const end = `${endY}-${pad(endM)}-01`;

  const { data } = await supabase
    .from('worship_schedule')
    .select('service_date')
    .gte('service_date', start)
    .lt('service_date', end)
    .order('service_date');

  if (!data || data.length === 0) return `${month} 月還沒有排定服事表。`;

  const dates = [...new Set(data.map(d => d.service_date))];
  const lines = [`⛪ ${month} 月服事日期`];
  dates.forEach(d => {
    const dt = new Date(d + 'T00:00:00+08:00');
    const md = dt.toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric' });
    const wd = dt.toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', weekday: 'short' });
    lines.push(`• ${md}（${wd}）`);
  });
  const first = new Date(dates[0] + 'T00:00:00+08:00');
  lines.push(`\n輸入「服事表 ${month}/${first.getDate()}」看當天完整名單`);
  return lines.join('\n');
}

// 我自己某月的服事（如「8月服事表」）
async function getMyMonthSchedule(myName, monthNum) {
  if (!myName) return getMonthSchedule(monthNum); // 沒設名字 → 退回整月日期
  const month = parseInt(monthNum, 10);
  if (!month || month < 1 || month > 12) return '請用「8月服事表」這種格式。';
  const year = new Date().getFullYear();
  const pad = n => String(n).padStart(2, '0');
  const start = `${year}-${pad(month)}-01`;
  const endY = month === 12 ? year + 1 : year;
  const endM = month === 12 ? 1 : month + 1;
  const end = `${endY}-${pad(endM)}-01`;

  const { data } = await supabase
    .from('worship_schedule')
    .select('*')
    .eq('person_name', myName)
    .gte('service_date', start)
    .lt('service_date', end)
    .order('service_date');

  if (!data || data.length === 0) return `${myName} ${month} 月沒有排定服事 🎉`;

  const byDate = {};
  data.forEach(it => { (byDate[it.service_date] = byDate[it.service_date] || []).push(it.role); });
  const lines = [`⛪ ${myName}　${month} 月服事`];
  Object.keys(byDate).sort().forEach(d => {
    const dt = new Date(d + 'T00:00:00+08:00');
    const md = dt.toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric' });
    const wd = dt.toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', weekday: 'short' });
    lines.push(`• ${md}（${wd}）：${byDate[d].join('、')}`);
  });
  return lines.join('\n');
}

// 把上面幾個回傳文字的查詢（指定日／整月日期／我的整月）變成卡片：橘貓詩班封面＋一頁清單。
// 認不得的文字（找不到、格式錯誤…）原樣回傳；早安簡報等內部呼叫仍然直接用文字版。
function rowBox(left, right) {
  return {
    type: 'box', layout: 'horizontal', spacing: 'md', margin: 'sm',
    contents: [
      { type: 'text', text: left, size: 'sm', color: '#8e8e93', flex: 4, wrap: true },
      { type: 'text', text: right, size: 'sm', weight: 'bold', color: '#1b2420', flex: 6, wrap: true },
    ],
  };
}

function asCard(text) {
  if (typeof text !== 'string') return text;
  const lines = text.split('\n');
  const idx = lines.findIndex(l => /^⛪ .+(服事名單|月服事日期|月服事)$/.test(l));
  if (idx < 0) return text;
  const head = lines[idx];
  const pre = lines.slice(0, idx).join('\n').trim();           // 例如「10/3 是週五啦 😏 …才是」
  const rest = lines.slice(idx + 1).map(l => l.trim()).filter(Boolean);
  const share = cards.shareButton([head, ...rest].join('\n'), '📤 分享', 'worship');
  const note = pre ? [{ type: 'text', text: pre, size: 'sm', wrap: true, color: '#3a3a3c', margin: 'md' }] : [];

  let m = head.match(/^⛪ (\d+\/\d+)（(.+)）服事名單$/);
  if (m) {
    const rows = rest.map(l => { const c = l.indexOf('：'); return c > 0 ? [l.slice(0, c), l.slice(c + 1)] : ['', l]; });
    const cover = cards.bubble({
      body: [cards.poster({ kicker: '⛪ 服事名單', big: m[1], bigSuffix: `（${m[2]}）`, sub: `${rows.length} 個職位`, scene: 'worship' }), ...note, cards.brandLine('服事表')],
      footer: [share],
    });
    const list = cards.bubble({ body: [cards.tagChip(`📋 ${m[1]} 名單`, 'brand'), ...rows.map(([r, n]) => rowBox(r, n))] });
    return cards.flex(text.replace(/\n/g, ' '), [cover, list]);
  }

  m = head.match(/^⛪ (\d+) 月服事日期$/);
  if (m) {
    const dates = rest.filter(l => l.startsWith('• ')).map(l => l.slice(2));
    const cover = cards.bubble({
      body: [cards.poster({ kicker: `⛪ ${m[1]} 月服事`, big: dates.length, bigSuffix: '個主日', sub: '點日期看當天完整名單', scene: 'worship' }), cards.brandLine('服事表')],
      footer: [share],
    });
    const list = cards.bubble({
      body: [cards.tagChip(`📅 ${m[1]} 月日期`, 'brand')],
      footer: dates.slice(0, 8).map(d => ({
        type: 'button', style: 'secondary', height: 'sm',
        action: { type: 'message', label: d.slice(0, 20), text: `服事表 ${d.split('（')[0]}` },
      })),
    });
    return cards.flex(text.replace(/\n/g, ' '), [cover, list]);
  }

  m = head.match(/^⛪ (.+)　(\d+) 月服事$/);
  if (m) {
    const rows = rest.filter(l => l.startsWith('• ')).map(l => { const c = l.indexOf('：'); return c > 0 ? [l.slice(2, c), l.slice(c + 1)] : [l.slice(2), '']; });
    const cover = cards.bubble({
      body: [cards.poster({ kicker: `⛪ ${m[1]}　${m[2]} 月`, big: rows.length, bigSuffix: '次服事', sub: rows[0] ? `最早：${rows[0][0]}　${rows[0][1]}` : '', scene: 'worship' }), cards.brandLine('服事表')],
      footer: [share],
    });
    const list = cards.bubble({ body: [cards.tagChip(`📅 ${m[2]} 月服事`, 'brand'), ...rows.map(([d, r]) => rowBox(d, r))] });
    return cards.flex(text.replace(/\n/g, ' '), [cover, list]);
  }
  return text;
}

// ── 服事表 PDF 匯入 ──
// 一季排一次：在 LINE 丟 PDF → 模型只負責「讀表」（抽取＋對應職位名稱），
// 拆人名、去重、寫資料庫都用程式碼做，結果才穩定可預期。

// 讀表格要準，用 flash 而不是 flash-lite。一季才呼叫一次，每日 20 次的免費額度綽綽有餘。
const PDF_MODEL = process.env.GEMINI_PDF_MODEL || 'gemini-3.6-flash';
const NOTE_ROLE = '備註';

function buildImportPrompt(roleNames) {
  return `你會收到一份教會「主日服事表」PDF（橫軸是日期，縱軸是職位）。請把表格內容抽取成 JSON。

規則：
- dates：表頭所有主日日期，依序輸出 ISO 格式（YYYY-MM-DD）。年份看標題（例如「2026，10~12 月」）。
- rows：每個職位一列，cells 的長度必須等於 dates 的長度，對應同一欄；空白格輸出 ""。
- role 必須從這份清單挑最接近的名稱：${roleNames.join('、')}
  （例如「行事備註」→「備註」、「導播/後製」→「導播後製」、「兒主 破冰/敬拜」→「兒主破冰敬拜」、「第一堂 內場招待」→「第一堂內場招待」）。清單裡真的沒有對應的，才用表上原本的名稱。
- 格子內容照抄，不要拆人名；同一格內換行的姓名與稱謂合併成一個（例如「任秀媚」「教師」→「任秀媚教師」），備註類的多行文字用空格連接。
- PDF 有多頁時，同一個職位只輸出一次（後面頁面重複出現的列略過）。
- 如果這份文件不是服事表，只輸出 {"error": "原因"}。

只輸出 JSON，不要其他文字，也不要換行縮排（整份輸出在一行內，減少長度）：
{"dates": ["2026-10-04"], "rows": [{"role": "信息", "cells": ["牧師"]}]}`;
}

// 讀表失敗時告訴使用者「該等一下」還是「換個檔案」，而不是一律請他再試
function importFailureReason(err) {
  const status = err && err.status;
  if (status === 429 || status >= 500 || (err && err.name === 'TimeoutError')) return 'AI 現在太忙了，過幾分鐘再傳一次同一份 PDF 就好。';
  if (err instanceof SyntaxError || /JSON/.test(String(err && err.message))) {
    return 'AI 這次讀表讀到一半出錯了，再傳一次通常就會好。';
  }
  return '服事表讀取失敗，請稍後再傳一次。';
}

// 只差一個字的名字（例如「秀娟／秀涓」），很可能是 AI 把同一個人讀錯字
function findSimilarNames(names) {
  const list = [...new Set(names)].filter(n => n.length >= 2);
  const pairs = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = [...list[i]], b = [...list[j]];
      if (a.length !== b.length) continue;
      const diff = a.filter((ch, k) => ch !== b[k]).length;
      if (diff === 1) pairs.push([list[i], list[j]]);
    }
  }
  return pairs;
}

// 只比對同一個職位裡的名字：讀錯字都發生在同一列；跨職位比會把「美如／美惠」這種不同人也挑出來。
// 彼此相似的名字併成一組（秀娟、秀涓、秀純、秀淳 → 一組）。
function findSimilarGroups(entries) {
  const byRole = {};
  entries.forEach(e => { (byRole[e.role] = byRole[e.role] || []).push(e.person_name); });
  const groups = [];
  Object.entries(byRole).forEach(([role, names]) => {
    const merged = [];
    findSimilarNames(names).forEach(([a, b]) => {
      const hit = merged.find(g => g.has(a) || g.has(b));
      if (hit) { hit.add(a); hit.add(b); } else merged.push(new Set([a, b]));
    });
    merged.forEach(g => groups.push({ role, names: [...g] }));
  });
  return groups;
}

function splitNames(cell) {
  return cell.split(/[、,，\/／]/).map(s => s.trim()).filter(Boolean);
}

// 模型輸出 → 資料列。拆人名（備註不拆）、略過空白格、去掉跨頁重複。
function buildEntries(parsed) {
  const dates = Array.isArray(parsed && parsed.dates) ? parsed.dates : [];
  if (dates.length === 0 || !dates.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d))) return null;

  const seen = new Set();
  const entries = [];
  const filledRoles = new Set();
  const allRoles = [];
  (parsed.rows || []).forEach(row => {
    if (!row || !row.role || !Array.isArray(row.cells)) return;
    if (!allRoles.includes(row.role)) allRoles.push(row.role);
    row.cells.slice(0, dates.length).forEach((cell, i) => {
      const raw = String(cell || '').replace(/\s+/g, ' ').trim();
      if (!raw) return;
      const names = row.role === NOTE_ROLE ? [raw] : splitNames(raw);
      names.forEach(person_name => {
        const key = `${dates[i]}|${row.role}|${person_name}`;
        if (seen.has(key)) return;
        seen.add(key);
        filledRoles.add(row.role);
        entries.push({ service_date: dates[i], role: row.role, person_name });
      });
    });
  });
  const blankRoles = allRoles.filter(r => !filledRoles.has(r));
  return { dates, entries, filledRoles: [...filledRoles], blankRoles };
}

async function importSchedulePdf(base64) {
  const { data: roleRows } = await supabase.from('worship_roles').select('role_name').order('sort_order');
  const roleNames = roleRows && roleRows.length > 0 ? roleRows.map(r => r.role_name) : ROLE_ORDER;

  const readTable = async (model, opts) => extractJson(await callGemini({
    model,
    ...opts,
    label: '服事表PDF',
    parts: [
      { inline_data: { mime_type: 'application/pdf', data: base64 } },
      { text: buildImportPrompt(roleNames) },
    ],
    json: true,
    // flash 是推理模型，思考用的 token 也算在上限裡；8000 實測會把 JSON 截斷，放寬到模型上限附近
    maxOutputTokens: 32768,
  }));

  let parsed;
  try {
    try {
      // 兩次的期限加起來要小於 webhook 的 300 秒，失敗訊息才推得出去
      console.log('Worship PDF: reading with', PDF_MODEL);
      parsed = await readTable(PDF_MODEL, { thinkingLevel: 'low', timeoutMs: 150000 });
    } catch (err) {
      // flash 實測會遇到 503「high demand」或額度用完；改用平常的 flash-lite 再讀一次，不讓使用者碰運氣
      console.error('Worship PDF primary model failed, falling back:', err);
      parsed = await readTable(MODEL, { timeoutMs: 100000 });
    }
  } catch (err) {
    console.error('Worship PDF error:', err);
    if (isDailyQuotaError(err)) {
      await markExhausted();
      return `❌ ${QUOTA_SHORT}`;
    }
    return `❌ ${importFailureReason(err)}`;
  }
  if (parsed.error) return `❌ 看起來不是服事表：${parsed.error}`;

  const result = buildEntries(parsed);
  if (!result) return '❌ 讀不到表頭日期，請確認 PDF 是服事表。';
  const { dates, entries, filledRoles, blankRoles } = result;
  if (entries.length === 0) return '❌ 表格裡沒有讀到任何服事人員。';

  // 開表：補上還沒有的主日日期
  const { data: existingDates } = await supabase.from('worship_dates').select('service_date').in('service_date', dates);
  const existingSet = new Set((existingDates || []).map(d => d.service_date));
  const newDates = dates.filter(d => !existingSet.has(d));
  if (newDates.length > 0) {
    const { error } = await supabase.from('worship_dates').insert(newDates.map(service_date => ({ service_date })));
    if (error) throw new Error(`Supabase insert error: ${error.message}`);
  }

  // 重傳修訂版＝覆蓋那幾個主日。先寫新的再刪舊的，寫入失敗時舊資料還在。
  const { data: oldRows } = await supabase.from('worship_schedule').select('id').in('service_date', dates);
  const { error } = await supabase.from('worship_schedule').insert(entries);
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  const replaced = (oldRows || []).length;
  for (let i = 0; i < replaced; i += 100) {
    await supabase.from('worship_schedule').delete().in('id', oldRows.slice(i, i + 100).map(r => r.id));
  }

  const fmt = iso => `${parseInt(iso.slice(5, 7), 10)}/${parseInt(iso.slice(8), 10)}`;
  const lines = [
    '✅ 服事表已匯入',
    `📅 ${dates[0].slice(0, 4)} ${fmt(dates[0])}～${fmt(dates[dates.length - 1])}，${dates.length} 個主日`,
    `👥 共 ${entries.length} 筆服事`,
  ];
  if (newDates.length > 0) lines.push(`🆕 新開 ${newDates.length} 個主日`);
  if (replaced) lines.push(`♻️ 已覆蓋這些日期原有的 ${replaced} 筆`);
  if (blankRoles.length > 0) lines.push(`⬜ 尚未排人：${blankRoles.join('、')}`);
  const unknownRoles = filledRoles.filter(r => !roleNames.includes(r));
  if (unknownRoles.length > 0) lines.push(`⚠️ 新職位（後台⚙管理可加入排序）：${unknownRoles.join('、')}`);
  const similar = findSimilarGroups(entries.filter(e => e.role !== NOTE_ROLE));
  if (similar.length > 0) {
    lines.push('🔍 同一個職位裡有名字只差一個字，可能是讀錯字，請到後台確認：');
    similar.forEach(g => lines.push(`・${g.role}：${g.names.join('／')}`));
  }
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    lines.push(`\n請到後台核對：https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}/worship.html`);
  }
  return lines.join('\n');
}

// ── 服事前一晚提醒 ──
// 掛在每 5 分鐘一次的提醒排程上：晚上 8 點後，如果明天的服事表有你，就推一則。
// 每個主日只推一次（記在 bot_state），不用另外設 Vercel 排程。
const EVE_HOUR = Number(process.env.WORSHIP_EVE_HOUR || 20);

// 純邏輯：從明天的服事資料組出提醒文字；沒有你就回 null
function buildEveMessage(myName, rows, dateIso) {
  const mine = [...new Set(rows.filter(r => r.person_name === myName).map(r => r.role))];
  if (mine.length === 0) return null;
  const [, m, d] = dateIso.split('-').map(Number);
  const lines = [`⛪ 明天（${m}/${d}）你要服事：${mine.join('、')}`];
  const note = rows.find(r => r.role === NOTE_ROLE);
  if (note) lines.push(`📌 當天：${note.person_name}`);
  lines.push('', `看整份名單：服事表 ${m}/${d}`);
  return lines.join('\n');
}

async function sendWorshipEveReminder(now = new Date()) {
  const myName = process.env.WORSHIP_MY_NAME;
  if (!myName) return false;
  const { taipeiKey, taipeiPartsOf } = require('./time');
  if (taipeiPartsOf(now.toISOString()).hour < EVE_HOUR) return false;

  const tomorrow = shiftIso(taipeiKey(now.toISOString()), 1);
  const { getState, setState } = require('./botstate');
  const key = `worship_eve:${tomorrow}`;
  if (await getState(key)) return false;

  const { data } = await supabase.from('worship_schedule').select('role, person_name').eq('service_date', tomorrow);
  const text = buildEveMessage(myName, data || [], tomorrow);
  // 沒有你的服事也記下來，今晚就不用每 5 分鐘再查一次
  await setState(key, { sent: Boolean(text) }, 3 * 24 * 60);
  if (!text) return false;
  const { pushMessage } = require('./line');
  await pushMessage(text);
  return true;
}

// ── 每週自動推播名單（週報要兩週） ──
// 同樣掛在每 5 分鐘一次的提醒排程：預設每週二早上 8 點後，把未來 14 天內最近的兩個主日名單各推一張
// （例如 11/3 週二推 11/8、11/15）。每個週二只推一次（記在 bot_state）；兩週都還沒排班就 6 小時後再看一次。
const WEEKLY_DAY = Number(process.env.WORSHIP_WEEKLY_DAY || 2); // 0=週日 … 2=週二
const WEEKLY_HOUR = Number(process.env.WORSHIP_WEEKLY_HOUR || 8);
const WEEKLY_COUNT = 2;
const WEEKLY_SPAN_DAYS = 14;

// 純邏輯：現在該不該推、要推哪幾天。不到時間或兩週內沒有主日回空陣列
function pickWeeklyTargets(now, serviceDates) {
  const { taipeiKey, taipeiPartsOf } = require('./time');
  const today = taipeiKey(now.toISOString());
  if (new Date(today + 'T00:00:00Z').getUTCDay() !== WEEKLY_DAY) return [];
  if (taipeiPartsOf(now.toISOString()).hour < WEEKLY_HOUR) return [];
  const limit = shiftIso(today, WEEKLY_SPAN_DAYS);
  return [...new Set(serviceDates || [])].filter(d => d > today && d <= limit).sort().slice(0, WEEKLY_COUNT);
}

async function sendWorshipWeeklyRoster(now = new Date()) {
  const { taipeiKey } = require('./time');
  const today = taipeiKey(now.toISOString());
  const { data } = await supabase.from('worship_dates').select('service_date')
    .gt('service_date', today).lte('service_date', shiftIso(today, WEEKLY_SPAN_DAYS));
  const targets = pickWeeklyTargets(now, (data || []).map(d => d.service_date));
  if (!targets.length) return false;

  const { getState, setState } = require('./botstate');
  const key = `worship_weekly:${today}`;
  if (await getState(key)) return false;

  const messages = [];
  for (const date of targets) {
    const text = await getScheduleByDate(date, { suggestNearest: false });
    if (typeof text === 'string' && text.startsWith('找不到')) continue; // 這週班表還沒上傳就先略過
    messages.push(asCard(text));
  }
  if (!messages.length) {
    await setState(key, { sent: false }, 6 * 60); // 班表都還沒上傳：晚點再看
    return false;
  }
  await setState(key, { sent: true }, 3 * 24 * 60);
  const { pushMessage } = require('./line');
  for (const m of messages) await pushMessage(m);
  return true;
}

// ── 服事表「備註」＝提醒＋待辦 ──
// 備註欄寫的是聖餐、活動、感恩禱告會之類要預備的事。小秘書自己從服事表抓進來，排成「提醒」（活動前 7 天早上 9 點推一則），
// 也會出現在日曆與早安簡報。備註文字裡有日期（例如「10/09秋之旅」）就用那天，沒有就用該主日。
const NOTE_PROJECT = '服事備註';
const NOTE_LEAD_DAYS = 7;

// 純邏輯：備註這一格的活動日（YYYY-MM-DD）。文字裡有 M/D 就用它（比主日早很多就當作隔年）
function noteEventDate(text, serviceDate) {
  const m = String(text || '').match(/(?<![\d/])(1[0-2]|0?[1-9])\/(3[01]|[12]\d|0?[1-9])(?![\d/])/);
  if (!m) return serviceDate;
  let y = Number(serviceDate.slice(0, 4));
  const iso = yy => `${yy}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  let d = iso(y);
  if (d < shiftIso(serviceDate, -60)) d = iso(y + 1);
  return new Date(d + 'T00:00:00Z').getUTCDate() === Number(m[2]) ? d : serviceDate;
}

// 純邏輯：把還沒過期的備註列轉成要寫進 notes 的提醒；existingKeys 是已經排過的（不重複）
function planNoteReminders(rows, existingKeys, now = new Date()) {
  const { taipeiToISO } = require('./time');
  const { scheduleRow } = require('./meeting-remind');
  const out = [];
  const seen = new Set(existingKeys || []);
  (rows || []).forEach(r => {
    const key = `${r.service_date}|${r.person_name}`;
    if (seen.has(key)) return;
    const date = noteEventDate(r.person_name, r.service_date);
    const [y, m, d] = date.split('-').map(Number);
    const due = taipeiToISO(y, m - 1, d, 9, 0);
    if (new Date(due) <= now) return;
    seen.add(key);
    const content = `⛪ ${r.person_name}`;
    out.push(scheduleRow({ raw_text: `服事表備註 ${r.service_date}：${r.person_name}`, content, due_date: due, project: NOTE_PROJECT, meta: { worship_key: key, source: 'worship_note' } }, now, NOTE_LEAD_DAYS));
  });
  return out;
}

// 掛在每 5 分鐘一次的提醒排程；一天做一次（記在 bot_state）。新的備註才會新增，已排過的不動
async function syncWorshipNotes(now = new Date()) {
  const { taipeiKey } = require('./time');
  const { getState, setState } = require('./botstate');
  const today = taipeiKey(now.toISOString());
  const stateKey = `worship_notes:${today}`;
  if (await getState(stateKey)) return 0;
  const { data: rows } = await supabase.from('worship_schedule').select('service_date, person_name')
    .eq('role', NOTE_ROLE).gte('service_date', shiftIso(today, -60));
  const { data: existing } = await supabase.from('notes').select('meta').eq('project', NOTE_PROJECT);
  const keys = (existing || []).map(n => n.meta && n.meta.worship_key).filter(Boolean);
  const fresh = planNoteReminders(rows, keys, now);
  if (fresh.length) {
    const { error } = await supabase.from('notes').insert(fresh);
    if (error) { console.error('syncWorshipNotes insert error:', error); return 0; }
  }
  await setState(stateKey, { added: fresh.length }, 24 * 60);
  return fresh.length;
}

module.exports = {
  getScheduleByDate, getMySchedule, getMonthSchedule, getMyMonthSchedule, asCard, importSchedulePdf, sendWorshipEveReminder, sendWorshipWeeklyRoster, syncWorshipNotes,
  _test: { noteEventDate, planNoteReminders, buildEntries, splitNames, pickNearest, shiftIso, findSimilarNames, findSimilarGroups, importFailureReason, buildEveMessage, pickWeeklyTargets },
};
