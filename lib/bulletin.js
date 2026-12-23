// 主日週報：給行政系統讀的兩週服事表，以及每週二「週報資料好了」的通知。
const supabase = require('./supabase');
const { tokenOk } = require('./auth');
const { taipeiKey, taipeiPartsOf } = require('./time');

function shiftIso(iso, days) {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

function weekday(iso) {
  return new Date(`${iso}T00:00:00Z`).getUTCDay();
}

// ── 給行政系統讀的服事表 ──

// 排班列 → [{ date, roles: { 職位: [人名] } }]。重複匯入過的同一個名字只留一個
function groupWeeks(rows, dates) {
  return dates.map((date) => {
    const roles = {};
    for (const r of rows) {
      if (r.service_date !== date) continue;
      const names = (roles[r.role] ||= []);
      if (!names.includes(r.person_name)) names.push(r.person_name);
    }
    return { date, roles };
  });
}

async function bulletinRoster(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const fail = (status, error) => res.status(status).json({ success: false, error });
  if (!process.env.BULLETIN_API_TOKEN) return fail(404, '這個功能還沒有設定');
  const auth = req.headers.authorization || '';
  if (!tokenOk(auth.startsWith('Bearer ') ? auth.slice(7) : '', process.env.BULLETIN_API_TOKEN)) return fail(401, '通行碼不正確');
  if (req.method !== 'GET') return fail(405, '只能讀取');

  const sunday = String(req.query.sunday || '');
  const time = /^\d{4}-\d{2}-\d{2}$/.test(sunday) ? Date.parse(`${sunday}T00:00:00Z`) : NaN;
  if (Number.isNaN(time) || shiftIso(sunday, 0) !== sunday) return fail(400, '日期格式錯誤');
  if (weekday(sunday) !== 0) return fail(400, '這個日期不是主日');

  const dates = [sunday, shiftIso(sunday, 7)];
  const { data, error } = await supabase.from('worship_schedule')
    .select('service_date, role, person_name').in('service_date', dates).order('created_at').order('id');
  if (error) {
    console.error('bulletinRoster error:', error.message);
    return fail(500, '讀取服事表失敗');
  }
  return res.status(200).json({
    success: true, sunday, range: { start: dates[0], end: dates[1] },
    data: { weeks: groupWeeks(data || [], dates) },
  });
}

// ── 每週二通知 ──
// 掛在每 5 分鐘一次的提醒排程。來源主機可能在睡：第一輪有失敗就先不發，
// 下一輪（主機已經被叫醒）再試一次，之後不管結果如何都發。
const NOTIFY_DAY = 2;
const NOTIFY_HOUR = 8;
const TIMEOUT_MS = 25 * 1000; // 整支排程最多跑 60 秒，還要留時間給一般提醒
const SOURCES = [
  ['report', '小組人數、上週人數'],
  ['discussion', '小組分享'],
  ['devotion', '靈修進度'],
  ['offering', '上週奉獻'],
  ['roster', '服事分配'],
];

// 現在該不該通知；該的話回這一週的主日，不該回 null
function dueSunday(now) {
  const today = taipeiKey(now.toISOString());
  if (weekday(today) !== NOTIFY_DAY || taipeiPartsOf(now.toISOString()).hour < NOTIFY_HOUR) return null;
  return shiftIso(today, 7 - NOTIFY_DAY);
}

// 問行政系統一個來源的狀況 → { failed, lines }
async function checkSource([source, label], base, sunday) {
  try {
    const resp = await fetch(`${base}/api/bulletin/status/${source}?sunday=${sunday}`, {
      headers: { Authorization: `Bearer ${process.env.BULLETIN_STATUS_TOKEN}` },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await resp.json();
    if (!resp.ok || !body.success) throw new Error(`HTTP ${resp.status}`);
    return { failed: body.failed, lines: body.lines };
  } catch (err) {
    console.error(`Bulletin status ${source}:`, err.name, /^HTTP \d+$/.test(err.message) ? err.message : '');
    return { failed: true, lines: [`⚠️ ${label}：連不到行政系統，請打開彙整頁確認`] };
  }
}

function buildMessage(results, base, sunday) {
  const [, m, d] = sunday.split('-').map(Number);
  const lines = results.flatMap(r => r.lines);
  const ready = lines.every(l => l.startsWith('✅'));
  return [
    `${ready ? '本週週報資料已整理好' : '本週週報資料，有幾項要留意'}（主日 ${m}/${d}）`,
    ...lines,
    `👉 開啟彙整頁\n${base}/admin/bulletins/prepare?sunday=${sunday}`,
  ].join('\n');
}

async function sendBulletinStatus(now = new Date()) {
  const base = (process.env.BULLETIN_STATUS_URL || '').trim().replace(/\/+$/, '');
  if (!base || !process.env.BULLETIN_STATUS_TOKEN) return false;
  if (!base.startsWith('https://')) throw new Error('BULLETIN_STATUS_URL 要用 https:// 開頭');
  const sunday = dueSunday(now);
  if (!sunday) return false;

  const { getState, setState, clearState } = require('./botstate');
  const key = `bulletin_status:${sunday}`;
  const state = await getState(key);
  if (state && state.sent) return false;

  const results = await Promise.all(SOURCES.map(s => checkSource(s, base, sunday)));
  if (results.some(r => r.failed) && !state) {
    // 記得住「試過一次」才等下一輪，記不住就直接往下走
    if (await setState(key, { tried: true }, 24 * 60)) return false;
  }
  // 先記再發：記不起來就不發，不然每 5 分鐘會重複發一則
  if (!await setState(key, { sent: true }, 7 * 24 * 60)) return false;
  try {
    await require('./line').pushMessage(buildMessage(results, base, sunday), process.env.BULLETIN_NOTIFY_USER_ID || undefined);
  } catch (err) {
    // LINE 明確拒收才重來；逾時可能其實送到了，重來會變成兩則
    if (err.statusCode) await clearState(key);
    throw err;
  }
  return true;
}

module.exports = { bulletinRoster, sendBulletinStatus, _test: { groupWeeks, dueSunday, buildMessage } };
