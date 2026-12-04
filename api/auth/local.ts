import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from "node:crypto";
import * as cookie from "cookie";
import { and, eq, gt, isNotNull, lt, sql } from "drizzle-orm";
import { authSessions, users, type User } from "@db/schema";
import { Session } from "@contracts/constants";
import { getDb } from "../queries/connection";

function scrypt(password: string, salt: Buffer, keyLength: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCallback(password, salt, keyLength, options, (error, key) => error ? reject(error) : resolve(key)));
}
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;

export function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, KEY_LENGTH, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return ["scrypt", SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString("base64url"), derived.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, encoded: string | null): Promise<boolean> {
  try {
    const [algorithm, n, r, p, saltValue, hashValue] = (encoded ?? "").split("$");
    if (algorithm !== "scrypt" || !saltValue || !hashValue) return false;
    const expected = Buffer.from(hashValue, "base64url");
    const actual = await scrypt(password, Buffer.from(saltValue, "base64url"), expected.length, {
      N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024,
    });
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function publicUser(user: User) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    email: user.email,
    avatar: user.avatar,
    role: user.role,
  };
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function requestToken(headers: Headers): string | null {
  const parsed = cookie.parse(headers.get("cookie") || "");
  return parsed[Session.cookieName] || null;
}

export async function createSession(userId: number): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  await getDb().insert(authSessions).values({
    id: randomUUID(), userId, tokenHash: tokenHash(token), createdAt: now, lastSeenAt: now,
    expiresAt: new Date(now.getTime() + Session.maxAgeMs),
  });
  return token;
}

export async function authenticateRequest(headers: Headers): Promise<User | null> {
  const token = requestToken(headers);
  if (!token || token.length > 128) return null;
  const now = new Date();
  const [row] = await getDb().select({ user: users, sessionId: authSessions.id, lastSeenAt: authSessions.lastSeenAt }).from(authSessions)
    .innerJoin(users, eq(authSessions.userId, users.id))
    .where(and(eq(authSessions.tokenHash, tokenHash(token)), gt(authSessions.expiresAt, now))).limit(1);
  if (!row) return null;
  if (now.getTime() - new Date(row.lastSeenAt).getTime() > 60_000) {
    void getDb().update(authSessions).set({ lastSeenAt: now }).where(eq(authSessions.id, row.sessionId)).catch(() => undefined);
  }
  return row.user;
}

export async function revokeSession(headers: Headers): Promise<void> {
  const token = requestToken(headers);
  if (token) await getDb().delete(authSessions).where(eq(authSessions.tokenHash, tokenHash(token)));
}

export async function revokeOtherSessions(userId: number, headers: Headers): Promise<void> {
  const token = requestToken(headers);
  if (!token) return;
  await getDb().delete(authSessions).where(and(eq(authSessions.userId, userId), sql`${authSessions.tokenHash} <> ${tokenHash(token)}`));
}

export async function findUserByUsername(username: string): Promise<User | undefined> {
  const [user] = await getDb().select().from(users).where(eq(users.username, normalizeUsername(username))).limit(1);
  return user;
}

export async function localAccountCount(): Promise<number> {
  const [row] = await getDb().select({ count: sql<number>`count(*)` }).from(users).where(isNotNull(users.username));
  return Number(row?.count ?? 0);
}

export async function createLocalAccount(input: { username: string; password: string; name?: string }): Promise<User> {
  const username = normalizeUsername(input.username);
  const initialized = (await localAccountCount()) > 0;
  if (initialized && process.env.ALLOW_REGISTRATION !== "true") throw new Error("REGISTRATION_CLOSED");
  const passwordHash = await hashPassword(input.password);
  const values = {
    unionId: `local:${randomUUID()}`, username, passwordHash,
    name: input.name?.trim() || username, role: initialized ? "user" as const : "admin" as const,
    lastSignInAt: new Date(),
  };
  await getDb().insert(users).values(values);
  const user = await findUserByUsername(username);
  if (!user) throw new Error("ACCOUNT_CREATE_FAILED");
  return user;
}

export async function pruneExpiredSessions(): Promise<void> {
  await getDb().delete(authSessions).where(lt(authSessions.expiresAt, new Date()));
}

type Attempt = { failures: number; resetAt: number };
const attempts = new Map<string, Attempt>();
export function loginBlocked(key: string): boolean {
  const attempt = attempts.get(key);
  return !!attempt && attempt.resetAt > Date.now() && attempt.failures >= 5;
}
export function recordLoginFailure(key: string): void {
  const current = attempts.get(key);
  const resetAt = current && current.resetAt > Date.now() ? current.resetAt : Date.now() + 15 * 60_000;
  attempts.set(key, { failures: (current?.failures ?? 0) + 1, resetAt });
  if (attempts.size > 5_000) for (const [k, v] of attempts) if (v.resetAt <= Date.now()) attempts.delete(k);
}
export function clearLoginFailures(key: string): void { attempts.delete(key); }
