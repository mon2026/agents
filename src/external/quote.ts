import { ServiceError } from "../engineering";
import { emailConfigured, paymentConfigured, quoteMissing, type ExternalEnv } from "./config";
import { missingMessage, parseMoney } from "./limits";

export interface QuoteResult {
  executed: true;
  message: string;
  amount: number;
  recipient: string;
  paymentUrl: string | null;
}

function firstEmail(text: string | undefined | null): string | null {
  const m = text?.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return m ? m[0] : null;
}

function parseQuotedPrice(text: string): number | null {
  const m = text.replace(/,/g, "").match(/(\d+(?:\.\d+)?)\s*元/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function sendEmail(env: ExternalEnv, to: string, subject: string, text: string, fetcher: typeof fetch): Promise<void> {
  if (env.RESEND_API_KEY && env.QUOTE_FROM_EMAIL) {
    const res = await fetcher("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.QUOTE_FROM_EMAIL, to: [to], subject, text }),
    });
    if (!res.ok) throw new ServiceError(`对外报价失败：发信接口返回 ${res.status}`, 502);
    return;
  }
  const res = await fetcher(env.EMAIL_API_URL!, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.EMAIL_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: env.QUOTE_FROM_EMAIL, to, subject, text }),
  });
  if (!res.ok) throw new ServiceError(`对外报价失败：发信接口返回 ${res.status}`, 502);
}

async function createPayment(
  env: ExternalEnv,
  input: { slug: string; name: string; amount: number; recipient: string },
  fetcher: typeof fetch,
): Promise<string | null> {
  if (env.STRIPE_SECRET_KEY) {
    const body = new URLSearchParams({
      "line_items[0][price_data][currency]": "cny",
      "line_items[0][price_data][product_data][name]": `${input.name}（${input.slug}）`,
      "line_items[0][price_data][unit_amount]": String(Math.round(input.amount * 100)),
      "line_items[0][quantity]": "1",
    });
    const res = await fetcher("https://api.stripe.com/v1/payment_links", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const json = (await res.json().catch(() => ({}))) as { url?: string; error?: { message?: string } };
    if (!res.ok) throw new ServiceError(`对外报价失败：收款接口返回 ${res.status}：${json.error?.message ?? ""}`, 502);
    return json.url ?? null;
  }
  const res = await fetcher(env.PAYMENT_API_URL!, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.PAYMENT_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      projectSlug: input.slug,
      amount: input.amount,
      currency: "CNY",
      recipient: input.recipient,
    }),
  });
  const json = (await res.json().catch(() => ({}))) as { url?: string; paymentUrl?: string };
  if (!res.ok) throw new ServiceError(`对外报价失败：收款接口返回 ${res.status}`, 502);
  return json.url ?? json.paymentUrl ?? null;
}

export async function executeExternalQuote(input: {
  env: ExternalEnv;
  slug: string;
  name: string;
  priceLimit: string | undefined;
  quoteDraft: string;
  recipient?: string;
  amount?: string;
  fetcher?: typeof fetch;
}): Promise<QuoteResult> {
  const missing = quoteMissing(input.env);
  if (missing.length) throw new ServiceError(missingMessage("对外报价和收款", missing), 409);
  if (!emailConfigured(input.env) || !paymentConfigured(input.env)) {
    throw new ServiceError(missingMessage("对外报价和收款", quoteMissing(input.env)), 409);
  }

  const ceiling = parseMoney(input.priceLimit);
  if (ceiling == null) throw new ServiceError("批准的价格边界里没有可识别的金额，不能对外报价", 409);
  const drafted = parseMoney(input.amount) ?? parseQuotedPrice(input.quoteDraft) ?? ceiling;
  if (drafted > ceiling) {
    throw new ServiceError(`报价 ${drafted} 超出 CEO 批准的价格边界 ${ceiling}，已拒绝发出`, 409);
  }

  const recipient = firstEmail(input.recipient) ?? firstEmail(input.env.QUOTE_RECIPIENT);
  if (!recipient) {
    throw new ServiceError(
      "对外报价失败：缺少报价对象邮箱。线索表没有真实客户，系统不会编造。请配置 QUOTE_RECIPIENT，或在重试时提供 recipient。",
      409,
    );
  }

  const fetcher = input.fetcher ?? fetch;
  const paymentUrl = await createPayment(input.env, { slug: input.slug, name: input.name, amount: drafted, recipient }, fetcher);
  const text = [
    `您好，这是「${input.name}」的正式报价。`,
    `价格：${drafted} 元（不超过批准边界 ${ceiling} 元）。`,
    paymentUrl ? `付款链接：${paymentUrl}` : "收款通道已创建本次收款。",
    "",
    input.quoteDraft.slice(0, 3000),
  ].join("\n");
  await sendEmail(input.env, recipient, `${input.name} 报价`, text, fetcher);
  return {
    executed: true,
    message: `已向 ${recipient} 发出报价 ${drafted} 元（边界 ${ceiling} 元）${paymentUrl ? `，收款链接 ${paymentUrl}` : ""}`,
    amount: drafted,
    recipient,
    paymentUrl,
  };
}
