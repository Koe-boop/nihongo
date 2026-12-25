import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { EXPECTED_CLOUD_SCHEMA_TABLES } from '../server/db/migrations.ts';

const BOOTSTRAP_SQL = fs.readFileSync(
  'docs/security/supabase-role-bootstrap.sql',
  'utf8',
);
const GRANTS_SQL = fs.readFileSync(
  'docs/security/supabase-hardening-explicit-grants.sql',
  'utf8',
);
const VALIDATION_SQL = fs.readFileSync(
  'docs/security/supabase-security-validation.sql',
  'utf8',
);

const stripComments = (sql: string): string =>
  sql.replace(/--[^\r\n]*/g, '');

const EXPECTED_APP_TABLES = EXPECTED_CLOUD_SCHEMA_TABLES.filter(
  (table) => table !== 'schema_migrations' && table !== 'rate_limit_buckets',
);

test('bootstrap SQL uses current_database(), validates existing role attributes, and keeps membership manual', () => {
  const execSql = stripComments(BOOTSTRAP_SQL);
  assert.doesNotMatch(execSql, /GRANT\s+CONNECT\s+ON\s+DATABASE\s+postgres\b/i);
  assert.match(execSql, /current_database\(\)/i);
  assert.match(execSql, /pg_catalog\.pg_roles/i);
  assert.match(execSql, /RAISE\s+EXCEPTION/i);
  for (const attr of [
    'rolsuper',
    'rolcreatedb',
    'rolcreaterole',
    'rolreplication',
    'rolbypassrls',
    'rolinherit',
    'rolcanlogin',
  ]) {
    assert.match(execSql, new RegExp(`\\b${attr}\\b`, 'i'));
  }
  assert.match(execSql, /\('nihongo_limiter',\s*FALSE\)/i);
  assert.match(
    execSql,
    /REVOKE\s+CREATE\s+ON\s+SCHEMA\s+public\s+FROM\s+nihongo_runtime,\s*nihongo_limiter/i,
  );
  // Membership grant must stay commented/manual until bootstrap authority is confirmed.
  assert.doesNotMatch(
    execSql,
    /GRANT\s+nihongo_migrator\s+TO\s+/i,
  );
});

test('explicit grants SQL enforces 21-table allowlist, ledger revokes, limiter PUBLIC revoke, and no CREATE on public', () => {
  const execSql = stripComments(GRANTS_SQL);
  assert.doesNotMatch(execSql, /\bpg_tables\b/i);
  assert.doesNotMatch(execSql, /ALTER\s+DEFAULT\s+PRIVILEGES/i);
  assert.doesNotMatch(execSql, /ON\s+ALL\s+(TABLES|SEQUENCES|FUNCTIONS)\b/i);
  assert.match(
    execSql,
    /REVOKE\s+CREATE\s+ON\s+SCHEMA\s+public\s+FROM\s+nihongo_runtime,\s*nihongo_limiter/i,
  );
  assert.match(
    execSql,
    /REVOKE\s+INSERT,\s*UPDATE,\s*DELETE,\s*TRUNCATE,\s*REFERENCES,\s*TRIGGER\s+ON\s+TABLE\s+public\.schema_migrations\s+FROM\s+nihongo_runtime/i,
  );
  assert.match(
    execSql,
    /REVOKE\s+ALL\s+PRIVILEGES\s+ON\s+TABLE\s+public\.rate_limit_buckets\s+FROM\s+nihongo_runtime,\s*PUBLIC/i,
  );
  assert.match(
    execSql,
    /to_regclass\('public\.record_revisions_id_seq'\)/i,
  );
  assert.doesNotMatch(
    execSql,
    /REVOKE\s+[^;]*\bservice_role\b/i,
  );
  for (const table of EXPECTED_APP_TABLES) {
    assert.match(execSql, new RegExp(`'${table}'`));
  }
  assert.equal(EXPECTED_APP_TABLES.length, 21);
});

test('validation SQL is read-only, uses acldefault for tables/sequences/functions, displays PUBLIC, and is empty-DB safe', () => {
  const execSql = stripComments(VALIDATION_SQL);
  assert.doesNotMatch(execSql, /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|REVOKE)\b/i);
  assert.doesNotMatch(execSql, /\bpg_authid\b/i);
  assert.doesNotMatch(execSql, /\bpg_has_role\b/i);
  assert.doesNotMatch(execSql, /information_schema\.role_table_grants/i);
  assert.match(execSql, /acldefault\('r',\s*c\.relowner\)/i);
  assert.match(execSql, /acldefault\('S',\s*c\.relowner\)/i);
  assert.match(execSql, /acldefault\('f',\s*p\.proowner\)/i);
  assert.match(execSql, /WHEN\s+a\.grantee\s*=\s*0\s+THEN\s+'PUBLIC'/i);
  assert.match(execSql, /AS\s+grant_source/i);
  assert.match(execSql, /pg_catalog\.query_to_xml/i);
  assert.match(
    execSql,
    /WHERE\s+pg_catalog\.to_regclass\('public\.schema_migrations'\)\s+IS\s+NOT\s+NULL/i,
  );
  // Query 14 must never select from public.schema_migrations directly outside the dynamic guard.
  const withoutQuoted = execSql.replace(/'[^']*'/g, "''");
  assert.doesNotMatch(withoutQuoted, /FROM\s+public\.schema_migrations/i);
});
