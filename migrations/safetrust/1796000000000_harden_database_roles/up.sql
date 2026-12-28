-- Database hardening — least-privilege service roles and server-side timeouts.
--
-- Role setup and server-side timeouts are managed by the administrative
-- Docker initialization path; this migration runs as the restricted hasura role.
SELECT 1;
