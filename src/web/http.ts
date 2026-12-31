export const json = (data: unknown, status = 200) => Response.json(data, { status });

/** An error to show to the user. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

const CSP = [
  "default-src 'self'", "script-src 'self' https://telegram.org", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "connect-src 'self'", "font-src 'self'", "object-src 'none'", "base-uri 'none'",
  "form-action 'self'", "frame-src https://www.youtube-nocookie.com", // the video pop-up
  // Telegram Web shows Mini Apps in an iframe; nobody else may frame us.
  "frame-ancestors https://web.telegram.org https://*.telegram.org",
].join("; ");

export function secured(res: Response, path: string): Response {
  const out = new Response(res.body, res);
  const h = out.headers;
  h.set("Content-Security-Policy", path.startsWith("/setup") ? CSP.replace(/frame-ancestors.*/, "frame-ancestors 'none'") : CSP);
  h.set("X-Content-Type-Options", "nosniff");
  // YouTube's player refuses to play (error 153) unless it's told which site it's on; other sites only get the domain.
  // The setup page's address contains a key, so it never tells anyone.
  h.set("Referrer-Policy", path.startsWith("/setup") ? "no-referrer" : "strict-origin-when-cross-origin");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  h.set("Strict-Transport-Security", "max-age=31536000");
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  if (/^\/(api|setup)\//.test(path) && !/^\/api\/(cover|play)\//.test(path)) h.set("Cache-Control", "no-store");
  // Fonts never change under the same name, so a phone downloads them once and later opens show them at once.
  if ((res.ok || res.status === 304) && path.startsWith("/app/static/fonts/")) h.set("Cache-Control", "public, max-age=31536000, immutable");
  return out;
}
