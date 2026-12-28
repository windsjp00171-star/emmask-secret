// 交給 Claude：小秘書只負責「排隊」和「做完回報」，不會自己叫 Claude 開工（避免默默燒額度）。
//
// 狀態放在 notes.meta.claude，不需要改資料表：
//   queued（等 Claude 做）→ done（Claude 做完、寫上 result）→ notified（已回 LINE 通知）
// Claude 那一端怎麼讀、怎麼回報，見 docs/claude-queue.md。
const supabase = require('./supabase');
const { isOn } = require('./modules');
const { getState, setState, clearState } = require('./botstate');

const LAST_KEY = 'claude_last';
const LAST_TTL_MIN = 10; // 「不是」只對剛剛那一筆有效，隔太久就當一般訊息
const LIST_LIMIT = 10;
const NOT_CLAUDE_RE = /^(不是|不對|不用|我自己做|不是給\s*claude的?)[。.!！]?$/i;

const isQueued = note => Boolean(note && note.meta && note.meta.claude && note.meta.claude.status === 'queued');
const queuedMeta = (meta, now = new Date()) => ({ ...(meta || {}), claude: { status: 'queued', queued_at: now.toISOString() } });

function button(label, act, id) {
  return {
    type: 'box', layout: 'horizontal', spacing: 'sm',
    contents: [{
      type: 'button', style: 'secondary', height: 'sm', flex: 1,
      action: { type: 'postback', label, data: `act=${act}&id=${id}`, displayText: label },
    }],
  };
}

// 卡片上的一排按鈕：還沒交辦的給「交給 Claude」，已經在排隊的給「不是，我自己做」
function claudeRows(note) {
  if (!isOn('claude') || !note || !note.id) return [];
  if (isQueued(note)) return [button('↩️ 不是，我自己做', 'notclaude', note.id)];
  return ['task', 'reminder'].includes(note.type) ? [button('🤖 交給 Claude', 'toclaude', note.id)] : [];
}

const rememberLast = id => setState(LAST_KEY, { id }, LAST_TTL_MIN);

async function handOff(note) {
  const { error } = await supabase.from('notes')
    .update({ meta: queuedMeta(note.meta), updated_at: new Date().toISOString() }).eq('id', note.id);
  if (error) {
    console.error('claude handOff error:', error);
    return '交給 Claude 沒成功，稍後再試試。';
  }
  await rememberLast(note.id);
  return `🤖 這筆丟給 Claude 了：${note.content}\n要開工時，跟 Claude 說「看一下小秘書的佇列」。`;
}

async function takeBack(note) {
  if (!isQueued(note)) return `這筆不在 Claude 的佇列裡：${note.content}`;
  const { claude, ...rest } = note.meta;
  const { error } = await supabase.from('notes')
    .update({ meta: rest, updated_at: new Date().toISOString() }).eq('id', note.id);
  if (error) {
    console.error('claude takeBack error:', error);
    return '改回來沒成功，稍後再試試。';
  }
  await clearState(LAST_KEY);
  return `↩️ 好，這筆留給你自己做：${note.content}`;
}

// 剛交辦完回一句「不是」→ 收回那一筆。不是在講這件事就回 null，照一般訊息處理。
async function handleNotClaude(text) {
  if (!NOT_CLAUDE_RE.test(text)) return null;
  const last = await getState(LAST_KEY);
  if (!last) return null;
  const { data } = await supabase.from('notes').select('*').eq('id', last.id).limit(1);
  const note = data && data[0];
  return isQueued(note) ? takeBack(note) : null;
}

async function listQueue() {
  const { data, error } = await supabase.from('notes').select('*')
    .eq('meta->claude->>status', 'queued').eq('is_done', false).order('created_at');
  if (error) {
    console.error('claude listQueue error:', error);
    return '佇列讀取失敗，稍後再試試。';
  }
  if (!data || !data.length) return '🤖 Claude 的佇列是空的。';
  return [
    `🤖 等 Claude 做的有 ${data.length} 件`,
    ...data.slice(0, LIST_LIMIT).map((n, i) => `${i + 1}. ${n.content.split('\n')[0]}${n.project ? `（${n.project}）` : ''}`),
    ...(data.length > LIST_LIMIT ? [`…還有 ${data.length - LIST_LIMIT} 件`] : []),
    '',
    '要開工時，跟 Claude 說「看一下小秘書的佇列」。',
  ].join('\n');
}

// 掛在提醒排程：Claude 標成 done 的，回 LINE 說一聲
async function notifyDone() {
  const { data, error } = await supabase.from('notes').select('*').eq('meta->claude->>status', 'done').limit(5);
  if (error) throw new Error(`claude notifyDone: ${error.message}`);
  let sent = 0;
  for (const note of data || []) {
    const save = status => supabase.from('notes')
      .update({ meta: { ...note.meta, claude: { ...note.meta.claude, status } } }).eq('id', note.id);
    // 先記再發：記不起來就不發，不然每 5 分鐘會重複發一則
    const { error: saveError } = await save('notified');
    if (saveError) {
      console.error('claude notifyDone save error:', saveError);
      continue;
    }
    const { result } = note.meta.claude;
    try {
      await require('./line').pushMessage([`✅ Claude 做完了：${note.content.split('\n')[0]}`, result && String(result).slice(0, 1000)].filter(Boolean).join('\n'));
      sent += 1;
    } catch (err) {
      // LINE 明確拒收才重來；逾時可能其實送到了，重來會變成兩則
      if (err.statusCode) await save('done');
      throw err;
    }
  }
  return sent;
}

module.exports = { isQueued, queuedMeta, claudeRows, rememberLast, handOff, takeBack, handleNotClaude, listQueue, notifyDone };
