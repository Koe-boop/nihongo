import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getPostgresHost,
  parseMigrationCommandArgs,
  productionMigrationApprovalPhrase,
  validateMigrationTarget,
  validateProductionResourceTargets,
} from '../server/db/migrationSafety.ts';

function targetEnv(target: 'development' | 'staging' | 'production') {
  return {
    DEPLOYMENT_ENV: target,
    DATABASE_TARGET: target,
    DATABASE_URL:
      target === 'development'
        ? 'postgresql://test-user:test-password@localhost:5432/test_db'
        : 'postgresql://test-user:test-password@db.example.test:5432/test_db',
    DATABASE_EXPECTED_HOST: target === 'development' ? undefined : 'db.example.test',
    PG_SSL_MODE: target === 'development' ? 'disable' : 'verify-full',
  };
}

test('migration commands require an explicit mode and environment target', () => {
  assert.deepEqual(parseMigrationCommandArgs(['status', '--target', 'staging']), {
    mode: 'status',
    target: 'staging',
  });
  assert.deepEqual(parseMigrationCommandArgs(['apply', '--target', 'production']), {
    mode: 'apply',
    target: 'production',
  });
  assert.throws(() => parseMigrationCommandArgs(['apply']), /Usage:/);
  assert.throws(() => parseMigrationCommandArgs(['apply', '--target', 'prod']), /Usage:/);
  assert.throws(() => parseMigrationCommandArgs(['status', '--target', 'staging', '--yes']), /Usage:/);
});

test('migration target validation rejects environment mismatches and unverified remote TLS', () => {
  assert.throws(
    () => validateMigrationTarget('production', targetEnv('staging')),
    /DEPLOYMENT_ENV must match/
  );
  const mismatchedDatabase = targetEnv('staging');
  mismatchedDatabase.DATABASE_TARGET = 'production';
  assert.throws(
    () => validateMigrationTarget('staging', mismatchedDatabase),
    /DATABASE_TARGET must match/
  );
  const weakTls = targetEnv('staging');
  weakTls.PG_SSL_MODE = 'require';
  assert.throws(() => validateMigrationTarget('staging', weakTls), /verify-full/);
  const remoteDevelopment = targetEnv('development');
  remoteDevelopment.DATABASE_URL = 'postgresql://test-user:test-password@remote.example.test:5432/dev_db';
  assert.throws(() => validateMigrationTarget('development', remoteDevelopment), /verify-full/);
  assert.equal(validateMigrationTarget('development', targetEnv('development')).databaseHost, 'localhost');
  const dockerDevelopment = targetEnv('development');
  dockerDevelopment.DATABASE_URL = 'postgresql://test-user:test-password@postgres:5432/dev_db';
  assert.equal(validateMigrationTarget('development', dockerDevelopment).databaseHost, 'postgres');
  const wrongExpectedHost = targetEnv('staging');
  wrongExpectedHost.DATABASE_EXPECTED_HOST = 'other.example.test';
  assert.throws(
    () => validateMigrationTarget('staging', wrongExpectedHost),
    /DATABASE_EXPECTED_HOST must match/
  );
  assert.throws(
    () => validateMigrationTarget('staging', { ...targetEnv('staging'), DATABASE_URL: 'MY_DATABASE_URL' }),
    /DATABASE_URL must be configured/
  );
});

test('validated target summary never includes the database username or password', () => {
  const summary = validateMigrationTarget('production', targetEnv('production'));
  assert.equal(summary.databaseHost, 'db.example.test');
  assert.equal(summary.databaseName, 'test_db');
  assert.equal(summary.sslMode, 'verify-full');
  assert.equal(getPostgresHost(targetEnv('production').DATABASE_URL), 'db.example.test');
  assert.equal(getPostgresHost('not a url'), null);
  assert.equal(JSON.stringify(summary).includes('test-password'), false);
  assert.equal(
    productionMigrationApprovalPhrase(summary),
    'APPLY MIGRATIONS TO production db.example.test/test_db'
  );
});

test('production server refuses mismatched database or R2 environment labels', () => {
  const base = {
    isProductionRuntime: true,
    deploymentEnv: 'staging',
    databaseConfigured: true,
    databaseTarget: 'staging',
    databaseSslMode: 'verify-full',
    databaseHost: 'db.example.test',
    databaseExpectedHost: 'db.example.test',
    r2Configured: true,
    r2Target: 'staging',
    r2BucketName: 'nihongo-staging',
    r2ExpectedBucketName: 'nihongo-staging',
  };
  assert.doesNotThrow(() => validateProductionResourceTargets(base));
  assert.throws(
    () => validateProductionResourceTargets({ ...base, databaseTarget: 'production' }),
    /DATABASE_TARGET must match/
  );
  assert.throws(
    () => validateProductionResourceTargets({ ...base, databaseSslMode: 'require' }),
    /TLS certificate verification/
  );
  assert.throws(
    () => validateProductionResourceTargets({ ...base, databaseExpectedHost: 'production.example.test' }),
    /DATABASE_EXPECTED_HOST must match/
  );
  assert.throws(
    () => validateProductionResourceTargets({ ...base, r2Target: 'production' }),
    /R2_TARGET must match/
  );
  assert.throws(
    () => validateProductionResourceTargets({ ...base, r2ExpectedBucketName: 'nihongo-prod' }),
    /R2_EXPECTED_BUCKET_NAME must match/
  );
  assert.throws(
    () => validateProductionResourceTargets({ ...base, deploymentEnv: 'development' }),
    /DEPLOYMENT_ENV must be staging or production/
  );
  assert.doesNotThrow(() =>
    validateProductionResourceTargets({ ...base, isProductionRuntime: false, deploymentEnv: undefined })
  );
});
