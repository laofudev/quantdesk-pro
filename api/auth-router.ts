import * as cookie from "cookie";
import { eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { users } from "@db/schema";
import { Session } from "@contracts/constants";
import { getSessionCookieOptions } from "./lib/cookies";
import { getDb } from "./queries/connection";
import { createRouter, authedQuery, publicQuery } from "./middleware";
import {
  authenticateRequest, clearLoginFailures, createLocalAccount, createSession, findUserByUsername,
  hashPassword, localAccountCount, loginBlocked, pruneExpiredSessions, publicUser,
  recordLoginFailure, revokeOtherSessions, revokeSession, verifyPassword,
} from "./auth/local";

const usernameSchema = z.string().trim().min(3, "账号至少 3 个字符").max(64, "账号最多 64 个字符")
  .regex(/^[a-zA-Z0-9@._-]+$/, "账号只能包含字母、数字及 @ . _ -").transform((v) => v.toLowerCase());
const newPasswordSchema = z.string().min(10, "密码至少 10 位").max(128, "密码最多 128 位")
  .regex(/[A-Za-z]/, "密码需包含字母").regex(/[0-9]/, "密码需包含数字");

function sessionCookie(headers: Headers, value: string, maxAge: number): string {
  const opts = getSessionCookieOptions(headers);
  return cookie.serialize(Session.cookieName, value, {
    httpOnly: true, path: opts.path, sameSite: "lax", secure: opts.secure, maxAge,
  });
}

function clientKey(headers: Headers, username: string): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return `${forwarded || headers.get("x-real-ip") || "local"}:${username.toLowerCase()}`;
}

async function establishSession(ctx: { req: Request; resHeaders: Headers }, userId: number) {
  const token = await createSession(userId);
  ctx.resHeaders.append("set-cookie", sessionCookie(ctx.req.headers, token, Session.maxAgeMs / 1000));
}

export const authRouter = createRouter({
  status: publicQuery.query(async () => ({
    initialized: (await localAccountCount()) > 0,
    registrationOpen: process.env.ALLOW_REGISTRATION === "true",
  })),
  me: publicQuery.query(async ({ ctx }) => {
    const user = ctx.user ?? await authenticateRequest(ctx.req.headers);
    return user ? publicUser(user) : null;
  }),
  login: publicQuery.input(z.object({ username: usernameSchema, password: z.string().min(1).max(128) })).mutation(async ({ ctx, input }) => {
    const key = clientKey(ctx.req.headers, input.username);
    if (loginBlocked(key)) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "尝试次数过多，请 15 分钟后再试" });
    const user = await findUserByUsername(input.username);
    const valid = user ? await verifyPassword(input.password, user.passwordHash) : (await hashPassword(input.password), false);
    if (!user || !valid) {
      recordLoginFailure(key);
      throw new TRPCError({ code: "UNAUTHORIZED", message: "账号或密码不正确" });
    }
    clearLoginFailures(key);
    await getDb().update(users).set({ lastSignInAt: new Date() }).where(eq(users.id, user.id));
    await pruneExpiredSessions();
    await establishSession(ctx, user.id);
    return publicUser(user);
  }),
  register: publicQuery.input(z.object({ username: usernameSchema, password: newPasswordSchema, name: z.string().trim().max(50).optional() })).mutation(async ({ ctx, input }) => {
    try {
      const user = await createLocalAccount(input);
      await establishSession(ctx, user.id);
      return publicUser(user);
    } catch (error) {
      if (error instanceof Error && error.message === "REGISTRATION_CLOSED") {
        throw new TRPCError({ code: "FORBIDDEN", message: "系统已完成初始化，公开注册未开启" });
      }
      if (typeof error === "object" && error && "code" in error && error.code === "ER_DUP_ENTRY") {
        throw new TRPCError({ code: "CONFLICT", message: "该账号已存在" });
      }
      throw error;
    }
  }),
  changePassword: authedQuery.input(z.object({ currentPassword: z.string().min(1).max(128), newPassword: newPasswordSchema })).mutation(async ({ ctx, input }) => {
    const valid = await verifyPassword(input.currentPassword, ctx.user.passwordHash ?? null);
    if (!valid) throw new TRPCError({ code: "UNAUTHORIZED", message: "当前密码不正确" });
    await getDb().update(users).set({ passwordHash: await hashPassword(input.newPassword), updatedAt: new Date() }).where(eq(users.id, ctx.user.id));
    await revokeOtherSessions(ctx.user.id, ctx.req.headers);
    return { success: true };
  }),
  logout: publicQuery.mutation(async ({ ctx }) => {
    await revokeSession(ctx.req.headers);
    ctx.resHeaders.append("set-cookie", sessionCookie(ctx.req.headers, "", 0));
    return { success: true };
  }),
});
