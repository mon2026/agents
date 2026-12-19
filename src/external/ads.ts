import { ServiceError } from "../engineering";
import { adsMissing, type ExternalEnv } from "./config";
import { missingMessage, parseMoney } from "./limits";

export interface AdsResult {
  executed: true;
  message: string;
  campaignId: string | null;
  spent: number;
  budget: number;
}

export async function executeAdSpend(input: {
  env: ExternalEnv;
  slug: string;
  name: string;
  budgetLimit: string | undefined;
  plan: string;
  creatives: string;
  fetcher?: typeof fetch;
}): Promise<AdsResult> {
  const missing = adsMissing(input.env);
  if (missing.length) throw new ServiceError(missingMessage("花钱投放", missing), 409);
  const budget = parseMoney(input.budgetLimit);
  if (budget == null) throw new ServiceError("批准的预算上限里没有可识别的金额，不能投放", 409);

  const fetcher = input.fetcher ?? fetch;
  const res = await fetcher(input.env.ADS_API_URL!, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.env.ADS_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      accountId: input.env.ADS_ACCOUNT_ID,
      projectSlug: input.slug,
      projectName: input.name,
      budget,
      currency: "CNY",
      plan: input.plan.slice(0, 4000),
      creatives: input.creatives.slice(0, 4000),
    }),
  });
  const text = await res.text();
  let body: { campaignId?: string; id?: string; spent?: number; error?: string; message?: string } = {};
  try {
    body = text ? (JSON.parse(text) as typeof body) : {};
  } catch {
    body = { message: text.slice(0, 200) };
  }
  if (!res.ok) {
    throw new ServiceError(`花钱投放失败：广告接口返回 ${res.status}：${body.error ?? body.message ?? text.slice(0, 200)}`, 502);
  }
  const spent = typeof body.spent === "number" ? body.spent : budget;
  if (spent > budget) {
    throw new ServiceError(`花钱投放失败：广告接口回报花费 ${spent}，超过批准预算 ${budget}`, 409);
  }
  const campaignId = body.campaignId ?? body.id ?? null;
  return {
    executed: true,
    message: `已在批准预算 ${budget} 内执行投放${campaignId ? `，活动编号 ${campaignId}` : ""}，回报花费 ${spent}`,
    campaignId,
    spent,
    budget,
  };
}
