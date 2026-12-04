export const Session = {
  cookieName: "quantdesk_sid",
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
} as const;

export const ErrorMessages = {
  unauthenticated: "请先登录",
  insufficientRole: "当前账号没有管理员权限",
} as const;

export const Paths = {
  login: "/login",
} as const;
