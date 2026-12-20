/** 静态控制台资源的 Content-Type。上传漏标或资源服务没带回类型时，由 Worker 补上。 */

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  txt: "text/plain; charset=utf-8",
  map: "application/json; charset=utf-8",
  ico: "image/x-icon",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  woff: "font/woff",
  woff2: "font/woff2",
};

export function assetContentType(pathname: string): string | null {
  const path = pathname === "/" || pathname.endsWith("/") ? "/index.html" : pathname;
  const base = path.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return path === "/index.html" ? TYPES.html : null;
  return TYPES[base.slice(dot + 1).toLowerCase()] ?? null;
}

export function withAssetContentType(request: Request, response: Response): Response {
  const type = assetContentType(new URL(request.url).pathname);
  if (!type || response.status === 304) return response;
  const headers = new Headers(response.headers);
  headers.set("Content-Type", type);
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
