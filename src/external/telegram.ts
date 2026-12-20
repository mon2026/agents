import { ServiceError } from "../engineering";
import { telegramMissing, type ExternalEnv } from "./config";
import { missingMessage } from "./limits";

/** Telegram Bot API 客户端。凭据只从 Worker secret 读取，不写进提示词。 */

export interface TelegramKeyboardButton {
  text: string;
  data: string;
}

export interface TelegramChat {
  id: number;
}

export interface TelegramUser {
  id: number;
}

export interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export function telegramApiUrl(env: ExternalEnv, method: string): string {
  return `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;
}

function configError(action: string, env: ExternalEnv): ServiceError {
  return new ServiceError(
    `${missingMessage(action, telegramMissing(env))}请在 Cloudflare dashboard 打开 Worker virtual-software-company 的 Settings → Variables and Secrets，添加 secret TELEGRAM_BOT_TOKEN。令牌在 Telegram 里找 @BotFather 发 /newbot 创建机器人后签发。`,
    409,
  );
}

async function callTelegram<T>(
  env: ExternalEnv,
  method: string,
  payload: Record<string, unknown>,
  fetcher: typeof fetch,
): Promise<T> {
  const res = await fetcher(telegramApiUrl(env, method), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  let body: { ok?: boolean; result?: T; description?: string } = {};
  try {
    body = raw ? (JSON.parse(raw) as typeof body) : {};
  } catch {
    body = { description: raw.slice(0, 200) };
  }
  if (!res.ok || !body.ok) {
    throw new ServiceError(`Telegram ${method} 失败（${res.status}）：${body.description || raw.slice(0, 200)}`, 502);
  }
  return body.result as T;
}

/** 给绑定群发消息；buttons 非空时附内联键盘（每行一组批准/拒绝按钮）。 */
export async function sendTelegramMessage(input: {
  env: ExternalEnv;
  chatId: string;
  text: string;
  buttons?: TelegramKeyboardButton[][];
  fetcher?: typeof fetch;
}): Promise<{ messageId: number }> {
  if (telegramMissing(input.env).length) throw configError("Telegram 通知", input.env);
  const result = await callTelegram<{ message_id: number }>(
    input.env,
    "sendMessage",
    {
      chat_id: input.chatId,
      text: input.text,
      ...(input.buttons?.length
        ? { reply_markup: { inline_keyboard: input.buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } }
        : {}),
    },
    input.fetcher ?? fetch,
  );
  return { messageId: result.message_id };
}

/** 回应按钮点击（Telegram 会在 CEO 客户端弹提示）。 */
export async function answerTelegramCallbackQuery(input: {
  env: ExternalEnv;
  callbackQueryId: string;
  text: string;
  fetcher?: typeof fetch;
}): Promise<void> {
  if (telegramMissing(input.env).length) throw configError("Telegram 回应", input.env);
  await callTelegram<boolean>(
    input.env,
    "answerCallbackQuery",
    { callback_query_id: input.callbackQueryId, text: input.text.slice(0, 200) },
    input.fetcher ?? fetch,
  );
}

/** 注册 webhook；secret_token 由 Telegram 在每次推送时回传，回调端点据此验证。 */
export async function setTelegramWebhook(input: {
  env: ExternalEnv;
  url: string;
  secret: string;
  fetcher?: typeof fetch;
}): Promise<{ url: string; pendingUpdateCount: number }> {
  if (telegramMissing(input.env).length) throw configError("Telegram webhook 注册", input.env);
  return callTelegram(input.env, "setWebhook", {
    url: input.url,
    secret_token: input.secret,
    allowed_updates: ["message", "callback_query"],
  }, input.fetcher ?? fetch);
}

export async function getTelegramWebhookInfo(input: {
  env: ExternalEnv;
  fetcher?: typeof fetch;
}): Promise<{ url: string; pending_update_count: number; last_error_message?: string }> {
  if (telegramMissing(input.env).length) throw configError("Telegram webhook 查询", input.env);
  return callTelegram(input.env, "getWebhookInfo", {}, input.fetcher ?? fetch);
}
