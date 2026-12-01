import { createClient as createClientJs } from "@supabase/supabase-js";
import { cleanSymbol, fmtPx } from "@/lib/format";
import { normalizeBotSymbol } from "@/lib/bot-trade-api";
import type { AlarmSoundPreset } from "@/lib/audio-alarm-engine";

export type AlarmDirection = "above" | "below";
export type AlarmStatus = "active" | "triggered" | "paused";
export type AlarmRepeatMode = "once" | "recurring";

export interface PriceAlarm {
  id: string;
  user_id: string;
  symbol: string;
  target_price: number;
  direction: AlarmDirection;
  /** Percentage before hitting target_price to fire an Early Warning (e.g. 2 for 2%, 0 to disable). */
  early_warning_pct: number;
  /** Pre-computed price level where the early warning triggers. */
  early_warning_price: number | null;
  status: AlarmStatus;
  early_fired_at: string | null;
  triggered_at: string | null;
  triggered_price: number | null;
  repeat_mode: AlarmRepeatMode;
  sound_preset: AlarmSoundPreset;
  /** Optional per-alarm Discord webhook override. If null, uses the user's dedicated Alarm Discord Channels. */
  custom_discord_webhook: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface AlarmDiscordChannel {
  id: string;
  label: string;
  url: string;
  enabled: boolean;
}

export interface AlarmChannelConfig {
  user_id: string;
  discord_webhooks: AlarmDiscordChannel[];
  default_early_warning_pct: number;
  default_sound_preset: AlarmSoundPreset;
  notify_early_discord: boolean;
  notify_target_discord: boolean;
  /** Whether to also fan out to the user's main Settings Discord/Telegram channels. Default false so Alarms use their own dedicated Discord channel. */
  also_notify_main_channels: boolean;
  updated_at?: string;
}

export const EARLY_WARNING_PRESETS: { label: string; value: number }[] = [
  { label: "Off (0%)", value: 0 },
  { label: "0.5%", value: 0.5 },
  { label: "1%", value: 1 },
  { label: "2%", value: 2 },
  { label: "3%", value: 3 },
  { label: "5%", value: 5 },
];

/**
 * Compute the price threshold where the Early Warning (X% before hitting target) fires.
 * - If direction === "above" (price rising toward target): early price is `target * (1 - pct/100)`
 * - If direction === "below" (price falling toward target): early price is `target * (1 + pct/100)`
 */
export function computeEarlyWarningPrice(
  targetPrice: number,
  direction: AlarmDirection,
  earlyWarningPct: number
): number | null {
  if (
    !Number.isFinite(targetPrice) ||
    targetPrice <= 0 ||
    !Number.isFinite(earlyWarningPct) ||
    earlyWarningPct <= 0
  ) {
    return null;
  }
  const clampedPct = Math.min(90, Math.max(0, earlyWarningPct));
  const factor =
    direction === "above" ? 1 - clampedPct / 100 : 1 + clampedPct / 100;
  const raw = targetPrice * factor;
  return Number(raw.toPrecision(8));
}

/**
 * Derive whether an alarm should trigger "above" or "below" based on target vs current reference price.
 */
export function deriveAlarmDirection(
  targetPrice: number,
  referencePrice?: number | null,
  explicitDirection?: unknown
): AlarmDirection {
  if (explicitDirection === "above" || explicitDirection === "below") {
    return explicitDirection;
  }
  if (
    referencePrice != null &&
    Number.isFinite(referencePrice) &&
    referencePrice > 0
  ) {
    return targetPrice >= referencePrice ? "above" : "below";
  }
  return "above";
}

/**
 * Compute live distance metrics between current market price and target alarm price.
 */
export function computeAlarmDistance(
  currentPrice: number | null | undefined,
  targetPrice: number,
  direction: AlarmDirection
): {
  distancePct: number | null;
  signedPct: number | null;
  dollarDiff: number | null;
  inEarlyZone: boolean;
  isTargetReached: boolean;
  earlyWarningPct?: number;
} {
  if (
    currentPrice == null ||
    !Number.isFinite(currentPrice) ||
    currentPrice <= 0 ||
    !Number.isFinite(targetPrice) ||
    targetPrice <= 0
  ) {
    return {
      distancePct: null,
      signedPct: null,
      dollarDiff: null,
      inEarlyZone: false,
      isTargetReached: false,
    };
  }

  const dollarDiff = targetPrice - currentPrice;
  const signedPct = ((targetPrice - currentPrice) / currentPrice) * 100;
  const distancePct = (Math.abs(targetPrice - currentPrice) / targetPrice) * 100;
  const isTargetReached =
    direction === "above"
      ? currentPrice >= targetPrice
      : currentPrice <= targetPrice;

  return {
    distancePct,
    signedPct,
    dollarDiff,
    inEarlyZone: false,
    isTargetReached,
  };
}

/**
 * Evaluate a single live price tick against an active PriceAlarm.
 * Returns whether the Target Alarm or the Early Warning (X% before hit) should fire right now.
 */
export function evaluateAlarmTick(
  alarm: PriceAlarm,
  currentPrice: number
): {
  triggerTarget: boolean;
  triggerEarlyWarning: boolean;
} {
  if (
    alarm.status !== "active" ||
    !Number.isFinite(currentPrice) ||
    currentPrice <= 0 ||
    !Number.isFinite(alarm.target_price) ||
    alarm.target_price <= 0
  ) {
    return { triggerTarget: false, triggerEarlyWarning: false };
  }

  // Recurring cooldown: if recurring and triggered less than 60s ago, wait
  if (alarm.repeat_mode === "recurring" && alarm.triggered_at) {
    const elapsed = Date.now() - new Date(alarm.triggered_at).getTime();
    if (elapsed < 60_000) {
      return { triggerTarget: false, triggerEarlyWarning: false };
    }
  }

  const targetHit =
    alarm.direction === "above"
      ? currentPrice >= alarm.target_price
      : currentPrice <= alarm.target_price;

  if (targetHit) {
    return { triggerTarget: true, triggerEarlyWarning: false };
  }

  // Check Early Warning (X% before hitting target) if configured and not yet fired
  if (
    alarm.early_warning_pct > 0 &&
    !alarm.early_fired_at
  ) {
    const earlyPrice =
      alarm.early_warning_price ??
      computeEarlyWarningPrice(
        alarm.target_price,
        alarm.direction,
        alarm.early_warning_pct
      );

    if (earlyPrice != null) {
      const earlyHit =
        alarm.direction === "above"
          ? currentPrice >= earlyPrice
          : currentPrice <= earlyPrice;

      if (earlyHit) {
        return { triggerTarget: false, triggerEarlyWarning: true };
      }
    }
  }

  return { triggerTarget: false, triggerEarlyWarning: false };
}

/**
 * Format a rich Discord webhook payload (with embed) for Early Warning or Target Alarm Hit.
 */
export function formatAlarmDiscordPayload(params: {
  event: "early_warning" | "target_hit";
  alarm: PriceAlarm;
  currentPrice: number;
}): {
  username: string;
  content: string;
  embeds: Record<string, unknown>[];
} {
  const { event, alarm, currentPrice } = params;
  const sym = cleanSymbol(alarm.symbol);
  const dirArrow = alarm.direction === "above" ? "↗ ABOVE" : "↘ BELOW";
  const distPct = (
    (Math.abs(alarm.target_price - currentPrice) / alarm.target_price) *
    100
  ).toFixed(2);

  if (event === "early_warning") {
    const title = `⚠️ EARLY WARNING (${alarm.early_warning_pct}% Before Hit) — ${sym}/USDT`;
    const desc = [
      `**${sym}/USDT** is now within **${distPct}%** of your **$${fmtPx(alarm.target_price)}** alarm!`,
      `• **Live Price:** \`$${fmtPx(currentPrice)}\``,
      `• **Target Alarm:** \`$${fmtPx(alarm.target_price)}\` (${dirArrow})`,
      `• **Early Threshold (${alarm.early_warning_pct}%):** \`$${fmtPx(
        alarm.early_warning_price ??
          computeEarlyWarningPrice(
            alarm.target_price,
            alarm.direction,
            alarm.early_warning_pct
          ) ??
          alarm.target_price
      )}\``,
      alarm.notes ? `• **Note:** *${alarm.notes}*` : "",
    ]
      .filter(Boolean)
      .join("\n");

    return {
      username: "MOCHEX Price Alarm Radar",
      content: `⚠️ **${sym}/USDT** approaching alarm target **$${fmtPx(alarm.target_price)}** (currently \`$${fmtPx(currentPrice)}\` — **${distPct}% away**)`,
      embeds: [
        {
          title,
          description: desc,
          color: 0xf59e0b, // Amber
          timestamp: new Date().toISOString(),
          footer: { text: "MOCHEX Price Alarms • Early Proximity Warning" },
        },
      ],
    };
  }

  const title = `🚨 PRICE ALARM HIT — ${sym}/USDT (${dirArrow} $${fmtPx(alarm.target_price)})`;
  const desc = [
    `**${sym}/USDT** has reached your target alarm price of **$${fmtPx(alarm.target_price)}**!`,
    `• **Triggered At (Live Price):** \`$${fmtPx(currentPrice)}\``,
    `• **Target Price:** \`$${fmtPx(alarm.target_price)}\` (${dirArrow})`,
    `• **Mode:** \`${alarm.repeat_mode === "recurring" ? "Recurring (Auto Re-arm)" : "One-Time"}\``,
    alarm.notes ? `• **Note:** *${alarm.notes}*` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    username: "MOCHEX Price Alarm Radar",
    content: `🚨 **ALARM HIT:** **${sym}/USDT** crossed **$${fmtPx(alarm.target_price)}** (Mark: \`$${fmtPx(currentPrice)}\`)!`,
    embeds: [
      {
        title,
        description: desc,
        color: alarm.direction === "above" ? 0x10b981 : 0xf43f5e, // Emerald or Rose
        timestamp: new Date().toISOString(),
        footer: { text: "MOCHEX Price Alarms • Target Reached" },
      },
    ],
  };
}

// ============================================================================
// Server-Side Persistence via Supabase (`app_settings` + `price_alarms`)
// ============================================================================

const supabaseUrl =
  process.env.NEXT_PUBLIC_SUPABASE_URL || "https://sup.smartermarketerproject.com";
const serviceKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  "";

export function getAlarmsServiceClient() {
  return createClientJs(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

const ALARMS_KEY_PREFIX = "price_alarms:";
const ALARM_CONFIG_KEY_PREFIX = "alarm_config:";

export function defaultAlarmConfig(userId: string): AlarmChannelConfig {
  return {
    user_id: userId,
    discord_webhooks: [],
    default_early_warning_pct: 2,
    default_sound_preset: "radar_ping",
    notify_early_discord: true,
    notify_target_discord: true,
    also_notify_main_channels: false,
  };
}

export async function loadUserAlarms(userId: string): Promise<PriceAlarm[]> {
  const admin = getAlarmsServiceClient();
  const key = `${ALARMS_KEY_PREFIX}${userId}`;
  const { data } = await admin
    .from("app_settings")
    .select("value")
    .eq("key", key)
    .maybeSingle();

  if (!data?.value) return [];
  try {
    const parsed = JSON.parse(data.value);
    return Array.isArray(parsed) ? (parsed as PriceAlarm[]) : [];
  } catch {
    return [];
  }
}

export async function saveUserAlarms(
  userId: string,
  alarms: PriceAlarm[]
): Promise<void> {
  const admin = getAlarmsServiceClient();
  const key = `${ALARMS_KEY_PREFIX}${userId}`;
  const { error } = await admin.from("app_settings").upsert(
    {
      key,
      value: JSON.stringify(alarms),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "key" }
  );
  if (error) {
    throw new Error(error.message);
  }
}

export async function loadUserAlarmConfig(
  userId: string
): Promise<AlarmChannelConfig> {
  const admin = getAlarmsServiceClient();
  const key = `${ALARM_CONFIG_KEY_PREFIX}${userId}`;
  const { data } = await admin
    .from("app_settings")
    .select("value")
    .eq("key", key)
    .maybeSingle();

  if (!data?.value) return defaultAlarmConfig(userId);
  try {
    const parsed = JSON.parse(data.value) as Partial<AlarmChannelConfig>;
    return {
      ...defaultAlarmConfig(userId),
      ...parsed,
      user_id: userId,
      discord_webhooks: Array.isArray(parsed.discord_webhooks)
        ? parsed.discord_webhooks
        : [],
    };
  } catch {
    return defaultAlarmConfig(userId);
  }
}

export async function saveUserAlarmConfig(
  userId: string,
  config: AlarmChannelConfig
): Promise<AlarmChannelConfig> {
  const admin = getAlarmsServiceClient();
  const key = `${ALARM_CONFIG_KEY_PREFIX}${userId}`;
  const normalized: AlarmChannelConfig = {
    ...defaultAlarmConfig(userId),
    ...config,
    user_id: userId,
    updated_at: new Date().toISOString(),
  };
  const { error } = await admin.from("app_settings").upsert(
    {
      key,
      value: JSON.stringify(normalized),
      updated_at: normalized.updated_at,
    },
    { onConflict: "key" }
  );
  if (error) {
    throw new Error(error.message);
  }
  return normalized;
}

/**
 * Normalize & construct a new PriceAlarm record.
 */
export function buildNewPriceAlarm(params: {
  userId: string;
  symbol: string;
  targetPrice: number;
  direction?: AlarmDirection;
  referencePrice?: number | null;
  earlyWarningPct?: number;
  repeatMode?: AlarmRepeatMode;
  soundPreset?: AlarmSoundPreset;
  customDiscordWebhook?: string | null;
  notes?: string | null;
}): PriceAlarm {
  const symbol = normalizeBotSymbol(params.symbol);
  const direction = deriveAlarmDirection(
    params.targetPrice,
    params.referencePrice,
    params.direction
  );
  const earlyPct =
    params.earlyWarningPct != null && Number.isFinite(params.earlyWarningPct)
      ? Math.max(0, Number(params.earlyWarningPct))
      : 2;
  const earlyWarningPrice = computeEarlyWarningPrice(
    params.targetPrice,
    direction,
    earlyPct
  );
  const nowIso = new Date().toISOString();

  return {
    id:
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `alm_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
    user_id: params.userId,
    symbol,
    target_price: params.targetPrice,
    direction,
    early_warning_pct: earlyPct,
    early_warning_price: earlyWarningPrice,
    status: "active",
    early_fired_at: null,
    triggered_at: null,
    triggered_price: null,
    repeat_mode: params.repeatMode === "recurring" ? "recurring" : "once",
    sound_preset: params.soundPreset || "radar_ping",
    custom_discord_webhook: params.customDiscordWebhook?.trim() || null,
    notes: params.notes?.trim() || null,
    created_at: nowIso,
    updated_at: nowIso,
  };
}
