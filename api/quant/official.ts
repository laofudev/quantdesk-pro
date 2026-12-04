import type { StrategyId } from "@contracts/quant";

export function isOfficialRun(input: {
  trigger: "auto" | "manual";
  late: boolean;
  hms: string;
  strategyId: StrategyId;
  activeStrategy?: StrategyId;
}): boolean {
  const active = input.activeStrategy ?? "b0";
  return input.trigger === "auto"
    && !input.late
    && input.strategyId === active
    && input.hms >= "09:25:00"
    && input.hms < "09:30:00";
}
