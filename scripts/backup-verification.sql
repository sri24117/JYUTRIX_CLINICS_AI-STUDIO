SELECT 'clinics' AS table_name, count(*) FROM clinics
UNION ALL SELECT 'users', count(*) FROM users
UNION ALL SELECT 'appointments', count(*) FROM appointments
UNION ALL SELECT 'threads', count(*) FROM threads
UNION ALL SELECT 'messages', count(*) FROM messages
UNION ALL SELECT 'audits', count(*) FROM audits
ORDER BY table_name;

SELECT status, count(*), min(starts), max(starts)
FROM appointments
GROUP BY status
ORDER BY status;

SELECT count(*) FILTER (WHERE expires > extract(epoch FROM now())) AS active_sessions,
       count(*) FILTER (WHERE expires <= extract(epoch FROM now())) AS expired_sessions
FROM login_sessions;
