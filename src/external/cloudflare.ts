import { ServiceError } from "../engineering";

const CF_API = "https://api.cloudflare.com/client/v4";

type Fetcher = typeof fetch;

async function cfError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { errors?: { message?: string }[] };
    return body.errors?.map((e) => e.message).filter(Boolean).join("；").slice(0, 300) || `HTTP ${res.status}`;
  } catch {
    return text.slice(0, 300) || `HTTP ${res.status}`;
  }
}

export class CloudflareClient {
  constructor(
    private token: string,
    private accountId: string,
    private fetcher: Fetcher = (input, init) => fetch(input, init),
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    return this.fetcher(`${CF_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async workersSubdomain(): Promise<string> {
    const res = await this.call("GET", `/accounts/${this.accountId}/workers/subdomain`);
    if (!res.ok) throw new ServiceError(`Cloudflare 查询 workers.dev 子域失败（${res.status}）：${await cfError(res)}`, 502);
    const body = (await res.json()) as { result?: { subdomain?: string } };
    const subdomain = body.result?.subdomain;
    if (!subdomain) throw new ServiceError("Cloudflare 账号还没有 workers.dev 子域，无法给出公开地址", 502);
    return subdomain;
  }

  async scriptExists(name: string): Promise<boolean> {
    const res = await this.call("GET", `/accounts/${this.accountId}/workers/scripts/${name}`);
    if (res.status === 404) return false;
    if (!res.ok) throw new ServiceError(`Cloudflare 查询 Worker ${name} 失败（${res.status}）：${await cfError(res)}`, 502);
    return true;
  }

  async enablePublicSubdomain(name: string): Promise<void> {
    const res = await this.call("POST", `/accounts/${this.accountId}/workers/scripts/${name}/subdomain`, {
      enabled: true,
      previews_enabled: false,
    });
    if (!res.ok) throw new ServiceError(`Cloudflare 打开 ${name} 的公开访问失败（${res.status}）：${await cfError(res)}`, 502);
  }
}
