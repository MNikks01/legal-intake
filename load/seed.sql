-- Load-test data: one key (li_load_test_key), its Slack workspace, rules, 50,000 requests and 100,000 sent messages.
INSERT INTO api_keys (name, key_hash) VALUES ('load', encode(sha256('li_load_test_key'::bytea), 'hex'));
INSERT INTO workspaces (api_key_id, team_id, bot_token_enc, default_assignee, escalation_user, sla_hours)
VALUES (1, 'T0LOAD', 'v1.unused', 'USAM', 'UGC', '{"urgent":4,"high":24,"normal":72}');
INSERT INTO rules (api_key_id, request_type, min_value, assignee, priority) VALUES
  (1, 'contract_review', NULL, 'UPRIYA', 'normal'), (1, 'contract_review', 1000000, 'USENIOR', 'high'), (1, 'nda', NULL, 'USAM', 'normal');
INSERT INTO requests (api_key_id, source, dedupe_key, requester, channel, thread_ts, text, status, request_type, summary, counterparty,
  value, currency, classified_by, assignee, priority, due_at, routed_at, accepted_at, done_at, breached_at, created_at)
SELECT 1, 'message', 'seed:' || g, 'U' || (g % 400), 'C0SALES', g || '.000100', 'Need an MSA reviewed for Company' || g,
  s.status, (ARRAY['nda','contract_review','privacy','employment','dispute'])[1 + g % 5], 'Review for Company' || g, 'Company' || g,
  (g % 50) * 50000, 'USD', 'rules', (ARRAY['UPRIYA','USAM','USENIOR'])[1 + g % 3], (ARRAY['normal','high','urgent'])[1 + g % 3],
  t + interval '3 days', t, CASE WHEN s.status IN ('accepted','done') THEN t + interval '2 hours' END,
  CASE WHEN s.status = 'done' THEN t + interval '1 day' END, CASE WHEN g % 20 = 0 THEN t + interval '3 days' END, t
FROM generate_series(1, 50000) g,
  LATERAL (SELECT now() - (g || ' minutes')::interval AS t) tt,
  LATERAL (SELECT CASE WHEN g % 10 < 6 THEN 'done' WHEN g % 10 < 8 THEN 'accepted' WHEN g % 10 < 9 THEN 'open' ELSE 'needs_info' END AS status) s;
INSERT INTO outbox (request_id, kind, channel, body, status, attempts)
SELECT r.id, k, 'C0SALES', '{"text":"seed"}', 'sent', 1 FROM requests r, unnest(ARRAY['ack','assign']) k;
ANALYZE;
