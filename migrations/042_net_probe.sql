-- ═══════════════════════════════════════════════════════════════════════
-- Диагностика связи и выбор рабочего API-хоста при загрузке.
-- config.js при старте спрашивает все пути (api / /sb / gw) одновременно
-- через net_probe(40000) (~23 КБ в gzip, выше 16 КБ порога ТСПУ) и выбирает
-- самый быстрый живой хост.
-- ═══════════════════════════════════════════════════════════════════════

BEGIN;

CREATE TABLE IF NOT EXISTS public.net_probe_log (
  id          BIGSERIAL PRIMARY KEY,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  device_id   TEXT,
  ip          TEXT,
  via_host    TEXT,
  active_host TEXT,
  platform    TEXT,
  tg_version  TEXT,
  conn_type   TEXT,
  conn_eff    TEXT,
  downlink    NUMERIC,
  results     JSONB NOT NULL,
  note        TEXT
);

CREATE INDEX IF NOT EXISTS net_probe_log_created_idx ON public.net_probe_log (created_at DESC);

ALTER TABLE public.net_probe_log ENABLE ROW LEVEL SECURITY;

-- Тело ответа для замера скорости: ~size байт плохо сжимаемого текста (gzip не обманет замер).
CREATE OR REPLACE FUNCTION public.net_probe(p_size INT DEFAULT 20000)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT string_agg(md5(i::text || clock_timestamp()::text), '')
  FROM generate_series(1, LEAST(GREATEST(COALESCE(p_size, 20000), 1), 40000) / 32 + 1) AS i;
$$;

CREATE OR REPLACE FUNCTION public.report_net_probe(p_payload JSONB)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_headers JSON;
  v_ip TEXT;
BEGIN
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object'
     OR jsonb_typeof(p_payload->'results') <> 'array'
     OR jsonb_array_length(p_payload->'results') > 6
     OR length(p_payload::text) > 4000 THEN
    RETURN;
  END IF;

  BEGIN
    v_headers := current_setting('request.headers', true)::json;
    v_ip := COALESCE(split_part(v_headers->>'x-forwarded-for', ',', 1), v_headers->>'x-real-ip');
  EXCEPTION WHEN OTHERS THEN
    v_ip := NULL;
  END;

  INSERT INTO public.net_probe_log (device_id, ip, via_host, active_host, platform, tg_version,
                                    conn_type, conn_eff, downlink, results, note)
  VALUES (
    left(p_payload->>'device_id', 40), NULLIF(trim(v_ip), ''),
    left(p_payload->>'via_host', 60), left(p_payload->>'active_host', 60),
    left(p_payload->>'platform', 20), left(p_payload->>'tg_version', 20),
    left(p_payload->>'conn_type', 20), left(p_payload->>'conn_eff', 10),
    CASE WHEN (p_payload->>'downlink') ~ '^[0-9.]+$' THEN (p_payload->>'downlink')::numeric END,
    p_payload->'results', left(p_payload->>'note', 200)
  );

  DELETE FROM public.net_probe_log WHERE created_at < now() - interval '30 days';
END;
$$;

GRANT EXECUTE ON FUNCTION public.net_probe(INT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.report_net_probe(JSONB) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
