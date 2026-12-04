import { describe, expect, it } from "vitest";
import { clearLoginFailures, hashPassword, loginBlocked, normalizeUsername, publicUser, recordLoginFailure, verifyPassword } from "./local";

describe("local account security", () => {
  it("hashes passwords with a random salt and verifies the original", async () => {
    const a = await hashPassword("Research12345");
    const b = await hashPassword("Research12345");
    expect(a).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain("Research12345");
    await expect(verifyPassword("Research12345", a)).resolves.toBe(true);
    await expect(verifyPassword("Research12346", a)).resolves.toBe(false);
  });

  it("rejects malformed or tampered password records", async () => {
    const encoded = await hashPassword("Research12345");
    await expect(verifyPassword("Research12345", null)).resolves.toBe(false);
    await expect(verifyPassword("Research12345", "plain-text")).resolves.toBe(false);
    await expect(verifyPassword("Research12345", `${encoded}tampered`)).resolves.toBe(false);
  });

  it("normalizes account identifiers", () => {
    expect(normalizeUsername("  Admin@Example.COM ")).toBe("admin@example.com");
  });

  it("blocks repeated failures for fifteen minutes and clears on success", () => {
    const key = "test-ip:admin";
    clearLoginFailures(key);
    for (let i = 0; i < 5; i++) recordLoginFailure(key);
    expect(loginBlocked(key)).toBe(true);
    clearLoginFailures(key);
    expect(loginBlocked(key)).toBe(false);
  });

  it("never exposes password hashes through the user DTO", () => {
    const now = new Date();
    const dto = publicUser({ id: 1, unionId: "local:test", username: "admin", passwordHash: "secret-hash", name: "Admin", email: null, avatar: null, role: "admin", createdAt: now, updatedAt: now, lastSignInAt: now });
    expect(dto.username).toBe("admin");
    expect(JSON.stringify(dto)).not.toContain("secret-hash");
    expect("passwordHash" in dto).toBe(false);
  });
});
