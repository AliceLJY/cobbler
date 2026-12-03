import { truncate } from './templates.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 永久性错误(4xx 且不是 429):重试没用,调用方也据此判断要不要推进 offset / 补发
export function isPermanentTelegramError(error) {
  const status = Number(error?.telegramCode ?? error?.status);
  return status >= 400 && status < 500 && status !== 429;
}

async function callTelegram({ token, method, body }, opts = {}) {
  const { fetchImpl = fetch, retries = 3, baseDelayMs = 2000, timeoutMs = 15000 } = opts;
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const resBody = await res.json().catch(() => ({}));
      if (res.ok && resBody.ok) return resBody.result;
      lastErr = new Error(`tg-send: api not ok (${res.status}) ${resBody.description ?? ''}`);
      lastErr.status = res.status;
      lastErr.telegramCode = resBody.error_code;
    } catch (e) { lastErr = e; }
    if (isPermanentTelegramError(lastErr)) break;
    if (i < retries - 1) await sleep(baseDelayMs * 2 ** i);
  }
  throw lastErr;
}

const TG_TEXT_LIMIT = 4096;

// 条子不限单条字数(她要"有分量"的问题),于是这里兜住 Telegram 的 4096 硬限:
// 超了就按行拆成多条发,而不是让整条消息 400 失败 —— 那样她那天什么都收不到。
export function splitForTelegram(text, limit = TG_TEXT_LIMIT) {
  if (text.length <= limit) return [text];
  const parts = [];
  let buf = '';
  const flush = () => { if (buf) { parts.push(buf); buf = ''; } };
  for (const line of text.split('\n')) {
    if (line.length > limit) { // 单行就超限(极端长的一条问题):硬切,不丢字
      flush();
      for (let i = 0; i < line.length; i += limit) parts.push(line.slice(i, i + limit));
      continue;
    }
    if (buf.length + line.length + 1 > limit) flush();
    buf = buf ? `${buf}\n${line}` : line;
  }
  flush();
  return parts;
}

// preTail:消息结尾那段要作为代码块发(Telegram 给代码块配复制按钮,她点一下就复制走整段条子,2026-10-17)。
// JS 字符串下标本身就是 UTF-16 单位,正好是 Telegram entities 要的 offset/length。
// 消息被拆成多条时不加代码块(拆开的条子本来就没法一次复制),照旧按纯文本发,不让格式问题挡住送达。
// replyMarkup(决策卡的按钮)只挂在最后一段:返回值本来就是最后一段,调用方据此存 messageId 去改卡(2026-11-02)。
export async function sendTelegramMessage({ token, chatId, text, preTail, replyMarkup }, opts = {}) {
  if (!token || !chatId) throw new Error('tg-send: missing token/chatId');
  const parts = splitForTelegram(text);
  const usePre = parts.length === 1 && preTail && text.endsWith(preTail);
  let last;
  for (const [i, part] of parts.entries()) {
    const body = { chat_id: chatId, text: part };
    if (usePre) body.entities = [{ type: 'pre', offset: text.length - preTail.length, length: preTail.length }];
    if (replyMarkup && i === parts.length - 1) body.reply_markup = replyMarkup;
    last = await callTelegram({ token, method: 'sendMessage', body }, opts);
  }
  return last;
}

// 按钮的「收到」:客户端只转圈约 15 秒,所以只试一次、3 秒超时,不吃 callTelegram 默认的 3×15 秒重试。
export function answerCallback({ token, id, text }, opts = {}) {
  const body = { callback_query_id: id, ...(text ? { text } : {}) };
  return callTelegram({ token, method: 'answerCallbackQuery', body }, { retries: 1, timeoutMs: 3000, ...opts });
}

const EDIT_TEXT_LIMIT = 4000;

// 改卡永远带 reply_markup:不带的话旧按钮会留在原处;默认空键盘 = 去掉按钮。
// 「message is not modified」当成功;别的失败抛出,由调用方决定重试还是补发。
export async function editMessage({ token, chatId, messageId, text, replyMarkup = { inline_keyboard: [] } }, opts = {}) {
  const capped = text.length > EDIT_TEXT_LIMIT ? `${text.slice(0, EDIT_TEXT_LIMIT - 1)}…` : text;
  const body = { chat_id: chatId, message_id: messageId, text: capped, reply_markup: replyMarkup };
  try {
    return await callTelegram({ token, method: 'editMessageText', body }, { retries: 1, timeoutMs: 8000, ...opts });
  } catch (e) {
    if (/message is not modified/i.test(String(e?.message))) return true;
    throw e;
  }
}

export async function sendTelegramPhoto({ token, chatId, photo, caption }, opts = {}) {
  if (!token || !chatId) throw new Error('tg-send: missing token/chatId');
  return callTelegram({ token, method: 'sendPhoto', body: { chat_id: chatId, photo, caption } }, opts);
}

// 条子里印给她的路径要跟真正读的那个一致 —— launchd 两条 plist 都传了 COBBLER_HIPPO_DIR,
// 而调用点从不显式传第三个参数,写死默认值会让条子指向一个本机不存在的目录。
const DEFAULT_HIPPO_DIR = process.env.COBBLER_HIPPO_DIR || '~/knowledge-vault';

// 条子里的猜测按 claude-gen.js 的 FOLLOWUP_JUDGMENT_RULES 标成「(Cobbler 猜:…)」(2026-09-17)。
// 光在出题那头标还不够:她整段转给大模型,对方看到的仍是一句猜测,这一行告诉它别顺着答。
const COBBLER_GUESS_NOTE = '条子里若有「(Cobbler 猜:……)」,那是出题的 Cobbler 自己的猜测,不是我的判断,请独立判断,别顺着它答。';

// 条子正文:2026-10-17 起改成「追更」——Alice:「这种借鉴就是追更嘛,追完之后写回这个索引」。
// 之前条子问「前提哪里站不住」「当时靠什么支撑」,排障复盘统计 24 次知识扭蛋 100% 都改了 hippo,
// 而被改的页多数没有下游在用:问题本身在要求挑错。现在不再列模型出的问题,改成固定三步,默认结论「不用改」。
// 卡和"再要一次"的回复共用,避免漂移。整段作为代码块发:iPhone 上代码块没有复制按钮,轻点方框即整段复制(2026-10-22 Alice 实测)。
export function hippoFollowupBody(card, hippoDirDisplay = DEFAULT_HIPPO_DIR) {
  return [
    `知识扭蛋追更:请读 ${hippoDirDisplay}/wiki/${card.pageFile}(「${card.pageTitle}」),这是我以前研究过存下来的一页。`,
    '这是一次追更,不是挑错。按三步走:',
    '1. 来源有没有新动静:从这页的 frontmatter 和正文里找它借鉴的来源(仓库、文章、作者)。仓库看入库之后有没有新版本或重要提交,文章看作者有没有写后续。这页没有来源链接,就改查这个说法最近有没有新的讨论或反例。',
    '2. 我们还在不在用:这页的结论现在在我的系统里还在不在用(搜规则文件、skill、hippo 里引用它的页),有没有被别的方案取代。',
    '3. 默认结论是「不用改」:前两步都没有新东西,就回一句「没变化,不用改」结束,不要顺手改措辞、补内容。只有拿得出新证据(新版本号、新文章链接、已被取代的具体位置),才更新这一页,按 hippo-wiki 的扭蛋回写规约写回并装订。',
    '最后用一两句话告诉我结论。拿不准的标「不确定」,不要生造版本号和链接。',
  ].join('\n');
}

// 条子直接拼进卡里,不再等她回一句 —— 她每天都会去问,多一轮往返只是给它机会掉链。
export function formatHippoCardText(card, dateISO, hippoDirDisplay = DEFAULT_HIPPO_DIR) {
  const [, m, d] = dateISO.split('-');
  return [
    `🥚 知识扭蛋 · ${Number(m)}月${Number(d)}日`,
    '',
    `「${card.pageTitle}」`,
    '',
    card.body,
    '',
    `—— ${card.mutter}`,
    '',
    '━━━━━━━━━━',
    '轻点下面方框就整段复制,发给隔壁大个子:',
    '',
    hippoFollowupBody(card, hippoDirDisplay),
  ].join('\n');
}

// 她在 TG 回一句时重发一份(卡里已经带了,这是兜底)
export function formatFollowupText(card, hippoDirDisplay = DEFAULT_HIPPO_DIR) {
  return [
    '条子拿好,整段复制,发给隔壁随便哪个大个子:',
    '',
    hippoFollowupBody(card, hippoDirDisplay),
    '',
    `—— 我只管叼书,讲课是它们的事。`,
  ].join('\n');
}

// 条子直接拼进卡里,不再等她回一句 —— 她每天都会去问,多一轮往返只是给它机会掉链。
// 2026-09-19 起问题要求写短(3-5 条、一句话),正常远低于 4096;但写短靠 prompt 不靠截断,
// 所以这里仍不保证 ≤4096 —— 由 sendTelegramMessage 的 splitForTelegram 兜底拆条。
export function formatBookCardText(card, dateISO, ebookReader = DEFAULT_EBOOK_READER) {
  const [, m, d] = dateISO.split('-');
  const byline = [truncate(card.bookTitle, 40), card.bookAuthor].filter(Boolean).join(' · ');
  return [
    `📖 书堆扭蛋 · ${Number(m)}月${Number(d)}日`,
    '',
    `《${byline}》`,
    '',
    card.body,
    ...(card.quote ? ['', `"${card.quote}"`] : []),
    '',
    `—— ${card.mutter}`,
    '',
    '━━━━━━━━━━',
    ...(card.fallback
      ? ['(今天模型没写成条子,下面这组是兜底的通用问题,不针对这本书。)', '']
      : []),
    '轻点下面方框就整段复制,发给隔壁大个子:',
    '',
    bookFollowupBody(card, ebookReader),
  ].join('\n');
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

const DEFAULT_EBOOK_READER = 'python3 ~/Downloads/sync-bridge/scripts-bin/ebook-query.py read';

// 条子正文:mini 统一读书命令 + 问题清单 + 防编造要求。
// 每天自动推的卡和"再要一次"的回复共用这一份,避免两处漂移。
export function bookFollowupBody(card, ebookReader = DEFAULT_EBOOK_READER) {
  const qs = (card.followups ?? []).map((f, i) => `${i + 1}. ${f}`).join('\n');
  const anchor = card.quote ? ` --grep ${shellQuote(card.quote.slice(0, 40))} --context 8` : '';
  const command = `${ebookReader} --book ${shellQuote(card.bookDir)} --chapter 'FULL.md'${anchor}`;
  return [
    '电子书正式消费库只在 mini,不要读取 MacBook 同名目录。请先运行双机统一命令:',
    command,
    `输出路径应以 mini: 开头(书:《${card.bookTitle}》)。读完原文再逐条回答:`,
    '',
    qs,
    '',
    COBBLER_GUESS_NOTE,
    '逐条答,结合原文上下文,别泛泛。能给具体人名、书名、年份、研究名的地方就给;',
    '拿不准的明确标"不确定",不要生造文献——编一条我整份都不用。',
  ].join('\n');
}

// 她在 TG 回一句时重发一份(卡里已经带了,这是兜底)
export function formatBookFollowupText(card, ebookReader = DEFAULT_EBOOK_READER) {
  return [
    '条子拿好,整段复制,发给隔壁随便哪个大个子:',
    '',
    bookFollowupBody(card, ebookReader),
    '',
    `—— 我只管叼书,讲课是它们的事。`,
  ].join('\n');
}
