export const json = (data: unknown, status = 200) => Response.json(data, { status });

/** An error to show to the user. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

const CSP = [
  "default-src 'self'", "script-src 'self' https://telegram.org", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "connect-src 'self'", "font-src 'self'", "object-src 'none'", "base-uri 'none'",
  "form-action 'self'",
  // Telegram Web shows Mini Apps in an iframe; nobody else may frame us.
  "frame-ancestors https://web.telegram.org https://*.telegram.org",
].join("; ");

export function secured(res: Response, path: string): Response {
  const out = new Response(res.body, res);
  const h = out.headers;
  h.set("Content-Security-Policy", path.startsWith("/setup") ? CSP.replace(/frame-ancestors.*/, "frame-ancestors 'none'") : CSP);
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  h.set("Strict-Transport-Security", "max-age=31536000");
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  if (/^\/(api|setup)\//.test(path) && !/^\/api\/(cover|play)\//.test(path)) h.set("Cache-Control", "no-store");
  return out;
}
