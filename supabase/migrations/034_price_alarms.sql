-- ==============================================================================
-- Migration 034: Dedicated Price Alarms & Custom Alarm Discord Channels
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.price_alarms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  symbol text NOT NULL,
  target_price numeric NOT NULL,
  direction text NOT NULL CHECK (direction IN ('above', 'below')),
  early_warning_pct numeric NOT NULL DEFAULT 2.0,
  early_warning_price numeric,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'triggered', 'paused')),
  early_fired_at timestamptz,
  triggered_at timestamptz,
  triggered_price numeric,
  repeat_mode text NOT NULL DEFAULT 'once' CHECK (repeat_mode IN ('once', 'recurring')),
  sound_preset text NOT NULL DEFAULT 'radar_ping',
  custom_discord_webhook text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_price_alarms_user_status
  ON public.price_alarms (user_id, status);

ALTER TABLE public.price_alarms ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users manage own price alarms" ON public.price_alarms;
CREATE POLICY "Users manage own price alarms"
  ON public.price_alarms FOR ALL
  USING (auth.uid() = user_id);

ALTER TABLE public.user_settings
  ADD COLUMN IF NOT EXISTS alarm_discord_webhooks jsonb DEFAULT '[]'::jsonb;
