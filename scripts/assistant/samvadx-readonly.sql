-- SamvadX side of the HRMS team assistant. Run once in the SamvadX (recovery-karma) Supabase
-- SQL editor, NOT in the HRMS database.
--
-- Creates a login that can do exactly one thing: call hrms_assistant.snapshot(day), which returns
-- counts per company. It has no access to any table, so borrower names, phone numbers, recordings
-- and transcripts cannot be read with it, and nothing can be changed.
--
-- 1. Replace CHANGE_ME below with a long random password (letters and digits only, so it can go
--    in a URL as it is). Don't commit it.
-- 2. Run this file.
-- 3. In the HRMS project on Vercel set (pooled connection, port 6543):
--      SAMVADX_READONLY_URL = postgresql://hrms_assistant_reader.<project-ref>:<password>@<pooler-host>:6543/postgres?pgbouncer=true&connection_limit=1
--      ASSISTANT_SAMVADX_ORG_ID = <the HRMS organisation id of Axiotta Technologies>
--
-- To undo: DROP SCHEMA hrms_assistant CASCADE; DROP ROLE hrms_assistant_reader;

BEGIN;

CREATE SCHEMA IF NOT EXISTS hrms_assistant;
REVOKE ALL ON SCHEMA hrms_assistant FROM PUBLIC;

CREATE OR REPLACE FUNCTION hrms_assistant.snapshot(p_day date)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH d AS (
    SELECT (p_day::timestamp AT TIME ZONE 'Asia/Kolkata') AS since,
           ((p_day + 1)::timestamp AT TIME ZONE 'Asia/Kolkata') AS until
  ), calls AS (
    SELECT t.client_id, t.direction, t.answered_at, t.duration_seconds, t.status, t.started_at
      FROM telephony_calls t, d WHERE t.started_at >= d.since AND t.started_at < d.until
  ), per_calls AS (
    SELECT client_id, count(*) AS calls,
           count(*) FILTER (WHERE direction = 'inbound') AS inbound,
           count(*) FILTER (WHERE status IN ('completed', 'connected')) AS connected,
           coalesce(sum(duration_seconds) FILTER (WHERE status = 'completed'), 0) AS talk_seconds,
           max(started_at) AS last_call_at
      FROM calls GROUP BY client_id
  ), live AS (
    -- Same rule SamvadX uses for a busy line: not ended, started in the last 120 minutes.
    SELECT client_id, count(*) AS n, count(*) FILTER (WHERE direction = 'inbound') AS inbound
      FROM telephony_calls
     WHERE ended_at IS NULL AND started_at > now() - interval '120 minutes'
     GROUP BY client_id
  ), online AS (
    SELECT client_id,
           count(DISTINCT agent_id) AS n,
           count(DISTINCT agent_id) FILTER (WHERE status = 'available') AS available
      FROM agent_status_log
     WHERE ended_at IS NULL AND status <> 'offline' AND last_seen_at > now() - interval '5 minutes'
     GROUP BY client_id
  ), waits AS (
    SELECT client_id, count(*) AS n FROM telephony_refusals, d
     WHERE created_at >= d.since AND created_at < d.until GROUP BY client_id
  ), numbers AS (
    SELECT client_id, count(*) AS n FROM telephony_dids WHERE status = 'assigned' GROUP BY client_id
  )
  SELECT jsonb_build_object(
    'taken_at', now(),
    'platform', (SELECT jsonb_build_object('total', total_channels, 'inbound_reserve', inbound_reserve)
                   FROM telephony_platform LIMIT 1),
    'numbers', (SELECT coalesce(jsonb_object_agg(status, n), '{}') FROM
                 (SELECT status, count(*) AS n FROM telephony_dids GROUP BY status) x),
    'clients', (SELECT coalesce(jsonb_agg(jsonb_build_object(
          'id', c.id, 'name', c.company_name, 'status', c.status,
          'blocked', c.blocked_at IS NOT NULL, 'closed', c.closed_at IS NOT NULL,
          'since', c.created_at,
          'agents', (SELECT count(*) FROM agents a WHERE a.client_id = c.id AND a.is_active),
          'online', coalesce(o.n, 0), 'available', coalesce(o.available, 0),
          'live', coalesce(l.n, 0), 'live_inbound', coalesce(l.inbound, 0),
          'calls', coalesce(p.calls, 0), 'inbound', coalesce(p.inbound, 0),
          'connected', coalesce(p.connected, 0), 'talk_seconds', coalesce(p.talk_seconds, 0),
          'last_call_at', p.last_call_at,
          'calling_on', coalesce(s.enabled, false), 'line_limit', s.channel_limit,
          'numbers', coalesce(n.n, 0), 'waited', coalesce(w.n, 0)
        ) ORDER BY c.company_name), '[]')
        FROM clients c
        LEFT JOIN per_calls p ON p.client_id = c.id
        LEFT JOIN live l ON l.client_id = c.id
        LEFT JOIN online o ON o.client_id = c.id
        LEFT JOIN waits w ON w.client_id = c.id
        LEFT JOIN numbers n ON n.client_id = c.id
        LEFT JOIN telephony_settings s ON s.client_id = c.id),
    'ai', jsonb_build_object(
        'by_client', (SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]') FROM (
            SELECT a.client_id, count(*) AS total,
                   count(*) FILTER (WHERE a.status = 'connected') AS connected,
                   count(*) FILTER (WHERE a.status IN ('no_answer', 'busy')) AS not_answered,
                   count(*) FILTER (WHERE a.status IN ('failed', 'error')) AS failed,
                   count(*) FILTER (WHERE a.outcome = 'promised') AS promised,
                   count(*) FILTER (WHERE a.needs_human) AS needs_human,
                   coalesce(sum(a.billed_minutes), 0) AS billed_minutes
              FROM ai_calls a, d WHERE a.created_at >= d.since AND a.created_at < d.until
             GROUP BY a.client_id) x),
        'live', (SELECT count(*) FROM ai_calls WHERE status IN ('dialling', 'placed')
                    AND ended_at IS NULL AND created_at > now() - interval '30 minutes'),
        'waiting', (SELECT count(*) FROM ai_call_queue WHERE status = 'waiting'),
        'last_at', (SELECT max(created_at) FROM ai_calls)),
    'health', (SELECT coalesce(jsonb_agg(to_jsonb(h)), '[]')
                 FROM d, platform_health_checks(d.since, d.until) h
                WHERE h.check_id <> 'insights_prices')
  )
$$;

REVOKE ALL ON FUNCTION hrms_assistant.snapshot(date) FROM PUBLIC, anon, authenticated;

CREATE ROLE hrms_assistant_reader LOGIN PASSWORD 'CHANGE_ME'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 10;
ALTER ROLE hrms_assistant_reader SET default_transaction_read_only = on;
ALTER ROLE hrms_assistant_reader SET statement_timeout = '10s';
GRANT USAGE ON SCHEMA hrms_assistant TO hrms_assistant_reader;
GRANT EXECUTE ON FUNCTION hrms_assistant.snapshot(date) TO hrms_assistant_reader;

COMMIT;
