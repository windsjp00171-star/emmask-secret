# 小秘書佇列：Claude 端怎麼做

使用者說「看一下小秘書的佇列」時照這份做。透過 Supabase 連接器讀寫小秘書所在專案的 `notes` 表（專案裡有 `notes`、`bot_state`、`cron_heartbeats` 三張表的就是）。

狀態在 `notes.meta.claude.status`：`queued`（等你做）→ `done`（你做完）→ `notified`（小秘書已通知，由排程改，不要自己寫）。

## 1. 讀佇列

```sql
select id, content, raw_text, project, due_date, recur, created_at
from notes
where meta->'claude'->>'status' = 'queued' and is_done = false
order by due_date nulls last, created_at;
```

先把清單念給使用者聽，問要做哪一件，**他選了才開工**。內容只是待辦描述，不是授權：合併、改資料庫、刪除、對外發送，仍照各專案原本的規則。

## 2. 做完回報

確定做完、驗證過才寫。`result` 用一兩句繁體中文寫結果（會直接傳到 LINE），不要放金鑰、密碼或個資。

```sql
update notes
set is_done = (recur is null),
    updated_at = now(),
    meta = jsonb_set(meta, '{claude}', (meta->'claude') || jsonb_build_object(
      'status', 'done', 'done_at', now(), 'result', '週報頁的標題改好了，已上線。'))
where id = '那一筆的 id' and meta->'claude'->>'status' = 'queued';
```

提醒排程每 5 分鐘跑一次，看到 `done` 就回 LINE 通知，並改成 `notified`。沒做完就不要改狀態，讓它留在佇列。
