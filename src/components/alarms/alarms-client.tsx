"use client";

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import Link from "next/link";
import { cleanSymbol, fmtPx } from "@/lib/format";
import { playAlarmSound, type AlarmSoundPreset } from "@/lib/audio-alarm-engine";
import { useLivePrices } from "@/components/trades/use-live-prices";
import { ModalShell } from "@/components/ui/modal-shell";
import { ChartModal } from "@/components/charts/chart-modal";
import {
  computeEarlyWarningPrice,
  deriveAlarmDirection,
  EARLY_WARNING_PRESETS,
  evaluateAlarmTick,
  type AlarmChannelConfig,
  type AlarmDirection,
  type AlarmDiscordChannel,
  type AlarmRepeatMode,
  type PriceAlarm,
} from "@/lib/price-alarms";

interface Props {
  initialAlarms: PriceAlarm[];
  initialConfig: AlarmChannelConfig;
}

interface MexcSuggestion {
  symbol: string;
  baseCoin: string;
  quoteCoin: string;
  lastPrice: number | null;
  riseFallRate: number | null;
  baseCoinIconUrl?: string;
}

const SOUND_OPTIONS: { value: AlarmSoundPreset; label: string }[] = [
  { value: "radar_ping", label: "📡 Radar Ping" },
  { value: "breakout_bell", label: "🔔 Breakout Bell" },
  { value: "sonar_pulse", label: "🌊 Sonar Pulse" },
  { value: "chime", label: "✨ Soft Chime" },
];

function genId() {
  return `ch_${Math.random().toString(36).slice(2, 9)}`;
}

export function AlarmsClient({ initialAlarms, initialConfig }: Props) {
  const [alarms, setAlarms] = useState<PriceAlarm[]>(initialAlarms);
  const [config, setConfig] = useState<AlarmChannelConfig>(initialConfig);
  const [activeTab, setActiveTab] = useState<
    "active" | "early_zone" | "triggered" | "all"
  >("active");
  const [searchQuery, setSearchQuery] = useState("");
  const [discordPanelOpen, setDiscordPanelOpen] = useState(
    initialConfig.discord_webhooks.length === 0
  );

  // ── New Alarm Form State ──
  const [symbolInput, setSymbolInput] = useState("BTC_USDT");
  const [suggestions, setSuggestions] = useState<MexcSuggestion[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [selectedLivePrice, setSelectedLivePrice] = useState<number | null>(
    null
  );
  const [targetPriceInput, setTargetPriceInput] = useState("");
  const [directionMode, setDirectionMode] = useState<"auto" | AlarmDirection>(
    "auto"
  );
  const [earlyPctInput, setEarlyPctInput] = useState<string>(
    String(initialConfig.default_early_warning_pct ?? 2)
  );
  const [repeatMode, setRepeatMode] = useState<AlarmRepeatMode>("once");
  const [soundPreset, setSoundPreset] = useState<AlarmSoundPreset>(
    initialConfig.default_sound_preset || "radar_ping"
  );
  const [customWebhookInput, setCustomWebhookInput] = useState("");
  const [notesInput, setNotesInput] = useState("");
  const [creating, setCreating] = useState(false);

  // ── Dedicated Discord Channel Form State ──
  const [channels, setChannels] = useState<AlarmDiscordChannel[]>(
    initialConfig.discord_webhooks.length > 0
      ? initialConfig.discord_webhooks
      : [{ id: genId(), label: "#price-alarms", url: "", enabled: true }]
  );
  const [notifyEarlyDiscord, setNotifyEarlyDiscord] = useState(
    initialConfig.notify_early_discord !== false
  );
  const [notifyTargetDiscord, setNotifyTargetDiscord] = useState(
    initialConfig.notify_target_discord !== false
  );
  const [alsoNotifyMain, setAlsoNotifyMain] = useState(
    Boolean(initialConfig.also_notify_main_channels)
  );
  const [savingConfig, setSavingConfig] = useState(false);
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);

  // ── Editing & UI Feedback State ──
  const [editingAlarm, setEditingAlarm] = useState<PriceAlarm | null>(null);
  const [chartSymbol, setChartSymbol] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<{
    type: "success" | "error" | "alarm";
    text: string;
  } | null>(null);

  const firingInFlightRef = useRef<Set<string>>(new Set());
  const suggestionBoxRef = useRef<HTMLDivElement>(null);

  // Subscribe all alarm symbols + current input symbol to live MEXC prices
  const trackedSymbols = useMemo(() => {
    const set = new Set<string>();
    for (const a of alarms) {
      if (a.symbol) set.add(a.symbol.toUpperCase());
    }
    if (symbolInput.trim()) {
      const s = symbolInput.trim().toUpperCase();
      set.add(s.endsWith("_USDT") ? s : `${s}_USDT`);
    }
    return Array.from(set);
  }, [alarms, symbolInput]);

  const { prices: livePrices, details: contractDetails } = useLivePrices(
    trackedSymbols,
    4
  );

  // Resolve current live price for the selected symbol in the create form
  const normalizedInputSymbol = useMemo(() => {
    const raw = symbolInput.trim().toUpperCase().replace(/[\/\-]/g, "_");
    if (!raw) return "";
    return raw.endsWith("_USDT")
      ? raw
      : raw.endsWith("USDT") && raw.length > 4
      ? `${raw.slice(0, -4)}_USDT`
      : `${raw}_USDT`;
  }, [symbolInput]);

  const currentFormCoinPrice: number | null =
    (normalizedInputSymbol ? livePrices[normalizedInputSymbol] : null) ??
    selectedLivePrice ??
    null;

  // Autocomplete search for MEXC Futures coins
  useEffect(() => {
    const q = symbolInput.trim().replace(/_USDT$/i, "");
    if (!q || !showSuggestions) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      fetch(`/api/mexc/futures?q=${encodeURIComponent(q)}&limit=10`, {
        signal: ctrl.signal,
      })
        .then((r) => r.json())
        .then((data) => {
          if (Array.isArray(data?.contracts)) {
            setSuggestions(data.contracts);
          }
        })
        .catch(() => {});
    }, 180);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [symbolInput, showSuggestions]);

  // Close autocomplete dropdown on outside click
  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (
        suggestionBoxRef.current &&
        !suggestionBoxRef.current.contains(e.target as Node)
      ) {
        setShowSuggestions(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, []);

  // Poll /api/alarms every 10s so background watcher triggers sync to UI automatically
  const refreshAlarms = useCallback(async () => {
    try {
      const res = await fetch("/api/alarms");
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data?.alarms)) {
        setAlarms(data.alarms);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    const id = setInterval(refreshAlarms, 10_000);
    return () => clearInterval(id);
  }, [refreshAlarms]);

  // ── Real-Time Price Tick Evaluation (Early Warning & Target Hit) ──
  useEffect(() => {
    if (alarms.length === 0) return;

    for (const alarm of alarms) {
      if (alarm.status !== "active") continue;
      const currentPx = livePrices[alarm.symbol.toUpperCase()];
      if (!currentPx || currentPx <= 0) continue;

      const { triggerTarget, triggerEarlyWarning } = evaluateAlarmTick(
        alarm,
        currentPx
      );

      if (!triggerTarget && !triggerEarlyWarning) continue;

      const eventType = triggerTarget ? "target_hit" : "early_warning";
      const flightKey = `${alarm.id}:${eventType}:${alarm.triggered_at || ""}:${alarm.early_fired_at || ""}`;
      if (firingInFlightRef.current.has(flightKey)) continue;
      firingInFlightRef.current.add(flightKey);

      // Play audio alarm immediately in browser
      playAlarmSound(alarm.sound_preset || "radar_ping");

      const sym = cleanSymbol(alarm.symbol);
      setToastMsg({
        type: "alarm",
        text:
          eventType === "target_hit"
            ? `🚨 ALARM HIT: ${sym}/USDT reached target $${fmtPx(alarm.target_price)} (Live: $${fmtPx(currentPx)})!`
            : `⚠️ EARLY WARNING (${alarm.early_warning_pct}% before hit): ${sym}/USDT is at $${fmtPx(currentPx)} — approaching $${fmtPx(alarm.target_price)}!`,
      });

      // Atomically claim & dispatch Discord webhook via backend API
      fetch("/api/alarms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fire_event",
          alarm_id: alarm.id,
          event: eventType,
          current_price: currentPx,
        }),
      })
        .then((r) => r.json())
        .then((resData) => {
          if (resData?.alarm) {
            setAlarms((prev) =>
              prev.map((a) => (a.id === resData.alarm.id ? resData.alarm : a))
            );
          }
        })
        .catch(() => {})
        .finally(() => {
          setTimeout(() => {
            firingInFlightRef.current.delete(flightKey);
          }, 5000);
        });
    }
  }, [alarms, livePrices]);

  // ── Computed Preview for New Alarm Form ──
  const previewTargetNum = Number(targetPriceInput);
  const previewEarlyPctNum = Math.max(0, Number(earlyPctInput) || 0);
  const previewDirection: AlarmDirection = useMemo(() => {
    if (directionMode === "above" || directionMode === "below") {
      return directionMode;
    }
    return deriveAlarmDirection(previewTargetNum, currentFormCoinPrice);
  }, [directionMode, previewTargetNum, currentFormCoinPrice]);

  const previewEarlyPrice = useMemo(() => {
    if (!Number.isFinite(previewTargetNum) || previewTargetNum <= 0) return null;
    return computeEarlyWarningPrice(
      previewTargetNum,
      previewDirection,
      previewEarlyPctNum
    );
  }, [previewTargetNum, previewDirection, previewEarlyPctNum]);

  function applyQuickOffsetPct(pctOffset: number) {
    if (!currentFormCoinPrice || currentFormCoinPrice <= 0) return;
    const raw = currentFormCoinPrice * (1 + pctOffset / 100);
    setTargetPriceInput(String(Number(raw.toPrecision(6))));
    setDirectionMode(pctOffset >= 0 ? "above" : "below");
  }

  // ── Handlers ──
  async function handleCreateAlarm(e: React.FormEvent) {
    e.preventDefault();
    if (!normalizedInputSymbol) {
      setToastMsg({ type: "error", text: "Enter a coin symbol (e.g. BTC_USDT)." });
      return;
    }
    const tp = Number(targetPriceInput);
    if (!Number.isFinite(tp) || tp <= 0) {
      setToastMsg({
        type: "error",
        text: "Enter a valid positive Target Alarm Price.",
      });
      return;
    }

    setCreating(true);
    setToastMsg(null);
    try {
      const res = await fetch("/api/alarms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create",
          symbol: normalizedInputSymbol,
          target_price: tp,
          direction: directionMode === "auto" ? previewDirection : directionMode,
          reference_price: currentFormCoinPrice,
          early_warning_pct: previewEarlyPctNum,
          repeat_mode: repeatMode,
          sound_preset: soundPreset,
          custom_discord_webhook: customWebhookInput.trim() || null,
          notes: notesInput.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to create alarm");

      if (Array.isArray(data.alarms)) {
        setAlarms(data.alarms);
      } else if (data.alarm) {
        setAlarms((prev) => [data.alarm, ...prev]);
      }
      setTargetPriceInput("");
      setNotesInput("");
      setToastMsg({
        type: "success",
        text: data.message || "Price alarm armed ✓",
      });
    } catch (err) {
      setToastMsg({
        type: "error",
        text: (err as Error).message,
      });
    } finally {
      setCreating(false);
    }
  }

  async function handleSaveDiscordConfig() {
    setSavingConfig(true);
    setToastMsg(null);
    try {
      const res = await fetch("/api/alarms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_config",
          discord_webhooks: channels.filter((c) => c.url.trim()),
          default_early_warning_pct: previewEarlyPctNum,
          default_sound_preset: soundPreset,
          notify_early_discord: notifyEarlyDiscord,
          notify_target_discord: notifyTargetDiscord,
          also_notify_main_channels: alsoNotifyMain,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to save Discord channels");
      if (data.config) setConfig(data.config);
      setToastMsg({
        type: "success",
        text: "Dedicated Alarm Discord Channel settings saved ✓",
      });
    } catch (err) {
      setToastMsg({ type: "error", text: (err as Error).message });
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleTestDiscordChannel(ch: AlarmDiscordChannel) {
    if (!ch.url.trim()) {
      setToastMsg({
        type: "error",
        text: "Paste a Discord Webhook URL first.",
      });
      return;
    }
    setTestingChannelId(ch.id);
    setToastMsg(null);
    try {
      const res = await fetch("/api/alarms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "test_discord",
          webhook_url: ch.url.trim(),
          label: ch.label || "Alarm Channel",
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Discord test failed");
      setToastMsg({
        type: "success",
        text: data.message || "Test message sent to Discord ✓",
      });
    } catch (err) {
      setToastMsg({ type: "error", text: (err as Error).message });
    } finally {
      setTestingChannelId(null);
    }
  }

  async function handleUpdateAlarm(
    id: string,
    patch: Record<string, unknown>,
    successText?: string
  ) {
    try {
      const res = await fetch("/api/alarms", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, ...patch }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to update alarm");
      if (Array.isArray(data.alarms)) setAlarms(data.alarms);
      if (successText) setToastMsg({ type: "success", text: successText });
    } catch (err) {
      setToastMsg({ type: "error", text: (err as Error).message });
    }
  }

  async function handleDeleteAlarm(id: string) {
    try {
      const res = await fetch(`/api/alarms?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to delete alarm");
      if (Array.isArray(data.alarms)) setAlarms(data.alarms);
      setToastMsg({ type: "success", text: "Alarm deleted." });
    } catch (err) {
      setToastMsg({ type: "error", text: (err as Error).message });
    }
  }

  async function handleClearTriggered() {
    try {
      const res = await fetch("/api/alarms", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clear_triggered: true }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to clear triggered alarms");
      if (Array.isArray(data.alarms)) setAlarms(data.alarms);
      setToastMsg({ type: "success", text: "Cleared all triggered alarms ✓" });
    } catch (err) {
      setToastMsg({ type: "error", text: (err as Error).message });
    }
  }

  // ── Enriched Alarms with Live Distance & Early Zone Detection ──
  const enrichedAlarms = useMemo(() => {
    return alarms.map((a) => {
      const lastPx = livePrices[a.symbol.toUpperCase()] ?? null;
      const detail =
        contractDetails?.[a.symbol.toUpperCase()] ??
        contractDetails?.[cleanSymbol(a.symbol)] ??
        null;

      let distPct: number | null = null;
      let dollarDiff: number | null = null;
      let inEarlyZone = false;

      if (lastPx && lastPx > 0 && a.target_price > 0) {
        dollarDiff = a.target_price - lastPx;
        distPct = (Math.abs(a.target_price - lastPx) / a.target_price) * 100;
        if (
          a.status === "active" &&
          a.early_warning_pct > 0 &&
          distPct <= a.early_warning_pct
        ) {
          inEarlyZone = true;
        }
      }

      return {
        ...a,
        lastPx,
        distPct,
        dollarDiff,
        inEarlyZone,
        iconUrl: detail?.baseCoinIconUrl || null,
      };
    });
  }, [alarms, livePrices, contractDetails]);

  const counts = useMemo(() => {
    const active = enrichedAlarms.filter((a) => a.status === "active").length;
    const earlyZone = enrichedAlarms.filter(
      (a) => a.status === "active" && a.inEarlyZone
    ).length;
    const triggered = enrichedAlarms.filter(
      (a) => a.status === "triggered"
    ).length;
    const activeChannels = (config.discord_webhooks || []).filter(
      (c) => c.enabled !== false && c.url
    ).length;
    return { active, earlyZone, triggered, all: enrichedAlarms.length, activeChannels };
  }, [enrichedAlarms, config.discord_webhooks]);

  const filteredAlarms = useMemo(() => {
    return enrichedAlarms.filter((a) => {
      if (activeTab === "active" && a.status !== "active") return false;
      if (
        activeTab === "early_zone" &&
        !(a.status === "active" && (a.inEarlyZone || a.early_fired_at))
      )
        return false;
      if (activeTab === "triggered" && a.status !== "triggered") return false;

      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        const matchSym = a.symbol.toLowerCase().includes(q);
        const matchNote = (a.notes || "").toLowerCase().includes(q);
        if (!matchSym && !matchNote) return false;
      }
      return true;
    });
  }, [enrichedAlarms, activeTab, searchQuery]);

  return (
    <div className="flex flex-col gap-6">
      {/* ── Page Header ── */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <p className="eyebrow mb-1">Real-Time Target &amp; Early Proximity Radar</p>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-text mb-1 flex items-center gap-2.5">
            <span>🔔</span>
            <span>Price Alarms</span>
          </h1>
          <p className="text-sm text-muted">
            Set target price alarms for any coin with a pre-hit Early Warning percentage (e.g.{" "}
            <span className="font-mono text-amber-400 font-semibold">2% before target</span>) routed to a dedicated Discord channel.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setDiscordPanelOpen((prev) => !prev)}
            className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 border transition-all cursor-pointer ${
              discordPanelOpen
                ? "bg-indigo-500/20 text-indigo-300 border-indigo-500/40"
                : "bg-panel hover:bg-panel-soft text-text border-line"
            }`}
          >
            <span>💬</span>
            <span>
              Alarm Discord Channel ({counts.activeChannels} Active)
            </span>
          </button>
          <button
            type="button"
            onClick={() => playAlarmSound(soundPreset)}
            className="px-3 py-2 rounded-xl bg-panel hover:bg-panel-soft text-xs font-semibold text-muted hover:text-text border border-line transition-colors cursor-pointer flex items-center gap-1.5"
            title="Test Alarm Audio Tone"
          >
            <span>🔊</span>
            <span>Test Sound</span>
          </button>
        </div>
      </div>

      {/* ── Toast / Live Alarm Banner ── */}
      {toastMsg && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs font-mono flex items-center justify-between gap-3 animate-in fade-in duration-200 ${
            toastMsg.type === "error"
              ? "bg-loss/10 border-loss/30 text-loss"
              : toastMsg.type === "alarm"
              ? "bg-amber-500/15 border-amber-500/40 text-amber-300 font-bold shadow-lg"
              : "bg-gain/10 border-gain/30 text-gain"
          }`}
        >
          <span>{toastMsg.text}</span>
          <button
            type="button"
            onClick={() => setToastMsg(null)}
            className="text-muted hover:text-text cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* ── KPI Strip ── */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="rounded-xl border border-line bg-panel/50 p-3.5 flex flex-col gap-1">
          <span className="text-[11px] font-mono uppercase tracking-wider text-muted">
            Armed Alarms
          </span>
          <div className="flex items-baseline justify-between">
            <span className="text-2xl font-bold font-mono text-emerald-400">
              {counts.active}
            </span>
            <span className="text-[10px] font-mono text-emerald-400/80 bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20">
              24/7 WebSocket
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3.5 flex flex-col gap-1">
          <span className="text-[11px] font-mono uppercase tracking-wider text-amber-300/90">
            In Early Warning Zone
          </span>
          <div className="flex items-baseline justify-between">
            <span className="text-2xl font-bold font-mono text-amber-400">
              {counts.earlyZone}
            </span>
            <span className="text-[10px] font-mono text-amber-300 bg-amber-500/15 px-2 py-0.5 rounded border border-amber-500/30">
              Pre-Hit Radar
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-line bg-panel/50 p-3.5 flex flex-col gap-1">
          <span className="text-[11px] font-mono uppercase tracking-wider text-muted">
            Triggered Hits
          </span>
          <div className="flex items-baseline justify-between">
            <span className="text-2xl font-bold font-mono text-text">
              {counts.triggered}
            </span>
            <span className="text-[10px] font-mono text-muted">
              Can Re-arm 1-Click
            </span>
          </div>
        </div>

        <div
          onClick={() => setDiscordPanelOpen(true)}
          className="rounded-xl border border-indigo-500/25 bg-indigo-500/5 p-3.5 flex flex-col gap-1 cursor-pointer hover:bg-indigo-500/10 transition-colors"
        >
          <span className="text-[11px] font-mono uppercase tracking-wider text-indigo-300">
            Dedicated Discord Channel
          </span>
          <div className="flex items-baseline justify-between">
            <span className="text-2xl font-bold font-mono text-indigo-400">
              {counts.activeChannels}
            </span>
            <span className="text-[10px] font-mono text-indigo-300 underline">
              Configure →
            </span>
          </div>
        </div>
      </div>

      {/* ── Dedicated Alarm Discord Channel Configuration Panel ── */}
      {discordPanelOpen && (
        <div className="rounded-2xl border border-indigo-500/30 bg-panel/60 p-5 sm:p-6 flex flex-col gap-4 shadow-md animate-in fade-in duration-150">
          <div className="flex items-start justify-between flex-wrap gap-3">
            <div className="flex flex-col gap-0.5">
              <h3 className="text-sm font-semibold text-text flex items-center gap-2">
                <span>💬</span>
                <span>Dedicated Discord Channel for Price Alarms</span>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 uppercase">
                  Separate from Trades / Watchlist
                </span>
              </h3>
              <p className="text-xs text-muted">
                Add one or more Discord Webhook URLs strictly for your Price Alarms and Early Proximity Warnings (e.g.{" "}
                <code className="font-mono text-indigo-300">#price-alarms</code>). These are completely separate from the trade alerts in Settings.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setDiscordPanelOpen(false)}
              className="text-xs text-muted hover:text-text px-2 py-1 rounded border border-line cursor-pointer"
            >
              Hide Panel
            </button>
          </div>

          <div className="flex flex-col gap-2.5">
            {channels.map((ch, idx) => (
              <div
                key={ch.id}
                className="grid grid-cols-1 sm:grid-cols-[180px_1fr_auto] gap-2 items-center p-2.5 rounded-xl bg-canvas/50 border border-line"
              >
                <input
                  type="text"
                  value={ch.label}
                  onChange={(e) => {
                    const next = [...channels];
                    next[idx] = { ...ch, label: e.target.value };
                    setChannels(next);
                  }}
                  placeholder="#price-alarms"
                  className="hairline bg-panel px-3 py-1.5 rounded text-xs font-mono outline-none focus:border-accent"
                />
                <input
                  type="text"
                  value={ch.url}
                  onChange={(e) => {
                    const next = [...channels];
                    next[idx] = { ...ch, url: e.target.value };
                    setChannels(next);
                  }}
                  placeholder="https://discord.com/api/webhooks/..."
                  className="hairline bg-panel px-3 py-1.5 rounded text-xs font-mono outline-none focus:border-accent"
                />
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleTestDiscordChannel(ch)}
                    disabled={testingChannelId === ch.id}
                    className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border border-indigo-500/30 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                  >
                    {testingChannelId === ch.id ? "Testing…" : "🧪 Test Channel"}
                  </button>
                  {channels.length > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        setChannels(channels.filter((_, i) => i !== idx))
                      }
                      className="p-1.5 text-muted hover:text-loss cursor-pointer"
                      title="Remove channel"
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>
            ))}

            <div className="flex items-center justify-between flex-wrap gap-3 pt-1">
              <button
                type="button"
                onClick={() =>
                  setChannels([
                    ...channels,
                    {
                      id: genId(),
                      label: `#alarm-channel-${channels.length + 1}`,
                      url: "",
                      enabled: true,
                    },
                  ])
                }
                className="px-3 py-1.5 text-xs font-semibold text-indigo-300 border border-indigo-500/30 rounded-lg hover:bg-indigo-500/10 transition-colors cursor-pointer"
              >
                + Add Another Alarm Discord Channel
              </button>

              <div className="flex items-center gap-4 flex-wrap text-xs">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={notifyEarlyDiscord}
                    onChange={(e) => setNotifyEarlyDiscord(e.target.checked)}
                    className="accent-accent"
                  />
                  <span className="text-text">
                    Alert on Early Warning (e.g. 2% before hit)
                  </span>
                </label>

                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={notifyTargetDiscord}
                    onChange={(e) => setNotifyTargetDiscord(e.target.checked)}
                    className="accent-accent"
                  />
                  <span className="text-text">Alert on Target Price Hit</span>
                </label>

                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={alsoNotifyMain}
                    onChange={(e) => setAlsoNotifyMain(e.target.checked)}
                    className="accent-accent"
                  />
                  <span className="text-muted">
                    Also send to main Settings Discord
                  </span>
                </label>
              </div>
            </div>
          </div>

          <div className="flex justify-end pt-2 border-t border-line">
            <button
              type="button"
              onClick={handleSaveDiscordConfig}
              disabled={savingConfig}
              className="accent-btn px-4 py-2 text-xs font-semibold rounded-lg cursor-pointer disabled:opacity-50"
            >
              {savingConfig
                ? "Saving Discord Channel…"
                : "💾 Save Alarm Discord Channel"}
            </button>
          </div>
        </div>
      )}

      {/* ── Create New Price Alarm Builder Card ── */}
      <form
        onSubmit={handleCreateAlarm}
        className="rounded-2xl border border-line bg-panel/40 p-5 sm:p-6 flex flex-col gap-5 shadow-xs"
      >
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex flex-col gap-0.5">
            <h3 className="text-sm font-semibold text-text flex items-center gap-2">
              <span>⚡</span>
              <span>Set New Coin / Token Price Alarm</span>
            </h3>
            <p className="text-xs text-muted">
              Choose a token, set your target price, and pick how many percent before hitting the target you want an Early Warning alert.
            </p>
          </div>

          {currentFormCoinPrice != null && currentFormCoinPrice > 0 && (
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-canvas border border-line text-xs font-mono">
              <span className="text-muted">
                {cleanSymbol(normalizedInputSymbol)} Live Mark:
              </span>
              <span className="font-bold text-accent">
                ${fmtPx(currentFormCoinPrice)}
              </span>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
          {/* 1. Coin / Token Input with Autocomplete */}
          <div
            ref={suggestionBoxRef}
            className="md:col-span-3 flex flex-col gap-1.5 relative"
          >
            <label className="text-xs font-medium text-muted">
              Coin / Token (USDT Perp)
            </label>
            <input
              type="text"
              value={symbolInput}
              onFocus={() => setShowSuggestions(true)}
              onChange={(e) => {
                setSymbolInput(e.target.value.toUpperCase());
                setShowSuggestions(true);
              }}
              placeholder="e.g. BTC, SOL, PEPE"
              className="hairline bg-panel px-3 py-2 text-sm font-mono rounded-lg outline-none focus:border-accent"
            />

            {showSuggestions && suggestions.length > 0 && (
              <div className="absolute top-full left-0 right-0 mt-1 z-30 rounded-xl border border-line bg-panel shadow-2xl max-h-60 overflow-y-auto divide-y divide-line/50">
                {suggestions.map((sug) => (
                  <button
                    key={sug.symbol}
                    type="button"
                    onClick={() => {
                      setSymbolInput(sug.symbol);
                      if (sug.lastPrice) setSelectedLivePrice(sug.lastPrice);
                      setShowSuggestions(false);
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-panel-soft flex items-center justify-between text-xs font-mono cursor-pointer"
                  >
                    <div className="flex items-center gap-2">
                      {sug.baseCoinIconUrl ? (
                        <img
                          src={sug.baseCoinIconUrl}
                          alt={sug.baseCoin}
                          className="w-4 h-4 rounded-full"
                        />
                      ) : (
                        <span className="w-4 h-4 rounded-full bg-accent/20 text-accent flex items-center justify-center text-[9px] font-bold">
                          {sug.baseCoin.slice(0, 2)}
                        </span>
                      )}
                      <span className="font-bold text-text">{sug.baseCoin}</span>
                      <span className="text-[10px] text-muted">/USDT</span>
                    </div>
                    {sug.lastPrice != null && (
                      <span className="text-accent">
                        ${fmtPx(sug.lastPrice)}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}

            {/* Quick popular coins */}
            <div className="flex items-center gap-1 flex-wrap pt-0.5">
              {["BTC", "ETH", "SOL", "SUI", "PEPE", "DOGE"].map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setSymbolInput(`${c}_USDT`)}
                  className={`px-1.5 py-0.5 rounded text-[10px] font-mono border cursor-pointer transition-colors ${
                    cleanSymbol(normalizedInputSymbol) === c
                      ? "bg-accent/15 text-accent border-accent/40 font-bold"
                      : "bg-canvas/60 text-muted hover:text-text border-line"
                  }`}
                >
                  {c}
                </button>
              ))}
            </div>
          </div>

          {/* 2. Target Alarm Price + Quick % Offset Buttons */}
          <div className="md:col-span-4 flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-muted">
                Target Alarm Price (USDT)
              </label>
              {currentFormCoinPrice != null &&
                previewTargetNum > 0 && (
                  <span
                    className={`text-[11px] font-mono font-bold ${
                      previewTargetNum >= currentFormCoinPrice
                        ? "text-emerald-400"
                        : "text-rose-400"
                    }`}
                  >
                    {previewTargetNum >= currentFormCoinPrice ? "+" : ""}
                    {(
                      ((previewTargetNum - currentFormCoinPrice) /
                        currentFormCoinPrice) *
                      100
                    ).toFixed(2)}
                    % from live
                  </span>
                )}
            </div>
            <input
              type="number"
              step="any"
              value={targetPriceInput}
              onChange={(e) => setTargetPriceInput(e.target.value)}
              placeholder={
                currentFormCoinPrice
                  ? `e.g. ${Number((currentFormCoinPrice * 1.05).toPrecision(5))}`
                  : "Enter target price..."
              }
              className="hairline bg-panel px-3 py-2 text-sm font-mono rounded-lg outline-none focus:border-accent"
            />
            {/* Quick % offset pills */}
            <div className="flex items-center gap-1 flex-wrap pt-0.5">
              <span className="text-[10px] text-muted font-mono mr-0.5">
                Quick Set:
              </span>
              {[
                { label: "+1%", val: 1 },
                { label: "+2%", val: 2 },
                { label: "+5%", val: 5 },
                { label: "+10%", val: 10 },
                { label: "-1%", val: -1 },
                { label: "-2%", val: -2 },
                { label: "-5%", val: -5 },
              ].map((btn) => (
                <button
                  key={btn.label}
                  type="button"
                  disabled={!currentFormCoinPrice}
                  onClick={() => applyQuickOffsetPct(btn.val)}
                  className={`px-1.5 py-0.5 rounded text-[10px] font-mono border cursor-pointer disabled:opacity-40 ${
                    btn.val > 0
                      ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/25 hover:bg-emerald-500/20"
                      : "bg-rose-500/10 text-rose-300 border-rose-500/25 hover:bg-rose-500/20"
                  }`}
                >
                  {btn.label}
                </button>
              ))}
            </div>
          </div>

          {/* 3. Early Warning Percentage Before Hit (e.g. 2% or custom %) */}
          <div className="md:col-span-5 flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-amber-300 flex items-center gap-1.5">
                <span>⚠️</span>
                <span>Early Warning (% Before It Hits Alarm)</span>
              </label>
              {previewEarlyPrice != null && previewEarlyPctNum > 0 && (
                <span className="text-[11px] font-mono text-amber-400 font-semibold">
                  Pre-Alerts at ${fmtPx(previewEarlyPrice)}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1 flex-wrap flex-1">
                {EARLY_WARNING_PRESETS.map((p) => {
                  const isSel = Number(earlyPctInput) === p.value && earlyPctInput !== "";
                  return (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => setEarlyPctInput(String(p.value))}
                      className={`px-2.5 py-1.5 rounded-lg text-xs font-mono font-semibold border transition-all cursor-pointer ${
                        isSel
                          ? "bg-amber-500/20 text-amber-300 border-amber-500/50 shadow-xs"
                          : "bg-panel text-muted hover:text-text border-line"
                      }`}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-1 w-24 shrink-0">
                <input
                  type="number"
                  step="0.1"
                  min="0"
                  max="90"
                  value={earlyPctInput}
                  onChange={(e) => setEarlyPctInput(e.target.value)}
                  placeholder="2.0"
                  className="hairline bg-panel px-2.5 py-1.5 text-xs font-mono rounded-lg outline-none focus:border-amber-400 w-full"
                  title="Custom Early Warning Percentage"
                />
                <span className="text-xs font-mono text-muted">%</span>
              </div>
            </div>

            <span className="text-[11px] text-muted">
              {previewEarlyPctNum > 0 ? (
                <>
                  Fires a heads-up alert when price gets within{" "}
                  <strong className="text-amber-300 font-mono">
                    {previewEarlyPctNum}%
                  </strong>{" "}
                  of your target{" "}
                  {previewEarlyPrice != null && (
                    <>
                      (<strong className="text-amber-300 font-mono">${fmtPx(previewEarlyPrice)}</strong>)
                    </>
                  )}
                  , then fires the main alarm at{" "}
                  <strong className="text-text font-mono">
                    {previewTargetNum > 0 ? `$${fmtPx(previewTargetNum)}` : "target"}
                  </strong>
                  .
                </>
              ) : (
                "Early warning disabled (0%). Will only alert when exact target price is reached."
              )}
            </span>
          </div>
        </div>

        {/* Secondary Options Row: Direction, Repeat Mode, Sound, Notes, Submit */}
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-12 gap-3 pt-2 border-t border-line/60 items-end">
          <label className="md:col-span-2 flex flex-col gap-1 text-xs text-muted">
            <span>Trigger Condition</span>
            <select
              value={directionMode}
              onChange={(e) =>
                setDirectionMode(e.target.value as "auto" | AlarmDirection)
              }
              className="hairline bg-panel px-2.5 py-2 rounded-lg text-xs font-mono outline-none focus:border-accent cursor-pointer"
            >
              <option value="auto">
                Auto ({previewDirection === "above" ? "↗ Crosses Above" : "↘ Crosses Below"})
              </option>
              <option value="above">↗ Crosses Above</option>
              <option value="below">↘ Crosses Below</option>
            </select>
          </label>

          <label className="md:col-span-2 flex flex-col gap-1 text-xs text-muted">
            <span>Repeat Mode</span>
            <select
              value={repeatMode}
              onChange={(e) =>
                setRepeatMode(e.target.value as AlarmRepeatMode)
              }
              className="hairline bg-panel px-2.5 py-2 rounded-lg text-xs font-mono outline-none focus:border-accent cursor-pointer"
            >
              <option value="once">1️⃣ One-Time Alarm</option>
              <option value="recurring">🔄 Recurring (Auto Re-arm)</option>
            </select>
          </label>

          <label className="md:col-span-2 flex flex-col gap-1 text-xs text-muted">
            <span>Alarm Sound</span>
            <select
              value={soundPreset}
              onChange={(e) =>
                setSoundPreset(e.target.value as AlarmSoundPreset)
              }
              className="hairline bg-panel px-2.5 py-2 rounded-lg text-xs font-mono outline-none focus:border-accent cursor-pointer"
            >
              {SOUND_OPTIONS.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>

          <label className="md:col-span-4 flex flex-col gap-1 text-xs text-muted">
            <span>Alarm Note / Context (Optional)</span>
            <input
              type="text"
              value={notesInput}
              onChange={(e) => setNotesInput(e.target.value)}
              placeholder="e.g. Breakout level / Take partial profit / Check funding"
              className="hairline bg-panel px-3 py-2 rounded-lg text-xs outline-none focus:border-accent"
            />
          </label>

          <div className="md:col-span-2 flex justify-end">
            <button
              type="submit"
              disabled={creating}
              className="w-full accent-btn px-4 py-2.5 text-xs font-semibold rounded-xl cursor-pointer disabled:opacity-50 flex items-center justify-center gap-1.5 shadow-sm"
            >
              <span>🔔</span>
              <span>{creating ? "Arming…" : "Set Price Alarm"}</span>
            </button>
          </div>
        </div>
      </form>

      {/* ── Filter Tabs & Search Bar ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-line pb-3">
        <div className="flex items-center gap-1.5 flex-wrap">
          {(
            [
              { id: "active", label: "🟢 Armed", count: counts.active },
              {
                id: "early_zone",
                label: "⚠️ Early Warning Zone",
                count: counts.earlyZone,
              },
              {
                id: "triggered",
                label: "🚨 Triggered",
                count: counts.triggered,
              },
              { id: "all", label: "All Alarms", count: counts.all },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-mono font-semibold transition-all cursor-pointer flex items-center gap-1.5 border ${
                activeTab === t.id
                  ? "bg-accent/15 text-accent border-accent/40"
                  : "bg-panel/60 text-muted hover:text-text border-line"
              }`}
            >
              <span>{t.label}</span>
              <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-canvas/80">
                {t.count}
              </span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter coin or note…"
            className="hairline bg-panel px-3 py-1.5 rounded-lg text-xs font-mono outline-none focus:border-accent w-48"
          />
          {counts.triggered > 0 && (
            <button
              type="button"
              onClick={handleClearTriggered}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold text-muted hover:text-loss border border-line hover:border-loss/40 transition-colors cursor-pointer whitespace-nowrap"
            >
              Clear Triggered ({counts.triggered})
            </button>
          )}
        </div>
      </div>

      {/* ── Live Alarms Table ── */}
      {filteredAlarms.length === 0 ? (
        <div className="rounded-2xl border border-line bg-panel/30 p-12 text-center flex flex-col items-center gap-2">
          <span className="text-3xl">🔔</span>
          <h4 className="text-sm font-semibold text-text">
            No price alarms in this view
          </h4>
          <p className="text-xs text-muted max-w-md">
            Set a coin target price above with an Early Warning percentage (like 2%) to receive real-time audio and Discord alerts before price hits your level.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-line bg-panel/40 shadow-xs">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-line bg-panel/80 text-[10px] font-mono uppercase tracking-wider text-muted">
                <th className="py-3 px-4">Coin</th>
                <th className="py-3 px-3">Live Price</th>
                <th className="py-3 px-3">Target Alarm</th>
                <th className="py-3 px-3">Early Warning (% Before Hit)</th>
                <th className="py-3 px-3">Live Distance</th>
                <th className="py-3 px-3">Status</th>
                <th className="py-3 px-3">Notes / Channel</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/60 font-mono">
              {filteredAlarms.map((alarm) => {
                const sym = cleanSymbol(alarm.symbol);
                const isAbove = alarm.direction === "above";

                return (
                  <tr
                    key={alarm.id}
                    className={`transition-colors ${
                      alarm.inEarlyZone
                        ? "bg-amber-500/8 hover:bg-amber-500/12"
                        : "hover:bg-panel/60"
                    }`}
                  >
                    {/* Coin */}
                    <td className="py-3 px-4 whitespace-nowrap">
                      <div className="flex items-center gap-2.5">
                        {alarm.iconUrl ? (
                          <img
                            src={alarm.iconUrl}
                            alt={sym}
                            className="w-6 h-6 rounded-full border border-line"
                          />
                        ) : (
                          <div className="w-6 h-6 rounded-full bg-accent/15 border border-accent/30 text-accent flex items-center justify-center text-[10px] font-bold">
                            {sym.slice(0, 3)}
                          </div>
                        )}
                        <div className="flex flex-col">
                          <div className="flex items-center gap-1.5">
                            <Link
                              href={`/token/${sym}`}
                              className="font-bold text-sm text-text hover:text-accent transition-colors"
                            >
                              {sym}
                            </Link>
                            <span className="text-[10px] text-muted">/USDT</span>
                          </div>
                          <span className="text-[10px] text-muted">
                            {alarm.repeat_mode === "recurring"
                              ? "🔄 Recurring"
                              : "1️⃣ One-Time"}
                          </span>
                        </div>
                      </div>
                    </td>

                    {/* Live Price */}
                    <td className="py-3 px-3 whitespace-nowrap">
                      {alarm.lastPx ? (
                        <span className="font-bold text-text text-sm">
                          ${fmtPx(alarm.lastPx)}
                        </span>
                      ) : (
                        <span className="text-muted">Loading…</span>
                      )}
                    </td>

                    {/* Target Alarm Price */}
                    <td className="py-3 px-3 whitespace-nowrap">
                      <div className="flex flex-col gap-0.5">
                        <span
                          className={`inline-flex items-center gap-1 font-bold text-sm ${
                            isAbove ? "text-emerald-400" : "text-rose-400"
                          }`}
                        >
                          <span>{isAbove ? "↗ ABOVE" : "↘ BELOW"}</span>
                          <span>${fmtPx(alarm.target_price)}</span>
                        </span>
                        {alarm.triggered_at && (
                          <span className="text-[10px] text-muted">
                            Hit @ $
                            {fmtPx(alarm.triggered_price ?? alarm.target_price)}
                          </span>
                        )}
                      </div>
                    </td>

                    {/* Early Warning (% Before Hit) */}
                    <td className="py-3 px-3 whitespace-nowrap">
                      {alarm.early_warning_pct > 0 &&
                      alarm.early_warning_price != null ? (
                        <div className="flex flex-col gap-0.5">
                          <div className="flex items-center gap-1.5">
                            <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                              {alarm.early_warning_pct}% Early
                            </span>
                            <span className="text-text font-semibold">
                              ${fmtPx(alarm.early_warning_price)}
                            </span>
                          </div>
                          {alarm.early_fired_at ? (
                            <span className="text-[10px] text-amber-400 font-semibold">
                              ✓ Early Alert Dispatched
                            </span>
                          ) : (
                            <span className="text-[10px] text-muted">
                              Arms at {alarm.early_warning_pct}% before target
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-muted text-[11px]">Off (0%)</span>
                      )}
                    </td>

                    {/* Live Distance */}
                    <td className="py-3 px-3 whitespace-nowrap">
                      {alarm.distPct != null && alarm.dollarDiff != null ? (
                        <div className="flex flex-col gap-1 min-w-[125px]">
                          <div className="flex items-center justify-between text-[11px]">
                            <span
                              className={`font-bold ${
                                alarm.inEarlyZone
                                  ? "text-amber-400"
                                  : "text-text"
                              }`}
                            >
                              {alarm.distPct.toFixed(2)}% away
                            </span>
                            <span className="text-[10px] text-muted">
                              {alarm.dollarDiff >= 0 ? "+" : "-"}$
                              {fmtPx(Math.abs(alarm.dollarDiff))}
                            </span>
                          </div>
                          <div className="w-full h-1.5 rounded-full bg-canvas overflow-hidden border border-line/60">
                            <div
                              className={`h-full rounded-full transition-all duration-300 ${
                                alarm.status === "triggered"
                                  ? "bg-emerald-400"
                                  : alarm.inEarlyZone
                                  ? "bg-amber-400 animate-pulse"
                                  : "bg-accent"
                              }`}
                              style={{
                                width: `${Math.min(
                                  100,
                                  Math.max(8, 100 - alarm.distPct * 8)
                                )}%`,
                              }}
                            />
                          </div>
                        </div>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>

                    {/* Status Badge */}
                    <td className="py-3 px-3 whitespace-nowrap">
                      {alarm.status === "triggered" ? (
                        <span className="px-2 py-1 rounded-lg text-[10px] font-bold bg-rose-500/15 text-rose-300 border border-rose-500/30">
                          🚨 Triggered
                        </span>
                      ) : alarm.status === "paused" ? (
                        <span className="px-2 py-1 rounded-lg text-[10px] font-bold bg-panel text-muted border border-line">
                          ⏸ Paused
                        </span>
                      ) : alarm.inEarlyZone ? (
                        <span className="px-2 py-1 rounded-lg text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 animate-pulse">
                          ⚠️ In {alarm.early_warning_pct}% Zone!
                        </span>
                      ) : (
                        <span className="px-2 py-1 rounded-lg text-[10px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                          🟢 Armed
                        </span>
                      )}
                    </td>

                    {/* Notes & Discord Channel */}
                    <td className="py-3 px-3 max-w-[220px]">
                      <div className="flex flex-col gap-0.5 font-sans">
                        <span className="text-xs text-text truncate">
                          {alarm.notes || "—"}
                        </span>
                        <span className="text-[10px] font-mono text-indigo-300 truncate">
                          💬{" "}
                          {alarm.custom_discord_webhook
                            ? "Custom Webhook"
                            : counts.activeChannels > 0
                            ? config.discord_webhooks
                                .filter((c) => c.enabled !== false && c.url)
                                .map((c) => c.label)
                                .join(", ")
                            : "In-App + Audio"}
                        </span>
                      </div>
                    </td>

                    {/* Actions */}
                    <td className="py-3 px-4 whitespace-nowrap text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        {alarm.status === "triggered" && (
                          <button
                            type="button"
                            onClick={() =>
                              handleUpdateAlarm(
                                alarm.id,
                                { status: "active", rearm: true },
                                `Re-armed ${sym} alarm at $${fmtPx(alarm.target_price)} ✓`
                              )
                            }
                            className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 cursor-pointer"
                            title="Re-arm this alarm"
                          >
                            🔄 Re-arm
                          </button>
                        )}

                        {alarm.status !== "triggered" && (
                          <button
                            type="button"
                            onClick={() =>
                              handleUpdateAlarm(
                                alarm.id,
                                {
                                  status:
                                    alarm.status === "paused"
                                      ? "active"
                                      : "paused",
                                  rearm: false,
                                },
                                alarm.status === "paused"
                                  ? `Resumed ${sym} alarm ✓`
                                  : `Paused ${sym} alarm`
                              )
                            }
                            className="px-2 py-1 rounded-lg text-[11px] bg-panel hover:bg-panel-soft text-muted hover:text-text border border-line cursor-pointer"
                            title={
                              alarm.status === "paused"
                                ? "Resume Alarm"
                                : "Pause Alarm"
                            }
                          >
                            {alarm.status === "paused" ? "▶" : "⏸"}
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => setChartSymbol(alarm.symbol)}
                          className="px-2 py-1 rounded-lg text-[11px] bg-panel hover:bg-panel-soft text-muted hover:text-accent border border-line cursor-pointer"
                          title="Open Chart"
                        >
                          📈
                        </button>

                        <button
                          type="button"
                          onClick={() => setEditingAlarm(alarm)}
                          className="px-2 py-1 rounded-lg text-[11px] bg-panel hover:bg-panel-soft text-muted hover:text-text border border-line cursor-pointer"
                          title="Edit Alarm"
                        >
                          ✏️
                        </button>

                        <button
                          type="button"
                          onClick={() => handleDeleteAlarm(alarm.id)}
                          className="px-2 py-1 rounded-lg text-[11px] bg-panel hover:bg-loss/15 text-muted hover:text-loss border border-line hover:border-loss/30 cursor-pointer"
                          title="Delete Alarm"
                        >
                          🗑️
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Edit Alarm Modal ── */}
      {editingAlarm && (
        <ModalShell
          title={`✏️ Edit Price Alarm — ${cleanSymbol(editingAlarm.symbol)}/USDT`}
          onClose={() => setEditingAlarm(null)}
          maxWidth="max-w-lg"
          disableClickOutside={false}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await handleUpdateAlarm(
                editingAlarm.id,
                {
                  target_price: editingAlarm.target_price,
                  direction: editingAlarm.direction,
                  early_warning_pct: editingAlarm.early_warning_pct,
                  repeat_mode: editingAlarm.repeat_mode,
                  sound_preset: editingAlarm.sound_preset,
                  custom_discord_webhook: editingAlarm.custom_discord_webhook,
                  notes: editingAlarm.notes,
                  status: "active",
                  rearm: true,
                },
                `Updated & armed ${cleanSymbol(editingAlarm.symbol)} alarm ✓`
              );
              setEditingAlarm(null);
            }}
            className="flex flex-col gap-4 text-xs"
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-muted">Target Price (USDT)</span>
                <input
                  type="number"
                  step="any"
                  value={editingAlarm.target_price}
                  onChange={(e) =>
                    setEditingAlarm({
                      ...editingAlarm,
                      target_price: Number(e.target.value),
                    })
                  }
                  className="hairline bg-panel px-3 py-2 rounded-lg font-mono text-sm outline-none focus:border-accent"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-muted">Direction</span>
                <select
                  value={editingAlarm.direction}
                  onChange={(e) =>
                    setEditingAlarm({
                      ...editingAlarm,
                      direction: e.target.value as AlarmDirection,
                    })
                  }
                  className="hairline bg-panel px-3 py-2 rounded-lg font-mono text-sm outline-none focus:border-accent"
                >
                  <option value="above">↗ Crosses Above</option>
                  <option value="below">↘ Crosses Below</option>
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-amber-300">
                  Early Warning (% Before Hit)
                </span>
                <input
                  type="number"
                  step="0.1"
                  min="0"
                  max="90"
                  value={editingAlarm.early_warning_pct}
                  onChange={(e) =>
                    setEditingAlarm({
                      ...editingAlarm,
                      early_warning_pct: Math.max(0, Number(e.target.value)),
                    })
                  }
                  className="hairline bg-panel px-3 py-2 rounded-lg font-mono text-sm outline-none focus:border-amber-400"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-muted">Repeat Mode</span>
                <select
                  value={editingAlarm.repeat_mode}
                  onChange={(e) =>
                    setEditingAlarm({
                      ...editingAlarm,
                      repeat_mode: e.target.value as AlarmRepeatMode,
                    })
                  }
                  className="hairline bg-panel px-3 py-2 rounded-lg font-mono text-sm outline-none focus:border-accent"
                >
                  <option value="once">1️⃣ One-Time</option>
                  <option value="recurring">🔄 Recurring</option>
                </select>
              </label>
            </div>

            <label className="flex flex-col gap-1">
              <span className="text-muted">Notes</span>
              <input
                type="text"
                value={editingAlarm.notes || ""}
                onChange={(e) =>
                  setEditingAlarm({ ...editingAlarm, notes: e.target.value })
                }
                placeholder="Optional note..."
                className="hairline bg-panel px-3 py-2 rounded-lg outline-none focus:border-accent"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-muted">
                Custom Discord Webhook Override (Optional — leave blank to use Dedicated Alarm Channel)
              </span>
              <input
                type="text"
                value={editingAlarm.custom_discord_webhook || ""}
                onChange={(e) =>
                  setEditingAlarm({
                    ...editingAlarm,
                    custom_discord_webhook: e.target.value || null,
                  })
                }
                placeholder="https://discord.com/api/webhooks/..."
                className="hairline bg-panel px-3 py-2 rounded-lg font-mono outline-none focus:border-accent"
              />
            </label>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-line">
              <button
                type="button"
                onClick={() => setEditingAlarm(null)}
                className="px-4 py-2 rounded-lg text-muted hover:text-text cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="accent-btn px-4 py-2 rounded-lg font-semibold cursor-pointer"
              >
                Save &amp; Arm Alarm
              </button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* ── Chart Modal ── */}
      {chartSymbol && (
        <ChartModal
          isOpen={!!chartSymbol}
          onClose={() => setChartSymbol(null)}
          symbol={chartSymbol}
        />
      )}
    </div>
  );
}
