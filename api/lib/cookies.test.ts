import { describe, expect, it } from "vitest";
import { getSessionCookieOptions, requestIsHttps } from "./cookies";

describe("session cookie security", () => {
  it("does not set Secure on plain HTTP (public IP or intranet), so a pm2 restart cannot drop the cookie", () => {
    const http = new Headers({ host: "203.0.113.10:3000" });
    expect(requestIsHttps(http)).toBe(false);
    expect(getSessionCookieOptions(http).secure).toBe(false);
    const forwardedHttp = new Headers({ host: "desk.example.com", "x-forwarded-proto": "http" });
    expect(getSessionCookieOptions(forwardedHttp).secure).toBe(false);
  });

  it("sets Secure when the request is forwarded as HTTPS", () => {
    const https = new Headers({ host: "desk.example.com", "x-forwarded-proto": "https" });
    expect(requestIsHttps(https)).toBe(true);
    expect(getSessionCookieOptions(https).secure).toBe(true);
  });
});
