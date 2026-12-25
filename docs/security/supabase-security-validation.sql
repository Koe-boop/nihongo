-- =============================================================================
-- NIHONGO STUDIO — Phase 5: Read-Only Security Validation (PostgreSQL 17)
-- =============================================================================
-- STRICTLY READ-ONLY. Contains SELECT queries only.
-- Safe on an empty database (no unconditional references to missing app tables
-- or public.schema_migrations).
-- Does NOT query pg_authid (uses pg_roles instead).
-- Does NOT rely on pg_has_role() alone (inspects pg_auth_members explicitly).
--
-- IMPORTANT — Direct ACL vs Effective Privileges:
--   Queries 5, 6, 7, and 9–12 inspect DIRECT ACL grants, owner defaults
--   (via acldefault), and PUBLIC grants (grantee OID = 0). They explicitly tag
--   each row with grant_source ('OWNER', 'PUBLIC', or 'DIRECT_ACL').
--   They do NOT resolve inherited role memberships automatically — evaluate
--   them together with Queries 2 & 3 (pg_auth_members) to reason about
--   effective privileges.
-- =============================================================================

-- 1. Role attributes (nihongo_*, postgres, Supabase-managed roles)
SELECT
  rolname,
  rolcanlogin,
  rolsuper,
  rolcreatedb,
  rolcreaterole,
  rolreplication,
  rolbypassrls,
  rolinherit
FROM pg_catalog.pg_roles
WHERE rolname IN (
  'postgres',
  'nihongo_migrator',
  'nihongo_runtime',
  'nihongo_limiter',
  'anon',
  'authenticated',
  'service_role'
)
ORDER BY rolname;

-- 2 & 3. Explicit role memberships and PostgreSQL 17 membership options
--        (admin_option, inherit_option, set_option).
SELECT
  granted.rolname  AS role_name,
  member.rolname   AS member_name,
  grantor.rolname  AS grantor_name,
  m.admin_option,
  m.inherit_option,
  m.set_option
FROM pg_catalog.pg_auth_members m
JOIN pg_catalog.pg_roles granted ON granted.oid = m.roleid
JOIN pg_catalog.pg_roles member  ON member.oid  = m.member
JOIN pg_catalog.pg_roles grantor ON grantor.oid = m.grantor
WHERE granted.rolname IN ('nihongo_migrator', 'nihongo_runtime', 'nihongo_limiter')
   OR member.rolname  IN ('nihongo_migrator', 'nihongo_runtime', 'nihongo_limiter')
ORDER BY role_name, member_name, grantor_name;

-- 4. Table ownership and RLS status in schema public
SELECT
  schemaname,
  tablename,
  tableowner,
  rowsecurity
FROM pg_catalog.pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;

-- 5. Table ACLs (uses acldefault('r', relowner) so default owner ACLs are visible;
--    grantee OID 0 is explicitly displayed as 'PUBLIC').
SELECT
  c.relname AS table_name,
  pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
  pg_catalog.pg_get_userbyid(a.grantor) AS grantor,
  CASE
    WHEN a.grantee = 0 THEN 'PUBLIC'
    WHEN a.grantee = c.relowner THEN 'OWNER'
    ELSE 'DIRECT_ACL'
  END AS grant_source,
  a.privilege_type,
  a.is_grantable
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL pg_catalog.aclexplode(
  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
) a
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p')
ORDER BY c.relname, grantee, a.privilege_type;

-- 6. Sequence ACLs (uses acldefault('S', relowner); check record_revisions_id_seq)
SELECT
  c.relname AS sequence_name,
  pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
  pg_catalog.pg_get_userbyid(a.grantor) AS grantor,
  CASE
    WHEN a.grantee = 0 THEN 'PUBLIC'
    WHEN a.grantee = c.relowner THEN 'OWNER'
    ELSE 'DIRECT_ACL'
  END AS grant_source,
  a.privilege_type,
  a.is_grantable
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL pg_catalog.aclexplode(
  COALESCE(c.relacl, pg_catalog.acldefault('S', c.relowner))
) a
WHERE n.nspname = 'public'
  AND c.relkind = 'S'
ORDER BY c.relname, grantee, a.privilege_type;

-- 7. Function EXECUTE ACLs (uses acldefault('f', proowner) so default PUBLIC EXECUTE is visible)
SELECT
  p.proname AS function_name,
  pg_catalog.pg_get_function_identity_arguments(p.oid) AS args,
  pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
  pg_catalog.pg_get_userbyid(a.grantor) AS grantor,
  CASE
    WHEN a.grantee = 0 THEN 'PUBLIC'
    WHEN a.grantee = p.proowner THEN 'OWNER'
    ELSE 'DIRECT_ACL'
  END AS grant_source,
  a.privilege_type,
  a.is_grantable
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
CROSS JOIN LATERAL pg_catalog.aclexplode(
  COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
) a
WHERE n.nspname = 'public'
ORDER BY p.proname, grantee, a.privilege_type;

-- 8. Default privileges: distinguish global (defaclnamespace = 0) vs schema-specific
SELECT
  pg_catalog.pg_get_userbyid(d.defaclrole) AS defacl_role,
  CASE WHEN d.defaclnamespace = 0 THEN '(global)' ELSE n.nspname END AS scope,
  d.defaclobjtype AS object_type,
  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
  pg_catalog.pg_get_userbyid(a.grantor) AS grantor,
  a.privilege_type,
  a.is_grantable
FROM pg_catalog.pg_default_acl d
LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
WHERE pg_catalog.pg_get_userbyid(d.defaclrole) IN ('postgres', 'nihongo_migrator')
ORDER BY defacl_role, scope, object_type, grantee, a.privilege_type;

-- 9. Migration ledger direct/PUBLIC ACLs (uses pg_class, safe when table is missing)
SELECT
  c.relname AS table_name,
  pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
  CASE
    WHEN a.grantee = 0 THEN 'PUBLIC'
    WHEN a.grantee = c.relowner THEN 'OWNER'
    ELSE 'DIRECT_ACL'
  END AS grant_source,
  a.privilege_type,
  a.is_grantable
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL pg_catalog.aclexplode(
  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
) a
WHERE n.nspname = 'public'
  AND c.relname = 'schema_migrations'
  AND c.relkind IN ('r', 'p')
  AND (
    a.grantee = 0
    OR pg_catalog.pg_get_userbyid(a.grantee) IN (
      'nihongo_runtime', 'nihongo_limiter', 'anon', 'authenticated', 'service_role'
    )
  )
ORDER BY grantee, a.privilege_type;

-- 10. Limiter isolation direct/PUBLIC ACLs (nihongo_runtime and PUBLIC must have ZERO rows)
SELECT
  c.relname AS table_name,
  pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
  CASE
    WHEN a.grantee = 0 THEN 'PUBLIC'
    WHEN a.grantee = c.relowner THEN 'OWNER'
    ELSE 'DIRECT_ACL'
  END AS grant_source,
  a.privilege_type
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL pg_catalog.aclexplode(
  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
) a
WHERE n.nspname = 'public'
  AND c.relname = 'rate_limit_buckets'
  AND c.relkind IN ('r', 'p')
ORDER BY grantee, a.privilege_type;

-- 11. Runtime role direct/PUBLIC table ACL summary (check against 21-table allowlist + SELECT on ledger)
SELECT
  c.relname AS table_name,
  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
  CASE
    WHEN a.grantee = 0 THEN 'PUBLIC'
    WHEN a.grantee = c.relowner THEN 'OWNER'
    ELSE 'DIRECT_ACL'
  END AS grant_source,
  string_agg(a.privilege_type, ', ' ORDER BY a.privilege_type) AS privileges
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL pg_catalog.aclexplode(
  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
) a
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p')
  AND (a.grantee = 0 OR pg_catalog.pg_get_userbyid(a.grantee) = 'nihongo_runtime')
GROUP BY c.relname, a.grantee, c.relowner
ORDER BY c.relname, grantee;

-- 12. Supabase service_role direct ACL summary (uses pg_class, not information_schema)
SELECT
  c.relname AS table_name,
  pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
  string_agg(a.privilege_type, ', ' ORDER BY a.privilege_type) AS service_role_privileges
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL pg_catalog.aclexplode(
  COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
) a
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p')
  AND pg_catalog.pg_get_userbyid(a.grantee) = 'service_role'
GROUP BY c.relname, c.relowner
ORDER BY c.relname;

-- 13. RLS status & policy definitions (note: migration 007 uses role-level USING(true))
SELECT
  schemaname,
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
FROM pg_catalog.pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- 14. Migration ledger contents (safe on an empty database when schema_migrations does not exist)
SELECT
  (pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL) AS schema_migrations_exists;

SELECT
  x.version,
  x.name,
  x.checksum,
  x.applied_at
FROM (
  SELECT pg_catalog.query_to_xml(
    'SELECT version, name, checksum, applied_at FROM public.schema_migrations ORDER BY version ASC',
    true,
    false,
    ''
  ) AS doc
  WHERE pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL
) s
CROSS JOIN LATERAL pg_catalog.xpath('/table/row', s.doc) AS r(node)
CROSS JOIN LATERAL (
  SELECT
    (pg_catalog.xpath('version/text()', r.node))[1]::text::integer AS version,
    (pg_catalog.xpath('name/text()', r.node))[1]::text AS name,
    (pg_catalog.xpath('checksum/text()', r.node))[1]::text AS checksum,
    (pg_catalog.xpath('applied_at/text()', r.node))[1]::text::timestamptz AS applied_at
) x
ORDER BY x.version ASC;
