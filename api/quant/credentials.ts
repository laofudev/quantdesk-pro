import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { credentials, providerCapabilities } from "@db/schema";
import { getDb } from "../queries/connection";
import { env } from "../lib/env";

export type ProviderId = "fuyao" | "tushare";
export type CredentialSource = "database" | "env" | "none";

export interface ProviderCredentialStatus {
  configured: boolean;
  masked: string | null;
  allowBackground: boolean;
  source: CredentialSource;
  auction: { ok: boolean; detail: string | null; checkedAt: number } | null;
}

function masterSecret(): string {
  return process.env.CREDENTIAL_SECRET || env.appSecret;
}

export function deriveKey(userId: number, provider: ProviderId, secret: string): Buffer {
  if (!secret || secret.length < 16) throw new Error("凭据加密密钥未配置");
  const info = provider === "fuyao" ? "fuyao-credential-v1" : "tushare-credential-v1";
  return Buffer.from(hkdfSync("sha256", secret, `quantdesk-user-${userId}`, info, 32));
}

export function maskKey(key: string): string {
  return key.length <= 10 ? "••••••••" : `${key.slice(0, 8)}••••••••${key.slice(-4)}`;
}

export function keyTag(key: string): string {
  return createHash("sha1").update(key).digest("hex").slice(0, 6);
}

export function encryptCredential(userId: number, provider: ProviderId, key: string, secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(userId, provider, secret), iv);
  const ciphertext = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]).toString("base64url");
  return { ciphertext, iv: iv.toString("base64url"), authTag: cipher.getAuthTag().toString("base64url"), masked: maskKey(key) };
}

export function decryptCredential(userId: number, provider: ProviderId, row: { ciphertext: string; iv: string; authTag: string }, secret: string): string {
  const decipher = createDecipheriv("aes-256-gcm", deriveKey(userId, provider, secret), Buffer.from(row.iv, "base64url"));
  decipher.setAuthTag(Buffer.from(row.authTag, "base64url"));
  return Buffer.concat([decipher.update(row.ciphertext, "base64url"), decipher.final()]).toString("utf8");
}

export function envCredential(provider: ProviderId): string | null {
  const value = provider === "fuyao" ? process.env.FUYAO_API_KEY : process.env.TUSHARE_TOKEN;
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export async function saveCredential(userId: number, key: string, allowBackground: boolean, provider: ProviderId = "fuyao") {
  const packed = encryptCredential(userId, provider, key, masterSecret());
  const value = { userId, provider, ...packed, allowBackground };
  await getDb().insert(credentials).values(value).onDuplicateKeyUpdate({ set: { ...value, updatedAt: new Date() } });
  return { configured: true, masked: packed.masked, allowBackground, source: "database" as const };
}

export async function readCredential(userId: number, background = false, provider: ProviderId = "fuyao"): Promise<string | null> {
  const [row] = await getDb().select().from(credentials).where(and(eq(credentials.userId, userId), eq(credentials.provider, provider))).limit(1);
  if (row) {
    if (background && !row.allowBackground) return null;
    return decryptCredential(userId, provider, row, masterSecret());
  }
  if (background) return null;
  return envCredential(provider);
}

async function oneStatus(userId: number, provider: ProviderId): Promise<ProviderCredentialStatus> {
  const db = getDb();
  const [row] = await db.select({ masked: credentials.masked, allowBackground: credentials.allowBackground }).from(credentials).where(and(eq(credentials.userId, userId), eq(credentials.provider, provider))).limit(1);
  const [auction] = provider === "tushare"
    ? await db.select().from(providerCapabilities).where(and(eq(providerCapabilities.userId, userId), eq(providerCapabilities.provider, provider), eq(providerCapabilities.capability, "auction"))).limit(1)
    : [];
  const auctionStatus = auction ? { ok: auction.ok, detail: auction.detail, checkedAt: auction.checkedAt } : null;
  if (row) return { configured: true, masked: row.masked, allowBackground: row.allowBackground, source: "database", auction: auctionStatus };
  const fallback = envCredential(provider);
  if (fallback) return { configured: true, masked: maskKey(fallback), allowBackground: false, source: "env", auction: auctionStatus };
  return { configured: false, masked: null, allowBackground: false, source: "none", auction: auctionStatus };
}

export async function credentialStatus(userId: number) {
  const [fuyao, tushare] = await Promise.all([oneStatus(userId, "fuyao"), oneStatus(userId, "tushare")]);
  return { configured: fuyao.configured, masked: fuyao.masked, allowBackground: fuyao.allowBackground, source: fuyao.source, fuyao, tushare };
}

export async function loadCredentialRow(userId: number, provider: ProviderId) {
  const [row] = await getDb().select().from(credentials).where(and(eq(credentials.userId, userId), eq(credentials.provider, provider))).limit(1);
  return row ?? null;
}

export async function restoreCredentialRow(row: NonNullable<Awaited<ReturnType<typeof loadCredentialRow>>>) {
  await getDb().insert(credentials).values(row).onDuplicateKeyUpdate({
    set: { ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag, masked: row.masked, allowBackground: row.allowBackground, updatedAt: row.updatedAt },
  });
}

export async function deleteCredential(userId: number, provider: ProviderId = "fuyao") {
  await getDb().delete(credentials).where(and(eq(credentials.userId, userId), eq(credentials.provider, provider)));
}

export async function setBackground(userId: number, provider: ProviderId, allow: boolean) {
  await getDb().update(credentials).set({ allowBackground: allow }).where(and(eq(credentials.userId, userId), eq(credentials.provider, provider)));
  return credentialStatus(userId);
}
