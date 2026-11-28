import { NextResponse } from "next/server";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { cleanSymbol, fmtPx } from "@/lib/format";
import { extractApiKey, fetchLiveMexcPrice, normalizeBotSymbol } from "@/lib/bot-trade-api";
import type { AlarmSoundPreset } from "@/lib/audio-alarm-engine";
import {
  buildNewPriceAlarm,
  computeEarlyWarningPrice,
  deriveAlarmDirection,
  formatAlarmDiscordPayload,
  getAlarmsServiceClient,
  loadUserAlarmConfig,
  loadUserAlarms,
  saveUserAlarmConfig,
  saveUserAlarms,
  type AlarmChannelConfig,
  type AlarmDirection,
  type AlarmDiscordChannel,
  type AlarmRepeatMode,
  type AlarmStatus,
  type PriceAlarm,
} from "@/lib/price-alarms";

export const dynamic = "force-dynamic";

async function resolveUserId(
  request: Request,
  body?: Record<string, unknown> | null
): Promise<string | null> {
  // 1. Check API key first if provided
  const apiKey = extractApiKey(request, body);
  if (apiKey) {
    const admin = getAlarmsServiceClient();
    const { data } = await admin
      .from("user_settings")
      .select("user_id")
      .eq("webhook_secret", apiKey)
      .maybeSingle();
    if (data?.user_id) return String(data.user_id);
  }

  // 2. Check browser session cookie
  try {
    const supabase = await createServerClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (user?.id) return user.id;
  } catch {
    // ignore
  }
  return null;
}

function isValidDiscordWebhook(url: string): boolean {
  const trimmed = url.trim();
  return (
    trimmed.startsWith("https://discord.com/api/webhooks/") ||
    trimmed.startsWith("https://discordapp.com/api/webhooks/")
  );
}

async function dispatchAlarmNotifications(params: {
  userId: string;
  alarm: PriceAlarm;
  config: AlarmChannelConfig;
  event: "early_warning" | "target_hit";
  currentPrice: number;
}) {
  const { userId, alarm, config, event, currentPrice } = params;
  const admin = getAlarmsServiceClient();
  const sym = cleanSymbol(alarm.symbol);

  // 1. In-App Notification
  const title =
    event === "early_warning"
      ? `⚠️ ${sym} Early Alarm (${alarm.early_warning_pct}% away)`
      : `🚨 ${sym} Alarm Hit at $${fmtPx(currentPrice)}!`;
  const message =
    event === "early_warning"
      ? `${sym}/USDT is at $${fmtPx(currentPrice)} — within ${alarm.early_warning_pct}% of your $${fmtPx(alarm.target_price)} alarm.${alarm.notes ? ` (${alarm.notes})` : ""}`
      : `${sym}/USDT crossed ${alarm.direction.toUpperCase()} your target alarm of $${fmtPx(alarm.target_price)} (Live: $${fmtPx(currentPrice)}).${alarm.notes ? ` (${alarm.notes})` : ""}`;

  try {
    await admin.from("notifications").insert({
      user_id: userId,
      type: "watchlist_trigger",
      title,
      message,
      link: "/alarms",
      read: false,
    });
  } catch {
    // ignore notification table error
  }

  // 2. Check if Discord notifications are enabled for this event type
  const shouldSendDiscord =
    event === "early_warning"
      ? config.notify_early_discord !== false
      : config.notify_target_discord !== false;

  if (!shouldSendDiscord) return;

  // Resolve target Discord webhook URLs:
  // Priority 1: Per-alarm custom Discord webhook override
  // Priority 2: Dedicated Alarm Discord Channels configured on /alarms
  const targetUrls = new Set<string>();
  if (
    alarm.custom_discord_webhook &&
    isValidDiscordWebhook(alarm.custom_discord_webhook)
  ) {
    targetUrls.add(alarm.custom_discord_webhook.trim());
  } else {
    for (const ch of config.discord_webhooks || []) {
      if (ch.enabled !== false && ch.url && isValidDiscordWebhook(ch.url)) {
        targetUrls.add(ch.url.trim());
      }
    }
  }

  // Priority 3: If also_notify_main_channels is true (or no dedicated channel configured and fallback desired),
  // check user_settings.discord_webhooks when also_notify_main_channels is enabled
  if (config.also_notify_main_channels) {
    try {
      const { data: userSettings } = await admin
        .from("user_settings")
        .select("discord_webhooks, discord_webhook_url, notify_discord")
        .eq("user_id", userId)
        .maybeSingle();
      if (userSettings && userSettings.notify_discord !== false) {
        const mainUrls: string[] = Array.isArray(userSettings.discord_webhooks)
          ? userSettings.discord_webhooks
          : userSettings.discord_webhook_url
          ? [userSettings.discord_webhook_url]
          : [];
        for (const u of mainUrls) {
          if (u && isValidDiscordWebhook(u)) targetUrls.add(u.trim());
        }
      }
    } catch {
      // ignore
    }
  }

  if (targetUrls.size === 0) return;

  const payload = formatAlarmDiscordPayload({
    event,
    alarm,
    currentPrice,
  });

  await Promise.all(
    Array.from(targetUrls).map(async (webhookUrl) => {
      try {
        await fetch(webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(6000),
        });
      } catch {
        // ignore individual webhook delivery failure
      }
    })
  );
}

/**
 * GET /api/alarms
 * Returns the authenticated user's price alarms and dedicated Alarm Discord Channel config.
 */
export async function GET(request: Request) {
  const userId = await resolveUserId(request, null);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const [alarms, config] = await Promise.all([
      loadUserAlarms(userId),
      loadUserAlarmConfig(userId),
    ]);

    return NextResponse.json({
      ok: true,
      alarms,
      config,
    });
  } catch (err) {
    return NextResponse.json(
      { error: (err as Error).message || "Failed to load alarms" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/alarms
 * Handles:
 * - Creating a new PriceAlarm (default)
 * - Saving Dedicated Alarm Discord Channel config (`action: "save_config"`)
 * - Testing a Dedicated Alarm Discord Webhook (`action: "test_discord"`)
 * - Firing/claiming an Early Warning or Target Hit (`action: "fire_event"`)
 */
export async function POST(request: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const userId = await resolveUserId(request, body);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const action = String(body.action || "create")
    .trim()
    .toLowerCase();

  // ── 1. TEST DEDICATED DISCORD WEBHOOK ──
  if (action === "test_discord") {
    const url = String(body.webhook_url || body.url || "").trim();
    const label = String(body.label || "Alarm Channel").trim();
    if (!isValidDiscordWebhook(url)) {
      return NextResponse.json(
        {
          error:
            "Invalid Discord Webhook URL. Must start with https://discord.com/api/webhooks/",
        },
        { status: 400 }
      );
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "MOCHEX Price Alarm Radar",
          content: `🔔 **MOCHEX Price Alarm Channel Connected!** (${label})`,
          embeds: [
            {
              title: "✅ Dedicated Price Alarm Channel Verified",
              description:
                "This Discord channel is now linked to your **MOCHEX `/alarms`** page.\n\n• **Early Proximity Warnings** (e.g. `2%` before target) and **Target Price Hits** will be routed directly to this channel.",
              color: 0x10b981,
              timestamp: new Date().toISOString(),
              footer: { text: "MOCHEX Price Alarms" },
            },
          ],
        }),
        signal: AbortSignal.timeout(7000),
      });

      if (!res.ok) {
        throw new Error(`Discord returned HTTP ${res.status}`);
      }

      return NextResponse.json({
        ok: true,
        message: `Test alarm sent to Discord (${label}) ✓`,
      });
    } catch (err) {
      return NextResponse.json(
        { error: (err as Error).message || "Failed to reach Discord webhook" },
        { status: 400 }
      );
    }
  }

  // ── 2. SAVE DEDICATED ALARM DISCORD CHANNEL CONFIG ──
  if (action === "save_config") {
    const currentConfig = await loadUserAlarmConfig(userId);
    const rawChannels = Array.isArray(body.discord_webhooks)
      ? (body.discord_webhooks as Record<string, unknown>[])
      : [];

    const validatedChannels: AlarmDiscordChannel[] = [];
    for (const ch of rawChannels) {
      const url = String(ch.url || "").trim();
      if (!url) continue;
      if (!isValidDiscordWebhook(url)) {
        return NextResponse.json(
          {
            error: `Invalid Discord webhook URL: ${url}. Must start with https://discord.com/api/webhooks/`,
          },
          { status: 400 }
        );
      }
      validatedChannels.push({
        id: String(ch.id || `ch_${Math.random().toString(36).slice(2, 9)}`),
        label: String(ch.label || "Alarm Channel").trim(),
        url,
        enabled: ch.enabled !== false,
      });
    }

    const nextConfig: AlarmChannelConfig = {
      ...currentConfig,
      user_id: userId,
      discord_webhooks: validatedChannels,
      default_early_warning_pct:
        body.default_early_warning_pct != null
          ? Math.max(0, Number(body.default_early_warning_pct))
          : currentConfig.default_early_warning_pct,
      default_sound_preset:
        (body.default_sound_preset as AlarmSoundPreset) ||
        currentConfig.default_sound_preset,
      notify_early_discord:
        body.notify_early_discord !== undefined
          ? Boolean(body.notify_early_discord)
          : currentConfig.notify_early_discord,
      notify_target_discord:
        body.notify_target_discord !== undefined
          ? Boolean(body.notify_target_discord)
          : currentConfig.notify_target_discord,
      also_notify_main_channels:
        body.also_notify_main_channels !== undefined
          ? Boolean(body.also_notify_main_channels)
          : currentConfig.also_notify_main_channels,
    };

    const saved = await saveUserAlarmConfig(userId, nextConfig);
    return NextResponse.json({
      ok: true,
      config: saved,
      message: "Alarm Discord Channel settings saved ✓",
    });
  }

  // ── 3. FIRE / CLAIM ALARM EVENT (Early Warning or Target Hit) ──
  if (action === "fire_event") {
    const alarmId = String(body.alarm_id || body.id || "").trim();
    const eventType =
      body.event === "early_warning" ? "early_warning" : "target_hit";
    const currentPrice = Number(body.current_price || body.price || 0);

    if (!alarmId || !Number.isFinite(currentPrice) || currentPrice <= 0) {
      return NextResponse.json(
        { error: "alarm_id and positive current_price are required" },
        { status: 400 }
      );
    }

    const [alarms, config] = await Promise.all([
      loadUserAlarms(userId),
      loadUserAlarmConfig(userId),
    ]);

    const idx = alarms.findIndex((a) => a.id === alarmId);
    if (idx === -1) {
      return NextResponse.json({ error: "Alarm not found" }, { status: 404 });
    }

    const target = { ...alarms[idx] };
    if (target.status !== "active") {
      return NextResponse.json({
        ok: true,
        already_handled: true,
        alarm: target,
      });
    }

    const nowIso = new Date().toISOString();

    if (eventType === "early_warning") {
      if (target.early_fired_at) {
        return NextResponse.json({
          ok: true,
          already_handled: true,
          alarm: target,
        });
      }
      target.early_fired_at = nowIso;
      target.updated_at = nowIso;
    } else {
      // Target Hit
      if (
        target.repeat_mode === "once" &&
        target.triggered_at
      ) {
        return NextResponse.json({
          ok: true,
          already_handled: true,
          alarm: target,
        });
      }
      if (
        target.repeat_mode === "recurring" &&
        target.triggered_at &&
        Date.now() - new Date(target.triggered_at).getTime() < 60_000
      ) {
        return NextResponse.json({
          ok: true,
          already_handled: true,
          alarm: target,
        });
      }

      target.triggered_at = nowIso;
      target.triggered_price = currentPrice;
      target.updated_at = nowIso;
      if (target.repeat_mode === "once") {
        target.status = "triggered";
      } else {
        // Recurring keeps status='active' and resets early_fired_at for next cycle
        target.early_fired_at = null;
      }
    }

    alarms[idx] = target;
    await saveUserAlarms(userId, alarms);

    await dispatchAlarmNotifications({
      userId,
      alarm: target,
      config,
      event: eventType,
      currentPrice,
    });

    return NextResponse.json({
      ok: true,
      event: eventType,
      alarm: target,
    });
  }

  // ── 4. CREATE NEW PRICE ALARM (Default) ──
  const rawSymbol = String(body.symbol || body.ticker || body.coin || "").trim();
  if (!rawSymbol) {
    return NextResponse.json(
      { error: "Coin symbol is required (e.g. BTC_USDT, SOL)" },
      { status: 400 }
    );
  }
  const symbol = normalizeBotSymbol(rawSymbol);

  const targetPrice = Number(body.target_price ?? body.price ?? body.trigger_price);
  if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
    return NextResponse.json(
      { error: "A valid positive target_price is required." },
      { status: 400 }
    );
  }

  let referencePrice =
    body.reference_price != null && Number(body.reference_price) > 0
      ? Number(body.reference_price)
      : null;

  if (
    referencePrice == null &&
    body.direction !== "above" &&
    body.direction !== "below"
  ) {
    referencePrice = await fetchLiveMexcPrice(symbol);
  }

  const customWebhook =
    typeof body.custom_discord_webhook === "string" &&
    body.custom_discord_webhook.trim()
      ? body.custom_discord_webhook.trim()
      : null;

  if (customWebhook && !isValidDiscordWebhook(customWebhook)) {
    return NextResponse.json(
      {
        error:
          "Custom Discord Webhook must start with https://discord.com/api/webhooks/",
      },
      { status: 400 }
    );
  }

  const earlyPct =
    body.early_warning_pct != null && body.early_warning_pct !== ""
      ? Math.max(0, Number(body.early_warning_pct))
      : 2;

  const newAlarm = buildNewPriceAlarm({
    userId,
    symbol,
    targetPrice,
    direction:
      body.direction === "above" || body.direction === "below"
        ? body.direction
        : undefined,
    referencePrice,
    earlyWarningPct: earlyPct,
    repeatMode: body.repeat_mode === "recurring" ? "recurring" : "once",
    soundPreset: (body.sound_preset as AlarmSoundPreset) || "radar_ping",
    customDiscordWebhook: customWebhook,
    notes: body.notes ? String(body.notes) : null,
  });

  const existing = await loadUserAlarms(userId);
  const updated = [newAlarm, ...existing];
  await saveUserAlarms(userId, updated);

  return NextResponse.json({
    ok: true,
    alarm: newAlarm,
    alarms: updated,
    message: `Alarm armed for ${cleanSymbol(symbol)} at $${fmtPx(targetPrice)} (${
      earlyPct > 0 ? `${earlyPct}% early warning at $${fmtPx(newAlarm.early_warning_price!)}` : "no early warning"
    })`,
  });
}

/**
 * PATCH /api/alarms
 * Modify an existing alarm (target price, early warning %, direction, status/re-arm, notes, custom webhook).
 */
export async function PATCH(request: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const userId = await resolveUserId(request, body);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const id = String(body.id || body.alarm_id || "").trim();
  if (!id) {
    return NextResponse.json({ error: "Alarm id is required" }, { status: 400 });
  }

  const alarms = await loadUserAlarms(userId);
  const idx = alarms.findIndex((a) => a.id === id);
  if (idx === -1) {
    return NextResponse.json({ error: "Alarm not found" }, { status: 404 });
  }

  const current = { ...alarms[idx] };

  if (body.symbol !== undefined && String(body.symbol).trim()) {
    current.symbol = normalizeBotSymbol(body.symbol);
  }
  if (body.target_price !== undefined) {
    const tp = Number(body.target_price);
    if (Number.isFinite(tp) && tp > 0) {
      current.target_price = tp;
    }
  }
  if (body.direction === "above" || body.direction === "below") {
    current.direction = body.direction as AlarmDirection;
  } else if (body.reference_price != null && Number(body.reference_price) > 0) {
    current.direction = deriveAlarmDirection(
      current.target_price,
      Number(body.reference_price)
    );
  }

  if (body.early_warning_pct !== undefined) {
    const pct = Number(body.early_warning_pct);
    current.early_warning_pct = Number.isFinite(pct) && pct >= 0 ? pct : 0;
  }

  current.early_warning_price = computeEarlyWarningPrice(
    current.target_price,
    current.direction,
    current.early_warning_pct
  );

  if (body.repeat_mode === "once" || body.repeat_mode === "recurring") {
    current.repeat_mode = body.repeat_mode as AlarmRepeatMode;
  }
  if (typeof body.sound_preset === "string" && body.sound_preset) {
    current.sound_preset = body.sound_preset as AlarmSoundPreset;
  }
  if (body.custom_discord_webhook !== undefined) {
    const cw = body.custom_discord_webhook
      ? String(body.custom_discord_webhook).trim()
      : null;
    if (cw && !isValidDiscordWebhook(cw)) {
      return NextResponse.json(
        {
          error:
            "Custom Discord Webhook must start with https://discord.com/api/webhooks/",
        },
        { status: 400 }
      );
    }
    current.custom_discord_webhook = cw;
  }
  if (body.notes !== undefined) {
    current.notes = body.notes ? String(body.notes).trim() : null;
  }

  if (
    body.status === "active" ||
    body.status === "triggered" ||
    body.status === "paused"
  ) {
    current.status = body.status as AlarmStatus;
    // If re-arming to active, reset fired timestamps so both early warning and target can fire fresh
    if (body.status === "active" && body.rearm !== false) {
      current.early_fired_at = null;
      current.triggered_at = null;
      current.triggered_price = null;
    }
  }

  // If target_price or early_warning_pct changed, reset early_fired_at
  if (
    body.target_price !== undefined ||
    body.early_warning_pct !== undefined
  ) {
    current.early_fired_at = null;
  }

  current.updated_at = new Date().toISOString();
  alarms[idx] = current;
  await saveUserAlarms(userId, alarms);

  return NextResponse.json({
    ok: true,
    alarm: current,
    alarms,
  });
}

/**
 * DELETE /api/alarms
 * Delete single alarm (?id=...), bulk delete ({ ids: [...] }), or clear triggered ({ clear_triggered: true }).
 */
export async function DELETE(request: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    // optional body
  }

  const userId = await resolveUserId(request, body);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const queryId = url.searchParams.get("id");
  const idsToRemove = new Set<string>();

  if (queryId) idsToRemove.add(queryId);
  if (typeof body.id === "string") idsToRemove.add(body.id);
  if (Array.isArray(body.ids)) {
    for (const i of body.ids) idsToRemove.add(String(i));
  }

  const alarms = await loadUserAlarms(userId);
  let nextAlarms: PriceAlarm[];

  if (body.clear_triggered === true) {
    nextAlarms = alarms.filter((a) => a.status !== "triggered");
  } else if (idsToRemove.size > 0) {
    nextAlarms = alarms.filter((a) => !idsToRemove.has(a.id));
  } else {
    return NextResponse.json(
      { error: "Provide id, ids, or clear_triggered: true" },
      { status: 400 }
    );
  }

  await saveUserAlarms(userId, nextAlarms);
  return NextResponse.json({
    ok: true,
    alarms: nextAlarms,
  });
}
