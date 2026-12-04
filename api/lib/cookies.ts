import type { CookieOptions } from "hono/utils/cookie";

function isLocalhost(headers: Headers): boolean {
  const host = headers.get("host") || "";
  return host.startsWith("localhost:") || host.startsWith("127.0.0.1:");
}

/** True only when this request is (or is forwarded as) HTTPS. Plain http://IP:port must not get Secure cookies or the browser drops the session. */
export function requestIsHttps(headers: Headers): boolean {
  const forwarded = (headers.get("x-forwarded-proto") ?? headers.get("x-forwarded-protocol") ?? "").split(",")[0].trim().toLowerCase();
  if (forwarded === "https") return true;
  if (forwarded === "http") return false;
  return false;
}

export function getSessionCookieOptions(headers: Headers): CookieOptions {
  const localhost = isLocalhost(headers);
  return {
    httpOnly: true,
    path: "/",
    sameSite: "Lax",
    secure: !localhost && requestIsHttps(headers),
  };
}
