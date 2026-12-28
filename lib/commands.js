const { randomUUID } = require('crypto');
const supabase = require('./supabase');
const { classify } = require('./classifier');
const { getWeeklyActivity } = require('./github');
const { getScheduleByDate, getMySchedule, getMonthSchedule, getMyMonthSchedule, asCard } = require('./worship');
const {
  formatTaipeiDate, extractTimeRange, nowTaipeiParts, taipeiToISO, parseDueDate, taipeiPartsOf, taipeiKey,
  mdToISO, upcomingSundayISO, fmtOrderDate, cnToNumber, normalizeTaipeiISO,
} = require('./time');
const { recurLabel, parseRecur, nextRecurDue, nextOccurrenceAfter, buildRecurReply } = require('./recur');
const { writeSummary } = require('./summarize');
const { askQuestion } = require('./ask');
const { setStoreImageMode, clearStoreImageMode, getState, setState, clearState } = require('./botstate');
const { extractAgendaItems } = require('./agenda');
const meetingRemind = require('./meeting-remind');
const { summarizeMeeting, formatSummary } = require('./meeting-summary');
const noteAi = require('./note-ai');
const countdown = require('./countdown');
const { handleToy } = require('./toys');
const { handleVerse, isVerseCommand } = require('./daily-verse');
const { handleCat, isCatCommand } = require('./cat-growth');
const noteSearch = require('./note-search');
const { extractTag, tagLine } = require('./hashtag');
const { SHORT: QUOTA_SHORT } = require('./quota');
const { makeVoiceMessage, STAGE_LABEL } = require('./tts');
const { localClassify, localExpense, _test: { HAS_CLOCK } } = require('./localclassify');
const { getKnownProjects } = require('./projects');
const cards = require('./cards');
const memory = require('./memory');
const claudeQueue = require('./claude-queue');
const { loadModules, isOn, moduleForCommand, disabledReply, filterHelpText } = require('./modules');
const { resolveWhen, buildNextStepRows, isEveningWindow, pickStaleTasks } = require('./nextstep');

const TYPE_LABEL = {
  task: '待辦',
  reminder: '提醒',
  note: '筆記',
  project_update: '專案更新',
};

// 存檔確認訊息統一加上「撤銷」按鈕：打字打到一半不小心送出、或存錯東西時，
// 不用再另外打「刪除 xxx」，直接點一下就刪掉剛剛那筆。沒有 noteId 就不顯示按鈕。
// 把「⏰ 排好了：買牛奶\n明天 09:00」拆成：標籤（⏰ 排好了）、主角（買牛奶）、細節（其餘行）
const REPLY_POSES = { '⏰': 'clock', '🔁': 'clock', '✅': 'thumbs' };
const REPLY_KINDS = { '⏰': 'reminder', '🔁': 'reminder', '✅': 'task', '📝': 'note', '🧾': 'note', '📌': 'task', '🔗': 'note', '🗑': 'alert' };
function replyBodyContents(text, linkify = false) {
  const [first, ...rest] = String(text).split('\n');
  const m = first.match(/^(\p{Extended_Pictographic}\uFE0F?)\s*(.*)$/u);
  const emoji = m ? m[1] : '';
  const line = m ? m[2] : first;
  const cut = line.search(/[：:]/);
  const head = cut > 0 && cut <= 8 ? line.slice(0, cut) : '';
  const title = head ? line.slice(cut + 1).trim() : line;
  const details = rest.filter(l => l.trim());
  return [
    cards.chipRow(cards.tagChip(`${emoji} ${head || '小秘書'}`.trim(), REPLY_KINDS[emoji] || 'brand'), REPLY_POSES[emoji]),
    ...(title ? [{ type: 'text', text: title, wrap: true, size: 'lg', weight: 'bold', color: cards.C.ink, margin: 'md', ...(linkify ? linkAction(text) : {}) }] : []),
    ...details.map(l => ({ type: 'text', text: l, wrap: true, size: 'sm', color: '#3a3a3c' })),
  ];
}

function buildUndoableReply(text, noteId, extraRows = []) {
  const contents = {
    type: 'bubble',
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '16px',
      contents: replyBodyContents(text),
    },
  };
  if (noteId) {
    contents.footer = {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '10px',
      contents: [...extraRows, {
        type: 'box', layout: 'horizontal', spacing: 'sm',
        contents: [
          {
            type: 'button', style: 'secondary', height: 'sm',
            action: { type: 'postback', label: '🗑 撤銷', data: `act=delnote&id=${noteId}`, displayText: '撤銷剛剛的記錄' },
          },
          cards.shareButton(text, '📤 分享', 'random'),
        ].filter(Boolean),
      }],
    };
  }
  return { type: 'flex', altText: text, contents };
}

// 一次撤銷整批自動排進行事曆的項目。
// postback 的 data 有長度限制，塞不下好幾個 UUID，所以存檔時給整批一個
// batch id（寫在 meta.agenda_batch），撤銷時照 batch id 一起刪。
function buildAgendaUndoReply(text, batchId) {
  return {
    type: 'flex',
    altText: text,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px',
        contents: [{ type: 'text', text, wrap: true, size: 'sm' }],
      },
      footer: {
        type: 'box', layout: 'vertical', paddingAll: '10px',
        contents: [{
          type: 'button', style: 'secondary', height: 'sm',
          action: {
            type: 'postback', label: '🗑 取消排進行事曆',
            data: `act=delagenda&b=${batchId}`,
            displayText: '取消剛剛排進行事曆的項目',
          },
        }],
      },
    },
  };
}

// 會議記錄存好後的卡片：整份撤銷，有排進行事曆的另外多一顆「只取消行事曆」
function buildMeetingReply(text, meetingBatch, agendaBatch) {
  const buttons = [{
    type: 'button', style: 'secondary', height: 'sm',
    action: { type: 'postback', label: '🗑 撤銷這份會議記錄', data: `act=delmeeting&b=${meetingBatch}`, displayText: '撤銷剛剛的會議記錄' },
  }];
  if (agendaBatch) {
    buttons.push({
      type: 'button', style: 'secondary', height: 'sm',
      action: { type: 'postback', label: '📅 只取消排進行事曆', data: `act=delagenda&b=${agendaBatch}`, displayText: '取消剛剛排進行事曆的項目' },
    });
  }
  return {
    type: 'flex',
    altText: text,
    contents: {
      type: 'bubble',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px', contents: [{ type: 'text', text, wrap: true, size: 'sm' }] },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '10px', contents: buttons },
    },
  };
}

// 撤銷整份會議記錄：先把整批資料留在 bot_state 一天，按「復原」可以原封不動放回去
async function deleteMeetingBatch(batch) {
  const { data: rows } = await supabase.from('notes').select('*').eq('meta->>meeting_batch', batch);
  if (!rows || !rows.length) return '那份會議記錄已經不在了（可能已經撤銷過）。';
  await setState(`trashmeeting:${batch}`, { rows }, 24 * 60);
  const { error } = await supabase.from('notes').delete().eq('meta->>meeting_batch', batch);
  if (error) {
    console.error('delmeeting error:', error);
    return '撤銷失敗，稍後再試試。';
  }
  const extra = rows.length - 1;
  return {
    type: 'flex',
    altText: '🗑 已撤銷會議記錄',
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px',
        contents: [{ type: 'text', text: `🗑 已撤銷這份會議記錄${extra > 0 ? `，連同自動建立的 ${extra} 筆待辦／議程一起移除` : ''}。`, wrap: true, size: 'sm' }],
      },
      footer: {
        type: 'box', layout: 'vertical', paddingAll: '10px',
        contents: [{ type: 'button', style: 'secondary', height: 'sm', action: { type: 'postback', label: '↩️ 復原', data: `act=restoremeeting&b=${batch}`, displayText: '復原會議記錄' } }],
      },
    },
  };
}

async function restoreMeetingBatch(batch) {
  const trashed = await getState(`trashmeeting:${batch}`);
  if (!trashed || !trashed.rows) return '這份會議記錄已經復原過了，或是撤銷超過一天、無法再復原。';
  await setState(`trashmeeting:${batch}`, null, 1);
  const { error } = await supabase.from('notes').insert(trashed.rows);
  if (error) return '復原失敗，可能已經復原過了。';
  return `↩️ 已復原會議記錄（共 ${trashed.rows.length} 筆）。`;
}

function buildSaveReply(note) {
  const typeLabel = TYPE_LABEL[note.type] || note.type;
  const meta = [`✅ ${typeLabel}已記錄`];
  if (note.project) meta.push(`🗂 ${note.project}`);
  if (note.due_date) meta.push(`⏰ ${formatTaipeiDate(note.due_date)}`);
  if (note.remind_lead_minutes != null) meta.push(`🔔 提前${leadLabel(note.remind_lead_minutes)}`);
  const header = meta.join('　');
  const tags = tagLine(note);
  const text = (note.content ? `${header}\n${note.content}` : header) + (tags ? `\n${tags}` : '');
  return buildUndoableReply(text, note.id, saveRows(note));
}

// 存檔卡片的按鈕：下一步（補時間、提前通知……）＋交給 Claude
function saveRows(note) {
  return [...buildNextStepRows(note, { voice: isOn('voice') }), ...claudeQueue.claudeRows(note)];
}

function leadLabel(min) {
  if (min % 1440 === 0) return `${min / 1440}天`;
  if (min % 60 === 0) return `${min / 60}小時`;
  return `${min}分鐘`;
}

// 已知的指令關鍵字：開頭很接近但沒對到任何指令時，用來猜測「是不是打錯字」
const COMMAND_KEYWORDS = [
  '筆記', '待辦', '提醒', '完成', '刪除', '改內容', '改時間', '取消',
  '主題', '刪主題', '看主題', '主題清單',
  '順序', '敬拜順序', '看順序', '寫順序',
  '會議', '會議記錄', '會議列表',
  '存歌', '找歌', '詩歌庫',
  '範本', '套範本', '存範本',
  '收藏', '收藏清單',
  '搜尋', '服事表', '日曆', '選單', '指令', '更新', '今天', '本週', '早安', '行程',
  '問', '請問', '存圖', '存圖結束', '相簿', '週報', '清除記憶',
];

function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

// 抓開頭連續的中文/英數字片段，跟已知指令關鍵字比對，差1個字就當作可能打錯字
function findTypoCommand(text) {
  const m = text.match(/^[一-鿿A-Za-z]{2,6}/);
  if (!m) return null;
  const lead = m[0];
  for (const kw of COMMAND_KEYWORDS) {
    if (lead === kw) return null; // 完全相符代表本來就該被正常指令攔到，不算打錯
    if (Math.abs(lead.length - kw.length) > 1) continue;
    if (levenshtein(lead, kw) === 1) return kw;
  }
  return null;
}

// 抓出「提前N分鐘/N小時/半小時/N天」並從文字中移除，回傳 { lead, text }
function extractLeadMinutes(rawText) {
  // 「提前一小時」「提前兩天」：只轉「提前」後面的中文數字
  const text = String(rawText).replace(/(提前\s*)([零〇一二兩三四五六七八九十]{1,3})(?=\s*(?:個|天|小時|鐘頭|分))/, (m, pre, cn) => {
    const n = cnToNumber(cn);
    return Number.isFinite(n) ? `${pre}${n}` : m;
  });
  const half = text.match(/提前\s*半\s*(?:個)?\s*(?:小時|鐘頭)/);
  if (half) return { lead: 30, text: text.replace(half[0], '').trim() };
  const dayM = text.match(/提前\s*(\d+)\s*天/);
  if (dayM) return { lead: parseInt(dayM[1], 10) * 1440, text: text.replace(dayM[0], '').trim() };
  const hourM = text.match(/提前\s*(\d+)\s*(?:個)?\s*(?:小時|鐘頭)/);
  if (hourM) return { lead: parseInt(hourM[1], 10) * 60, text: text.replace(hourM[0], '').trim() };
  const minM = text.match(/提前\s*(\d+)\s*分鐘?/);
  if (minM) return { lead: parseInt(minM[1], 10), text: text.replace(minM[0], '').trim() };
  return { lead: null, text: rawText };
}

// 檢查時間衝突：15分鐘內其他未完成提醒／當天是否有服事，回傳警告文字陣列
async function checkConflicts(dueISO) {
  const warnings = [];
  if (!dueISO) return warnings;

  const dueMs = new Date(dueISO).getTime();
  const windowMs = 15 * 60 * 1000;
  const { data: near } = await supabase
    .from('notes')
    .select('content, due_date')
    .in('type', ['reminder', 'task'])
    .eq('is_done', false)
    .gte('due_date', new Date(dueMs - windowMs).toISOString())
    .lte('due_date', new Date(dueMs + windowMs).toISOString());
  if (near && near.length) {
    const names = near.slice(0, 3).map(n => n.content).join('、');
    warnings.push(`⏰ 這個時段附近已經有其他提醒：${names}`);
  }

  const myName = process.env.WORSHIP_MY_NAME;
  if (myName) {
    const { data: serving } = await supabase
      .from('worship_schedule')
      .select('role')
      .eq('person_name', myName)
      .eq('service_date', taipeiKey(dueISO));
    if (serving && serving.length) {
      warnings.push(`⛪ 這天你有服事（${serving.map(s => s.role).join('、')}），別排到衝突囉`);
    }
  }
  return warnings;
}

// ── 口語操作既有的事項 ──
// 「看牙醫改到後天下午三點」「讀書會取消」「報告做完了」：由 AI 判斷意圖與目標，
// 程式找出符合的事項後，一律回確認卡片，按下才真的改（AI 可能會錯意）。
// 要改的內容先放在 bot_state，按鈕只帶一個短代碼，避開 postback 長度限制。
const PENDING_TTL_MIN = 60;
const ACTION_VERB = { reschedule: '改時間', rename: '改內容', done: '完成', delete: '刪除' };

async function findTargets(keyword) {
  if (!keyword) return [];
  const { data } = await supabase.from('notes').select('*')
    .ilike('content', `%${keyword}%`).eq('is_done', false)
    .order('due_date', { ascending: true, nullsFirst: false })
    .limit(PICK_LIMIT);
  return data || [];
}

function describeChange(action, note, change) {
  if (action === 'reschedule') return `⏰ ${note.due_date ? formatTaipeiDate(note.due_date) : '沒有時間'} → ${formatTaipeiDate(change.due)}`;
  if (action === 'rename') return `✏️ 改成「${change.content}」`;
  if (action === 'done') return '✅ 標記完成';
  return '🗑 刪除';
}

async function handleNaturalAction(c, text, refId = null) {
  const action = ACTION_VERB[c.action] ? c.action : null;
  if (!action) return null;
  const change = {};
  if (action === 'reschedule') {
    change.due = c.new_time || parseDueDate(text);
    if (!change.due) return null;
  }
  if (action === 'rename') {
    change.content = (c.new_content || '').trim();
    if (!change.content) return null;
  }

  // 接話：AI 指到上一輪動過的那一筆，直接用它（還在才算），不再靠關鍵字猜
  let targets = [];
  if (refId) {
    const { data: ref } = await supabase.from('notes').select('*').eq('id', refId).limit(1);
    if (ref && ref[0]) targets = [ref[0]];
  }
  if (targets.length === 0) targets = await findTargets(c.target);
  if (targets.length === 0) return null;
  if (targets.length === 1) memory.setRef(targets[0].id);

  const buttons = [];
  for (const note of targets) {
    const key = randomUUID().slice(0, 8);
    await setState(`pending:${key}`, { id: note.id, action, ...change }, PENDING_TTL_MIN);
    buttons.push({
      type: 'button', style: targets.length === 1 ? 'primary' : 'secondary', height: 'sm', margin: 'sm',
      action: { type: 'postback', label: targets.length === 1 ? '確定' : noteLabel(note).slice(0, 40), data: `act=apply&k=${key}`, displayText: `${ACTION_VERB[action]}：${note.content}` },
    });
  }
  const head = targets.length === 1
    ? `要${ACTION_VERB[action]}這一筆嗎？\n「${targets[0].content}」\n${describeChange(action, targets[0], change)}`
    : `找到 ${targets.length} 筆跟「${c.target}」有關的事項，要${ACTION_VERB[action]}哪一筆？\n${describeChange(action, {}, change).replace(/^⏰ 沒有時間 → /, '⏰ 改到 ')}`;
  return {
    type: 'flex',
    altText: head.split('\n')[0],
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px',
        contents: [{ type: 'text', text: head, wrap: true, size: 'sm' }, ...buttons],
      },
    },
  };
}

async function applyPending(key) {
  // getState 直接回傳存進去的內容（不是整列），所以不能再取 .value
  const pending = await getState(`pending:${key}`);
  if (!pending) return '這個確認已經過期或用過了，再說一次要改什麼就好。';
  await setState(`pending:${key}`, null, 1);
  const { id, action, due, content } = pending;
  const { data } = await supabase.from('notes').select('*').eq('id', id).limit(1);
  const note = data && data[0];
  if (!note) return '這筆項目找不到了（可能已刪除）。';
  memory.setRef(note.id);
  const now = new Date().toISOString();
  if (action === 'reschedule') {
    await supabase.from('notes').update({ due_date: due, is_reminded: false, updated_at: now }).eq('id', id);
    return `✏️ 已改時間：${note.content}\n⏰ ${formatTaipeiDate(due)}`;
  }
  if (action === 'rename') {
    await supabase.from('notes').update({ content, raw_text: content, updated_at: now }).eq('id', id);
    return `✏️ 已修改內容：${note.content}\n→ ${content}`;
  }
  if (action === 'done') return markDoneWithUndo(note);
  return deleteNoteWithUndo(note);
}

// ── 記帳 ──
const EXPENSE_CATEGORIES = ['餐飲', '交通', '文具', '設備', '其他'];

function expenseDateKey(n) {
  const d = n.meta && n.meta.date;
  return /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : taipeiKey(n.created_at);
}

// 純邏輯：某個月（'YYYY-MM'）的總額、各類別小計、最近幾筆
function summarizeExpenses(rows, monthKey) {
  const items = rows.filter(n => expenseDateKey(n).startsWith(monthKey));
  const byCat = {};
  let total = 0;
  let unknown = 0;
  items.forEach(n => {
    const amt = n.meta && n.meta.amount;
    if (typeof amt !== 'number' || !Number.isFinite(amt)) { unknown++; return; }
    const cat = (n.meta && n.meta.category) || '其他';
    byCat[cat] = (byCat[cat] || 0) + amt;
    total += amt;
  });
  const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  const recent = items.slice().sort((a, b) => expenseDateKey(b).localeCompare(expenseDateKey(a))).slice(0, 5);
  return { total, cats, count: items.length, unknown, recent };
}

async function handleExpenses(offset = 0) {
  const { y, mo } = nowTaipeiParts();
  const target = new Date(Date.UTC(y, mo - offset, 1));
  const monthKey = `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, '0')}`;
  const label = offset === 0 ? '這個月' : `${target.getUTCMonth() + 1} 月`;
  const { data } = await supabase.from('notes').select('*').eq('type', 'expense')
    .order('created_at', { ascending: false }).limit(1000);
  const sum = summarizeExpenses(data || [], monthKey);
  if (sum.count === 0) return `🧾 ${label}還沒有記帳。\n直接打「午餐 120」或拍收據給我就能記。`;

  const lines = [`🧾 ${label}共花 $${formatAmount(sum.total)}（${sum.count} 筆）`, ''];
  sum.cats.forEach(([cat, amt]) => lines.push(`・${cat}　$${formatAmount(amt)}`));
  if (sum.unknown) lines.push(`・另有 ${sum.unknown} 筆金額沒看清楚`);
  lines.push('', '最近幾筆：');
  sum.recent.forEach(n => {
    const m = n.meta || {};
    const amt = typeof m.amount === 'number' ? `$${formatAmount(m.amount)}` : '金額不明';
    lines.push(`${expenseDateKey(n).slice(5).replace('-', '/')}　${m.merchant || n.content}　${amt}`);
  });
  lines.push('', offset === 0 ? '打「上個月記帳」看上個月' : '打「記帳」看這個月');
  return lines.join('\n');
}

// 打字記帳：「午餐 120」「加油 1500 元」
async function saveTypedExpense(c, text) {
  const amount = Number(c.amount);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const category = EXPENSE_CATEGORIES.includes(c.category) ? c.category : '其他';
  const merchant = c.merchant || null;
  const { data, error } = await supabase.from('notes').insert({
    raw_text: text, type: 'expense', project: '記帳', content: c.content || text, due_date: null,
    is_reminded: false, meta: { amount, merchant, category, date: taipeiKey(new Date().toISOString()) },
  }).select().single();
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  return buildUndoableReply(`🧾 記帳：${merchant || c.content || text} $${formatAmount(amount)}（${category}）`, data.id);
}

// 常見的查詢交給現成的功能（格式固定、不用再花一次 AI），其他問題讓 AI 讀記錄回答
async function handleNaturalQuery(c, text) {
  switch (c.query_kind) {
    case 'today': return handleToday();
    case 'week': return handleWeek();
    case 'todos': return handleTodos();
    case 'calendar': return isOn('calendar') ? handleCalendar() : askQuestion(text);
    case 'my_worship': return isOn('worship') ? getMySchedule(process.env.WORSHIP_MY_NAME) : askQuestion(text);
    case 'expenses': return isOn('expenses') ? handleExpenses(Math.max(0, Math.min(24, parseInt(c.month_offset, 10) || 0))) : askQuestion(text);
    case 'worship_date': {
      if (!isOn('worship')) return askQuestion(text);
      const m = String(c.query_date || '').match(/^\d{4}-(\d{2})-(\d{2})$/);
      if (m) return asCard(await getScheduleByDate(`${+m[1]}/${+m[2]}`));
      return askQuestion(text);
    }
    default: return askQuestion(text);
  }
}

async function handleSave(text) {
  const { lead, text: cleanText } = extractLeadMinutes(text);
  // 「明天下午三點看牙醫」這類明確的短句程式自己判斷，不花 AI 額度；其餘才交給 AI
  const localDue = parseDueDate(cleanText);
  // 接著上一件事的短句（「改成下午三點」）也含時間，不能被本地快速分類當成新待辦，要交給 AI 看上下文
  const ctx = await memory.contextFor(cleanText);
  // 「午餐 150」這種打字記帳也是程式就判斷得了
  const typedExpense = !ctx && isOn('expenses') ? localExpense(cleanText) : null;
  if (typedExpense) return saveTypedExpense(typedExpense, text);
  const local = localDue && !ctx ? localClassify(cleanText, localDue, await getKnownProjects()) : null;
  const classified = local || await classify(cleanText, ctx);

  // 口語查詢：「明天有什麼事」「這週要幹嘛」「我下次服事是什麼時候」，不要存成筆記
  if (classified.type === 'query' && !classified.ai_failed) return handleNaturalQuery(classified, cleanText);

  // 記帳／會議記錄沒開的話，AI 判成這兩類的就照一般記錄存
  if (classified.type === 'expense' && !isOn('expenses')) classified.type = 'note';
  if (classified.type === 'meeting' && !isOn('meetings')) classified.type = 'note';

  // 打字記帳：「午餐 120」；金額讀不到就照一般記錄存
  if (classified.type === 'expense' && !classified.ai_failed) {
    const reply = await saveTypedExpense(classified, cleanText);
    if (reply) return reply;
    classified.type = 'note';
  }

  // 直接貼一整段會議記錄：不用先打「會議」，照會議記錄處理（拆待辦、排議程）
  if (classified.type === 'meeting' && !classified.ai_failed) return handleMeeting(cleanText);

  // 口語的「改時間／改內容／完成／取消」：找到那一筆就回確認卡片，不另外存新記錄
  let actionMiss = null;
  if (classified.type === 'action' && !classified.ai_failed) {
    const refId = !ctx ? null : ctx.quoted ? ctx.lastRef : memory.resolveRef(classified.ref_turn, ctx.turns) || (classified.target ? null : ctx.lastRef);
    const reply = await handleNaturalAction(classified, cleanText, refId);
    if (reply) return reply;
    // 找不到要改的那一筆：可能是 AI 判斷錯了，照一般記錄存起來，不要把使用者的話吃掉
    actionMiss = `（找不到跟「${classified.target || cleanText}」有關的事項，先存成新記錄）`;
    classified.type = classified.due_date ? 'task' : 'note';
    classified.reply = null;
  }

  // 安全網：自己再解析一次時間，AI 漏掉就補上（Haiku 對長句常誤判成筆記）
  // 但「今天好累」這種只有日期詞、沒有時間點的句子不補（不然會變成一則已經過時、馬上被推播的待辦）；
  // AI 判成筆記的，也只補還沒過的時間
  const parsedDue = parseDueDate(cleanText);
  const isTodo = classified.type === 'task' || classified.type === 'reminder';
  if (parsedDue && !classified.due_date && (isTodo || (HAS_CLOCK.test(cleanText) && new Date(parsedDue) > new Date()))) {
    classified.due_date = parsedDue;
    if (classified.type === 'note' || !classified.type) classified.type = 'task';
    classified.reply = null; // 改用 buildSaveReply 顯示正確時間
  }

  // 自己打的 #標籤 直接當專案（比 AI 猜的準）
  const hashtag = extractTag(cleanText);
  if (hashtag) classified.project = hashtag;

  // 要動手做的事：放進 Claude 的佇列（用待辦存，待辦清單也看得到）
  const forClaude = isOn('claude') && classified.for_claude === true && !classified.ai_failed && !actionMiss
    && ['task', 'reminder', 'note'].includes(classified.type);
  if (forClaude && classified.type === 'note') classified.type = 'task';

  const warnings = await checkConflicts(classified.due_date);

  const { data, error } = await supabase.from('notes').insert({
    raw_text: text,
    type: classified.type,
    project: classified.project || null,
    content: classified.content,
    due_date: classified.due_date || null,
    remind_lead_minutes: lead,
    is_reminded: false,
    ...(forClaude ? { meta: claudeQueue.queuedMeta() } : {}),
  }).select().single();

  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  memory.setRef(data.id);
  if (forClaude) await claudeQueue.rememberLast(data.id);
  // AI 的自然回覆也要帶「撤銷」和下一步按鈕，不然只有純文字、要補時間得自己打字
  const aiReply = lead != null ? null : classified.reply;
  const reply = typeof aiReply === 'string' && aiReply
    ? buildUndoableReply(tagLine(data) ? `${aiReply}\n${tagLine(data)}` : aiReply, data.id, saveRows(data))
    : buildSaveReply(data);

  // AI 沒跑成功時要講出來。不講的話使用者會收到一則看起來完全正常的
  // 存檔確認，但其實分類沒做、時間也沒抓到。
  const notes = [...warnings];
  if (actionMiss) notes.push(actionMiss);
  if (forClaude) notes.push('🤖 這筆我丟給 Claude 了。分錯的話回一句「不是」，我就改回來。');
  if (classified.ai_failed) {
    notes.push(classified.quota_exhausted
      ? `⚠️ ${QUOTA_SHORT}`
      : '⚠️ AI 這次沒跑成功，先照原文存起來了。時間或分類要調整的話可以用「改時間」「改內容」。');
  }
  if (!notes.length) return reply;

  // buildSaveReply 回的是 Flex 物件，直接串進樣板字串會變成 [object Object]，
  // 所以要用陣列讓 lib/line.js 拆成兩則訊息送。
  if (typeof reply === 'string') return `${reply}\n${notes.join('\n')}`;
  return [reply, notes.join('\n')];
}

async function handleToday() {
  const now = new Date();
  const taipeiNow = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
  const startOfDay = new Date(taipeiNow);
  startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(taipeiNow);
  endOfDay.setHours(23, 59, 59, 999);

  const dateStr = taipeiNow.toLocaleDateString('zh-TW', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  const { data: reminders } = await supabase
    .from('notes')
    .select('*')
    .eq('type', 'reminder')
    .gte('due_date', startOfDay.toISOString())
    .lte('due_date', endOfDay.toISOString())
    .eq('is_done', false)
    .order('due_date');

  const { data: tasks } = await supabase
    .from('notes')
    .select('*')
    .eq('type', 'task')
    .eq('is_done', false)
    .order('created_at');

  const { data: done } = await supabase
    .from('notes')
    .select('*')
    .eq('is_done', true)
    .gte('updated_at', startOfDay.toISOString())
    .lte('updated_at', endOfDay.toISOString());

  // 第一張是「今天」海報（大日期＋件數），提醒和待辦各一張可以直接按 ✅ 完成
  const rem = reminders || [];
  const tsk = tasks || [];
  const { md, weekday } = cards.bigDate();
  const counts = [rem.length ? `${rem.length} 個提醒` : '', tsk.length ? `${tsk.length} 件待辦` : ''].filter(Boolean);
  const shareLines = [`📅 ${md}（${weekday}）`, ...rem.map(r => `・${formatTaipeiDate(r.due_date).replace(/^\d+\/\d+\s*/, '')} ${r.content}`.replace('・ ', '・')), ...tsk.slice(0, 10).map(t => `・${t.content}`)];
  const sc = cards.resolveScene('random');
  const cover = cards.bubble({
    body: [
      cards.poster({ kicker: '📋 今天', big: md, bigSuffix: weekday, sub: counts.length ? counts.join('　') : '今天沒有待辦事項 🎉', scene: sc }),
      ...(done && done.length ? [{ type: 'text', text: `✅ 今天已完成 ${done.length} 件`, size: 'sm', color: '#3a3a3c', margin: 'md' }] : []),
      cards.brandLine('今日任務'),
    ],
    footer: [(rem.length || tsk.length) ? cards.shareButton(shareLines.join('\n'), '📤 分享今天的行程', sc) : null],
  });
  const page = (title, kind, items) => items.length ? cards.bubble({
    body: [cards.tagChip(`${title}（${items.length}）`, kind), ...todoActionRows(items, 6),
      ...(items.length > 6 ? [{ type: 'text', text: `…還有 ${items.length - 6} 筆，打「待辦」看全部`, size: 'xs', color: '#8e8e93' }] : [])],
  }) : null;
  // altText 放文字版清單：通知預覽和後台輸入列（只顯示文字）都看得到內容
  const alt = [`📋 今日任務（${dateStr}）`, ...(shareLines.length > 1 ? shareLines.slice(1) : ['今日沒有待辦事項 🎉'])].join('\n');
  return cards.flex(alt, [cover, page('🔴 今天提醒', 'reminder', rem), page('🟡 待辦', 'task', tsk)]);
}

async function handleWeek() {
  const now = new Date();
  const taipeiNow = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
  const dayOfWeek = taipeiNow.getDay();
  const startOfWeek = new Date(taipeiNow);
  startOfWeek.setDate(taipeiNow.getDate() - dayOfWeek);
  startOfWeek.setHours(0, 0, 0, 0);
  const endOfWeek = new Date(startOfWeek);
  endOfWeek.setDate(startOfWeek.getDate() + 6);
  endOfWeek.setHours(23, 59, 59, 999);

  const { data } = await supabase
    .from('notes')
    .select('*')
    .in('type', ['reminder', 'task'])
    .eq('is_done', false)
    .gte('due_date', startOfWeek.toISOString())
    .lte('due_date', endOfWeek.toISOString())
    .order('due_date');

  const { data: tasks } = await supabase
    .from('notes')
    .select('*')
    .eq('type', 'task')
    .eq('is_done', false)
    .is('due_date', null)
    .order('created_at')
    .limit(10);

  const dated = data || [];
  const undated = tasks || [];
  const fmtDay = (d) => d.toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' });
  const range = `${fmtDay(startOfWeek)}–${fmtDay(endOfWeek)}`;
  const total = dated.length + undated.length;
  const textList = [
    `📅 本週清單（${range}）`,
    ...dated.map(i => `${i.type === 'reminder' ? '🔴' : '🟡'} ${i.due_date ? `${formatTaipeiDate(i.due_date)} ` : ''}${i.content}`),
    ...(undated.length ? ['📌 待辦（無期限）', ...undated.map(t => `• ${t.content}`)] : []),
    ...(total ? [] : ['本週沒有待辦事項 🎉']),
  ].join('\n');
  // 一週七天的日曆格：今天深綠、有事的日子淺綠加件數，點有事的那天直接看當天的清單
  const WD = ['日', '一', '二', '三', '四', '五', '六'];
  const todayStr = taipeiKey(new Date().toISOString());
  const perDay = {};
  dated.forEach(n => { const k = taipeiKey(n.due_date); perDay[k] = (perDay[k] || 0) + 1; });
  const strip = cards.weekStrip(WD.map((wd, i) => {
    const d = new Date(startOfWeek);
    d.setDate(startOfWeek.getDate() + i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return { wd, day: d.getDate(), key, count: perDay[key] || 0, today: key === todayStr };
  }));
  const sc = cards.resolveScene('random');
  const cover = cards.bubble({
    body: [
      cards.poster({ kicker: '📅 本週', big: total, bigSuffix: total ? '件事' : '', sub: total ? [dated.length ? `${dated.length} 件有日期` : '', undated.length ? `${undated.length} 件沒期限` : ''].filter(Boolean).join('　') : '本週沒有待辦事項 🎉', scene: sc }),
      strip,
      cards.brandLine(range),
    ],
    footer: [total ? cards.shareButton(textList, '📤 分享本週清單', sc) : null],
  });
  const page = (title, kind, items) => items.length ? cards.bubble({
    body: [cards.tagChip(`${title}（${items.length}）`, kind), ...todoActionRows(items, 8),
      ...(items.length > 8 ? [{ type: 'text', text: `…還有 ${items.length - 8} 筆，打「待辦」看全部`, size: 'xs', color: '#8e8e93' }] : [])],
  }) : null;
  return cards.flex(textList, [cover, page('📅 這週有日期的', 'task', dated), page('📌 沒期限的待辦', 'note', undated)]);
}

async function handleNotes() {
  const { data: raw } = await supabase
    .from('notes')
    .select('*')
    .eq('type', 'note')
    .order('created_at', { ascending: false })
    .limit(30);

  const data = (raw || []).filter(n => !SYSTEM_PROJECTS.includes(n.project)).slice(0, 10);
  if (data.length === 0) return '目前沒有筆記。';

  const lines = ['📝 最近筆記'];
  data.forEach((n, i) => {
    const date = new Date(n.created_at).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' });
    lines.push(`${i + 1}. [${date}] ${n.content}`);
  });
  lines.push('', '找以前的：「找 關鍵字」，也可以加時間，例如「找 音控 上個月」');
  return lines.join('\n');
}

async function handleClearMemory() {
  try {
    const n = await require('./memory').clearAll();
    return n ? `🧹 已清掉 ${n} 則對話記憶。` : '🧹 目前沒有記下任何對話。';
  } catch (err) {
    console.error('Clear memory error:', err);
    return '🧹 清除記憶沒成功（資料表可能還沒建，到設定精靈看一下）。';
  }
}

async function handleProjects() {
  const [{ data }, ghActivity] = await Promise.all([
    supabase
      .from('notes')
      .select('*')
      .eq('type', 'project_update')
      .not('project', 'is', null)
      .order('created_at', { ascending: false }),
    getWeeklyActivity(7),
  ]);

  const latestByProject = {};
  (data || []).forEach(item => {
    if (!latestByProject[item.project]) latestByProject[item.project] = item;
  });
  const projects = Object.entries(latestByProject).map(([project, item]) => ({
    project, content: item.content,
    date: new Date(item.created_at).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' }),
  }));
  const gh = (ghActivity || []).map(r => ({ name: r.name, count: r.count, latest: r.latest }));
  if (!projects.length && !gh.length) return '目前沒有專案更新。';
  return buildProjectCards(projects, gh);
}

// 專案回報卡：橘貓封面（幾個專案）→ 每頁 4 個專案最新進度 → GitHub 本週動態
function buildProjectCards(projects, gh) {
  const cover = cards.bubble({
    body: [
      cards.poster({
        kicker: '🗂 專案回報', big: projects.length || gh.length,
        bigSuffix: projects.length ? '個專案' : '個 repo',
        sub: projects.length + gh.length > 1 ? '往右滑看各專案進度' : '最新進度在這裡', scene: 'random',
      }),
      cards.brandLine('專案'),
    ],
    footer: [cards.shareButton(
      `🗂 專案回報\n${projects.map(p => `${p.project}：${p.content}`).join('\n') || gh.map(r => `${r.name}（${r.count} commits）`).join('\n')}`,
      '📤 分享專案回報', 'random')],
  });
  const pages = [];
  for (let i = 0; i < projects.length; i += 4) {
    const chunk = projects.slice(i, i + 4);
    pages.push(cards.bubble({
      body: [cards.tagChip(`🗂 專案進度 ${i + 1}–${i + chunk.length}`, 'brand'),
        ...chunk.flatMap(p => [
          { type: 'text', text: p.project, weight: 'bold', size: 'sm', color: '#1c1c1e', margin: 'md', wrap: true },
          { type: 'text', text: `${p.content}（${p.date}）`, size: 'sm', wrap: true, color: '#3a3a3c', ...linkAction(p.content) },
          ...linkButtons(p.content).slice(0, 2),
        ])],
    }));
  }
  if (gh.length) {
    pages.push(cards.bubble({
      body: [cards.tagChip('📦 GitHub 本週動態', 'task'),
        ...gh.slice(0, 8).flatMap(r => [
          { type: 'text', text: `${r.name}（${r.count} commits）`, weight: 'bold', size: 'sm', color: '#1c1c1e', margin: 'md', wrap: true },
          { type: 'text', text: `└ ${r.latest}`, size: 'xs', wrap: true, color: '#3a3a3c' },
        ])],
    }));
  }
  const alt = ['🗂 專案總覽', ...projects.map(p => `【${p.project}】${p.content}`)].join('\n');
  return cards.flex(alt, [cover, ...pages]);
}

// 關鍵字符合好幾筆時，不要自己挑一筆動手（以前會直接刪掉第一筆找到的），
// 改成列出按鈕讓使用者點要哪一筆。
const PICK_LIMIT = 6;

function noteLabel(note) {
  const when = note.due_date ? `${formatTaipeiDate(note.due_date).slice(0, 5)} ` : '';
  const text = `${when}${note.content}`.replace(/\s+/g, ' ');
  return text.length > 38 ? `${text.slice(0, 37)}…` : text;
}

// Flex 卡片裡的文字不會自動變連結、也不能選取複製（只有純文字訊息才可以），
// 所以內容裡有網址時，要自己補「開啟」和「複製」按鈕。
const URL_RE = /https?:\/\/[^\s<>"'「」『』（）()，。、]+/g;
const URI_MAX = 1000; // LINE uri 動作的長度上限

function extractUrls(text, limit = 2) {
  const found = String(text || '').match(URL_RE) || [];
  const urls = [];
  for (const raw of found) {
    const u = raw.replace(/[.,;:!?]+$/, '');
    if (u.length <= URI_MAX && !urls.includes(u)) urls.push(u);
    if (urls.length >= limit) break;
  }
  return urls;
}

// 每條網址的按鈕名稱：取網址前面那段文字（去掉開頭的日期時間，取最後一小段），
// 前面沒東西就取後面的；都沒有才用「開啟」。例如「地點：萬華車站 https://…」→「萬華車站」。
function linkLabel(before, after) {
  const parts = (t) => String(t).replace(/^[\s・•·\-*]*(\d{1,2}[/-]\d{1,2})?\s*(\d{1,2}:\d{2})?/, '')
    .split(/[：:，,、；;\n]/).map(p => p.replace(/[\s「」『』（）()[\]]+/g, ' ').trim()).filter(Boolean);
  const b = parts(before);
  if (b.length) return b[b.length - 1].slice(0, 14);
  const a = parts(after);
  return a.length ? a[0].slice(0, 14) : '';
}

// 抓出每條網址和它的名稱（最多 limit 條，重複的只算一次）
function extractLinks(text, limit = 6) {
  const str = String(text || '');
  const re = new RegExp(URL_RE.source, 'g');
  const found = [];
  let m;
  while ((m = re.exec(str))) found.push({ raw: m[0], index: m.index });
  const out = [];
  found.forEach((f, i) => {
    const url = f.raw.replace(/[.,;:!?]+$/, '');
    if (url.length > URI_MAX || out.some(x => x.url === url)) return;
    const before = str.slice(i ? found[i - 1].index + found[i - 1].raw.length : 0, f.index);
    const after = str.slice(f.index + f.raw.length, i + 1 < found.length ? found[i + 1].index : str.length);
    out.push({ url, label: linkLabel(before, after) });
  });
  return out.slice(0, limit);
}

// 內容有網址就回按鈕列：每條網址一列，「🔗 名稱」一顆大按鈕（點了就開）加一顆小的「📋」複製。
// 沒有網址回空陣列。
function linkButtons(text) {
  return extractLinks(text).map(({ url, label }) => ({
    type: 'box', layout: 'horizontal', spacing: 'sm', contents: [
      { type: 'button', style: 'primary', color: '#2e9d63', height: 'sm', flex: 4,
        action: { type: 'uri', label: `🔗 ${label || '開啟'}`.slice(0, 20), uri: url } },
      { type: 'button', style: 'secondary', height: 'sm', flex: 1,
        action: { type: 'clipboard', label: '📋', clipboardText: url } },
    ],
  }));
}

// 內容文字本身也能點：整段有網址時，點文字就開第一個網址
function linkAction(text) {
  const [u] = extractUrls(text, 1);
  return u ? { action: { type: 'uri', label: '開啟連結', uri: u } } : {};
}

function buildPickFlex(title, notes, act) {
  return {
    type: 'flex',
    altText: title,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px',
        contents: [
          { type: 'text', text: title, wrap: true, size: 'sm', weight: 'bold' },
          ...notes.map(n => ({
            type: 'button', style: 'secondary', height: 'sm', margin: 'sm',
            action: { type: 'postback', label: noteLabel(n).slice(0, 40), data: `act=${act}&id=${n.id}`, displayText: noteLabel(n) },
          })),
        ],
      },
    },
  };
}

// 做完一個動作後附「復原」按鈕
function buildRestoreReply(text, act, id) {
  return {
    type: 'flex',
    altText: text,
    contents: {
      type: 'bubble',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '16px', contents: replyBodyContents(text, true) },
      footer: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '10px',
        contents: [
          ...linkButtons(text),
          { type: 'button', style: 'secondary', height: 'sm', action: { type: 'postback', label: '↩️ 復原', data: `act=${act}&id=${id}`, displayText: '復原' } },
        ],
      },
    },
  };
}

// 刪除前先把整筆資料留在 bot_state 一天，按「復原」可以原封不動放回去
const TRASH_TTL_MIN = 24 * 60;

async function deleteNoteWithUndo(note) {
  await setState(`trash:${note.id}`, note, TRASH_TTL_MIN);
  await supabase.from('notes').delete().eq('id', note.id);
  return buildRestoreReply(`🗑 已刪除：${note.content}`, 'restore', note.id);
}

async function markDoneWithUndo(note) {
  if (note.recur) {
    // 重複提醒按「完成」只代表這一次做完，不能標成 is_done（提醒排程會永遠略過它）
    const due = nextOccurrenceAfter(note.recur, note.due_date);
    await supabase.from('notes').update({ due_date: due, is_reminded: false, updated_at: new Date().toISOString() }).eq('id', note.id);
    return `✅ 這次完成了：${note.content.split('\n')[0]}\n🔁 ${recurLabel(note.recur)}，下次：${formatTaipeiDate(due)}`;
  }
  await supabase.from('notes').update({ is_done: true, updated_at: new Date().toISOString() }).eq('id', note.id);
  return buildRestoreReply(`✅ 已標記完成：${note.content}`, 'undone', note.id);
}

async function handleDone(keyword) {
  if (!keyword) return '請輸入關鍵字，例如：完成 Cell Reporter bug';

  const { data } = await supabase
    .from('notes')
    .select('*')
    .ilike('content', `%${keyword}%`)
    .eq('is_done', false)
    .order('due_date', { ascending: true, nullsFirst: false })
    .limit(PICK_LIMIT);

  if (!data || data.length === 0) return `找不到包含「${keyword}」的未完成事項。`;
  if (data.length > 1) return buildPickFlex(`找到 ${data.length} 筆包含「${keyword}」的事項，要完成哪一筆？`, data, 'done');
  return markDoneWithUndo(data[0]);
}

async function handleDelete(keyword) {
  if (!keyword) return '請輸入關鍵字，例如：刪除 某事項';

  const { data } = await supabase
    .from('notes')
    .select('*')
    .ilike('content', `%${keyword}%`)
    .order('created_at', { ascending: false })
    .limit(PICK_LIMIT);

  if (!data || data.length === 0) return `找不到包含「${keyword}」的事項。`;
  if (data.length > 1) return buildPickFlex(`找到 ${data.length} 筆包含「${keyword}」的事項，要刪除哪一筆？`, data, 'delnote');
  return deleteNoteWithUndo(data[0]);
}

// 「改內容 關鍵字 改成 新內容」／「改時間 關鍵字 改成 新時間」共用：找出目標關鍵字跟新值
function splitEditCommand(rest) {
  const m = rest.match(/^([\s\S]+?)\s*改成\s*([\s\S]+)$/);
  return m ? { keyword: m[1].trim(), newValue: m[2].trim() } : null;
}

async function handleEditContent(rest) {
  const parts = splitEditCommand(rest);
  if (!parts) return '用法：改內容 關鍵字 改成 新內容';
  const { data } = await supabase.from('notes').select('*')
    .ilike('content', `%${parts.keyword}%`).eq('is_done', false).limit(1);
  if (!data || data.length === 0) return `找不到包含「${parts.keyword}」的事項。`;
  const item = data[0];
  const { error } = await supabase.from('notes')
    .update({ content: parts.newValue, raw_text: parts.newValue, updated_at: new Date().toISOString() })
    .eq('id', item.id);
  if (error) throw new Error(`Supabase update error: ${error.message}`);
  return `✏️ 已修改內容：${item.content}\n→ ${parts.newValue}`;
}

async function handleEditTime(rest) {
  const parts = splitEditCommand(rest);
  if (!parts) return '用法：改時間 關鍵字 改成 新時間（例如：明天下午3點）';
  const due = parseDueDate(parts.newValue);
  if (!due) return '看不懂新時間，請用「明天下午3點」這種格式。';
  const { data } = await supabase.from('notes').select('*')
    .ilike('content', `%${parts.keyword}%`).eq('is_done', false).limit(1);
  if (!data || data.length === 0) return `找不到包含「${parts.keyword}」的事項。`;
  const item = data[0];
  const { error } = await supabase.from('notes')
    .update({ due_date: due, is_reminded: false, updated_at: new Date().toISOString() })
    .eq('id', item.id);
  if (error) throw new Error(`Supabase update error: ${error.message}`);
  return `✏️ 已改時間：${item.content}\n⏰ ${formatTaipeiDate(due)}`;
}

const HELP_SECTIONS = {
  rec: [
    '💬 直接用說的就好（不用加任何指令）：',
    '・「明天下午三點看牙醫」→ 提醒',
    '・「買牛奶」→ 待辦　／　隨手想法 → 筆記',
    '・「每週三下午四點同工會」→ 每週重複提醒',
    '・「看牙醫 提前一小時」→ 提前通知',
    '・直接貼一整段會議記錄 → 自動拆出待辦、排進行事曆',
    '・「午餐 120」「加油 1500」→ 記一筆帳（拍收據也可以）',
    '',
    '📝 想指定類型時（不經過 AI，最穩）',
    '・筆記 內容',
    '・待辦 內容',
    '・提醒 內容＋時間（自動解析）',
    '　開頭也可以講口語一點：提醒我／幫我提醒／麻煩提醒／記得 xxx',
    '　時間：今天/明天/下週三/6/29/下午3點/晚上8點/3分鐘後/半小時後/2小時後/3天後',
    '・提前通知：內容後面加「提前N分鐘」／「提前N小時」／「提前N天」（不寫預設5分鐘）',
    '　例：提醒 明天下午3點看牙醫 提前1小時　／　提醒 7/20特會 提前1天',
    '',
    '🔁 重複提醒（響過自動排下次）',
    '・提醒 每天 早上8點 讀經',
    '・提醒 每週三 下午4點 全職同工會',
    '・提醒 每月 5號 繳房租',
    '・提醒 8/1開始 每半年 更換飲水機濾心',
    '・提醒 每年 8/1 繳房屋稅　／　提醒 每2年 8/1 健檢',
    '',
    '📋 主題式（如特會，一次整批）',
    '・主題 名稱（換行）每行「日期 時間 行程」',
    '　每行也可加「提前N分鐘/小時/天」單獨設定該行的提前通知',
    '・主題清單 → 附按鈕選單，點主題直接看內容',
    '・看主題 名稱 ／ 刪主題 名稱（會先問確定才整批刪除）',
  ].join('\n'),
  worship: [
    '⛪ 服事表',
    '・服事表 → 我的近期服事',
    '・服事表 7/6 → 當天整張班表',
    '・8月服事表 → 我 8 月的服事',
    '・傳服事表 PDF → 自動開好那一季並填入所有服事',
    '',
    '🎵 敬拜順序（某一次服事當天的完整流程）',
    '・寫順序 [日期] 內容（不填＝下個主日）→ 單純記錄＋簡短比對摘要',
    '・看順序 [日期]（不填＝最近那份）→ 回顧時額外附按鈕選單',
    '　（編號歌單「1.歌名」寫法）點按鈕看該首完整資料／版本紀錄，詩歌庫沒存過的會提醒你補',
    '',
    '🎼 詩歌庫（歌曲資料庫，跟日期無關，平常查資料用）',
    '・存歌 歌名 調性 BPM 連結（第一行）＋ 換行後貼歌詞／段落結構都可以',
    '　同名歌曲會覆蓋更新（後蓋前），調性/BPM/連結有變（例如換版本）會附上簡易版本紀錄',
    '・找歌 關鍵字 ／ 詩歌庫 → 附按鈕選單，點歌看完整資料',
    '',
    '📑 順序範本',
    '・存範本 名稱（換行）流程',
    '・範本 → 附按鈕選單，點一下直接套用到下個主日',
    '・套範本 名稱 [日期] → 指定日期套用',
  ].join('\n'),
  query: [
    '💬 直接問就好：「明天有什麼事」「這週要幹嘛」「還有哪些沒做完」「10/4 誰服事」「這個月花了多少」「上次開會決定什麼」',
    '',
    '📅 查詢',
    '・選單 → 查詢按鈕（點一下直接查）',
    '・行程／今日行程／簡報 → 隨時叫出今日提醒/待辦/逾期摘要（不限早上，晚上也能打）',
    '・早安／早安簡報 → 同一份摘要，但標題是早安問候語（跟每天自動推播的版本一樣）',
    '・今天 ／ 本週',
    '・待辦／看待辦 → 先選日期，再看該天清單（每項可點✅完成／🗑刪除）',
    '・日曆 → 萬年曆（本月＋下月，含主日服事）',
    '・筆記 → 最近筆記 ／ 專案 → 各專案進度',
    '・記帳 → 這個月花費統計 ／ 上個月記帳',
    '',
    '✅ 管理（直接說也可以：「看牙醫改到後天下午三點」「讀書會取消了」「報告做完了」，會先給你確認卡片）',
    '・完成 關鍵字 ／ 刪除 關鍵字（符合好幾筆會讓你選，做完可以復原）',
    '・改內容 關鍵字 改成 新內容',
    '・改時間 關鍵字 改成 新時間（例如：明天下午3點）',
    '・提醒到點會跳卡片：完成／延後1hr／改明天',
  ].join('\n'),
  tools: [
    '🔗 收藏 / 稍後讀',
    '・收藏 網址（或直接貼網址）',
    '・收藏清單 → 查看',
    '',
    '🔍 搜尋',
    '・找 關鍵字 → 翻出所有相關記錄（幾個字都要有；點一筆看全文）',
    '・找 音控 上個月 / 找 10月 / 找 最近7天 → 加時間縮小範圍',
    '・問 你的問題 → 讓 AI 讀過你的記錄再回答',
    '　 例："問 上個月我跟誰開過會"',
    '・AI額度 → 看今天用了幾次 Gemini（各功能分開算，估計值）',
    '・明天天氣／高雄後天會下雨嗎 → 查未來 7 天預報（預設台南，講別的縣市就換）',
    '',
    '📝 會議記錄',
    '・會議 [日期] 內容（不填日期＝今天，可換行貼完整記錄）',
    '・行內用「待辦: xxx」會自動拆成獨立待辦，不用再抄一次',
    '・會議開始 → 之後傳的每一則先收著，會議結束 → 合成一份記錄（Enter 按太快也不怕，忘了結束 1 小時後自動存）',
    '・補充 內容 → 接到剛剛那一筆後面（也可長按那張卡按「回覆」再打補充）',
    '・會議列表／看會議 [日期] → 附按鈕選單，點一下看完整記錄',
    '・第一行會當成會議標題，清單上就看得出是哪場會議',
    '・內容裡有日期的議程會自動排進行事曆（可一鍵取消）',
    '',
    '📷 相簿',
    '・傳過的圖都會自動留檔，到後台「相簿」看',
    '・存圖 → 接下來 5 分鐘只存檔不辨識（可連續傳）',
    '・存圖結束 → 提前關掉',
    '',
    '🤖 交給 Claude（要動手改程式、網頁、文件的事）',
    '・照平常說就好：「幫我把週報那頁改一下」→ 自動放進佇列，分錯回「不是」',
    '・交給 Claude 內容 → 直接放進佇列 ／ 佇列 → 看還有哪些沒做',
    '・提醒到點的卡片上也可以按「交給 Claude」；做完會回 LINE 通知你',
    '',
    '📊 週報存檔',
    '・週報 → 翻最近 5 份週回顧',
    '・每週五早上自動產生並存檔',
  ].join('\n'),
  ai: [
    '🤖 需要 AI（Gemini 免費額度）',
    '・直接打一句話 → 自動分類記錄',
    '・傳圖片 → 自動判斷是哪一種再處理：',
    '　 海報/通知 → 建立提醒',
    '　 收據/發票 → 記一筆帳',
    '　 白板/會議記錄 → 存記錄並拆出待辦',
    '　 名片 → 存成聯絡人',
    '・問 你的問題 → 讀過你的記錄再回答',
    '',
    '📷 純存圖（不跑 AI）',
    '・存圖 → 之後 5 分鐘傳的圖只存檔，可連續傳',
    '・存圖結束 → 提前關掉',
    '・所有傳過的圖都會留在後台「相簿」',
  ].join('\n'),
};

function helpSection(key) {
  return HELP_SECTIONS[key] ? filterHelpText(HELP_SECTIONS[key]) : handleHelp();
}

function handleChangelog() {
  return [
    '📋 最近更新（2026-08-26）',
    '',
    '🎉 新功能',
    '・指令開頭更口語：「提醒我」「幫我提醒」「麻煩提醒」「記得 xxx」都認得，不用死板照打「提醒 xxx」',
    '・存檔的確認訊息加了「🗑 撤銷」按鈕，打字打到一半不小心送出、存錯東西都能馬上點掉',
    '・沒抓到時間時（例如打「提醒 xxx」沒講時間），改成按鈕選單直接選重複頻率（每天/每週/每月/每半年/每年），不用打對特定格式',
    '・提前通知可各自調整（提前N分鐘/N小時/N天），單筆或主題式批次都適用',
    '・建立提醒時自動偵測：時段附近有其他提醒、當天你有服事，會主動提醒你注意衝突',
    '・主題式略過的行會附上具體原因（沒抓到日期／沒抓到時間）方便修正',
    '・早安簡報加入「逾期未完成」提醒，不會再石沉大海',
    '・刪主題會先跳出確認卡片，避免打錯名字整批刪錯',
    '・敬拜順序會自動比對詩歌庫，出現的歌名帶出調性/BPM/連結',
    '・看順序時若是編號歌單（1.歌名）會附按鈕選單：點歌看完整資料/版本紀錄，沒存過的歌會提醒補上',
    '・存歌同名會覆蓋更新，不再重複累積；調性/BPM/連結變動（換版本）會附簡易版本紀錄',
    '・存歌換行後的段落／歌詞不會再被壓成一行',
    '・待辦清單改成兩層選單：先選日期再看清單，每項可點✅完成／🗑刪除',
    '・早安簡報改成可點✅完成的清單卡片，不再是一大串純文字',
    '・主題清單、詩歌庫、範本清單都改成按鈕選單，點一下直接看內容/套用，不用再打字',
    '・新增會議記錄功能：會議 [日期] 內容，可換行貼完整記錄，用「待辦:」標記的行會自動變成獨立待辦',
    '・新增「改內容 關鍵字 改成 新內容」「改時間 關鍵字 改成 新時間」，不用刪掉重打',
    '・敬拜順序比對詩歌庫改成精準比對，短歌名不會再誤判成別首歌的一部分',
    '・修正存歌欄位解析的邊界情況（連結後面直接換行貼歌詞時，連結會漏抓）',
    '・加入基本測試（node --test）＋ GitHub Actions，PR 都會自動跑測試',
    '・新增「早安」指令，隨時能手動叫出早安簡報，不用只等每天自動推播',
    '・新增「行程／今日行程／簡報」，內容跟早安簡報一樣，但標題不寫「早安」，晚上打也不會怪',
    '・指令打錯字（例如「提醐」）現在會先跟你確認，不會默默存成一則莫名筆記',
    '・重複提醒新增「每半年」「每年」「每N年」，會依你指定的起始日期每次往後推對應月數',
    '・主題式批次支援完整日期格式（2026-08-09），不會再誤判成今天',
    '・準時提醒（提前幾分鐘）＋ 卡片按鈕（完成/延後/改明天）',
    '・重複提醒（每天/每週X/每月N號）',
    '・相對時間（X分鐘後/半小時後/X小時後）',
    '・拍照建提醒、每日早安簡報',
    '・萬年曆（LINE＋後台，含主日服事）',
    '・服事表：我的／指定日／整月',
    '・敬拜順序＋範本、詩歌庫',
    '・主題式提醒（特會批次）＋主題清單',
    '・收藏箱、全文搜尋、兩層指令選單',
    '',
    '🎨 後台深綠改版、手機卡片式、設計版選單',
    '🐛 修復：提醒不觸發、編輯鈕、圖片辨識',
    '⚙️ 專案更新只記錄不提醒；主題＝後台專案',
    '',
    '（完整紀錄見 repo 的 CHANGELOG.md）',
  ].join('\n');
}

// 未完成待辦/提醒：共用資料取得＋分組工具
async function fetchOpenTodoItems() {
  const { data } = await supabase.from('notes').select('*')
    .in('type', ['task', 'reminder']).eq('is_done', false);
  return (data || []).filter(n => !n.recur);
}

function todoDateKey(n) {
  return n.due_date ? taipeiKey(n.due_date) : 'none';
}

function todoDateLabel(key) {
  if (key === 'none') return '沒有日期';
  const dt = new Date(`${key}T00:00:00+08:00`);
  const md = dt.toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit' });
  const wd = dt.toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', weekday: 'short' });
  return `${md}（${wd}）`;
}

// 共用：把一批項目畫成「內容＋✅完成鈕」的 row 陣列（不含外層 bubble）
function todoActionRows(items, limit = 12) {
  const now = Date.now();
  const shown = items.slice(0, limit);
  const rows = [];
  shown.forEach((n, i) => {
    if (i > 0) rows.push({ type: 'separator' });
    const overdue = n.due_date && new Date(n.due_date).getTime() < now;
    const when = n.due_date ? `${overdue ? '⚠️ ' : ''}${formatTaipeiDate(n.due_date)}　` : '';
    rows.push({
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '6px',
      contents: [
        { type: 'box', layout: 'vertical', flex: 1, contents: [
          { type: 'text', text: `${when}${n.content}`, size: 'sm', wrap: true,
            color: overdue ? '#b3322a' : '#1b2420', ...linkAction(n.content) },
          ...(n.project ? [{ type: 'text', text: `🗂 ${n.project}`, size: 'xs', color: '#8e8e93' }] : []),
        ] },
        { type: 'button', style: 'primary', color: '#2e9d63', height: 'sm', flex: 0,
          action: { type: 'postback', label: '✅', data: `act=done&id=${n.id}`, displayText: `完成：${n.content}` } },
        { type: 'button', style: 'secondary', height: 'sm', flex: 0,
          action: { type: 'postback', label: '🗑', data: `act=delnote&id=${n.id}`, displayText: `刪除：${n.content}` } },
      ],
    });
  });
  return rows;
}

// 共用：把一批項目畫成「內容＋✅完成鈕」清單 bubble
function buildTodoListFlex(items, header) {
  const rows = todoActionRows(items);
  return {
    type: 'flex',
    altText: header,
    contents: {
      type: 'bubble', size: 'mega',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px',
        contents: [
          { type: 'text', text: header, weight: 'bold', size: 'lg' },
          { type: 'separator', margin: 'sm' },
          ...rows,
        ],
      },
    },
  };
}

// 待辦清單第一層：按日期分組的選單（點日期才展開該天的清單）
async function handleTodos() {
  const items = await fetchOpenTodoItems();
  if (items.length === 0) return '🎉 沒有未完成的待辦／提醒！';

  const groups = {};
  items.forEach((n) => { const k = todoDateKey(n); (groups[k] = groups[k] || []).push(n); });
  const dateKeys = Object.keys(groups).filter(k => k !== 'none').sort();
  if (groups.none) dateKeys.push('none'); // 沒日期的排最後

  // 每個日期一張，左右滑動；過期的日期標紅色。最多 12 張（LINE 輪播上限），
  // 超過的天數在最後一張告知，不默默吃掉。
  const todayKey = taipeiKey(new Date().toISOString());
  const dated = dateKeys.length > 12 ? dateKeys.slice(0, 11) : dateKeys;
  const pages = dated.map((k) => {
    const rows = groups[k].slice().sort((a, b) => (a.due_date && b.due_date ? (a.due_date < b.due_date ? -1 : 1) : 0));
    const late = k !== 'none' && k < todayKey;
    const shareText = k === 'none' ? null : `📅 ${todoDateLabel(k)}\n${rows.slice(0, 10).map(n => `・${n.content}`).join('\n')}`;
    return cards.bubble({
      body: [
        cards.tagChip(`${late ? '⚠️ ' : ''}${todoDateLabel(k)}（${rows.length}）`, late ? 'alert' : 'task'),
        ...todoActionRows(rows, 6),
        ...(rows.length > 6 ? [{ type: 'text', text: `…還有 ${rows.length - 6} 筆，到後台看全部`, size: 'xs', color: '#8e8e93' }] : []),
      ],
      footer: [shareText ? cards.shareButton(shareText, '📤 分享這天的行程', 'random') : null],
    });
  });
  if (dateKeys.length > 12) {
    pages.push(cards.bubble({ body: [cards.tagChip('還有更多', 'note'), { type: 'text', text: `另外還有 ${dateKeys.length - 11} 個日期的事項，請到後台看全部。`, size: 'sm', wrap: true }] }));
  }
  return cards.flex(`📋 未完成待辦／提醒（共 ${items.length} 筆）`, pages);
}

// 待辦清單第二層：某個日期的清單
async function handleTodosByDate(dateKey) {
  const items = await fetchOpenTodoItems();
  const filtered = items.filter(n => todoDateKey(n) === dateKey);
  if (filtered.length === 0) return '這個日期已經沒有未完成的待辦了 🎉';
  filtered.sort((a, b) => (a.due_date && b.due_date ? (a.due_date < b.due_date ? -1 : 1) : 0));
  return buildTodoListFlex(filtered, `📋 ${todoDateLabel(dateKey)}（${filtered.length}）`);
}

// 查閱選單：左右滑動換分頁（查看／記錄與工具／教會／說明），按鈕點了直接執行。
// LINE 的圖文選單本身不能滑動換分頁，所以想用滑的就用這個（輸入「選單」或點快捷鈕）。
function handleMenu() {
  // mod：這顆按鈕屬於哪個功能模組；那個模組關著就不顯示
  const run = (label, cmd, mod) => (mod && !isOn(mod) ? null : {
    type: 'button', style: 'secondary', height: 'md', flex: 1,
    action: { type: 'postback', label, data: `run=${cmd}`, displayText: label },
  });
  // 兩顆一排；單數時補一個空位，按鈕才不會被拉成整排寬
  const grid = (btns) => {
    const list = btns.filter(Boolean);
    const rows = [];
    for (let i = 0; i < list.length; i += 2) {
      const pair = list.slice(i, i + 2);
      if (pair.length === 1) pair.push({ type: 'filler', flex: 1 });
      rows.push({ type: 'box', layout: 'horizontal', spacing: 'sm', contents: pair });
    }
    return rows;
  };
  const page = (title, kind, hint, btns) => {
    const rows = grid(btns);
    return rows.length ? cards.bubble({
      body: [cards.tagChip(title, kind), { type: 'text', text: hint, size: 'sm', color: cards.C.muted, wrap: true, margin: 'sm' }, ...rows],
      footer: [{ type: 'text', text: '👉 往右滑看更多分頁', size: 'xs', color: cards.C.muted, align: 'center' }],
    }) : null;
  };
  return cards.flex('📂 功能選單（左右滑動）', [
    page('⭐ 最常用', 'brand', '平常用這幾個就夠了；記事直接用說的，不用按。其他功能往右滑', [
      run('☀️ 今天', '今天'), run('✅ 待辦清單', '待辦'),
      run('📝 最近筆記', '筆記'), run('🔍 找筆記', '找'),
      run('💡 你可以這樣說', '你可以這樣說'),
    ]),
    page('📅 查看', 'task', '想知道今天、這週、還有什麼沒做', [
      run('☀️ 今天', '今天'), run('🗓 本週', '本週'),
      run('✅ 待辦清單', '待辦'), run('📋 今日行程', '行程'),
      run('📆 日曆', '日曆', 'calendar'),
    ]),
    page('🧰 記錄與工具', 'note', '你有開啟的記錄與整理工具', [
      run('📝 會議記錄', '會議列表', 'meetings'), run('🔗 收藏清單', '收藏清單', 'links'),
      run('🧾 本月花費', '本月花費', 'expenses'), run('🗂 專案', '專案', 'projects'),
      run('📋 主題清單', '主題清單', 'themes'), run('🤖 Claude 佇列', '佇列', 'claude'),
    ]),
    page('⛪ 教會', 'brand', '教會專用的功能', [
      run('⛪ 我的服事', '服事表', 'worship'), run('🎼 詩歌庫', '詩歌庫', 'songs'),
      run('🎵 看順序', '看順序', 'songs'), run('📑 範本', '範本', 'songs'),
    ]),
    page('❓ 說明', 'reminder', '不知道怎麼說，點這裡', [run('💡 你可以這樣說', '你可以這樣說'), run('📖 指令說明', '指令')]),
  ]);
}

// 「你可以這樣說」：把功能換成實際會說的句子，按情境分頁。沒開的功能不列。
function handleExamples() {
  const lines = (arr) => arr.map(t => ({ type: 'text', text: t, size: 'sm', wrap: true, margin: 'sm', color: t.startsWith('　') ? cards.C.muted : undefined }));
  const page = (title, kind, hint, arr) => cards.bubble({
    body: [cards.tagChip(title, kind), { type: 'text', text: hint, size: 'xs', color: cards.C.muted, wrap: true, margin: 'sm' }, ...lines(arr)],
    footer: [{ type: 'text', text: '👉 往右滑看更多', size: 'xs', color: cards.C.muted, align: 'center' }],
  });
  const pages = [
    page('📝 記一件事', 'note', '直接用說的，不用背指令', [
      '「明天下午三點看牙醫」', '「提醒我 週五交報告 提前1小時」', '「每週三 下午4點 全職同工會」',
      '「筆記 想到一個點子…」', '🎤 懶得打字就按住麥克風用講的',
      '送出才想到還有？', '「補充 還有一件事」', '　會接到剛剛那一筆後面',
    ]),
    page('✏️ 改、完成、撤銷', 'task', '都會先給你確認卡，按「確定」才會改', [
      '「看牙醫改到後天」', '「報告做完了」', '「讀書會取消」',
      '也可以長按小秘書的卡片 → 按「回覆」', '　再打「改成下午三點」（需開啟對話記憶）',
      '打錯了？存好的卡片上有「🗑 撤銷」，一天內還能復原',
    ]),
    page('🔍 查詢', 'brand', '想知道什麼，直接問', [
      '「明天有什麼事」', '「這週要幹嘛」', '「還有哪些沒做完」',
      '「找 音控 報價」　找以前的筆記（點一筆看全文）', '「找 上個月」「找 音控 10月」　加時間縮小',
      '「明天天氣如何」', '「高雄後天會下雨嗎」　（預設台南）',
    ]),
    page('🤖 AI 幫手', 'brand', '用到 AI 的功能，都標明「僅供參考」', [
      '「整理這週的筆記」　彙整成幾個主題', '「整理筆記 專案名稱」　只整理那個專案',
      '「歸類筆記」　建議沒專案的筆記放哪', '　按「照建議歸類」才會真的歸類，可復原',
      '會議記錄存好後，會自動多一段重點和決議', '每晚收工回顧，第一張卡有一句小結',
      '「AI額度」　看今天用了幾次 AI',
    ]),
    page('🎈 好玩的', 'reminder', '放鬆一下，都不花 AI', [
      '「倒數 12/25 聖誕節」　早安簡報會幫你數', '「倒數」看全部　「刪倒數 聖誕節」刪掉',
      '「每日一句」　今天的一節經文', '「橘貓」　完成越多，橘貓越大隻', '「抽籤 拉麵 便當 水餃」', '「骰子」「骰子 3」', '「擲硬幣」', '「吃什麼」　幫你決定今天吃什麼',
    ]),
    ...(isOn('meetings') ? [page('📋 會議記錄', 'reminder', '一場會議分好幾則送，也不會斷掉', [
      '「會議開始」', '　之後你傳的每一則我都先收著', '「待辦: 訂場地」　會自動變成待辦', '「會議結束」　合成一份會議記錄',
      '要放棄就傳「會議取消」', '存好的記錄可以整份撤銷',
    ])] : []),
  ];
  return cards.flex('💡 你可以這樣說（左右滑動）', pages);
}

function handleHelp() {
  const btn = (label, key) => ({
    type: 'button', style: 'secondary', height: 'sm', margin: 'sm',
    action: { type: 'postback', label, data: `help=${key}`, displayText: label },
  });
  return {
    type: 'flex',
    altText: '📖 指令選單（點分類查看）',
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '16px',
        contents: [
          { type: 'text', text: '📖 EmmArk 小秘書', weight: 'bold', size: 'lg' },
          { type: 'text', text: '💬 其實大部分不用背指令，直接用說的就好：\n（輸入框上方的「⏰ 提醒／✅ 待辦／🎤 語音」按鈕會幫你打開鍵盤）\n「明天下午三點看牙醫」\n「看牙醫改到後天」「報告做完了」\n「明天有什麼事」「10/4 誰服事」\n🎤 懶得打字就按住麥克風用講的', size: 'sm', wrap: true, margin: 'md' },
          { type: 'text', text: '不知道怎麼說？傳「你可以這樣說」看範例', size: 'sm', color: '#8e8e93', margin: 'md' },
          { type: 'text', text: '想看完整指令，點分類 👇', size: 'sm', color: '#8e8e93', margin: 'md' },
          btn('📝 記錄／提醒', 'rec'),
          ...(isOn('worship') || isOn('songs') ? [btn('🎵 敬拜團', 'worship')] : []),
          btn('📅 查詢／管理', 'query'),
          btn('🔗 收藏／搜尋', 'tools'),
          btn('🤖 AI 功能', 'ai'),
        ],
      },
    },
  };
}

const HELP_TRIGGERS = ['幫助', '幫助我', '指令', '給我指令', '怎麼用', '說明', 'help', '?', '？'];

// Detect bulk schedule: 3+ occurrences of M/D pattern
function isBulkSchedule(text) {
  const matches = text.match(/\d{1,2}\/\d{1,2}/g);
  return matches && matches.length >= 3;
}

function parseBulkSchedule(text) {
  // Split by 、，, or newline
  const items = text.split(/[、，,\n]+/).map(s => s.trim()).filter(Boolean);
  const now = new Date();
  const year = now.getFullYear();

  return items.map(item => {
    const m = item.match(/^(\d{1,2})\/(\d{1,2})[：:]?\s*(.+)/);
    if (!m) return null;
    const month = parseInt(m[1], 10);
    const day = parseInt(m[2], 10);
    const content = m[3].trim();

    // Use next year if date already passed
    let dueYear = year;
    const due = new Date(year, month - 1, day, 8, 0, 0);
    if (due < now) dueYear = year + 1;
    const dueDate = new Date(dueYear, month - 1, day, 8, 0, 0).toISOString();

    return { content, due_date: dueDate, month, day };
  }).filter(Boolean);
}

async function handleBulkSchedule(text) {
  const items = parseBulkSchedule(text);
  if (items.length === 0) return '❌ 解析失敗，請確認格式如：6/16婦女、6/17弟兄';

  const rows = items.map(item => ({
    raw_text: text,
    type: 'reminder',
    project: null,
    content: item.content,
    due_date: item.due_date,
  }));

  const { error } = await supabase.from('notes').insert(rows);
  if (error) throw new Error(`Supabase insert error: ${error.message}`);

  const preview = items.slice(0, 3).map(i => `• ${i.month}/${i.day} ${i.content}`).join('\n');
  const more = items.length > 3 ? `\n...共 ${items.length} 筆` : `\n共 ${items.length} 筆`;
  return `✅ 批次匯入完成\n${preview}${more}`;
}

// ---- 時間解析 & 前綴指令 ----


async function handleRecurSave(text, rec) {
  const { data, error } = await supabase.from('notes').insert({
    raw_text: text, type: 'reminder', project: null, content: text,
    due_date: rec.due, recur: rec.recur, is_reminded: false, is_done: false,
  }).select().single();
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  const saved = data || { content: text, recur: rec.recur, due_date: rec.due };
  return buildUndoableReply(buildRecurReply(saved), saved.id);
}

// 判斷整句是否「幾乎只是一個時間/日期」（用來判定是不是在回答「什麼時候？」）
function isPureTimeAnswer(text) {
  const s = text
    .replace(/半\s*(?:個)?\s*(?:小時|鐘頭)後/g, '')
    .replace(/(\d+)\s*分鐘?後/g, '')
    .replace(/(\d+)\s*(?:個)?\s*(?:小時|鐘頭)半?後/g, '')
    .replace(/(\d+)\s*天後/g, '')
    .replace(/(\d{1,2})\s*[\/月]\s*(\d{1,2})\s*日?/g, '')
    .replace(/今天|今日|今晚|明天|明日|明晚|大後天|後天/g, '')
    .replace(/(下)?\s*(?:週|周|星期|禮拜)\s*[日天一二三四五六]/g, '')
    .replace(/凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|晚間/g, '')
    .replace(/(\d{1,2})\s*[:：]\s*(\d{2})/g, '')
    .replace(/(\d{1,2})\s*點\s*(半|\d{1,2}\s*分?)?/g, '')
    .replace(/[\s,，、。的吧喔啦好]/g, '');
  return s.length === 0;
}

// 把純時間回覆補到最近一筆未設時間的提醒上（30 分鐘內）
async function tryAttachPendingTime(text) {
  const due = parseDueDate(text);
  if (!due) return null;

  const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { data } = await supabase
    .from('notes')
    .select('*')
    .eq('type', 'reminder')
    .is('due_date', null)
    .eq('is_done', false)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(1);

  if (!data || data.length === 0) return null;

  const pending = data[0];
  const { error } = await supabase
    .from('notes')
    .update({ due_date: due, updated_at: new Date().toISOString() })
    .eq('id', pending.id);
  if (error) throw new Error(`Supabase update error: ${error.message}`);

  return `✅ 提醒時間設定好了\n📝 ${pending.content}\n⏰ ${formatTaipeiDate(due)}`;
}

// 沒抓到時間時的按鈕選單：可以直接點頻率設定重複提醒，不用打對 regex 認得的重複語法
function buildAskTimeFlex(note) {
  const btn = (label, freq, extra = '') => ({
    type: 'button', style: 'secondary', height: 'sm', flex: 1,
    action: { type: 'postback', label, data: `act=recurset&freq=${freq}${extra}&id=${note.id}`, displayText: label },
  });
  return {
    type: 'flex',
    altText: `📝 提醒已記錄：${note.content}　要什麼時候提醒你？`,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '16px',
        contents: [
          { type: 'text', text: '📝 提醒已記錄', weight: 'bold', size: 'md' },
          { type: 'text', text: note.content, size: 'sm', wrap: true, color: '#6b7670', ...linkAction(note.content) },
          { type: 'separator', margin: 'md' },
          { type: 'text', text: '⏰ 要什麼時候提醒？可以直接打字回我時間（例如：明天下午3點），或點下面選重複頻率：', size: 'xs', color: '#8e8e93', wrap: true, margin: 'md' },
          { type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'md', contents: [btn('☀️ 每天', 'daily'), btn('📅 每週', 'weekly')] },
          { type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'sm', contents: [btn('🗓 每月', 'monthly', '&interval=1'), btn('📆 每半年', 'monthly', '&interval=6')] },
          { type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'sm', contents: [btn('🎂 每年', 'monthly', '&interval=12')] },
        ],
      },
    },
  };
}

// 選「每週」頻率後的第二層：選星期幾
function buildWeekdayPickerFlex(note) {
  const labels = ['日', '一', '二', '三', '四', '五', '六'];
  const btn = (i) => ({
    type: 'button', style: 'secondary', height: 'sm', flex: 1,
    action: { type: 'postback', label: `週${labels[i]}`, data: `act=recurset&freq=weekly&wd=${i}&id=${note.id}`, displayText: `每週${labels[i]}` },
  });
  return {
    type: 'flex',
    altText: '📅 選星期幾',
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '16px',
        contents: [
          { type: 'text', text: '📅 每週幾提醒？', weight: 'bold', size: 'md' },
          { type: 'text', text: note.content, size: 'sm', wrap: true, color: '#6b7670', ...linkAction(note.content) },
          { type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'md', contents: [0, 1, 2, 3].map(btn) },
          { type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'sm', contents: [4, 5, 6].map(btn) },
        ],
      },
    },
  };
}

// 解析「筆記/待辦/提醒」前綴指令：口語化開頭（幫我/麻煩/請/順便/記得）跟
// 「提醒我」都認得，另外「記得 xxx」沒明講「提醒」兩個字也當作提醒處理。
// 純函式（不碰資料庫），方便測試；比對不到回傳 null。
function matchPrefixCommand(text) {
  const LEAD_IN = '(?:幫我|麻煩|請|順便|記得)?\\s*';
  const m =
    text.match(new RegExp(`^${LEAD_IN}(筆記|待辦)[\\s:：、]+([\\s\\S]+)`)) ||
    text.match(new RegExp(`^${LEAD_IN}(提醒)(?:[\\s:：、]+|我)([\\s\\S]+)`));
  if (m) {
    const type = { 筆記: 'note', 待辦: 'task', 提醒: 'reminder' }[m[1]];
    return { type, content: m[2].trim() };
  }
  const remember = text.match(/^記得[\s:：]*([\s\S]+)/);
  if (remember) return { type: 'reminder', content: remember[1].trim() };
  return null;
}

// 前綴指令：筆記 / 待辦 / 提醒 直接存，不繞 AI
async function handlePrefixSave(type, content) {
  const row = { raw_text: content, type, project: null, content, due_date: null, is_reminded: false };
  let askTime = false;
  if (type === 'reminder') {
    const rec = parseRecur(content);
    if (rec) {
      row.due_date = rec.due;
      row.recur = rec.recur;
    } else {
      const due = parseDueDate(content);
      if (due) row.due_date = due;
      else askTime = true;
    }
  }

  const { data, error } = await supabase.from('notes').insert(row).select().single();
  if (error) throw new Error(`Supabase insert error: ${error.message}`);

  if (data && data.recur) return buildUndoableReply(buildRecurReply(data), data.id);
  if (askTime) return buildAskTimeFlex(data);
  return buildSaveReply(data);
}

// 「交給 Claude 改週報那頁」：直接進佇列，不用等 AI 判斷
async function handleGiveClaude(content) {
  const { data, error } = await supabase.from('notes').insert({
    raw_text: content, type: 'task', project: extractTag(content) || null, content,
    due_date: parseDueDate(content) || null, is_reminded: false, meta: claudeQueue.queuedMeta(),
  }).select().single();
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  memory.setRef(data.id);
  await claudeQueue.rememberLast(data.id);
  return buildUndoableReply(`🤖 丟給 Claude 了：${content}`, data.id, claudeQueue.claudeRows(data));
}

// 建立單一月份的 Flex 月曆 bubble
function buildMonthBubble(year, moZeroBased, byDay, todayKey, worshipByDate = {}) {
  const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
  const wdRow = {
    type: 'box', layout: 'horizontal',
    contents: weekdays.map((w, i) => ({
      type: 'text', text: w, size: 'xs', align: 'center', flex: 1,
      color: i === 0 ? '#ff3b30' : i === 6 ? '#007aff' : '#8e8e93',
    })),
  };

  const firstWd = new Date(Date.UTC(year, moZeroBased, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, moZeroBased + 1, 0)).getUTCDate();
  const pad = n => String(n).padStart(2, '0');

  const blankCell = () => ({ type: 'box', layout: 'vertical', flex: 1, contents: [{ type: 'text', text: ' ', size: 'sm' }] });
  const dayCell = (d) => {
    const key = `${year}-${pad(moZeroBased + 1)}-${pad(d)}`;
    const items = byDay[key] || [];
    const reminders = items.filter(n => n.type === 'reminder').length;
    const tasks = items.filter(n => n.type === 'task').length;
    const isToday = key === todayKey;
    const hasWorship = !!(worshipByDate[key] && worshipByDate[key].length);
    let numColor = '#1d1d1f';
    if (reminders && tasks) numColor = '#5856d6';
    else if (reminders) numColor = '#ff3b30';
    else if (tasks) numColor = '#ff9500';
    else if (hasWorship) numColor = '#1f6f54';
    const hasEvent = items.length > 0;
    let dot = '';
    if (hasWorship) dot += '⛪';
    if (hasEvent) dot += '•';
    if (!dot) dot = ' ';
    return {
      type: 'box', layout: 'vertical', flex: 1, height: '44px',
      justifyContent: 'center', alignItems: 'center',
      cornerRadius: isToday ? '6px' : undefined,
      backgroundColor: isToday ? '#007aff' : undefined,
      contents: [
        { type: 'text', text: String(d), size: 'sm', align: 'center', gravity: 'center',
          weight: (hasEvent || hasWorship) ? 'bold' : 'regular', color: isToday ? '#ffffff' : numColor },
        { type: 'text', text: dot, size: 'xxs', align: 'center',
          color: isToday ? '#ffffff' : numColor },
      ],
    };
  };

  const cells = [];
  for (let i = 0; i < firstWd; i++) cells.push(blankCell());
  for (let d = 1; d <= daysInMonth; d++) cells.push(dayCell(d));
  while (cells.length % 7 !== 0) cells.push(blankCell());

  const weekRows = [];
  for (let i = 0; i < cells.length; i += 7) {
    weekRows.push({ type: 'box', layout: 'horizontal', contents: cells.slice(i, i + 7) });
  }

  // 當月事項列表
  const monthEvents = [];
  Object.keys(byDay).filter(k => k.startsWith(`${year}-${pad(moZeroBased + 1)}-`)).sort().forEach(k => {
    byDay[k].slice().sort((a, b) => new Date(a.due_date) - new Date(b.due_date)).forEach(it => monthEvents.push(it));
  });
  const eventLines = monthEvents.slice(0, 12).map(it => {
    const icon = it.type === 'reminder' ? '🔴' : '🟡';
    const dt = new Date(it.due_date);
    const md = dt.toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit' });
    const time = dt.toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false });
    return { type: 'text', text: `${md} ${icon} ${time} ${it.content}`, size: 'xs', color: '#444444', wrap: true, ...linkAction(it.content) };
  });
  if (monthEvents.length > 12) eventLines.push({ type: 'text', text: `…還有 ${monthEvents.length - 12} 項`, size: 'xs', color: '#8e8e93' });

  // 主日服事（敬拜班表）
  const worshipLines = Object.keys(worshipByDate || {})
    .filter(k => k.startsWith(`${year}-${pad(moZeroBased + 1)}-`)).sort()
    .map(k => {
      const day = +k.split('-')[2];
      const wd = ['日', '一', '二', '三', '四', '五', '六'][new Date(`${k}T12:00:00+08:00`).getUTCDay()];
      return { type: 'text', text: `${moZeroBased + 1}/${day}（${wd}）⛪ 主日服事`, size: 'xs', color: '#1f6f54', weight: 'bold', wrap: true };
    });

  const listLines = [...worshipLines, ...eventLines];
  if (listLines.length === 0) listLines.push({ type: 'text', text: '本月沒有排程 🎉', size: 'xs', color: '#8e8e93' });

  return {
    type: 'bubble', size: 'mega',
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px',
      contents: [
        { type: 'text', text: `📅 ${year} 年 ${moZeroBased + 1} 月`, weight: 'bold', size: 'lg' },
        wdRow,
        ...weekRows,
        { type: 'separator', margin: 'md' },
        ...listLines,
      ],
    },
  };
}

// 日曆：本月 + 下月 Flex 月曆（萬年曆格式）
async function handleCalendar() {
  const { y, mo } = nowTaipeiParts();
  const startISO = taipeiToISO(y, mo, 1, 0, 0);
  const endExclusiveISO = taipeiToISO(y, mo + 2, 1, 0, 0); // 下下個月 1 號

  const { data } = await supabase
    .from('notes')
    .select('*')
    .in('type', ['reminder', 'task'])
    .eq('is_done', false)
    .gte('due_date', startISO)
    .lt('due_date', endExclusiveISO)
    .order('due_date');

  const byDay = {};
  (data || []).forEach(item => {
    const key = taipeiKey(item.due_date);
    (byDay[key] = byDay[key] || []).push(item);
  });

  // 主日服事（敬拜班表）同一時間範圍
  const pad = n => String(n).padStart(2, '0');
  const startDate = `${y}-${pad(mo + 1)}-01`;
  const after = new Date(Date.UTC(y, mo + 2, 1));
  const endDate = `${after.getUTCFullYear()}-${pad(after.getUTCMonth() + 1)}-01`;
  const { data: worship } = await supabase
    .from('worship_schedule')
    .select('service_date, role, person_name')
    .gte('service_date', startDate)
    .lt('service_date', endDate);
  const worshipByDate = {};
  (worship || []).forEach(w => { (worshipByDate[w.service_date] = worshipByDate[w.service_date] || []).push(w); });

  const tKey = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
  const nextY = mo === 11 ? y + 1 : y;
  const nextMo = (mo + 1) % 12;

  // 封面：橘貓 + 本月／下月件數；分享的是本月有事的日子
  const monthKey = `${y}-${pad(mo + 1)}`;
  const nextKey = `${nextY}-${pad(nextMo + 1)}`;
  const countOf = (k) => Object.keys(byDay).filter(d => d.startsWith(k)).reduce((n, d) => n + byDay[d].length, 0);
  const thisCount = countOf(monthKey);
  const shareLines = Object.keys(byDay).filter(d => d.startsWith(monthKey)).sort()
    .flatMap(d => byDay[d].map(n => `・${+d.slice(5, 7)}/${+d.slice(8, 10)} ${n.content}`)).slice(0, 12);
  const cover = cards.bubble({
    body: [
      cards.poster({ kicker: '📅 行事曆', big: `${mo + 1}月`, sub: `本月 ${thisCount} 件・下月 ${countOf(nextKey)} 件`, scene: 'random' }),
      cards.brandLine('日曆'),
    ],
    footer: shareLines.length ? [cards.shareButton(`📅 ${mo + 1}月行程\n${shareLines.join('\n')}`, '📤 分享本月行程', 'random')] : [],
  });
  return {
    type: 'flex',
    altText: `📅 ${y}年${mo + 1}月 行事曆`,
    contents: {
      type: 'carousel',
      contents: [
        cover,
        buildMonthBubble(y, mo, byDay, tKey, worshipByDate),
        buildMonthBubble(nextY, nextMo, byDay, tKey, worshipByDate),
      ],
    },
  };
}

// ===== 敬拜順序（主領歌單）=====
const ORDER_PROJECT = '敬拜順序';
const SONG_PROJECT = '詩歌';
const TEMPLATE_PROJECT = '順序範本';
const LINK_PROJECT = '收藏';
const MEETING_PROJECT = '會議記錄';
const ALBUM_PROJECT = '相簿';
const REPORT_PROJECT = '週報';
const SYSTEM_PROJECTS = [ORDER_PROJECT, SONG_PROJECT, TEMPLATE_PROJECT, LINK_PROJECT, MEETING_PROJECT, ALBUM_PROJECT, REPORT_PROJECT, countdown.COUNTDOWN_PROJECT];

function fmtOrder(content) {
  // 完全照原樣保留（含換行、箭頭、編號、主→副等結構），不自動拆解
  return content.trim();
}

// 詩歌庫存的格式：第一行「歌名 ⇥ 調性 ⇥ BPM ⇥ 連結」（⇥ 是 tab），第二行起是段落／歌詞（原樣保留）。
// 舊資料用空白分欄也讀得懂。
const SONG_KEY_RE = /^[A-G][#b♯♭]?(?:m|maj|min|M|sus|add|dim|aug)?\d*(?:\/[A-G][#b♯♭]?)?$/; // 看起來像調性（D、Am、F#m、C/E）
const SONG_ENGLISH_WORD = /^[A-Za-z][A-Za-z'’.\-]*$/;
function parseSongEntry(content) {
  const [main, ...histParts] = String(content).replace(/^\s+/, '').split(/｜版本紀錄[:：]/);
  const nl = main.indexOf('\n');
  const first = (nl === -1 ? main : main.slice(0, nl)).replace(/\r$/, '');
  const rest = nl === -1 ? '' : main.slice(nl + 1);
  if (!first.trim()) return { title: '', key: '', bpm: '', link: '', section: '' };
  // 新格式：第一行用 tab 分欄，歌名可以有空白（例如「無人能比 Nothing Like You」）
  if (first.includes('\t')) {
    const [title = '', key = '', bpm = '', link = ''] = first.split('\t').map(s => s.trim());
    return { title, key, bpm, link, section: rest.trim() };
  }
  // 舊格式：空白分欄。歌名後面接的英文單字（不像調性的）算歌名的一部分；欄位只在第一行找，不會把下一行的段落當調性
  let pos = 0;
  const peek = () => { const m = /^[ \t]*(\S+)/.exec(first.slice(pos)); return m ? m[1] : ''; };
  const take = () => { const m = /^[ \t]*(\S+)/.exec(first.slice(pos)); if (!m) return ''; pos += m[0].length; return m[1]; };
  let title = take();
  while (SONG_ENGLISH_WORD.test(peek()) && !SONG_KEY_RE.test(peek())) title += ' ' + take();
  const key = take(), bpm = take(), link = take();
  const section = [first.slice(pos).trim(), rest.trim()].filter(Boolean).join('\n');
  return { title, key, bpm, link, section };
}

// 存檔用的第一行：用 tab 分欄，歌名有空白時一定要用 tab 才不會被拆開
function songHeader(title, key, bpm, link) {
  const arr = [title, key, bpm, link].map(s => String(s || '').replace(/[\t\r\n]+/g, ' ').trim());
  while (arr.length > 1 && !arr[arr.length - 1]) arr.pop();
  if (arr.length === 1) return /\s/.test(arr[0]) ? arr[0] + '\t' : arr[0];
  return arr.join('\t');
}

// 把順序內容拿去跟詩歌庫比對，抓出有出現的歌並帶出調性/BPM/連結（不改動順序原文）
// 判斷 title 是不是「完整出現」在 content 裡，而不是剛好被包在另一個不相關的詞中間
// （例如歌名「愛」不該因為內容有「愛的真諦」就誤判成有唱到「愛」這首歌）
function titleAppearsInContent(title, content) {
  const boundary = /[\s,.:：、，。()（）\-*~\n]/;
  let idx = content.indexOf(title);
  while (idx !== -1) {
    const before = idx === 0 ? '' : content[idx - 1];
    const after = idx + title.length >= content.length ? '' : content[idx + title.length];
    const beforeOK = before === '' || boundary.test(before) || /\d/.test(before); // 允許前面是「1.」這種編號
    const afterOK = after === '' || boundary.test(after);
    if (beforeOK && afterOK) return true;
    idx = content.indexOf(title, idx + 1);
  }
  return false;
}

async function matchSongsInOrder(content) {
  const { data } = await supabase.from('notes').select('content')
    .eq('type', 'note').eq('project', SONG_PROJECT).limit(300);
  if (!data || data.length === 0) return [];
  const seen = new Set();
  const matches = [];
  for (const n of data) {
    const song = parseSongEntry(n.content);
    if (!song.title || seen.has(song.title)) continue;
    if (titleAppearsInContent(song.title, content)) { matches.push(song); seen.add(song.title); }
  }
  return matches;
}

function fmtSongMatches(matches) {
  if (!matches.length) return '';
  const lines = matches.map(m => `• ${m.title}${m.key ? '｜' + m.key : ''}${m.bpm ? '｜' + m.bpm : ''}${m.link ? '｜' + m.link : ''}`);
  return `\n\n🎼 詩歌庫比對到：\n${lines.join('\n')}`;
}

// 從順序內容抓「編號歌單」樣式的候選歌名（如「1.無人能與祢相比」「2、神同在 (E)」）
function extractSongCandidates(content) {
  const out = [];
  content.split('\n').forEach((line) => {
    const m = line.match(/^\s*\d+[.、．]\s*(.+?)\s*$/);
    if (!m) return;
    const title = m[1].replace(/[（(][^）)]*[）)]\s*$/, '').trim(); // 去掉結尾的（調性）標註
    if (title) out.push(title);
  });
  return out;
}

// LINE postback 按鈕的 label 上限 20 字，超過就截斷加省略號
function truncateLabel(s, max = 20) {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// 組出歌單資訊選單：比對到的歌給按鈕、詩歌庫沒有的給警告
function buildSongMenu(matches, missing) {
  if (matches.length === 0 && missing.length === 0) return null;
  const contents = [
    { type: 'text', text: '🎼 這份歌單的詩歌庫資訊', weight: 'bold', size: 'md' },
  ];
  if (matches.length) {
    contents.push({ type: 'text', text: '點一下看調性/BPM/連結/歌詞', size: 'xs', color: '#8e8e93' });
    matches.slice(0, 10).forEach((m) => {
      contents.push({
        type: 'button', style: 'secondary', height: 'sm', margin: 'sm',
        action: { type: 'postback', label: truncateLabel(`🎼 ${m.title}`), data: `act=songinfo&title=${encodeURIComponent(m.title)}`, displayText: `查 ${m.title} 的資料` },
      });
    });
  }
  if (missing.length) {
    if (matches.length) contents.push({ type: 'separator', margin: 'md' });
    contents.push({ type: 'text', text: `⚠️ 詩歌庫還沒有：${missing.join('、')}`, size: 'sm', wrap: true, color: '#b3322a', margin: 'md' });
    contents.push({ type: 'text', text: '用「存歌 歌名 調性 BPM 連結」補上吧', size: 'xs', color: '#8e8e93' });
  }
  return {
    type: 'flex',
    altText: '🎼 歌單資訊選單',
    contents: { type: 'bubble', body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px', contents } },
  };
}

// 順序回覆：文字版全文＋簡短比對摘要
async function buildOrderReply(headline, content) {
  const matches = await matchSongsInOrder(content);
  return `${headline}\n${fmtOrder(content)}${fmtSongMatches(matches)}`;
}

// 看順序專用：文字版全文＋（如果有比對到/缺歌）附加歌單按鈕選單
async function buildOrderReplyWithMenu(headline, content) {
  const matches = await matchSongsInOrder(content);
  const candidates = extractSongCandidates(content);
  const missing = candidates.filter(c => !matches.some(m => c.includes(m.title) || m.title.includes(c)));
  const text = `${headline}\n${fmtOrder(content)}${fmtSongMatches(matches)}`;
  const menu = buildSongMenu(matches, missing);
  return menu ? [text, menu] : text;
}

async function saveOrder(dateISO, content) {
  const { error } = await supabase.from('notes').insert({
    raw_text: content, type: 'note', project: ORDER_PROJECT, content,
    due_date: dateISO, is_reminded: true, is_done: false,
  });
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  return buildOrderReply(`✅ 敬拜順序已記錄 ${fmtOrderDate(dateISO)}\n🎵`, content);
}

async function findSongEntryRow(title) {
  const { data } = await supabase.from('notes').select('*')
    .eq('type', 'note').eq('project', SONG_PROJECT).limit(300);
  return (data || []).find(n => parseSongEntry(n.content).title === title) || null;
}

function parseHistoryList(content) {
  const m = content.match(/｜版本紀錄[:：]\s*(.+)$/);
  return m ? m[1].split('、').filter(Boolean) : [];
}

// 點歌單按鈕：秀出該首歌目前完整資訊（含歌詞），若有版本紀錄再附第二層選單
async function showSongInfo(title) {
  const row = await findSongEntryRow(title);
  if (!row) return `🎼 詩歌庫還沒有「${title}」的資料，用「存歌 ${title} 調性 BPM 連結」補上吧。`;

  const [mainPart] = row.content.split(/｜版本紀錄[:：]/);
  const textMsg = `🎼 ${mainPart.trim()}`;
  const history = parseHistoryList(row.content);
  if (history.length === 0) return textMsg;

  const histFlex = {
    type: 'flex',
    altText: `📜 ${title} 的版本紀錄`,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px',
        contents: [
          { type: 'text', text: `📜 ${title} 版本紀錄`, weight: 'bold', size: 'md' },
          { type: 'text', text: '點一下看那個時間點的版本', size: 'xs', color: '#8e8e93' },
          ...history.map((h, i) => ({
            type: 'button', style: 'secondary', height: 'sm', margin: 'sm',
            action: { type: 'postback', label: truncateLabel(h), data: `act=songhist&title=${encodeURIComponent(title)}&idx=${i}`, displayText: `查 ${title} 的舊版本` },
          })),
        ],
      },
    },
  };
  return [textMsg, histFlex];
}

async function showSongHistoryEntry(title, idxStr) {
  const row = await findSongEntryRow(title);
  if (!row) return `🎼 詩歌庫還沒有「${title}」的資料。`;
  const history = parseHistoryList(row.content);
  const entry = history[parseInt(idxStr, 10)];
  if (!entry) return '找不到這筆版本紀錄了（可能已經被洗掉，只留最近5筆）。';
  return `📜 ${title}　舊版本\n${entry}`;
}

async function handleWorshipOrder(rest) {
  if (rest === '') return recallOrder(null);
  const dateOnly = rest.match(/^(\d{1,2})\s*[\/月]\s*(\d{1,2})\s*日?$/);
  if (dateOnly) return recallOrder(taipeiKey(mdToISO(+dateOnly[1], +dateOnly[2])));

  // 記錄：抓開頭日期，其餘為內容
  let dateISO, songs;
  const lead = rest.match(/^(\d{1,2})\s*[\/月]\s*(\d{1,2})\s*日?[\s,，、:：]*/);
  if (lead) { dateISO = mdToISO(+lead[1], +lead[2]); songs = rest.slice(lead[0].length).trim(); }
  else { dateISO = upcomingSundayISO(); songs = rest; }
  if (!songs) return recallOrder(null);
  return saveOrder(dateISO, songs);
}

function orderRecallKey(rest) {
  const m = rest.match(/(\d{1,2})\s*[\/月]\s*(\d{1,2})/);
  return m ? taipeiKey(mdToISO(+m[1], +m[2])) : null;
}

async function recallOrder(dateKey) {
  const { data } = await supabase.from('notes').select('*')
    .eq('type', 'note').eq('project', ORDER_PROJECT)
    .order('due_date', { ascending: true });
  if (!data || data.length === 0) {
    return '還沒有任何敬拜順序記錄喔。\n記錄方式：「順序 6/29」後面接你的流程（歌曲、主→副、禱告、宣告…都可以，可換行）';
  }
  let item;
  if (dateKey) {
    const matches = data.filter(n => taipeiKey(n.due_date) === dateKey)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    if (matches.length === 0) {
      const md = dateKey.slice(5).replace('-', '/');
      return `${md} 還沒有敬拜順序。\n記錄方式：順序 ${md} 後面接流程（歌曲、主→副、禱告…）`;
    }
    item = matches[0];
  } else {
    const tKey = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
    const upcoming = data.filter(n => taipeiKey(n.due_date) >= tKey);
    item = upcoming.length ? upcoming[0] : data[data.length - 1];
  }
  return buildOrderReplyWithMenu(`🎵 敬拜順序 ${fmtOrderDate(item.due_date)}`, item.content);
}

// ===== 主題式提醒（批次，用 project 當主題標籤）=====
async function handleTheme(rest) {
  const lines = rest.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    return '用法：\n主題 WeR One特會\n7/7 11:00 報到\n7/7 13:00 敬拜\n（第一行主題，之後一行一個行程）';
  }
  const theme = lines[0];
  const items = lines.slice(1);
  if (items.length === 0) return viewTheme(theme); // 只有主題名 → 改成查看

  const rows = [];
  const skipped = [];
  for (const raw of items) {
    const { lead, text: it } = extractLeadMinutes(raw);
    const due = parseDueDate(it);
    if (!due) { skipped.push(`${raw}（${guessSkipReason(it)}）`); continue; }
    let content = it
      .replace(/^\s*\d{4}\s*[-\/年]\s*\d{1,2}\s*[-\/月]\s*\d{1,2}\s*日?\s*/, '')
      .replace(/^\s*\d{1,2}\s*[-\/月]\s*\d{1,2}\s*日?\s*/, '')
      .replace(/^\s*(?:上午|下午|早上|晚上|中午|凌晨|清晨)?\s*\d{1,2}\s*[:：]\s*\d{2}\s*/, '')
      .replace(/^\s*(?:上午|下午|早上|晚上|中午|凌晨|清晨)?\s*\d{1,2}\s*點\s*(?:半|\d{1,2}\s*分?)?\s*/, '')
      .replace(/^\s*[~～\-]\s*\d{1,2}\s*[:：]\s*\d{2}\s*/, '')
      .trim();
    if (!content) content = it;
    rows.push({ raw_text: raw, type: 'reminder', project: theme, content, due_date: due, remind_lead_minutes: lead, is_reminded: false, is_done: false });
  }
  if (rows.length === 0) return '每行請含日期與時間，例如「7/7 11:00 報到」。';

  const { error } = await supabase.from('notes').insert(rows);
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  let reply = `✅ 已建立主題「${theme}」共 ${rows.length} 則提醒，到時間會通知你。\n（看主題 ${theme}　可隨時叫出整份）`;
  if (skipped.length) reply += `\n⚠️ 略過 ${skipped.length} 行：\n${skipped.join('\n')}`;

  const worshipConflict = await checkThemeWorshipConflicts(rows);
  if (worshipConflict.length) reply += `\n${worshipConflict.join('\n')}`;

  return reply;
}

// 猜測某行為何抓不到日期時間，給使用者具體的修正提示
function guessSkipReason(text) {
  const hasDate = /\d{4}\s*[-\/年]\s*\d{1,2}\s*[-\/月]|\d{1,2}\s*[-\/月]\s*\d{1,2}|今天|明天|後天|大後天|[週周星期禮拜][日天一二三四五六]/.test(text);
  const hasTime = /\d{1,2}\s*[:：]\s*\d{2}|\d{1,2}\s*點|上午|下午|早上|晚上|中午|凌晨|清晨/.test(text);
  if (hasDate && !hasTime) return '有抓到日期，但沒抓到時間';
  if (!hasDate && hasTime) return '有抓到時間，但沒抓到日期';
  return '沒抓到日期與時間，請確認格式';
}

// 主題式批次：找出當中會撞到自己服事的日期，合併成一則警告
async function checkThemeWorshipConflicts(rows) {
  const myName = process.env.WORSHIP_MY_NAME;
  if (!myName) return [];
  const dateKeys = [...new Set(rows.map(r => taipeiKey(r.due_date)))];
  if (dateKeys.length === 0) return [];

  const { data: serving } = await supabase
    .from('worship_schedule')
    .select('service_date, role')
    .eq('person_name', myName)
    .in('service_date', dateKeys);
  if (!serving || serving.length === 0) return [];

  const byDate = {};
  serving.forEach(s => { (byDate[s.service_date] = byDate[s.service_date] || []).push(s.role); });
  const lines = Object.entries(byDate).map(([date, roles]) => `${date.slice(5).replace('-', '/')}（${roles.join('、')}）`);
  return [`⛪ 提醒：這批行程裡有 ${lines.join('、')} 你已經有服事，注意別排到衝突`];
}

async function viewTheme(theme) {
  const { data } = await supabase.from('notes').select('*')
    .eq('project', theme).eq('is_done', false);
  if (!data || data.length === 0) return `找不到專案／主題「${theme}」。`;
  data.sort((a, b) => {
    if (a.due_date && b.due_date) return a.due_date < b.due_date ? -1 : 1;
    if (a.due_date) return -1;
    if (b.due_date) return 1;
    return new Date(b.created_at) - new Date(a.created_at);
  });
  const lines = [`📋 ${theme}（${data.length}）`];
  data.forEach(n => {
    const label = n.due_date
      ? new Date(n.due_date).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      : (TYPE_LABEL[n.type] || '');
    lines.push(`• ${label} ${n.content}`);
  });
  return lines.join('\n');
}

async function deleteTheme(theme) {
  const { data } = await supabase.from('notes').select('id').eq('project', theme).eq('type', 'reminder');
  const n = data ? data.length : 0;
  if (n === 0) return `找不到主題「${theme}」的提醒。`;
  const { error } = await supabase.from('notes').delete().eq('project', theme).eq('type', 'reminder');
  if (error) throw new Error(`Supabase delete error: ${error.message}`);
  return `🗑 已刪除主題「${theme}」的 ${n} 則提醒。`;
}

// 刪主題前的二次確認（整批刪除、無法復原，先問過再動手）
async function confirmDeleteTheme(theme) {
  const { data } = await supabase.from('notes').select('id').eq('project', theme).eq('type', 'reminder');
  const n = data ? data.length : 0;
  if (n === 0) return `找不到主題「${theme}」的提醒。`;
  return {
    type: 'flex',
    altText: `⚠️ 確定要刪除主題「${theme}」的 ${n} 則提醒嗎？`,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '16px',
        contents: [
          { type: 'text', text: '⚠️ 確定要刪除嗎？', weight: 'bold', size: 'lg' },
          { type: 'text', text: `主題「${theme}」共 ${n} 則提醒會整批刪除，無法復原。`, size: 'sm', wrap: true, color: '#8e8e93' },
        ],
      },
      footer: {
        type: 'box', layout: 'horizontal', spacing: 'sm',
        contents: [
          { type: 'button', style: 'primary', color: '#b3322a', height: 'sm',
            action: { type: 'postback', label: '🗑 確定刪除', data: `act=delproj&theme=${encodeURIComponent(theme)}`, displayText: `確定刪除主題「${theme}」` } },
          { type: 'button', style: 'secondary', height: 'sm',
            action: { type: 'message', label: '取消', text: '取消' } },
        ],
      },
    },
  };
}

async function listThemes() {
  const { data } = await supabase.from('notes').select('*').not('project', 'is', null);
  const themes = {};
  (data || []).forEach(n => {
    if (!n.project || SYSTEM_PROJECTS.includes(n.project)) return;
    const t = themes[n.project] || (themes[n.project] = { count: 0, next: null });
    t.count++;
    if ((n.type === 'reminder' || n.type === 'task') && !n.is_done && n.due_date) {
      if (!t.next || n.due_date < t.next) t.next = n.due_date;
    }
  });
  const names = Object.keys(themes);
  if (names.length === 0) return '目前沒有任何專案／主題。';
  names.sort((a, b) => {
    const na = themes[a].next, nb = themes[b].next;
    if (na && nb) return na < nb ? -1 : 1;
    if (na) return -1;
    if (nb) return 1;
    return a.localeCompare(b);
  });
  const contents = [
    { type: 'text', text: '📋 專案／主題清單', weight: 'bold', size: 'lg' },
    { type: 'text', text: '點一下看內容', size: 'sm', color: '#8e8e93' },
  ];
  names.slice(0, 12).forEach((t) => {
    const nx = themes[t].next ? `，下次提醒 ${formatTaipeiDate(themes[t].next)}` : '';
    contents.push({
      type: 'button', style: 'secondary', height: 'sm', margin: 'sm',
      action: {
        type: 'postback',
        label: truncateLabel(`📋 ${t}（${themes[t].count}）`),
        data: `act=viewproj&theme=${encodeURIComponent(t)}`,
        displayText: `看主題 ${t}${nx}`,
      },
    });
  });
  return {
    type: 'flex',
    altText: '📋 專案／主題清單',
    contents: { type: 'bubble', size: 'mega', body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px', contents } },
  };
}

// ===== 全文搜尋（找以前的筆記）=====
// 「找 音控 報價」「搜尋 音控」「找 上個月」：每個字都要出現（內容或專案），可加時間詞；點一筆看全文
async function handleSearch(text) {
  const query = noteSearch.parseQuery(text);
  if (!query.words.length && !query.range) return noteSearch.HELP;
  const { data } = await supabase.from('notes').select('*').neq('type', 'expense')
    .order('created_at', { ascending: false }).limit(2000);
  const found = noteSearch.search(data, query);
  if (!found.length) return noteSearch.emptyReply(query);
  return noteSearch.buildCards(query, found, TYPE_LABEL);
}

// 搜尋結果點一筆：回完整內容（長筆記、會議記錄不被截斷）
function noteFullText(note) {
  const k = taipeiKey(note.created_at);
  const head = [`📄 ${k.replace(/-/g, '/')}`, TYPE_LABEL[note.type] || note.type, note.project ? `🗂 ${note.project}` : ''].filter(Boolean).join('　');
  return `${head}\n\n${note.content}`.slice(0, 4800);
}

// ===== 詩歌資料庫 =====
// 同名歌曲：後蓋前（更新既有那筆），調性/BPM/連結有變會附上簡易版本異動履歷
async function addSong(content) {
  const entry = parseSongEntry(content);
  if (!entry.title) {
    const { error } = await supabase.from('notes').insert({
      raw_text: content, type: 'note', project: SONG_PROJECT, content, is_reminded: true, is_done: false,
    });
    if (error) throw new Error(`Supabase insert error: ${error.message}`);
    return `🎼 已存入詩歌庫：\n${content}`;
  }

  const { data: existing } = await supabase.from('notes').select('*')
    .eq('type', 'note').eq('project', SONG_PROJECT)
    .order('created_at', { ascending: false }).limit(100);
  const prev = (existing || []).find(n => parseSongEntry(n.content).title === entry.title);

  let historyNote = '';
  let keyChangeNote = '';
  if (prev) {
    const prevEntry = parseSongEntry(prev.content);
    const oldHistoryMatch = prev.content.match(/｜版本紀錄[:：]\s*(.+)$/);
    const historyList = oldHistoryMatch ? oldHistoryMatch[1].split('、') : [];

    const FIELD_LABEL = { key: '調性', bpm: 'BPM', link: '連結' };
    const changed = ['key', 'bpm', 'link'].filter(f => prevEntry[f] && prevEntry[f] !== entry[f]);
    if (changed.length) {
      const todayLabel = taipeiKey(new Date().toISOString()).slice(5).replace('-', '/');
      const snapshot = [prevEntry.key, prevEntry.bpm, prevEntry.link].filter(Boolean).join('｜');
      historyList.push(`${todayLabel}前:${snapshot}`);
      const changeLines = changed.map(f => `${FIELD_LABEL[f]} ${prevEntry[f]} → ${entry[f] || '（無）'}`);
      keyChangeNote = `\n🔁 ${changeLines.join('　')}`;
    }
    if (historyList.length) historyNote = `｜版本紀錄:${historyList.slice(-5).join('、')}`;
  }

  const header = songHeader(entry.title, entry.key, entry.bpm, entry.link);
  const bodyParts = [header];
  if (entry.section) bodyParts.push(entry.section); // 保留段落／歌詞原本的換行
  if (historyNote) bodyParts.push(historyNote);
  const newContent = bodyParts.join('\n');

  if (prev) {
    const { error } = await supabase.from('notes')
      .update({ content: newContent, raw_text: newContent, updated_at: new Date().toISOString() })
      .eq('id', prev.id);
    if (error) throw new Error(`Supabase update error: ${error.message}`);
    return `🎼 詩歌庫已更新：\n${newContent}${keyChangeNote}`;
  }

  const { error } = await supabase.from('notes').insert({
    raw_text: newContent, type: 'note', project: SONG_PROJECT, content: newContent, is_reminded: true, is_done: false,
  });
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  return `🎼 已存入詩歌庫：\n${newContent}`;
}
// 把一批詩歌庫筆記畫成「點歌看完整資料」的按鈕選單
function buildSongListFlex(header, rows) {
  const contents = [
    { type: 'text', text: header, weight: 'bold', size: 'lg' },
    { type: 'text', text: '點一下看調性/BPM/連結/歌詞', size: 'sm', color: '#8e8e93' },
  ];
  rows.slice(0, 12).forEach((entry) => {
    contents.push({
      type: 'button', style: 'secondary', height: 'sm', margin: 'sm',
      action: {
        type: 'postback',
        label: truncateLabel(`🎼 ${entry.title}${entry.key ? '｜' + entry.key : ''}`),
        data: `act=songinfo&title=${encodeURIComponent(entry.title)}`,
        displayText: `查 ${entry.title} 的資料`,
      },
    });
  });
  return {
    type: 'flex',
    altText: header,
    contents: { type: 'bubble', size: 'mega', body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px', contents } },
  };
}

async function findSong(kw) {
  const { data } = await supabase.from('notes').select('*')
    .eq('project', SONG_PROJECT).ilike('content', `%${kw}%`).order('created_at', { ascending: false }).limit(20);
  if (!data || data.length === 0) return `🎼 詩歌庫沒有「${kw}」。`;
  const rows = data.map(n => parseSongEntry(n.content)).filter(e => e.title);
  return buildSongListFlex(`🎼 「${kw}」（${rows.length}）`, rows);
}
async function listSongs() {
  const { data } = await supabase.from('notes').select('*')
    .eq('project', SONG_PROJECT).order('created_at', { ascending: false }).limit(30);
  if (!data || data.length === 0) return '🎼 詩歌庫還是空的。\n新增：存歌 歌名 調性 BPM 連結 段落';
  const rows = data.map(n => parseSongEntry(n.content)).filter(e => e.title);
  return buildSongListFlex(`🎼 詩歌庫（${rows.length}）`, rows);
}

// ===== 敬拜順序範本 =====
async function addTemplate(rest) {
  const ls = rest.split('\n');
  const name = (ls[0] || '').trim();
  const flow = ls.slice(1).join('\n').trim();
  if (!name || !flow) return '用法：\n存範本 範本名\n1.歌A 主→副\n2.禱告\n（第一行範本名，之後是流程）';
  const { error } = await supabase.from('notes').insert({
    raw_text: name, type: 'note', project: TEMPLATE_PROJECT, content: flow, is_reminded: true, is_done: false,
  });
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  return `📑 已存範本「${name}」\n下次套用：套範本 ${name} 6/29`;
}
async function listTemplates() {
  const { data } = await supabase.from('notes').select('*')
    .eq('project', TEMPLATE_PROJECT).order('created_at', { ascending: false });
  if (!data || data.length === 0) return '📑 還沒有範本。\n新增：存範本 範本名（換行）流程…';
  const contents = [
    { type: 'text', text: '📑 敬拜順序範本', weight: 'bold', size: 'lg' },
    { type: 'text', text: '點一下套用到下個主日', size: 'sm', color: '#8e8e93' },
  ];
  data.slice(0, 12).forEach((n) => {
    contents.push({
      type: 'button', style: 'secondary', height: 'sm', margin: 'sm',
      action: {
        type: 'postback',
        label: truncateLabel(`📑 ${n.raw_text}`),
        data: `act=usetpl&name=${encodeURIComponent(n.raw_text)}`,
        displayText: `套範本 ${n.raw_text}`,
      },
    });
  });
  return {
    type: 'flex',
    altText: '📑 敬拜順序範本',
    contents: { type: 'bubble', size: 'mega', body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px', contents } },
  };
}
async function useTemplate(rest) {
  const dm = rest.match(/(\d{1,2})\s*[\/月]\s*(\d{1,2})/);
  const name = (dm ? rest.replace(dm[0], '') : rest).trim();
  if (!name) return '用法：套範本 範本名 6/29';
  const { data } = await supabase.from('notes').select('*')
    .eq('project', TEMPLATE_PROJECT).ilike('raw_text', `%${name}%`).limit(1);
  if (!data || data.length === 0) return `找不到範本「${name}」。（打「範本」可列出全部）`;
  const dateISO = dm ? mdToISO(+dm[1], +dm[2]) : upcomingSundayISO();
  return saveOrder(dateISO, data[0].content);
}

// ===== 連結收藏箱 =====
async function addLink(content) {
  const { error } = await supabase.from('notes').insert({
    raw_text: content, type: 'note', project: LINK_PROJECT, content, is_reminded: true, is_done: false,
  });
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  return '🔗 已收藏，打「收藏清單」可查看。';
}
// 收藏清單 → 橘貓封面 + 每頁 5 筆（有網址的各配「🔗 名稱」按鈕）
function buildLinkCards(data) {
  const sc = cards.resolveScene('random');
  const cover = cards.bubble({
    body: [
      cards.poster({ kicker: '🔗 收藏清單', big: data.length, bigSuffix: '個收藏', sub: data.length > 5 ? '往右滑看全部' : '點連結直接開啟', scene: sc }),
      cards.brandLine('收藏'),
    ],
  });
  const pages = [];
  for (let i = 0; i < data.length; i += 5) {
    const chunk = data.slice(i, i + 5);
    pages.push(cards.bubble({
      body: [cards.tagChip(`🔗 收藏 ${i + 1}–${i + chunk.length}`, 'brand'),
        ...chunk.flatMap((n, j) => [
          { type: 'text', text: `${i + j + 1}. ${n.content}`, size: 'sm', wrap: true, color: '#3a3a3c', margin: 'md', ...linkAction(n.content) },
          ...linkButtons(n.content).slice(0, 2),
        ])],
    }));
  }
  return cards.flex(`🔗 收藏清單（${data.length}）`, [cover, ...pages]);
}
async function listLinks() {
  const { data } = await supabase.from('notes').select('*')
    .eq('project', LINK_PROJECT).eq('is_done', false).order('created_at', { ascending: false }).limit(30);
  if (!data || data.length === 0) return '🔗 收藏清單是空的。\n收藏：收藏 貼上網址';
  return buildLinkCards(data);
}

// ===== 會議記錄 =====
// 內容裡標「待辦:」「TODO:」「行動項目:」開頭的行，自動拆成獨立待辦
function extractActionItems(content) {
  const items = [];
  content.split('\n').forEach((line) => {
    const m = line.match(/^\s*(?:待辦|待辦事項|todo|to-?do|行動項目|action)[:：]\s*(.+)$/i);
    if (m && m[1].trim()) items.push(m[1].trim());
  });
  return items;
}

// 會議標題：取內容第一行。
// 使用者本來就習慣把會議名稱寫在第一行（實際 9 筆記錄全都是這樣），
// 所以不用另外開欄位、也不用改既有資料，直接推導就好。
function meetingTitle(content) {
  const first = String(content || '')
    .split('\n')
    .map(s => s.trim())
    .find(Boolean);
  if (!first) return '';
  return first
    // 開頭如果重複寫了日期就拿掉，標題旁邊已經有日期了
    .replace(/^\d{1,2}\s*[/月]\s*\d{1,2}\s*日?[\s,，、:：-]*/, '')
    // 結尾的冒號、逗號之類的贅字
    .replace(/[\s:：,，、。.-]+$/, '')
    .trim();
}

async function saveMeeting(dateISO, content) {
  let agendaBatch = null;
  // 這場會議存出去的所有東西（記錄本身、自動拆的待辦、排進行事曆的議程）共用一個 batch id，
  // 打錯了一鍵整份撤銷
  const meetingBatch = randomUUID();
  const { data: saved, error } = await supabase.from('notes').insert({
    raw_text: content, type: 'note', project: MEETING_PROJECT, content,
    due_date: dateISO, is_reminded: true, is_done: false,
    meta: { meeting_batch: meetingBatch },
  }).select('id').single();
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  if (saved && saved.id) memory.setRef(saved.id);

  // 會議記錄裡有日期的事＝教會行程：同時排進行事曆（行程）並設提醒（活動前 3 天早上 9 點，最晚三天前就要知道）。
  // 沒日期的待辦照舊只是待辦。
  const items = extractActionItems(content);
  const dated = []; // { text, due }
  let actionText = '';
  if (items.length) {
    const rows = items.map(it => {
      const due = parseDueDate(it);
      if (!due) {
        return { raw_text: it, type: 'task', project: MEETING_PROJECT, content: it, due_date: null, is_reminded: false, is_done: false, meta: { meeting_batch: meetingBatch } };
      }
      dated.push({ text: it, due });
      return { ...meetingRemind.scheduleRow({ raw_text: it, content: it, due_date: due, meta: { meeting_batch: meetingBatch } }), project: MEETING_PROJECT };
    });
    const { error: taskErr } = await supabase.from('notes').insert(rows);
    if (!taskErr) {
      const lines = items.map(i => {
        const d = dated.find(x => x.text === i);
        return `• ${i}${d ? `　⏰ ${taipeiKey(d.due).slice(5).replace('-', '/')}（行程＋提醒）` : ''}`;
      });
      actionText = `\n\n📌 已自動建立 ${items.length} 個待辦${dated.length ? `（其中 ${dated.length} 個有日期，已排進行程並設提醒）` : ''}：\n${lines.join('\n')}`;
    }
  }

  // 有日期的議程＝行程＋提醒：排進行事曆，活動前 3 天早上 9 點推一則提醒（已經不到 3 天就盡快提醒，已過去的不推）。
  // 存成 reminder：當天的早安簡報也會列出來；日曆看得到。
  let agendaText = '';
  // 摘要跟議程抽取同時進行，不讓使用者多等一輪
  const summaryPromise = summarizeMeeting(content);
  // 跟上面「有日期的待辦」講同一件事（同一天、字有重疊）的議程不要再排一次
  const agenda = (await extractAgendaItems(content, dateISO)).filter(a => !dated.some(d => taipeiKey(d.due) === taipeiKey(a.due_date) && meetingRemind.overlaps(d.text, a.content)));
  if (agenda.length) {
    const batch = randomUUID();
    const rows = agenda.map(a => ({
      ...meetingRemind.scheduleRow({ raw_text: `[會議議程] ${a.content}`, content: a.content, due_date: a.due_date, meta: { agenda_batch: batch, meeting_batch: meetingBatch } }),
      project: MEETING_PROJECT,
    }));
    const { error: agErr } = await supabase.from('notes').insert(rows);
    if (!agErr) {
      // 這些是整天的行程，不需要顯示時間。
      // 不要用 formatTaipeiDate(...).split(' ')：它的日期與時間之間是
      // U+2009 窄空格而不是一般空格，切不開會把「00:00」一起印出來。
      const lines = agenda.map(a => `• ${taipeiKey(a.due_date).slice(5).replace('-', '/')} ${a.content}`);
      agendaText = `\n\n📅 已排進行事曆並設提醒 ${agenda.length} 筆（活動前 3 天早上 9 點提醒）：\n${lines.join('\n')}`;
      agendaBatch = batch;
    }
  }

  // AI 摘要：存進記錄的 meta，之後「看會議」也看得到；失敗就沒有，不影響記錄本身
  const summary = await summaryPromise;
  let summaryText = '';
  if (summary) {
    summaryText = `\n\n${formatSummary(summary)}`;
    if (saved && saved.id) {
      await supabase.from('notes').update({ meta: { meeting_batch: meetingBatch, summary } }).eq('id', saved.id);
    }
  }

  const title = meetingTitle(content);
  const head = title
    ? `✅ 已存「${title}」${fmtOrderDate(dateISO)}`
    : `✅ 會議記錄已存 ${fmtOrderDate(dateISO)}`;
  const text = `${head}\n📝\n${content.trim()}${actionText}${agendaText}${summaryText}`;

  // 打錯的會議記錄要能馬上撤銷；自動排進行事曆的東西也要能單獨收回
  return buildMeetingReply(text, meetingBatch, agendaBatch);
}

async function handleMeeting(rest) {
  if (!rest) return listMeetings();
  const dateOnly = rest.match(/^(\d{1,2})\s*[\/月]\s*(\d{1,2})\s*日?$/);
  if (dateOnly) return recallMeeting(taipeiKey(mdToISO(+dateOnly[1], +dateOnly[2])));

  let dateISO, content;
  const lead = rest.match(/^(\d{1,2})\s*[\/月]\s*(\d{1,2})\s*日?[\s,，、:：]*/);
  if (lead) { dateISO = mdToISO(+lead[1], +lead[2]); content = rest.slice(lead[0].length).trim(); }
  else { const { y, mo, d } = nowTaipeiParts(); dateISO = taipeiToISO(y, mo, d, 9, 0); content = rest; }
  if (!content) return recallMeeting(taipeiKey(dateISO));
  return saveMeeting(dateISO, content);
}

async function recallMeeting(dateKey) {
  const { data } = await supabase.from('notes').select('*')
    .eq('type', 'note').eq('project', MEETING_PROJECT).order('due_date', { ascending: false });
  if (!data || data.length === 0) {
    return '還沒有任何會議記錄。\n記錄方式：「會議 7/14」後面接內容（可換行、可用「待辦:」標記行動項目）';
  }
  let item;
  if (dateKey) {
    const matches = data.filter(n => taipeiKey(n.due_date) === dateKey)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    if (matches.length === 0) return `${dateKey.slice(5).replace('-', '/')} 沒有會議記錄。`;
    item = matches[0];
  } else {
    item = data[0]; // 最新一筆
  }
  return formatMeeting(item);
}

function formatMeeting(item) {
  const title = meetingTitle(item.content);
  const head = title
    ? `📝 ${title}　${fmtOrderDate(item.due_date)}`
    : `📝 會議記錄 ${fmtOrderDate(item.due_date)}`;
  const summary = item.meta && item.meta.summary ? formatSummary(item.meta.summary) : '';
  return `${head}\n${item.content.trim()}${summary ? `\n\n${summary}` : ''}`;
}

async function recallMeetingById(id) {
  const { data } = await supabase.from('notes').select('*')
    .eq('id', id).eq('project', MEETING_PROJECT).maybeSingle();
  if (!data) return '找不到那筆會議記錄，可能已經被刪掉了。';
  return formatMeeting(data);
}

async function listMeetings() {
  const { data } = await supabase.from('notes').select('*')
    .eq('type', 'note').eq('project', MEETING_PROJECT).order('due_date', { ascending: false }).limit(30);
  if (!data || data.length === 0) {
    return '還沒有任何會議記錄。\n記錄方式：「會議 7/14」後面接內容（可換行、可用「待辦:」標記行動項目）';
  }
  const contents = [
    { type: 'text', text: '📝 會議記錄', weight: 'bold', size: 'lg' },
    { type: 'text', text: '點一下看那次的完整記錄', size: 'sm', color: '#8e8e93' },
  ];
  data.slice(0, 12).forEach((n) => {
    const md = taipeiKey(n.due_date).slice(5).replace('-', '/');
    const title = meetingTitle(n.content);
    // 標題比星期幾有用，所以按鈕上省掉星期讓標題有空間
    const label = title ? `${md} ${title}` : `${md} 會議記錄`;
    contents.push({
      type: 'button', style: 'secondary', height: 'sm', margin: 'sm',
      action: {
        type: 'postback',
        label: truncateLabel(label),
        // 用 id 而不是日期：同一天可能有兩場會議（例如上午同工會、晚上小組長月會），
        // 帶日期的話兩顆按鈕會打開同一筆
        data: `act=viewmeeting&id=${n.id}`,
        displayText: `看 ${md} ${title || '會議記錄'}`,
      },
    });
  });
  return {
    type: 'flex',
    altText: '📝 會議記錄',
    contents: { type: 'bubble', size: 'mega', body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px', contents } },
  };
}

// ===== 會議模式：Enter 按太快、一場會議分好幾則送也不怕 =====
// 「會議開始」之後傳的每一則先收進 bot_state（一則一列，同時送也不會互相蓋掉），
// 「會議結束」再依序合併成一份會議記錄。忘了結束的，由排程在閒置 1 小時後自動存。
const MEETING_MODE_KEY = 'meeting_mode';
const MEETING_PART_LIKE = 'mtg:%';
let meetingPartSeq = 0;
const MEETING_STATE_MIN = 12 * 60;
const MEETING_IDLE_MIN = 60;
const MEETING_START_RE = /^(?:會議開始|開始會議)(?:[\s:：]*(\d{1,2})\s*[\/月]\s*(\d{1,2})\s*日?)?$/;
const MEETING_END_RE = /^(?:會議結束|結束會議)$/;
const MEETING_CANCEL_RE = /^(?:會議取消|取消會議)$/;

async function meetingParts() {
  const { data } = await supabase.from('bot_state').select('key,value,updated_at')
    .like('key', MEETING_PART_LIKE).order('key', { ascending: true });
  return data || [];
}

async function clearMeetingState() {
  await supabase.from('bot_state').delete().like('key', MEETING_PART_LIKE);
  await clearState(MEETING_MODE_KEY);
}

async function finishMeeting(mode) {
  const parts = await meetingParts();
  await clearMeetingState();
  const content = parts.map(p => (p.value && p.value.text) || '').filter(Boolean).join('\n').trim();
  if (!content) return '會議模式結束了，不過沒有收到任何內容。';
  let dateISO = mode && mode.date;
  if (!dateISO) { const { y, mo, d } = nowTaipeiParts(); dateISO = taipeiToISO(y, mo, d, 9, 0); }
  return saveMeeting(dateISO, content);
}

// 處理會議模式相關的訊息；不相關回 null
async function handleMeetingMode(trimmed) {
  const start = trimmed.match(MEETING_START_RE);
  const mode = await getState(MEETING_MODE_KEY);
  if (start) {
    if (mode) return '會議模式已經開著了 🎙 繼續傳就好，傳「會議結束」會整理成會議記錄。';
    await clearMeetingState();
    const date = start[1] ? mdToISO(+start[1], +start[2]) : null;
    await setState(MEETING_MODE_KEY, { date, started: new Date().toISOString() }, MEETING_STATE_MIN);
    return '🎙 開始收會議記錄。\n之後你傳的每一則我都先收著，不會另外處理；第一行會當會議名稱。\n寫完傳「會議結束」，我一次整理成會議記錄（「待辦:」開頭的行會自動變待辦）。\n要放棄傳「會議取消」。';
  }
  if (!mode) {
    // 沒開會議模式就打「會議結束」：不要被當成一筆內容是「結束」的會議記錄
    return MEETING_END_RE.test(trimmed) || MEETING_CANCEL_RE.test(trimmed) ? '目前沒有開著的會議模式。要開始傳「會議開始」。' : null;
  }
  if (MEETING_END_RE.test(trimmed)) return finishMeeting(mode);
  if (MEETING_CANCEL_RE.test(trimmed)) {
    const n = (await meetingParts()).length;
    await clearMeetingState();
    return `好，會議模式取消，收到的 ${n} 則沒有存。`;
  }
  // 毫秒 + 同一個程序內遞增的序號：同一毫秒進來的兩則也排得出先後
  const key = `mtg:${String(Date.now()).padStart(15, '0')}:${String(++meetingPartSeq % 1e6).padStart(6, '0')}:${randomUUID().slice(0, 6)}`;
  await setState(key, { text: trimmed }, MEETING_STATE_MIN);
  const n = (await meetingParts()).length;
  return `📥 已收 ${n} 則（寫完傳「會議結束」）`;
}

// 排程呼叫：會議模式開著但閒置超過 1 小時，自動存起來，回傳要推播的訊息（沒有就 null）
async function finalizeStaleMeeting(now = Date.now()) {
  const mode = await getState(MEETING_MODE_KEY);
  if (!mode) return null;
  const parts = await meetingParts();
  const lastAt = parts.length
    ? Math.max(...parts.map(p => new Date(p.updated_at).getTime()))
    : new Date(mode.started).getTime();
  if (now - lastAt < MEETING_IDLE_MIN * 60 * 1000) return null;
  const reply = await finishMeeting(mode);
  return typeof reply === 'string' ? reply : { ...reply, altText: `⏰ 會議模式閒置太久，已自動存起來：${reply.altText || ''}` };
}

// ===== 天氣 =====
// 「那天天氣如何」這類沒講日期的，用剛剛那筆事項（引用回覆或最近動到的）的日期
async function handleWeatherQuery(text) {
  const weather = require('./weather');
  let fallbackISO = null;
  if (/那天|那一天|當天|那時候/.test(text) && !parseDueDate(text)) {
    const id = memory.currentQuoteRef() || await memory.lastRefId();
    if (id) {
      const { data } = await supabase.from('notes').select('due_date').eq('id', id).limit(1);
      fallbackISO = data && data[0] && data[0].due_date;
    }
  }
  return weather.handleWeather(text, { fallbackISO });
}

// ===== 筆記的 AI 輔助：整理、歸類 =====
// 都是使用者主動問才呼叫 AI。整理只讀；歸類只給建議，按了確認才寫入，按了還能復原。

async function handleDigest(periodWord, rest) {
  const days = /月/.test(periodWord || '') ? 30 : 7;
  const label = /月/.test(periodWord || '') ? '這個月' : '這週';
  const project = String(rest || '').trim() || null;
  const { data } = await supabase.from('notes').select('*')
    .in('type', ['note', 'project_update']).order('created_at', { ascending: false }).limit(200);
  const notes = noteAi.selectDigestNotes(data, { days, project, systemProjects: SYSTEM_PROJECTS });
  const scope = project ? `「${project}」${label}` : label;
  if (notes.length === 0) return `${scope}沒有筆記可以整理。`;
  if (notes.length < 3) return `${scope}只有 ${notes.length} 則筆記，直接打「筆記」看就好，不用整理。`;
  const digest = await noteAi.digestNotes(notes);
  if (!digest) return noteAi.failureMessage();
  return noteAi.formatDigest(digest, notes.length, scope);
}

const ASSIGN_MAX_SHOWN = 11; // LINE 的橫向卡片最多 12 張，第一張留給「全部照建議」

async function handleAssignSuggest() {
  const { data } = await supabase.from('notes').select('*')
    .eq('type', 'note').is('project', null).order('created_at', { ascending: false }).limit(20);
  const notes = (data || []).filter(n => String(n.content || '').trim());
  if (notes.length === 0) return '所有筆記都已經有專案了 👍';
  const projects = (await getKnownProjects()).filter(pr => !SYSTEM_PROJECTS.includes(pr));
  if (projects.length === 0) return '還沒有可以歸類的專案。先在記錄時標上專案，我才有東西可以對照。';
  const all = await noteAi.suggestProjects(notes, projects);
  if (!all) return noteAi.failureMessage();
  if (all.length === 0) return `看了 ${notes.length} 則沒歸專案的筆記，沒有把握放進現有專案，先維持原樣。`;

  const suggestions = all.slice(0, ASSIGN_MAX_SHOWN);
  const key = randomUUID().slice(0, 8);
  await setState(`assign:${key}`, { items: suggestions.map(x => ({ id: x.note.id, project: x.project, done: false })) }, PENDING_TTL_MIN);

  const skipped = notes.length - suggestions.length;
  const head = `🗂 AI 建議 ${suggestions.length} 則筆記歸到專案（僅供參考）`;
  const intro = `${head}\n往右滑，一則一則按「歸到…」；覺得都對就按下面的「全部照建議」。不按就不會動。${skipped ? `\n\n另外 ${skipped} 則沒把握或沒列出，維持沒專案。` : ''}`;
  const summary = {
    type: 'bubble',
    body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px', contents: [{ type: 'text', text: intro, wrap: true, size: 'sm' }] },
    footer: {
      type: 'box', layout: 'vertical', paddingAll: '10px',
      contents: [{ type: 'button', style: 'primary', color: '#34c759', height: 'sm',
        action: { type: 'postback', label: `✅ 全部照建議（${suggestions.length} 則）`, data: `act=assignproj&k=${key}`, displayText: '全部照建議歸類' } }],
    },
  };
  const bubbles = suggestions.map((x, i) => ({
    type: 'bubble',
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '14px',
      contents: [
        { type: 'text', text: String(x.note.content).replace(/\s+/g, ' ').slice(0, 90), wrap: true, size: 'sm', color: '#3a3a3c' },
        { type: 'text', text: `→ ${x.project}`, wrap: true, size: 'md', weight: 'bold', margin: 'md' },
      ],
    },
    footer: {
      type: 'box', layout: 'vertical', paddingAll: '10px',
      contents: [{ type: 'button', style: 'secondary', height: 'sm',
        action: { type: 'postback', label: `歸到「${x.project}」`.slice(0, 40), data: `act=assignone&k=${key}&i=${i}`, displayText: `歸到「${x.project}」` } }],
    },
  }));
  return { type: 'flex', altText: head, contents: { type: 'carousel', contents: [summary, ...bubbles] } };
}

function assignDoneCard(text, undoKey) {
  return {
    type: 'flex',
    altText: text,
    contents: {
      type: 'bubble',
      body: { type: 'box', layout: 'vertical', paddingAll: '14px', contents: [{ type: 'text', text, wrap: true, size: 'sm' }] },
      footer: {
        type: 'box', layout: 'vertical', paddingAll: '10px',
        contents: [{ type: 'button', style: 'secondary', height: 'sm',
          action: { type: 'postback', label: '↩️ 復原', data: `act=undoassign&k=${undoKey}`, displayText: '復原歸類' } }],
      },
    },
  };
}

// 套用一則建議；只改還沒有專案的（這段時間使用者若自己改過，不能被蓋掉）。回傳有沒有真的改到。
async function writeAssign(it) {
  const { data } = await supabase.from('notes').update({ project: it.project, updated_at: new Date().toISOString() })
    .eq('id', it.id).is('project', null).select('id');
  return Boolean(data && data.length);
}

async function applyAssignOne(key, idx) {
  const pending = await getState(`assign:${key}`);
  if (!pending || !pending.items) return '這個確認已經過期了，再傳一次「歸類筆記」就好。';
  const it = pending.items[Number(idx)];
  if (!it) return null;
  if (it.done) return '這則已經處理過了。';
  it.done = true;
  await setState(`assign:${key}`, pending, PENDING_TTL_MIN);
  if (!(await writeAssign(it))) return '這則筆記已經有專案了，沒有需要改的。';
  const undoKey = `${key}_${idx}`;
  await setState(`assignundo:${undoKey}`, { items: [it] }, 24 * 60);
  return assignDoneCard(`✅ 已歸到「${it.project}」。`, undoKey);
}

async function applyAssign(key) {
  const pending = await getState(`assign:${key}`);
  if (!pending || !pending.items) return '這個確認已經過期或用過了，再傳一次「歸類筆記」就好。';
  const done = [];
  for (const it of pending.items) {
    if (it.done) continue; // 已經一則一則按過的不重複處理
    it.done = true;
    if (await writeAssign(it)) done.push(it);
  }
  await setState(`assign:${key}`, pending, PENDING_TTL_MIN);
  if (!done.length) return '這些筆記都已經處理過或已經有專案了，沒有需要改的。';
  await setState(`assignundo:${key}`, { items: done }, 24 * 60);
  return assignDoneCard(`✅ 已歸類 ${done.length} 則筆記。`, key);
}

async function undoAssign(key) {
  const undo = await getState(`assignundo:${key}`);
  if (!undo || !undo.items) return '這次歸類已經復原過了，或超過一天無法復原。';
  await setState(`assignundo:${key}`, null, 1);
  let n = 0;
  for (const it of undo.items) {
    // 只復原還在那個專案上的，使用者後來自己改過的不動
    const { data } = await supabase.from('notes').update({ project: null, updated_at: new Date().toISOString() })
      .eq('id', it.id).eq('project', it.project).select('id');
    if (data && data.length) n += 1;
  }
  return `↩️ 已復原 ${n} 則筆記，回到沒專案。`;
}

// ===== 倒數日 =====
async function handleCountdown(rest) {
  const arg = String(rest || '').trim();
  if (!arg) {
    const { data } = await supabase.from('notes').select('*').eq('project', countdown.COUNTDOWN_PROJECT).order('due_date', { ascending: true }).limit(50);
    return countdown.formatList(data);
  }
  const parsed = countdown.parseCountdown(arg);
  if (!parsed) return '倒數日要寫日期喔，例如「倒數 12/25 聖誕節」或「倒數 2027/1/3 考試」。';
  const days = countdown.daysLeft(parsed.dateISO);
  if (days < 0) return '那一天已經過了，換一個日期吧。';
  const { error } = await supabase.from('notes').insert({
    raw_text: arg, type: 'note', project: countdown.COUNTDOWN_PROJECT, content: parsed.title,
    due_date: parsed.dateISO, is_reminded: true, is_done: false,
  });
  if (error) throw new Error(`Supabase insert error: ${error.message}`);
  return `${countdown.describe(parsed.title, days)}\n已記下，早安簡報會幫你數。`;
}

async function deleteCountdown(keyword) {
  const key = String(keyword || '').trim();
  if (!key) return '要刪哪一個？例如「刪倒數 聖誕節」。';
  const { data } = await supabase.from('notes').select('*').eq('project', countdown.COUNTDOWN_PROJECT).ilike('content', `%${key}%`).limit(5);
  if (!data || data.length === 0) return `沒有找到跟「${key}」有關的倒數日。`;
  if (data.length > 1) return `找到 ${data.length} 個：${data.map(n => n.content).join('、')}。再寫清楚一點，例如「刪倒數 ${data[0].content}」。`;
  await supabase.from('notes').delete().eq('id', data[0].id);
  return `🗑 已刪掉倒數日：${data[0].content}`;
}

// ===== 補充：送出後才想到還有，接到剛剛那一筆後面 =====
const APPEND_RE = /^補充[\s:：]*([\s\S]+)$/;

async function findAppendTarget() {
  let id = memory.currentQuoteRef() || await memory.lastRefId();
  if (id) {
    const { data } = await supabase.from('notes').select('*').eq('id', id).limit(1);
    if (data && data[0]) return data[0];
  }
  // 記憶沒開或沒記到：取最近 2 小時內新增的一筆，跳過會議自動拆出來的待辦和議程
  const since = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const { data } = await supabase.from('notes').select('*')
    .gte('created_at', since).order('created_at', { ascending: false }).limit(10);
  return (data || []).find(n => !String(n.raw_text || '').startsWith('[會議議程]')
    && !(n.project === MEETING_PROJECT && n.type === 'task')) || null;
}

async function handleAppend(extra) {
  const note = await findAppendTarget();
  if (!note) return '找不到要補充的那一筆。先記一筆，或長按那張卡按「回覆」再打「補充 …」。';
  const content = `${note.content}\n${extra}`;
  const { error } = await supabase.from('notes').update({ content, raw_text: content, updated_at: new Date().toISOString() }).eq('id', note.id);
  if (error) throw new Error(`Supabase update error: ${error.message}`);
  memory.setRef(note.id);
  let actionText = '';
  if (note.project === MEETING_PROJECT) {
    const items = extractActionItems(extra);
    if (items.length) {
      const rows = items.map(it => ({ raw_text: it, type: 'task', project: MEETING_PROJECT, content: it, due_date: null, is_reminded: false, is_done: false }));
      const { error: taskErr } = await supabase.from('notes').insert(rows);
      if (!taskErr) actionText = `\n📌 另外建立 ${items.length} 個待辦：${items.join('、')}`;
    }
  }
  const title = String(note.content).split('\n')[0].trim().slice(0, 30);
  return `➕ 已補充到「${title}」\n${extra}${actionText}`;
}

async function dispatch(text) {
  const trimmed = text.trim();
  await loadModules();

  // 會議模式開著時，傳進來的每一則都先收著（連「今天」這類指令也是），所以要最先處理
  if (isOn('meetings')) {
    const meetingReply = await handleMeetingMode(trimmed);
    if (meetingReply) return meetingReply;
  }

  // 打了關掉的功能的指令：直接說沒開，不要默默當成一般筆記存起來
  const needs = moduleForCommand(trimmed);
  if (needs && !isOn(needs)) return disabledReply(needs);

  const appendMatch = trimmed.match(APPEND_RE);
  if (appendMatch) return handleAppend(appendMatch[1].trim());

  if (require('./weather').isWeatherQuery(trimmed)) return handleWeatherQuery(trimmed);

  if (trimmed === '取消') return '好，先不動作 👌';
  if (isOn('claude')) {
    const notClaude = await claudeQueue.handleNotClaude(trimmed);
    if (notClaude) return notClaude;
    if (/^(佇列|claude\s*(待辦|佇列)|交給\s*claude)$/i.test(trimmed)) return claudeQueue.listQueue();
    const give = trimmed.match(/^交給\s*claude[\s:：，,]*([\s\S]+)$/i);
    if (give) return handleGiveClaude(give[1].trim());
  }
  if (['語音測試', '測試語音'].includes(trimmed)) return handleVoiceTest();
  if (trimmed === '今天') return handleToday();
  if (trimmed === '本週') return handleWeek();
  if (['待辦', '代辦', '看待辦', '未完成', '待辦清單', '未完成清單'].includes(trimmed)) return handleTodos();
  if (['早安', '早安簡報'].includes(trimmed)) return handleMorning();
  if (['收工', '收工回顧', '晚上回顧'].includes(trimmed)) return (await handleEvening()) || '今天沒有待辦，明天也沒有行程 🎉';
  if (['行程', '今日行程', '簡報', '今日簡報'].includes(trimmed)) {
    return handleMorning({ header: '📋 今日行程摘要', altPrefix: '📋 今日行程摘要' });
  }
  if (['選單', '查詢', '查閱', 'menu', '功能'].includes(trimmed)) return handleMenu();
  if (trimmed === '筆記') return handleNotes();
  if (['記帳', '記帳統計', '花費', '本月花費', '這個月花費'].includes(trimmed)) return handleExpenses(0);
  if (['上個月記帳', '上月記帳', '上個月花費'].includes(trimmed)) return handleExpenses(1);
  if (trimmed === '專案') return handleProjects();
  if (trimmed === '日曆' || trimmed === '行事曆') return handleCalendar();
  if (trimmed === '清除記憶') return handleClearMemory();
  if (/^(ai|gemini)?\s*(額度|用量)$/i.test(trimmed)) return require('./usage').handleUsage();
  if (isVerseCommand(trimmed)) return handleVerse();
  if (isCatCommand(trimmed)) return handleCat();
  const toy = handleToy(trimmed);
  if (toy) return toy;
  const delCd = trimmed.match(/^刪(?:除)?倒數(?:日)?[\s:：]*([\s\S]*)$/);
  if (delCd) return deleteCountdown(delCd[1]);
  const cd = trimmed.match(/^倒數(?:日)?(?:[\s:：]+([\s\S]*))?$/);
  if (cd) return handleCountdown(cd[1]);
  const digestMatch = trimmed.match(/^整理(這週|本週|這個月|本月|最近)?的?筆記\s*([\s\S]*)$/);
  if (digestMatch) return handleDigest(digestMatch[1], digestMatch[2]);
  if (['歸類筆記', '筆記歸類', '整理專案'].includes(trimmed)) return handleAssignSuggest();
  if (['你可以這樣說', '範例', '例句', '怎麼說', '舉例'].includes(trimmed)) return handleExamples();
  if (HELP_TRIGGERS.includes(trimmed)) return handleHelp();
  if (['更新', '更新日誌', '最近更新', '有什麼新功能', '版本'].includes(trimmed)) return handleChangelog();
  if (trimmed.startsWith('完成')) return handleDone(trimmed.slice(2).trim());
  if (trimmed.startsWith('刪除')) return handleDelete(trimmed.slice(2).trim());
  if (trimmed.startsWith('改內容')) return handleEditContent(trimmed.slice(3).trim());
  if (trimmed.startsWith('改時間')) return handleEditTime(trimmed.slice(3).trim());

  // 敬拜順序：寫/看 + 順序（日期可放前或後）
  const ow = trimmed.match(/^(寫|記錄|看|查|叫|顯示)([\s\S]*順序[\s\S]*)$/);
  if (ow) {
    const isWrite = /^(寫|記錄)/.test(ow[1]);
    const body = ow[2].replace(/敬拜/g, '').replace('順序', '');
    const dm = body.match(/(\d{1,2})\s*[\/月]\s*(\d{1,2})\s*日?/);
    const dateKey = dm ? taipeiKey(mdToISO(+dm[1], +dm[2])) : null;
    if (!isWrite) return recallOrder(dateKey);
    const content = (dm ? body.replace(dm[0], '') : body).replace(/^[\s:：,，、]+/, '').trim();
    if (!content) return recallOrder(dateKey);
    return saveOrder(dm ? mdToISO(+dm[1], +dm[2]) : upcomingSundayISO(), content);
  }
  // 相容：「順序 …」開頭（無動詞）
  const orderMatch = trimmed.match(/^(?:敬拜)?順序[\s:：]*([\s\S]*)$/);
  if (orderMatch) return handleWorshipOrder(orderMatch[1].trim());

  // 會議記錄：寫/看 + 會議（日期可放前或後），bare「會議 …」也視為記錄
  if (['會議列表', '會議清單', '所有會議'].includes(trimmed)) return listMeetings();
  const mw = trimmed.match(/^(寫|記錄|看|查|叫|顯示)\s*會議(?:記錄)?[\s:：]*([\s\S]*)$/);
  if (mw) {
    const isView = /^(看|查|叫|顯示)/.test(mw[1]);
    const rest = mw[2].trim();
    if (isView) {
      const dm = rest.match(/(\d{1,2})\s*[\/月]\s*(\d{1,2})/);
      return recallMeeting(dm ? taipeiKey(mdToISO(+dm[1], +dm[2])) : null);
    }
    return handleMeeting(rest);
  }
  const meetingBare = trimmed.match(/^會議(?:記錄)?[\s:：]*([\s\S]*)$/);
  if (meetingBare) return handleMeeting(meetingBare[1].trim());

  // 主題式提醒（批次）
  if (['主題清單', '主題列表', '所有主題', '看主題', '看特會', '特會清單'].includes(trimmed)) return listThemes();
  const themeView = trimmed.match(/^看\s*(?:主題|特會)[\s:：]*([\s\S]+)$/);
  if (themeView) return viewTheme(themeView[1].trim());
  const themeDel = trimmed.match(/^刪(?:除)?\s*(?:主題|特會)[\s:：]*([\s\S]+)$/);
  if (themeDel) return confirmDeleteTheme(themeDel[1].trim());
  const themeMatch = trimmed.match(/^(?:主題|特會)[\s:：]+([\s\S]+)$/);
  if (themeMatch) return handleTheme(themeMatch[1]);

  // 全文搜尋
  if (/^(?:找|找筆記|找記錄|翻筆記|搜尋|搜索)$/.test(trimmed)) return noteSearch.HELP;
  const searchM = trimmed.match(/^(?:找筆記|找記錄|翻筆記|搜尋|搜索)[\s:：]*([\s\S]+)$/) || trimmed.match(/^找[\s:：]+([\s\S]+)$/);
  if (searchM) return handleSearch(searchM[1].trim());

  // 問答式查詢：用自己的記錄回答問句，跟關鍵字搜尋互補
  const askM = trimmed.match(/^(?:問|請問|問問)[\s:：]*([\s\S]+)$/);
  if (askM) return askQuestion(askM[1].trim());

  // 週報存檔：翻前幾週的回顧
  if (/^(?:週報|周報)(?:清單|列表)?$/.test(trimmed)) return listWeeklyReports();

  // 存圖模式：接下來傳的圖只存檔、不跑 AI 辨識
  if (/^存圖(?:模式)?$/.test(trimmed)) {
    const r = await setStoreImageMode();
    if (!r) return '📷 存圖模式開啟失敗，稍後再試試。';
    return `📷 存圖模式開了，接下來 ${r.minutes} 分鐘內傳的圖只會存檔，不跑辨識。\n可以連續傳很多張。要提前關掉就打「存圖結束」。`;
  }
  if (/^存圖(?:結束|關閉|取消)$/.test(trimmed)) {
    await clearStoreImageMode();
    return '📷 存圖模式關掉了，之後傳圖會照常辨識。';
  }

  // 詩歌資料庫
  if (trimmed === '詩歌庫' || trimmed === '歌庫') return listSongs();
  const songFind = trimmed.match(/^找歌[\s:：]*([\s\S]+)$/);
  if (songFind) return findSong(songFind[1].trim());
  const songAdd = trimmed.match(/^存歌[\s:：]+([\s\S]+)$/);
  if (songAdd) return addSong(songAdd[1].trim());

  // 敬拜順序範本
  if (trimmed === '範本' || trimmed === '範本清單') return listTemplates();
  const tplUse = trimmed.match(/^套範本[\s:：]*([\s\S]+)$/);
  if (tplUse) return useTemplate(tplUse[1].trim());
  const tplAdd = trimmed.match(/^存範本[\s:：]+([\s\S]+)$/);
  if (tplAdd) return addTemplate(tplAdd[1].trim());

  // 連結收藏箱
  if (trimmed === '收藏清單' || trimmed === '稍後讀') return listLinks();
  const linkAdd = trimmed.match(/^收藏[\s:：]*([\s\S]+)$/);
  if (linkAdd) return addLink(linkAdd[1].trim());
  if (isOn('links') && /^https?:\/\/\S+/.test(trimmed)) return addLink(trimmed);

  // 純時間回覆 → 嘗試補到最近一筆等待時間的提醒
  if (isPureTimeAnswer(trimmed)) {
    const attached = await tryAttachPendingTime(trimmed);
    if (attached) return attached;
  }

  // 前綴指令：筆記/待辦/提醒 + 內容 → 直接存，不繞 AI
  const prefixCmd = matchPrefixCommand(trimmed);
  if (prefixCmd) return handlePrefixSave(prefixCmd.type, prefixCmd.content);

  // Worship schedule commands
  if (trimmed === '服事表' || trimmed === '我的服事' || trimmed === '我的服事表') {
    return getMySchedule(process.env.WORSHIP_MY_NAME);
  }
  const worshipDateMatch = trimmed.match(/^(?:服事表?|服事)\s*(\d{1,2}[\/\-]\d{1,2})$|^(\d{1,2}[\/\-]\d{1,2})\s*服事表?$/);
  if (worshipDateMatch) {
    const dateStr = worshipDateMatch[1] || worshipDateMatch[2];
    return asCard(await getScheduleByDate(dateStr));
  }
  const worshipMonthMatch = trimmed.match(/^服事表?\s*(\d{1,2})\s*月份?$/) || trimmed.match(/^(\d{1,2})\s*月份?\s*服事表$/);
  if (worshipMonthMatch) return asCard(await getMyMonthSchedule(process.env.WORSHIP_MY_NAME, worshipMonthMatch[1]));

  if (isOn('themes') && isBulkSchedule(trimmed)) return handleBulkSchedule(trimmed);

  const rec = parseRecur(trimmed);
  if (rec) return handleRecurSave(trimmed, rec);

  // 開頭很像某個指令但沒對到格式：先跟你確認，不要默默存成筆記
  const typoGuess = findTypoCommand(trimmed);
  if (typoGuess) {
    return `🤔 是不是想打「${typoGuess}」開頭的指令？我看不太懂「${trimmed.slice(0, 12)}${trimmed.length > 12 ? '…' : ''}」，先跟你確認一下，沒有存成筆記。打「指令」可以看正確格式。`;
  }

  return handleSave(trimmed);
}

// 提醒到點時用的 Flex 卡片（含 完成／延後／改明天 按鈕）
// 「知道了」：只是讓小秘書知道你看到了，不改變事項本身（不完成、不延後）
function ackButton(id) {
  return { type: 'button', style: 'secondary', height: 'sm',
    action: { type: 'postback', label: '👌 知道了', data: `act=ack&id=${id}`, displayText: '知道了 👌' } };
}

function buildReminderFlex(note, opts = {}) {
  let time = formatTaipeiDate(note.due_date);
  // 只存了日期（沒有幾點）時，把文字裡寫的時段（例如 13:00–16:30）補在日期後面
  const range = extractTimeRange(note.content);
  if (time && range && !time.includes(':')) time += ` ${range}`;
  const isRecur = !!note.recur;
  const mins = note.due_date ? Math.round((new Date(note.due_date).getTime() - Date.now()) / 60000) : 0;
  const head = mins >= 1 ? `⏰ 快到了！約 ${mins} 分鐘後` : '⏰ 提醒到了！';
  const footerButtons = isRecur
    ? [
        { type: 'box', layout: 'horizontal', spacing: 'sm', contents: [
          { type: 'button', style: 'secondary', height: 'sm',
            action: { type: 'postback', label: '🛑 停止重複', data: `act=done&id=${note.id}`, displayText: '停止這個重複提醒 🛑' } },
          ackButton(note.id),
        ] },
      ]
    : [
        { type: 'box', layout: 'horizontal', spacing: 'sm', contents: [
          { type: 'button', style: 'primary', color: '#34c759', height: 'sm',
            action: { type: 'postback', label: '✅ 完成', data: `act=done&id=${note.id}`, displayText: '完成 ✅' } },
          ackButton(note.id),
        ] },
        { type: 'box', layout: 'horizontal', spacing: 'sm', contents: [
          { type: 'button', style: 'secondary', height: 'sm',
            action: { type: 'postback', label: '⏰ 延後1hr', data: `act=snooze&id=${note.id}`, displayText: '延後一小時 ⏰' } },
          { type: 'button', style: 'secondary', height: 'sm',
            action: { type: 'postback', label: '📅 明天', data: `act=tomorrow&id=${note.id}`, displayText: '改到明天 📅' } },
        ] },
      ];
  return {
    type: 'flex',
    altText: `⏰ 提醒：${note.content}`,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '16px',
        contents: [
          cards.chipRow(cards.tagChip(head, 'alert'), 'clock'),
          { type: 'text', text: note.content, size: 'xl', weight: 'bold', wrap: true, margin: 'md', ...linkAction(note.content) },
          ...(note.project ? [{ type: 'text', text: `🗂 ${note.project}`, size: 'sm', color: '#8e8e93' }] : []),
          ...(time ? [{ type: 'text', text: `🕐 ${time}`, size: 'sm', color: '#8e8e93' }] : []),
          ...(isRecur ? [{ type: 'text', text: `🔁 ${recurLabel(note.recur)}`, size: 'sm', color: '#5856d6' }] : []),
        ],
      },
      footer: {
        type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
        contents: [...linkButtons(note.content), ...footerButtons, ...claudeQueue.claudeRows(note),
          opts.voiceUrl ? cards.shareVoiceButton(note.content, opts.voiceUrl) : null,
          cards.shareButton([`⏰ ${note.content}`, time ? `🕐 ${time}` : ''].filter(Boolean).join('\n'), '📤 分享這則提醒', 'random'),
        ].filter(Boolean),
      },
    },
  };
}

// 處理 Flex 按鈕（postback）：完成 / 延後 / 改明天
async function handlePostback(dataStr, params) {
  await loadModules();
  const p = new URLSearchParams(dataStr || '');
  const run = p.get('run');
  if (run) return dispatch(run); // 按鈕直接執行查閱指令
  const help = p.get('help');
  if (help) return helpSection(help);
  const act = p.get('act');
  if (act === 'delproj') {
    const theme = p.get('theme');
    return theme ? deleteTheme(decodeURIComponent(theme)) : null;
  }
  if (act === 'songinfo') {
    const title = p.get('title');
    return title ? showSongInfo(decodeURIComponent(title)) : null;
  }
  if (act === 'songhist') {
    const title = p.get('title');
    return title ? showSongHistoryEntry(decodeURIComponent(title), p.get('idx')) : null;
  }
  if (act === 'todosbydate') {
    const date = p.get('date');
    return date ? handleTodosByDate(date) : null;
  }
  if (act === 'viewproj') {
    const theme = p.get('theme');
    return theme ? viewTheme(decodeURIComponent(theme)) : null;
  }
  if (act === 'usetpl') {
    const name = p.get('name');
    return name ? useTemplate(decodeURIComponent(name)) : null;
  }
  if (act === 'delmeeting') return p.get('b') ? deleteMeetingBatch(p.get('b')) : null;
  if (act === 'restoremeeting') return p.get('b') ? restoreMeetingBatch(p.get('b')) : null;
  if (act === 'delagenda') {
    const batch = p.get('b');
    if (!batch) return null;
    const { data, error } = await supabase.from('notes').delete()
      .eq('meta->>agenda_batch', batch).select('id');
    if (error) {
      console.error('delagenda error:', error);
      return '取消失敗，稍後再試試。';
    }
    const n = data ? data.length : 0;
    return n ? `🗑 已把 ${n} 筆從行事曆移除。` : '那批項目已經不在了。';
  }
  if (act === 'viewmeeting') {
    // 新的按鈕帶 id；date 是舊按鈕用的，聊天記錄裡的舊訊息還點得到，所以保留
    const mid = p.get('id');
    if (mid) return recallMeetingById(mid);
    const date = p.get('date');
    return date ? recallMeeting(date) : null;
  }
  if (act === 'alltomorrow') return pushTodayToTomorrow(p.get('d'));
  if (act === 'apply') return applyPending(p.get('k'));
  if (act === 'assignproj') return applyAssign(p.get('k'));
  if (act === 'assignone') return applyAssignOne(p.get('k'), p.get('i'));
  if (act === 'undoassign') return undoAssign(p.get('k'));
  const id = p.get('id');
  if (!act || !id) return null;

  if (act === 'restore') {
    const trashed = await getState(`trash:${id}`);
    if (!trashed) return '這筆已經復原過了，或是刪除超過一天、無法再復原。';
    const { error } = await supabase.from('notes').insert(trashed);
    if (error) return '這筆已經復原過了。';
    await setState(`trash:${id}`, null, 1);
    return `↩️ 已復原：${trashed.content}`;
  }

  const { data: rows } = await supabase.from('notes').select('*').eq('id', id).limit(1);
  const note = rows && rows[0];
  if (!note) return '這筆項目找不到了（可能已刪除）。';

  const now = new Date().toISOString();
  if (act === 'done') return markDoneWithUndo(note);
  if (act === 'undone') {
    await supabase.from('notes').update({ is_done: false, updated_at: now }).eq('id', id);
    return `↩️ 已改回未完成：${note.content}`;
  }
  if (act === 'notefull') return noteFullText(note);
  if (act === 'delnote') return deleteNoteWithUndo(note);
  if (act === 'toclaude' || act === 'notclaude') {
    if (!isOn('claude')) return disabledReply('claude');
    return act === 'toclaude' ? claudeQueue.handOff(note) : claudeQueue.takeBack(note);
  }
  if (act === 'ack') {
    await supabase.from('notes').update({ meta: { ...(note.meta || {}), acked_at: now }, updated_at: now }).eq('id', id);
    return `👌 收到！我也知道你知道了：${note.content}`;
  }
  if (act === 'snooze') {
    const due = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await supabase.from('notes').update({ due_date: due, is_reminded: false, updated_at: now }).eq('id', id);
    return `⏰ 好，1 小時後（${formatTaipeiDate(due)}）再提醒你：${note.content}`;
  }
  if (act === 'tomorrow') {
    const base = note.due_date ? new Date(note.due_date) : new Date();
    const due = new Date(base.getTime() + 24 * 60 * 60 * 1000).toISOString();
    await supabase.from('notes').update({ due_date: due, is_reminded: false, updated_at: now }).eq('id', id);
    return `📅 已改到明天這個時間：${note.content}\n⏰ ${formatTaipeiDate(due)}`;
  }
  // ── 存檔卡片的「下一步」按鈕：補時間／自選時間／加提前通知 ──
  if (act === 'setdue' || act === 'pickdue') {
    const due = act === 'setdue'
      ? resolveWhen(p.get('when'))
      : normalizeTaipeiISO(params && params.datetime);
    if (!due) return null;
    await supabase.from('notes').update({ due_date: due, is_reminded: false, updated_at: now }).eq('id', id);
    const warnings = await checkConflicts(due);
    return [buildUndoableReply(`⏰ 排好了：${note.content}\n${formatTaipeiDate(due)}`, id, buildNextStepRows({ ...note, due_date: due }, { voice: isOn('voice') })),
      ...(warnings.length ? [warnings.join('\n')] : [])];
  }
  if (act === 'voice') {
    if (!isOn('voice')) return disabledReply('voice');
    await supabase.from('notes').update({ meta: { ...(note.meta || {}), voice: true }, updated_at: now }).eq('id', id);
    return `🔊 好，到點時除了提醒卡片，我會再用語音唸給你聽：${note.content}\n（語音提醒是實驗功能，會多用一則推播額度）`;
  }
  if (act === 'lead') {
    const m = parseInt(p.get('m'), 10);
    if (!m || m < 1) return null;
    await supabase.from('notes').update({ remind_lead_minutes: m, updated_at: now }).eq('id', id);
    return `🔔 好，會提前${leadLabel(m)}通知你：${note.content}`;
  }
  if (act === 'recurset') {
    const freq = p.get('freq');
    // 選「每週」但還沒選星期幾：先顯示第二層選單，不寫資料庫
    if (freq === 'weekly' && p.get('wd') === null) return buildWeekdayPickerFlex(note);

    const { y, mo, d, wd: todayWd } = nowTaipeiParts();
    let recur, due;
    if (freq === 'daily') {
      recur = 'daily';
      due = taipeiToISO(y, mo, d, 9, 0);
      if (new Date(due).getTime() <= Date.now()) due = taipeiToISO(y, mo, d + 1, 9, 0);
    } else if (freq === 'weekly') {
      const targetWd = +p.get('wd');
      recur = `weekly:${targetWd}`;
      let delta = (targetWd - todayWd + 7) % 7;
      if (delta === 0) delta = 7;
      due = taipeiToISO(y, mo, d + delta, 9, 0);
    } else if (freq === 'monthly') {
      const interval = +p.get('interval') || 1;
      recur = `monthly:${d}:${interval}`;
      due = taipeiToISO(y, mo, d, 9, 0);
      if (new Date(due).getTime() <= Date.now()) due = taipeiToISO(y, mo + interval, d, 9, 0);
    } else {
      return null;
    }
    await supabase.from('notes').update({ due_date: due, recur, updated_at: now }).eq('id', id);
    return buildUndoableReply(buildRecurReply({ ...note, due_date: due, recur }), id);
  }
  return null;
}

// 處理圖片擷取結果：建立提醒並回覆
// 圖片辨識出來的每一類要存成什麼 type / 專案
const IMAGE_KIND_TARGET = {
  event: { type: 'reminder', project: null },
  receipt: { type: 'expense', project: '記帳' },
  board: { type: 'note', project: '會議記錄' },
  contact: { type: 'contact', project: '聯絡人' },
};

function formatAmount(n) {
  return typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('zh-TW') : null;
}

// 依類別組回覆文字。純函式，方便測試。
function buildImageReply(kind, created) {
  if (kind === 'receipt') {
    const lines = ['🧾 記帳完成：'];
    let total = 0;
    created.forEach(c => {
      const m = c.meta || {};
      const amt = formatAmount(m.amount);
      if (typeof m.amount === 'number' && Number.isFinite(m.amount)) total += m.amount;
      const parts = [m.merchant, amt ? `$${amt}` : '金額沒看清楚'].filter(Boolean);
      lines.push(`• ${parts.join(' ')}${m.category ? `（${m.category}）` : ''}`);
    });
    if (created.length > 1 && total > 0) lines.push(`合計 $${formatAmount(total)}`);
    return lines.join('\n');
  }

  if (kind === 'contact') {
    const lines = ['📇 聯絡人存好了：'];
    created.forEach(c => {
      const m = c.meta || {};
      lines.push(`• ${m.name || c.content}${m.org ? `｜${m.org}` : ''}${m.title ? `｜${m.title}` : ''}`);
      if (m.phone) lines.push(`　📞 ${m.phone}`);
      if (m.email) lines.push(`　✉️ ${m.email}`);
    });
    return lines.join('\n');
  }

  if (kind === 'board') {
    const todos = created.flatMap(c => (c.meta && Array.isArray(c.meta.todos) ? c.meta.todos : []));
    const lines = ['📋 會議記錄存好了。'];
    if (todos.length) {
      lines.push(`順便拆出 ${todos.length} 件待辦：`);
      todos.forEach(t => lines.push(`• ${t}`));
    }
    return lines.join('\n');
  }

  const lines = [`📸 從圖片幫你建立了 ${created.length} 個提醒：`];
  created.forEach(c => {
    lines.push(`• ${c.content}${c.due_date ? `（${formatTaipeiDate(c.due_date)}）` : '（沒抓到時間，回我時間就補上）'}`);
  });
  return lines.join('\n');
}

// 把一張圖登記成相簿裡的一筆記錄。
// 每張上傳的圖都一定要有一筆記錄指向它，否則檔案會變成沒人參照的孤兒，
// 相簿看不到、也刪不掉。
async function insertAlbumNote(imagePath, content = '存檔圖片') {
  const { data } = await supabase.from('notes').insert({
    raw_text: '[圖片]',
    type: 'note',
    project: ALBUM_PROJECT,
    content,
    meta: { image_path: imagePath },
    is_reminded: true,
    is_done: false,
  }).select().single();
  return data || null;
}

// 翻存檔的週報。週報是「那一週當下」的快照，過了就重新生不出來，
// 所以值得存下來，也值得有個地方翻。
async function listWeeklyReports(limit = 5) {
  const { data } = await supabase.from('notes').select('content, created_at')
    .eq('project', REPORT_PROJECT)
    .order('created_at', { ascending: false }).limit(limit);

  if (!data || data.length === 0) {
    return '📊 還沒有存檔的週報。每週五早上會自動產生一份，之後就能在這裡翻。';
  }
  const lines = [`📊 最近 ${data.length} 份週報`, ''];
  data.forEach((r, i) => {
    if (i > 0) lines.push('');
    lines.push(r.content);
  });
  return lines.join('\n');
}

// 「存圖」模式：只把圖存起來，不跑 AI 辨識
async function handleStoredImage(imagePath) {
  if (!imagePath) return '📷 圖片存檔失敗了，再傳一次試試。';
  const note = await insertAlbumNote(imagePath);
  const text = '📷 圖片存好了（沒有跑辨識）。\n可以到後台「相簿」看，或打「存圖結束」關掉存圖模式。';
  return note && note.id ? buildUndoableReply(text, note.id) : text;
}

async function handleImageEvents(ex, imagePath) {
  await loadModules();
  // 收據／白板辨識出來是要記帳、記會議的；那兩個功能沒開就只留圖，不建記錄
  if (ex && ex.found && ex.kind === 'receipt' && !isOn('expenses')) ex = { found: false, note: '這看起來是收據，不過「記帳」功能沒有開，所以只幫你存圖。' };
  if (ex && ex.found && ex.kind === 'board' && !isOn('meetings')) ex = { found: false, note: '這看起來是白板或會議記錄，不過「會議記錄」功能沒有開，所以只幫你存圖。' };
  // 辨識不出東西時，圖已經上傳了。這裡還是要建一筆記錄指向它，
  // 否則檔案留在 storage 卻沒有任何東西參照得到，相簿看不見也刪不掉。
  if (!ex || !ex.found || !Array.isArray(ex.items) || ex.items.length === 0) {
    const why = ex && ex.note ? ex.note : '我看了圖片，但沒讀到明確的時間/活動。';
    if (!imagePath) return `🖼 ${why}\n要記什麼直接打字告訴我就好～`;

    const note = await insertAlbumNote(imagePath);
    const text = `🖼 ${why}\n圖片先幫你存進相簿了，要記什麼直接打字告訴我～`;
    return note && note.id ? buildUndoableReply(text, note.id) : text;
  }

  const kind = IMAGE_KIND_TARGET[ex.kind] ? ex.kind : 'event';
  const target = IMAGE_KIND_TARGET[kind];

  const created = [];
  for (const it of ex.items) {
    if (!it || !it.content) continue;
    const { data } = await supabase.from('notes').insert({
      raw_text: '[圖片]',
      type: target.type,
      project: target.project,
      content: it.content,
      due_date: it.due_date || null,
      // 辨識出來的欄位之外，一併記住原圖位置，這樣相簿也看得到這張
      meta: imagePath ? { ...(it.meta || {}), image_path: imagePath } : (it.meta || null),
      is_reminded: kind !== 'event',
      is_done: false,
    }).select().single();
    created.push(data || it);
  }
  if (created.length === 0) return '🖼 沒能建立記錄，再試一次或直接打字告訴我。';

  // 白板拆出來的待辦另外存成 task，這樣早安簡報才看得到
  if (kind === 'board') {
    const todos = created.flatMap(c => (c.meta && Array.isArray(c.meta.todos) ? c.meta.todos : []));
    for (const t of todos) {
      if (typeof t !== 'string' || !t.trim()) continue;
      await supabase.from('notes').insert({
        raw_text: '[圖片]', type: 'task', content: t.trim(), is_reminded: true, is_done: false,
      });
    }
  }

  // 存檔失敗要講出來。不講的話圖片就這樣不見了，使用者以為有留底，
  // 之後翻相簿才發現沒有 —— 這種靜默失敗前面已經吃過好幾次虧了。
  const warn = imagePath ? '' : '\n⚠️ 這張圖沒能存進相簿（辨識結果有存好）。';
  const text = buildImageReply(kind, created) + warn;
  return created[0] && created[0].id ? buildUndoableReply(text, created[0].id) : text;
}

// 每日早安簡報：今日任務 + 逾期未完成 + 今日服事（若有）
// 早安簡報：Flex 清單版，提醒/待辦/逾期都可以直接點✅完成，不用再自己爬文字
async function handleMorning(opts = {}) {
  await loadModules();
  const header = opts.header || '☀️ 早安！新的一天開始了';
  const altPrefix = opts.altPrefix || '☀️ 早安簡報';
  const { y, mo, d } = nowTaipeiParts();
  const startOfDay = taipeiToISO(y, mo, d, 0, 0);
  const endOfDay = taipeiToISO(y, mo, d, 23, 59);
  const dateStr = new Date(startOfDay).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' });

  const { data: reminders } = await supabase.from('notes').select('*')
    .eq('type', 'reminder').eq('is_done', false)
    .gte('due_date', startOfDay).lte('due_date', endOfDay).order('due_date');
  const { data: tasks } = await supabase.from('notes').select('*')
    .eq('type', 'task').eq('is_done', false).order('created_at');
  const { data: overdue } = await supabase.from('notes').select('*')
    .in('type', ['reminder', 'task']).eq('is_done', false)
    .not('due_date', 'is', null).lt('due_date', startOfDay).order('due_date');

  // AI 開場白：一句話點出今天重點。失敗回 null，簡報照常顯示。
  const opener = await writeSummary('day', {
    dateStr,
    reminderCount: reminders ? reminders.length : 0,
    overdueCount: overdue ? overdue.length : 0,
    reminders: (reminders || []).map(r => r.content),
    tasks: (tasks || []).map(r => r.content),
    overdue: (overdue || []).map(r => r.content),
  });

  // 沒訂日期又放了好幾天的待辦，單獨挑出來問「還要做嗎？」，不要默默堆著
  const stale = pickStaleTasks(tasks);
  const staleIds = new Set(stale.map(n => n.id));
  // 逾期的已經有自己一張卡，待辦卡就不要再列一次
  const overdueIds = new Set((overdue || []).map(n => n.id));
  const freshTasks = (tasks || []).filter(n => !staleIds.has(n.id) && !overdueIds.has(n.id));

  let worship = '';
  try {
    if (!isOn('worship')) throw new Error('worship module off');
    const w = await getScheduleByDate(`${mo + 1}/${d}`, { suggestNearest: false });
    if (w && !w.startsWith('找不到') && !w.startsWith('日期格式')) worship = w;
  } catch (e) { /* ignore */ }

  // 第一張是「今日海報」：特大的日期＋一行總覽；後面每一類一張，左右滑動
  const { md, weekday } = cards.bigDate();
  const rn = (reminders || []).length;
  const tn = freshTasks.length;
  const on = (overdue || []).length;
  // 倒數日：最近的一兩個。查不到或出錯就當作沒有，簡報照常
  let countdownLines = [];
  try {
    const { data: cds } = await supabase.from('notes').select('*').eq('project', countdown.COUNTDOWN_PROJECT)
      .gte('due_date', startOfDay).order('due_date', { ascending: true }).limit(10);
    countdownLines = countdown.briefingLines(cds);
  } catch (e) { /* ignore */ }
  // Google 日曆今天的行程（有設 GOOGLE_ICAL_URL 才有；讀不到就當作沒有，簡報照常）
  const gcalLines = await require('./gcal').briefingLines();
  const counts = [rn && `${rn} 件提醒`, tn && `${tn} 件待辦`, on && `⚠️ 逾期 ${on} 件`].filter(Boolean);
  const name = cards.callName();
  const kicker = name && /早安/.test(header) ? `早安，${name}` : header;
  const shareLines = [`📅 ${md}（${weekday}）`];
  (reminders || []).slice(0, 8).forEach(r => shareLines.push(`・${new Date(r.due_date).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false }).replace(/^24:/, '00:')} ${r.content}`));
  freshTasks.slice(0, 8).forEach(t => shareLines.push(`・${t.content}`));
  const sc = cards.resolveScene('random');
  const cover = cards.bubble({
    body: [
      cards.poster({ kicker, big: md, bigSuffix: weekday, sub: counts.length ? counts.join('　') : '今天沒有待辦事項 🎉', pose: 'stretch', scene: sc }),
      ...(opener ? [{ type: 'text', text: opener, size: 'sm', wrap: true, color: '#3a3a3c', margin: 'md' }] : []),
      ...countdownLines.map(l => ({ type: 'text', text: l, size: 'sm', wrap: true, color: '#3a3a3c', margin: 'sm' })),
      ...gcalLines.map(l => ({ type: 'text', text: l, size: 'sm', wrap: true, color: '#3a3a3c', margin: 'sm' })),
      cards.brandLine('今日簡報'),
    ],
    footer: [shareLines.length > 1 ? cards.shareButton(shareLines.join('\n'), '📤 分享今天的行程', sc) : null],
  });

  const section = (title, kind, items, limit, hint) => (!items || items.length === 0 ? null : cards.bubble({
    body: [
      cards.tagChip(`${title}（${items.length}）`, kind),
      ...todoActionRows(items, limit),
      ...(items.length > limit ? [{ type: 'text', text: `…還有 ${items.length - limit} 筆，打「待辦」看全部`, size: 'xs', color: '#8e8e93' }] : []),
      ...(hint ? [{ type: 'text', text: hint, size: 'xs', color: '#8e8e93', wrap: true }] : []),
    ],
  }));

  return cards.flex(`${altPrefix}（${dateStr}）`, [
    cover,
    section('🔴 今天提醒', 'reminder', reminders, 6),
    section('⚠️ 逾期未完成', 'alert', overdue, 6),
    section('🟡 待辦', 'task', freshTasks, 6),
    section('🕸 放了好幾天，還要做嗎？', 'note', stale, 3, '不做了就點🗑，做完了點✅'),
    worship ? cards.bubble({ body: [cards.tagChip('⛪ 今天服事', 'brand'), { type: 'text', text: worship, size: 'sm', wrap: true, margin: 'md' }] }) : null,
  ]);
}

// ── 語音提醒（實驗）──
// 到點推播時，標了 meta.voice 的提醒多附一則語音。合成失敗就只送卡片，不能因此漏提醒。
async function buildVoiceFor(note) {
  await loadModules();
  if (!isOn('voice') || !note || !note.meta || !note.meta.voice) return null;
  const r = await makeVoiceMessage(note.content);
  if (r.error) { console.error(`voice reminder skipped (${r.stage}): ${r.error}`); return null; }
  return r.message;
}

// 「語音測試」：立刻合成一段語音，不用等提醒到點。失敗時講出卡在哪一步。
async function handleVoiceTest() {
  const r = await makeVoiceMessage('這是小秘書的語音測試，如果你聽得到，就代表語音提醒可以用了。');
  if (r.error) {
    return `🔊 語音測試失敗，卡在「${STAGE_LABEL[r.stage] || r.stage}」\n${r.error}`;
  }
  return [`🔊 語音測試（約 ${Math.round(r.message.duration / 1000)} 秒，${Math.round(r.bytes / 1024)}KB）\n聽得到嗎？聽不到或沒有播放鍵，請把這則訊息截圖給我。`, r.message];
}

// ── 晚上收工回顧 ──
// 每天晚上主動問一次：今天還有什麼沒做完、明天有什麼，並附「全部延到明天」。
// 今天沒有未完成、明天也沒事就不發（LINE 免費方案每月主動推播只有 200 則）。
function dayBoundsISO(dateKey) {
  const [y, m, d] = dateKey.split('-').map(Number);
  return { start: taipeiToISO(y, m - 1, d, 0, 0), end: taipeiToISO(y, m - 1, d, 23, 59) };
}

async function fetchOpenBetween(start, end) {
  const { data } = await supabase.from('notes').select('*')
    .in('type', ['task', 'reminder']).eq('is_done', false)
    .gte('due_date', start).lte('due_date', end).order('due_date');
  return data || [];
}

// 收工回顧最後一頁：明天的行程；項目裡有網址就能點，也有「開啟／複製」按鈕（卡片文字不能選取）
function buildTomorrowPage(tomorrowItems, tomorrowText) {
  if (!tomorrowItems.length) return null;
  return cards.bubble({
    body: [cards.tagChip(`📅 明天預告（${tomorrowItems.length}）`, 'task'),
      ...tomorrowItems.slice(0, 8).flatMap(n => [
        { type: 'text', text: `• ${formatTaipeiDate(n.due_date)} ${n.content}`, size: 'sm', wrap: true, color: '#3a3a3c', ...linkAction(n.content) },
        ...linkButtons(n.content),
      ])],
    footer: [cards.shareButton(`📅 明天的行程\n${tomorrowText}`, '📤 分享明天的行程', 'random')],
  });
}

async function handleEvening() {
  const { y, mo, d } = nowTaipeiParts();
  const todayKey = taipeiKey(taipeiToISO(y, mo, d, 12, 0));
  const tomorrowKey = taipeiKey(taipeiToISO(y, mo, d + 1, 12, 0));
  const today = dayBoundsISO(todayKey);
  const tomorrow = dayBoundsISO(tomorrowKey);

  const [todayOpen, tomorrowItems, { data: done }] = await Promise.all([
    fetchOpenBetween(today.start, today.end).then(rows => rows.filter(n => !n.recur)),
    fetchOpenBetween(tomorrow.start, tomorrow.end),
    supabase.from('notes').select('id').eq('is_done', true).gte('updated_at', today.start).lte('updated_at', today.end),
  ]);
  if (todayOpen.length === 0 && tomorrowItems.length === 0) return null;

  // 第一張是「收工海報」：特大的數字（還沒做完幾件，全做完就顯示完成幾件）；往右滑看細項
  const doneCount = done ? done.length : 0;
  const open = todayOpen.length;
  const { md, weekday } = cards.bigDate();
  // AI 收工小結：一句話。失敗回 null，回顧照常送出
  const closing = await writeSummary('evening', {
    dateStr: `${md}（${weekday}）`,
    doneCount,
    pendingCount: open,
    todayOpen: todayOpen.map(n => n.content),
    tomorrow: tomorrowItems.map(n => `${formatTaipeiDate(n.due_date)} ${n.content}`),
  });
  const cover = cards.bubble({
    body: [
      cards.poster({
        kicker: '🌙 收工回顧',
        big: open || doneCount,
        bigSuffix: open ? '件還沒做完' : '件完成 🎉',
        sub: open ? `今天完成 ${doneCount} 件` : '今天的都處理完了 👏',
        pose: open ? 'sleep' : 'thumbs',
        scene: open ? 'night' : 'done',
      }),
      ...(closing ? [{ type: 'text', text: closing, size: 'sm', wrap: true, color: '#3a3a3c', margin: 'md' }] : []),
      ...(tomorrowItems.length ? [{ type: 'text', text: `📅 明天有 ${tomorrowItems.length} 件事，往右滑看預告`, size: 'sm', color: '#3a3a3c', wrap: true, margin: 'md' }] : []),
      cards.brandLine(`${md}（${weekday}）`),
    ],
    footer: [open ? {
      type: 'button', style: 'primary', color: cards.C.green, height: 'sm',
      action: { type: 'postback', label: '📅 沒做完的全部延到明天', data: `act=alltomorrow&d=${todayKey}`, displayText: '沒做完的全部延到明天' },
    } : null],
  });
  const openPage = open ? cards.bubble({ body: [cards.tagChip(`還沒做完（${open}）`, 'alert'), ...todoActionRows(todayOpen, 6),
    ...(open > 6 ? [{ type: 'text', text: `…還有 ${open - 6} 筆，打「待辦」看全部`, size: 'xs', color: '#8e8e93' }] : [])] }) : null;
  const tomorrowText = tomorrowItems.slice(0, 8).map(n => `・${formatTaipeiDate(n.due_date)} ${n.content}`).join('\n');
  const tomorrowPage = buildTomorrowPage(tomorrowItems, tomorrowText);
  return cards.flex(open ? `🌙 收工回顧：還有 ${open} 件沒做完` : '🌙 收工回顧：今天的都處理完了', [cover, openPage, tomorrowPage]);
}

// 「全部延到明天」：那天還沒完成的待辦／提醒各往後一天（時間不變）
async function pushTodayToTomorrow(dateKey) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey || '')) return null;
  const { start, end } = dayBoundsISO(dateKey);
  const items = (await fetchOpenBetween(start, end)).filter(n => !n.recur);
  if (items.length === 0) return '那天沒有未完成的了 🎉';
  const now = new Date().toISOString();
  for (const n of items) {
    const due = new Date(new Date(n.due_date).getTime() + 24 * 60 * 60 * 1000).toISOString();
    await supabase.from('notes').update({ due_date: due, is_reminded: false, updated_at: now }).eq('id', n.id);
  }
  return `📅 已把 ${items.length} 件延到明天，今晚好好休息 🌙`;
}

// 由 api/cron/remind 每 5 分鐘呼叫：過了晚上 EVENING_HOUR 點且今天還沒發過，就發一次。
// EVENING_REVIEW=off 可關掉。沒有內容也記下今天已檢查，不用每 5 分鐘重查。
async function sendEveningReview(now = new Date()) {
  await loadModules();
  if (!isOn('evening')) return false;
  if (process.env.EVENING_REVIEW === 'off') return false;
  if (!isEveningWindow(taipeiPartsOf(now.toISOString()).hour, Number(process.env.EVENING_HOUR || 21))) return false;
  const key = `evening:${taipeiKey(now.toISOString())}`;
  if (await getState(key)) return false;
  await setState(key, { at: now.toISOString() }, 3 * 24 * 60);
  const card = await handleEvening();
  if (!card) return false;
  await require('./line').pushMessage(card);
  return true;
}

module.exports = { dispatch, buildReminderFlex, handlePostback, handleImageEvents, handleStoredImage, handleMorning, nextRecurDue, sendEveningReview, buildVoiceFor, finalizeStaleMeeting };

// 純函式（不碰資料庫），額外匯出給測試用，不影響上面主要的對外介面
module.exports._test = {
  extractUrls, extractLinks, linkLabel, linkButtons, linkAction, buildRestoreReply, todoActionRows, buildTomorrowPage, buildLinkCards, buildProjectCards, handleExamples,
  summarizeExpenses, markDoneWithUndo, handleMenu,
  noteLabel,
  describeChange,
  buildPickFlex,
  meetingTitle,
  buildImageReply,
  IMAGE_KIND_TARGET,
  parseDueDate,
  extractLeadMinutes,
  leadLabel,
  taipeiKey,
  parseSongEntry,
  songHeader,
  extractSongCandidates,
  titleAppearsInContent,
  findTypoCommand,
  parseRecur,
  nextRecurDue,
  recurLabel,
  splitEditCommand,
  extractActionItems,
  guessSkipReason,
  truncateLabel,
  isBulkSchedule,
  parseBulkSchedule,
  matchPrefixCommand,
  buildSaveReply,
  buildUndoableReply,
};
