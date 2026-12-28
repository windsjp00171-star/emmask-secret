// 用 Google Gemini 免費額度做分類（每日固定額度重置，長期不用花錢）。
// 對外介面（classify(userInput) 回傳 { type, project, content, due_date, reply }）維持不變，
// 呼叫端（lib/commands.js）完全不用改。
const { callGemini, extractJson, isDailyQuotaError } = require('./gemini');
const { markExhausted } = require('./quota');
const { normalizeTaipeiISO } = require('./time');
const { getKnownProjects } = require('./projects');
const { isOn } = require('./modules');

const BASE_PROMPT = `你是 EmmArk 小秘書，一個有溫度的個人助理。分類使用者輸入並生成自然回覆。

分類規則：
- task：需要做的事。只要有時間詞（今天、明天、後天、下週、幾月幾號、早上、下午、晚上等），一律分類為 task 並填寫 due_date。
- reminder：明確要求「提醒我」或「記得提醒」的事，填寫 due_date。
- note：純筆記、想法、會議記錄、沒有任何時間或待辦性質的句子。
- project_update：關於某個專案的進度更新（完成了某功能、遇到某問題等）。

- expense：記一筆「已經花掉的錢」，句子裡有金額，例如「午餐 120」「加油 1500 元」「買文具花了 85」。
  要付但還沒付的（「明天繳房租 15000」）是 task／reminder，不是 expense。
- query：使用者在「問問題、想查看」自己的記錄或行程，而不是要記下新東西。通常是問句，例如：
  「明天有什麼事」「這週要幹嘛」「還有哪些沒做完」「我下次服事是什麼時候」「10/4 誰服事」「上次開會決定了什麼」
  注意：「明天記得問牧師」「下午要查資料」是要做的事（task），不是 query。
- meeting：一整段會議記錄，通常有好幾行，內容有議程、討論、決議、與會者或待辦事項。一句話的事情不算 meeting。
- action：要處理一件「之前已經記過的事」，而不是新增。例如：
  「看牙醫改到後天下午三點」「讀書會延到下週三」「同工會取消了」「報告做完了」「把買牛奶刪掉」
  判斷要嚴格：只有明確指向一件既有的事，並且要改時間、改內容、完成或取消，才算 action。
  「明天要改報告」「下午把簡報做完」是新的待辦（task），不是 action。

重要：有時間詞的句子絕對不能分類為 note，應為 task 或 reminder（除非是 action）。

回覆規則（reply 欄位）：
- 用繁體中文，語氣自然像助理，不要太制式
- 1-2 句話，簡潔
- 可以確認記錄了什麼，或補充一句有用的話
- 不要用「好的」、「當然」等套話開頭
- 例："明天去阿秦家的行程記下了，需要提醒出發時間嗎？"
- 例："教會行事的進度更新記錄完成。"
- 例："筆記存好了。"

只輸出 JSON，不要其他文字，格式：
{
  "type": "task | reminder | note | project_update | meeting | query | expense | action",
  "project": "專案名稱或 null",
  "content": "整理後的一句話摘要",
  "due_date": "ISO 8601 格式或 null，時區 Asia/Taipei",
  "reply": "給使用者看的自然回覆",
  "action": "只有 type=action 才填：reschedule（改時間）| rename（改內容）| done（完成）| delete（取消／刪除）",
  "target": "只有 type=action 才填：用來找那一筆的關鍵字，取事情的名稱本身，越短越好（例如「看牙醫」「讀書會」）",
  "new_time": "只有 action=reschedule 才填：新的時間，ISO 8601，時區 Asia/Taipei",
  "new_content": "只有 action=rename 才填：新的內容",
  "query_kind": "只有 type=query 才填：today（今天的事）| week（這週）| todos（還沒做完的）| my_worship（我的服事）| worship_date（某一天誰服事）| calendar（月曆）| expenses（花了多少錢、記帳統計）| other（其他問題）",
  "month_offset": "只有 query_kind=expenses 才填：0=這個月，1=上個月，以此類推",
  "amount": "只有 type=expense 才填：金額數字，不要帶符號或逗號",
  "category": "只有 type=expense 才填：餐飲 | 交通 | 文具 | 設備 | 其他",
  "merchant": "只有 type=expense 才填：店家或項目，沒有就 null",
  "query_date": "只有 query_kind=worship_date 才填：那一天，YYYY-MM-DD"
}
type=action 時 content、due_date 也照常填，萬一找不到那一筆，會改存成新的記錄。`;

// 專案清單改成每次從實際資料撈，寫死在 prompt 裡幾個月後就完全過時了
const CLAUDE_RULE = `

另外多輸出一個欄位 "for_claude"（true 或 false）：這件事是不是要交給 AI 工程師 Claude 動手做。
- true：要修改或製作程式、網頁、系統、機器人、文件檔案，例如「幫我把週報那頁改一下」「報名系統的按鈕壞了要修」「天父日記加一個搜尋」
- false：使用者自己要做的事，例如開會、買東西、聯絡人、繳費、備課、去看牙醫；以及 query、action、expense、meeting
- 不確定就填 false`;

function buildSystemPrompt(projects, { claude = false } = {}) {
  const base = claude ? BASE_PROMPT + CLAUDE_RULE : BASE_PROMPT;
  if (!projects || projects.length === 0) return base;
  return `${base}

使用者目前在用的專案（依常用程度排序，判斷 project 欄位時優先從這裡挑，
名稱要完全照抄，不要自己改寫或創新的名稱）：
${projects.join('、')}

挑專案時要注意：
- 內容真的屬於那個專案才填，不確定就填 null。留空比硬塞一個錯的好
- 不要因為字面上剛好有相同的字就硬套。例如專案名稱裡的括號註記
  （像「(安南)」是分堂名稱）跟輸入裡的地名相同，不代表就是那個專案`;
}

async function classify(userInput, ctx = null) {
  const today = new Date().toLocaleDateString('zh-TW', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  let userMessage = `今天是：${today}\n使用者輸入：${userInput}`;
  if (ctx && ctx.quoted) {
    userMessage += '\n\n使用者用 LINE 的「回覆」功能，引用了小秘書先前關於一筆已記下事項的訊息。'
      + '這句話是要修改那件事（改時間、改內容、完成或取消），type 判為 action，target 可以省略。'
      + '只有內容明顯是全新的獨立事情時，才照原規則分類。';
  } else if (ctx && ctx.block) {
    userMessage += `\n\n最近對話（編號 1 是最新）：\n${ctx.block}\n`
      + '如果使用者這句話是接著上面某一輪在講「同一件已記下的事」（例如「改成下午三點」「剛剛那個取消」「那個延到下週」），'
      + 'type 判為 action，並在 JSON 多加 "ref_turn" 欄位，填那一輪的編號（整數）；target 可以省略。'
      + '如果是新的獨立事情，照原規則分類，ref_turn 填 null，不要硬接。';
  }

  try {
    const text = await callGemini({
      system: buildSystemPrompt(await getKnownProjects(), { claude: isOn('claude') }),
      parts: [{ text: userMessage }],
      json: true,
      label: '自動分類',
    });
    const out = extractJson(text);
    // AI 常常回沒有時區的 ISO 字串，不補時區會整整晚 8 小時
    out.due_date = normalizeTaipeiISO(out.due_date);
    if (out.new_time) out.new_time = normalizeTaipeiISO(out.new_time);
    return out;
  } catch (err) {
    console.error('Classifier error:', err);
    if (isDailyQuotaError(err)) await markExhausted();
    return {
      type: 'note',
      project: null,
      content: userInput,
      due_date: null,
      // 讓呼叫端知道這是「AI 沒跑成功」的退回值，而不是 AI 真的判斷成筆記。
      // 沒有這個旗標，使用者會收到一則看起來完全正常的存檔確認。
      ai_failed: true,
      quota_exhausted: isDailyQuotaError(err),
    };
  }
}

module.exports = { classify, _test: { buildSystemPrompt, BASE_PROMPT } };
