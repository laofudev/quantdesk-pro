export const SHENWAN_L1 = [
  "农林牧渔", "基础化工", "钢铁", "有色金属", "电子", "家用电器", "食品饮料",
  "纺织服饰", "轻工制造", "医药生物", "公用事业", "交通运输", "房地产",
  "商贸零售", "社会服务", "综合", "建筑材料", "建筑装饰", "电力设备",
  "国防军工", "计算机", "传媒", "通信", "银行", "非银金融", "汽车",
  "机械设备", "煤炭", "石油石化", "环保", "美容护理",
] as const;

const L1 = new Set<string>(SHENWAN_L1);

/** One-to-one historical names. Ambiguous legacy names are intentionally absent. */
const CLEAN_ALIASES: Record<string, string> = {
  商业贸易: "商贸零售",
  休闲服务: "社会服务",
  电气设备: "电力设备",
  纺织服装: "纺织服饰",
  电子元器件: "电子",
};

/** Shenwan 2021 level-2 names that belong to exactly one level-1 industry. */
const L2_TO_L1: Record<string, string> = {
  半导体: "电子",
  白酒: "食品饮料",
  证券: "非银金融",
  保险: "非银金融",
  股份制银行: "银行",
  国有大型银行: "银行",
  城商行: "银行",
  光伏设备: "电力设备",
  电池: "电力设备",
  汽车零部件: "汽车",
  乘用车: "汽车",
  中药: "医药生物",
  化学制药: "医药生物",
  生物制品: "医药生物",
  游戏: "传媒",
  软件开发: "计算机",
  通信设备: "通信",
  煤炭开采: "煤炭",
  炼化及贸易: "石油石化",
  普钢: "钢铁",
  工业金属: "有色金属",
  房地产开发: "房地产",
  电力: "公用事业",
  环境治理: "环保",
  军工电子: "国防军工",
  通用设备: "机械设备",
  专用设备: "机械设备",
  家电零部件: "家用电器",
  白色家电: "家用电器",
  服装家纺: "纺织服饰",
  包装印刷: "轻工制造",
  物流: "交通运输",
  一般零售: "商贸零售",
  酒店餐饮: "社会服务",
  水泥: "建筑材料",
  房屋建设: "建筑装饰",
  农化制品: "基础化工",
  化学制品: "基础化工",
  医疗美容: "美容护理",
};

/** Names that must not be forced into a single Shenwan level-1 bucket. */
export const AMBIGUOUS_INDUSTRY_NAMES = [
  "化工", "采掘", "金融", "金融服务", "建筑", "建筑建材", "商业",
  "交运设备", "信息服务", "信息设备", "机械", "餐饮旅游",
] as const;

const AMBIGUOUS = new Set<string>(AMBIGUOUS_INDUSTRY_NAMES);

const INDUSTRY_KEYS = [
  "industry", "industry_name", "sw_industry", "sw_l1", "sw_l1_name",
  "ths_industry", "industry_l1", "sw2021_l1",
];

export type IndustryResolution =
  | { status: "missing"; industry: "未知" }
  | { status: "l1"; industry: string; via: "exact" | "alias" | "level2" | "hierarchy" }
  | { status: "ambiguous"; industry: string }
  | { status: "unmapped"; industry: string };

function textOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object" && "name" in value) {
    return textOf((value as { name: unknown }).name);
  }
  return undefined;
}

export function extractIndustryRaw(row: Record<string, unknown>): string | undefined {
  for (const key of INDUSTRY_KEYS) {
    const text = textOf(row[key]);
    if (text) return text;
  }
  return undefined;
}

export function canonicalIndustryLabel(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, "")
    .replace(/^申万(一级)?/, "")
    .replace(/^SW/i, "")
    .replace(/(行业|板块|指数)$/, "")
    .replace(/[ⅠⅡⅢ]+$/u, "")
    .replace(/(?:II|III)$/i, "");
}

function toL1(label: string): { industry: string; via: "exact" | "alias" | "level2" } | null {
  if (L1.has(label)) return { industry: label, via: "exact" };
  const alias = CLEAN_ALIASES[label];
  if (alias) return { industry: alias, via: "alias" };
  const level2 = L2_TO_L1[label];
  if (level2) return { industry: level2, via: "level2" };
  return null;
}

export function resolveIndustry(raw: unknown): IndustryResolution {
  const original = textOf(raw) ?? "";
  if (!original) return { status: "missing", industry: "未知" };
  const label = canonicalIndustryLabel(original);
  if (!label) return { status: "missing", industry: "未知" };
  if (AMBIGUOUS.has(label)) return { status: "ambiguous", industry: original };
  const direct = toL1(label);
  if (direct) return { status: "l1", industry: direct.industry, via: direct.via };
  const parts = label.split(/[/／\\\-－—>]+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1) {
    const mapped = parts.map((part) => toL1(part)?.industry ?? null);
    const known = mapped.filter((item): item is string => !!item);
    const unique = [...new Set(known)];
    if (unique.length > 1) return { status: "ambiguous", industry: original };
    if (unique.length === 1 && known.length === parts.length) {
      return { status: "l1", industry: unique[0]!, via: "hierarchy" };
    }
  }
  return { status: "unmapped", industry: original };
}

export function nextIndustry(existing: string | null | undefined, resolved: IndustryResolution): string {
  if (resolved.status === "missing") {
    return existing && existing !== "未知" ? existing : "未知";
  }
  return resolved.industry;
}
