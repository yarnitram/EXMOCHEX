import { describe, expect, it } from "vitest";
import {
  buildNewPriceAlarm,
  computeAlarmDistance,
  computeEarlyWarningPrice,
  deriveAlarmDirection,
  evaluateAlarmTick,
  formatAlarmDiscordPayload,
} from "@/lib/price-alarms";

describe("Price Alarms Engine & Early Warning (% Before Hit) Logic", () => {
  describe("computeEarlyWarningPrice", () => {
    it("computes 2% early warning price below target for 'above' alarms", () => {
      // Target $100 crossing ABOVE -> 2% before hitting $100 is $98
      expect(computeEarlyWarningPrice(100, "above", 2)).toBe(98);
      expect(computeEarlyWarningPrice(65000, "above", 1)).toBe(64350);
    });

    it("computes 2% early warning price above target for 'below' alarms", () => {
      // Target $100 crossing BELOW -> 2% before dropping to $100 is $102
      expect(computeEarlyWarningPrice(100, "below", 2)).toBe(102);
      expect(computeEarlyWarningPrice(200, "below", 5)).toBe(210);
    });

    it("returns null when earlyWarningPct is 0 or negative", () => {
      expect(computeEarlyWarningPrice(100, "above", 0)).toBeNull();
      expect(computeEarlyWarningPrice(100, "below", -1)).toBeNull();
    });
  });

  describe("deriveAlarmDirection", () => {
    it("auto-selects 'above' when target >= reference price and 'below' when target < reference", () => {
      expect(deriveAlarmDirection(105, 100)).toBe("above");
      expect(deriveAlarmDirection(95, 100)).toBe("below");
      expect(deriveAlarmDirection(95, 100, "above")).toBe("above");
    });
  });

  describe("evaluateAlarmTick", () => {
    it("fires early warning when price enters the 2% pre-hit zone on an 'above' alarm", () => {
      const alarm = buildNewPriceAlarm({
        userId: "user-1",
        symbol: "SOL",
        targetPrice: 200,
        direction: "above",
        earlyWarningPct: 2, // Early warning price = $196
      });

      expect(alarm.symbol).toBe("SOL_USDT");
      expect(alarm.early_warning_price).toBe(196);

      // Price at $194 -> neither early nor target
      expect(evaluateAlarmTick(alarm, 194)).toEqual({
        triggerTarget: false,
        triggerEarlyWarning: false,
      });

      // Price reaches $196.50 -> triggers 2% Early Warning!
      expect(evaluateAlarmTick(alarm, 196.5)).toEqual({
        triggerTarget: false,
        triggerEarlyWarning: true,
      });

      // Once early_fired_at is stamped, early warning does not double-fire
      const afterEarly = { ...alarm, early_fired_at: new Date().toISOString() };
      expect(evaluateAlarmTick(afterEarly, 198)).toEqual({
        triggerTarget: false,
        triggerEarlyWarning: false,
      });

      // Price reaches $200.10 -> triggers Target Alarm!
      expect(evaluateAlarmTick(afterEarly, 200.1)).toEqual({
        triggerTarget: true,
        triggerEarlyWarning: false,
      });
    });

    it("fires early warning and target hit accurately on a 'below' alarm", () => {
      const alarm = buildNewPriceAlarm({
        userId: "user-1",
        symbol: "BTC_USDT",
        targetPrice: 60000,
        direction: "below",
        earlyWarningPct: 2, // Early warning price = $61,200
      });

      expect(alarm.early_warning_price).toBe(61200);

      // Price at $62,000 -> no trigger
      expect(evaluateAlarmTick(alarm, 62000)).toEqual({
        triggerTarget: false,
        triggerEarlyWarning: false,
      });

      // Price drops to $61,000 -> inside 2% early warning zone
      expect(evaluateAlarmTick(alarm, 61000)).toEqual({
        triggerTarget: false,
        triggerEarlyWarning: true,
      });

      // Price drops to $59,950 -> target hit
      expect(evaluateAlarmTick(alarm, 59950)).toEqual({
        triggerTarget: true,
        triggerEarlyWarning: false,
      });
    });
  });

  describe("computeAlarmDistance & formatAlarmDiscordPayload", () => {
    it("computes live distance percentage and formats Discord embeds for dedicated Alarm channel", () => {
      const dist = computeAlarmDistance(98, 100, "above");
      expect(dist.distancePct).toBeCloseTo(2, 4);
      expect(dist.dollarDiff).toBeCloseTo(2, 4);

      const alarm = buildNewPriceAlarm({
        userId: "user-1",
        symbol: "PEPE",
        targetPrice: 0.000015,
        direction: "above",
        earlyWarningPct: 2,
        notes: "Breakout watch",
      });

      const earlyPayload = formatAlarmDiscordPayload({
        event: "early_warning",
        alarm,
        currentPrice: 0.00001475,
      });
      expect(earlyPayload.content).toContain("PEPE/USDT");
      expect(earlyPayload.embeds[0].title).toContain("EARLY WARNING (2% Before Hit)");

      const hitPayload = formatAlarmDiscordPayload({
        event: "target_hit",
        alarm,
        currentPrice: 0.0000151,
      });
      expect(hitPayload.content).toContain("ALARM HIT");
      expect(hitPayload.embeds[0].title).toContain("PRICE ALARM HIT");
    });
  });
});
