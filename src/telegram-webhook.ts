import { getAgentByName } from "agents";
import { DECISION_TITLES, type DecisionId } from "./domain/types";
import {
  answerTelegramCallbackQuery,
  sendTelegramMessage,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramUpdate,
} from "./external/telegram";

/** Telegram webhook：CEO 群消息走 Main，按钮走和 console 完全相同的拍板门禁。 */

export const TELEGRAM_BIND_CHAT_KEY = "telegram_chat_id";
export const TELEGRAM_CEO_USER_KEY = "telegram_user_id";

/** setWebhook 用的 secret_token；不单独配置时复用 CEO_TOKEN，回调据此验证请求确实来自 Telegram。 */
export function telegramWebhookSecret(env: Env): string | null {
  return env.TELEGRAM_WEBHOOK_SECRET || env.CEO_TOKEN || null;
}

export async function handleTelegramWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "只支持 POST" }, { status: 405 });
  const expected = telegramWebhookSecret(env);
  const given = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!expected || given !== expected) return Response.json({ error: "webhook secret_token 不对" }, { status: 401 });
  if (!env.TELEGRAM_BOT_TOKEN) {
    return Response.json(
      {
        error:
          "服务端未配置 TELEGRAM_BOT_TOKEN。请在 Telegram 找 @BotFather 创建机器人，把令牌配到 Cloudflare dashboard 里 Worker virtual-software-company 的 Settings → Variables and Secrets（secret TELEGRAM_BOT_TOKEN），再调用 /api/telegram/setup 注册 webhook。",
      },
      { status: 503 },
    );
  }
  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return Response.json({ ok: true });
  }
  try {
    await processUpdate(update, env);
  } catch (err) {
    // 处理失败也回 200：Telegram 对非 2xx 会反复重推，容易刷屏；错误进日志观察。
    console.error(JSON.stringify({ msg: "telegram webhook error", error: String(err) }));
  }
  return Response.json({ ok: true });
}

async function processUpdate(update: TelegramUpdate, env: Env): Promise<void> {
  if (update.message?.text) await handleMessage(update.message, env);
  else if (update.callback_query) await handleCallback(update.callback_query, env);
}

/** 绑定群：TELEGRAM_CHAT_ID secret 优先，否则用 /bind 首次绑定的群。 */
async function boundChatId(env: Env): Promise<string | null> {
  const hq = await getAgentByName(env.CompanyAgent, "hq");
  return env.TELEGRAM_CHAT_ID ?? (await hq.getSetting(TELEGRAM_BIND_CHAT_KEY)) ?? null;
}

async function handleMessage(message: TelegramMessage, env: Env): Promise<void> {
  const chatId = String(message.chat.id);
  const fromId = message.from ? String(message.from.id) : "";
  const text = (message.text ?? "").trim();

  if (text.startsWith("/bind") || text.startsWith("/start")) {
    await handleBind(chatId, fromId, env, text.startsWith("/start"));
    return;
  }

  const bound = await boundChatId(env);
  if (!bound || chatId !== bound) return; // 其他 chat 一律忽略

  const m = /^@([a-z0-9-]+)\s+([\s\S]+)$/.exec(text);
  const hq = await getAgentByName(env.CompanyAgent, "hq");
  const projects = await hq.list();
  let slug = m?.[1];
  const body = (m ? m[2] : text).trim();
  if (!slug) {
    const latest = [...projects].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (!latest) {
      await sendTelegramMessage({ env, chatId, text: "还没有项目。请先在 CEO 控制台提交想法。" });
      return;
    }
    slug = latest.slug;
  }
  if (!projects.some((p) => p.slug === slug)) {
    await sendTelegramMessage({ env, chatId, text: `没有项目 ${slug}。` });
    return;
  }
  const r = await (await getAgentByName(env.ProjectAgent, slug)).talkToMain(body);
  await sendTelegramMessage({
    env,
    chatId,
    text: r.ok ? `【${slug}】Main：${r.value.reply}` : `【${slug}】Main 没能回复：${r.error}`,
  });
}

/**
 * /bind 绑定与换绑；/start 只打招呼，不改变绑定（防止 CEO 打开机器人私聊时被自动 /start 意外换绑）。
 * 优先级：TELEGRAM_CHAT_ID secret 已设时以 secret 为准，/bind 不能换绑；
 * 未设时 /bind 首次可绑定任意群，之后只有已记录的 CEO 用户能换绑到新群，其他用户一律拒绝。
 */
async function handleBind(chatId: string, fromId: string, env: Env, isStart: boolean): Promise<void> {
  const hq = await getAgentByName(env.CompanyAgent, "hq");
  const storedChat = await hq.getSetting(TELEGRAM_BIND_CHAT_KEY);
  const ceoUser = await hq.getSetting(TELEGRAM_CEO_USER_KEY);
  const bound = env.TELEGRAM_CHAT_ID ?? storedChat;
  const say = (text: string) => sendTelegramMessage({ env, chatId, text });
  const confirmAndCatchUp = async (text: string) => {
    await say(text);
    // 补推已有项目的待批事项（notifyTelegramPending 自己会去重）。
    for (const p of (await hq.list()).slice(0, 10)) {
      await (await getAgentByName(env.ProjectAgent, p.slug)).notifyTelegramPending();
    }
  };

  if (isStart) {
    // /start 只打招呼，不改变绑定（避免 CEO 打开机器人私聊时被自动 /start 意外换绑）。
    if (!bound || chatId === bound) {
      return void (await say(
        bound
          ? "本群已绑定为 CEO 通知群。有待批事项会推到这里；换群请由 CEO 在新群发 /bind。"
          : "你好！把机器人拉进 CEO 群后，由 CEO 在群里发 /bind 绑定本群。",
      ));
    }
    return void (await say("本群未绑定。只有绑定的 CEO 能换绑：请让 CEO 在本群发 /bind。"));
  }

  if (env.TELEGRAM_CHAT_ID) {
    if (chatId === env.TELEGRAM_CHAT_ID) {
      if (ceoUser && fromId !== ceoUser) return void (await say("只有绑定的 CEO 能更改绑定。"));
      if (fromId) await hq.setSetting(TELEGRAM_CEO_USER_KEY, fromId);
      return void (await confirmAndCatchUp("已确认本群（TELEGRAM_CHAT_ID 指定）为 CEO 通知群，按钮批准只认本群里绑定的 CEO 用户。"));
    }
    return void (await say("绑定由 TELEGRAM_CHAT_ID secret 指定，/bind 不能换绑；要换群请更新该 secret。"));
  }

  if (!storedChat) {
    await hq.setSetting(TELEGRAM_BIND_CHAT_KEY, chatId);
    if (fromId) await hq.setSetting(TELEGRAM_CEO_USER_KEY, fromId);
    return void (await confirmAndCatchUp("已绑定本群为 CEO 通知群，按钮批准只认本群里绑定的 CEO 用户。有待批事项时会推到这里。"));
  }

  if (chatId === storedChat) {
    if (ceoUser && fromId !== ceoUser) return void (await say("只有绑定的 CEO 能更改绑定。"));
    if (fromId) await hq.setSetting(TELEGRAM_CEO_USER_KEY, fromId);
    return void (await confirmAndCatchUp("本群已是 CEO 通知群。"));
  }

  if (fromId && ceoUser && fromId === ceoUser) {
    await hq.setSetting(TELEGRAM_BIND_CHAT_KEY, chatId);
    return void (await confirmAndCatchUp("已把 CEO 通知群切换到本群，旧群已失效。有待批事项会推到这里。"));
  }
  return void (await say("本群未绑定。只有绑定的 CEO 能换绑：请让 CEO 在本群发 /bind。"));
}

async function handleCallback(query: TelegramCallbackQuery, env: Env): Promise<void> {
  const chatId = query.message ? String(query.message.chat.id) : "";
  const fromId = String(query.from?.id ?? "");
  const data = query.data ?? "";
  const answer = (text: string) => answerTelegramCallbackQuery({ env, callbackQueryId: query.id, text });

  const bound = await boundChatId(env);
  if (!bound || chatId !== bound) return void (await answer("本群未绑定，已忽略"));
  const hq = await getAgentByName(env.CompanyAgent, "hq");
  const ceoUser = await hq.getSetting(TELEGRAM_CEO_USER_KEY);
  if (!ceoUser) return void (await answer("还没有绑定 CEO：请先在本群发 /bind"));
  if (fromId !== ceoUser) return void (await answer("只有绑定的 CEO 能一键批准"));

  const m = /^approve:([a-z0-9-]+):(D[1-6])$/.exec(data);
  if (!m) return void (await answer("未知的按钮"));
  const [, slug, idStr] = m;
  const id = idStr as DecisionId;
  if (!(await hq.has(slug))) return void (await answer(`项目 ${slug} 不存在`));

  // 和 console 一键批准完全相同的 decide 路径：门禁校验、审计、批准后才排队执行对外动作。
  const outcome = id === "D1" ? "做" : id === "D5" ? "继续" : "批准";
  const r = await (await getAgentByName(env.ProjectAgent, slug)).decide({
    id,
    outcome,
    note: "Telegram 一键批准",
    recordedBy: "ceo-telegram",
  });
  if (!r.ok) return void (await answer(`${id} 没能批准：${r.error}`));
  await answer(`已批准 ${id}`);
  await sendTelegramMessage({
    env,
    chatId,
    text: `已记录 ${id} ${DECISION_TITLES[id]}：${outcome}（项目 ${slug}，Telegram 一键批准）。`,
  });
}
