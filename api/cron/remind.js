const supabase = require('../../lib/supabase');
const { pushMessage } = require('../../lib/line');
const { buildReminderFlex, nextRecurDue, sendEveningReview, buildVoiceFor, finalizeStaleMeeting } = require('../../lib/commands');
const { cronAuth } = require('../../lib/cron-auth');
const { recordHeartbeat } = require('../../lib/heartbeat');
const { loadModules, isOn } = require('../../lib/modules');
const { sendWorshipEveReminder, sendWorshipWeeklyRoster, syncWorshipNotes } = require('../../lib/worship');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!cronAuth(req)) return res.status(401).json({ error: 'Unauthorized' });
  await recordHeartbeat('remind');

  // 服事前一晚提醒＋每週二早上推本週名單（服事表模組開著才發）；出錯不影響一般提醒
  try {
    await loadModules();
    if (isOn('worship')) {
      await sendWorshipEveReminder();
      await sendWorshipWeeklyRoster();
      await syncWorshipNotes();
    }
  } catch (err) {
    console.error('Worship eve reminder error:', err);
  }

  // 每週二早上通知週報資料好了（有設 BULLETIN_STATUS_URL 才會做）；出錯不影響一般提醒
  try {
    await require('../../lib/bulletin').sendBulletinStatus();
  } catch (err) {
    console.error('Bulletin status error:', err);
  }

  // Google 日曆（有設 GOOGLE_ICAL_URL 才會做）：行程開始前提醒；出錯不影響一般提醒
  try {
    await require('../../lib/gcal').sendGcalReminders();
  } catch (err) {
    console.error('Google calendar reminder error:', err);
  }

  // 倒數日每天早上推一則；出錯不影響一般提醒
  try {
    await require('../../lib/countdown').sendDailyCountdown();
  } catch (err) {
    console.error('Countdown push error:', err);
  }

  // 清掉超過保存期限的語音檔（每天一次）；出錯不影響一般提醒
  try {
    await require('../../lib/tts').cleanupOldVoice();
  } catch (err) {
    console.error('Voice cleanup error:', err);
  }

  // 會議模式忘了結束：閒置超過 1 小時就自動存起來並通知；出錯不影響一般提醒
  try {
    await loadModules();
    if (isOn('meetings')) {
      const stale = await finalizeStaleMeeting();
      if (stale) await pushMessage(stale);
    }
  } catch (err) {
    console.error('Meeting auto-finish error:', err);
  }

  // Claude 做完的事回 LINE 說一聲；出錯不影響一般提醒
  try {
    if (isOn('claude')) await require('../../lib/claude-queue').notifyDone();
  } catch (err) {
    console.error('Claude queue notify error:', err);
  }

  // 清掉過期的對話記憶（每天一次）；出錯不影響一般提醒
  try {
    await require('../../lib/memory').cleanupExpired();
  } catch (err) {
    console.error('Memory cleanup error:', err);
  }

  // 晚上收工回顧；出錯不影響一般提醒
  try {
    await sendEveningReview();
  } catch (err) {
    console.error('Evening review error:', err);
  }

  try {
    // 提前提醒：到點前 N 分鐘就發。每則可各自設定 remind_lead_minutes，
    // 沒設定的用系統預設（REMIND_LEAD_MINUTES，預設 5 分鐘）
    const defaultLeadMin = parseInt(process.env.REMIND_LEAD_MINUTES || '5', 10);
    // 用可能出現的最大提前量抓出候選（上限抓 7 天，涵蓋「提前N天」的用法）
    const MAX_LEAD_MIN = 7 * 24 * 60;
    const threshold = new Date(Date.now() + MAX_LEAD_MIN * 60 * 1000).toISOString();

    const { data: candidates, error } = await supabase
      .from('notes')
      .select('*')
      .in('type', ['reminder', 'task'])
      .lte('due_date', threshold)
      .not('is_reminded', 'is', true)
      .not('is_done', 'is', true)
      .not('due_date', 'is', null);

    if (error) throw new Error(`Supabase query error: ${error.message}`);

    const now = Date.now();
    const dueNotes = (candidates || []).filter((note) => {
      const leadMin = note.remind_lead_minutes != null ? note.remind_lead_minutes : defaultLeadMin;
      return new Date(note.due_date).getTime() - leadMin * 60 * 1000 <= now;
    });

    if (dueNotes.length === 0) {
      return res.status(200).json({ reminded: 0 });
    }

    for (const note of dueNotes) {
      const voice = await buildVoiceFor(note).catch(() => null);
      await pushMessage(voice ? [buildReminderFlex(note, { voiceUrl: voice.originalContentUrl }), voice] : buildReminderFlex(note));
      if (note.recur) {
        // 重複提醒：排下一次、保持未提醒狀態
        const next = nextRecurDue(note.recur, note.due_date);
        await supabase.from('notes').update({ due_date: next, is_reminded: false }).eq('id', note.id);
      } else if (note.meta && Array.isArray(note.meta.next_leads) && note.meta.next_leads.length) {
        // 還有下一次提醒（例如前 3 天提醒過，前 1 天再提醒一次）
        const [lead, ...rest] = note.meta.next_leads;
        await supabase.from('notes').update({ remind_lead_minutes: lead, is_reminded: false, meta: { ...note.meta, next_leads: rest } }).eq('id', note.id);
      } else {
        await supabase.from('notes').update({ is_reminded: true }).eq('id', note.id);
      }
    }

    return res.status(200).json({ reminded: dueNotes.length });
  } catch (err) {
    console.error('Cron remind error:', err);
    return res.status(500).json({ error: err.message });
  }
};
