import type { Pool, PoolClient } from "pg";
import {
  inferFeatureKind,
  resolvePlanFeatures,
  resolveStoredRule,
} from "../rules.js";

const MIGRATION_001_ID = "001_init";
const MIGRATION_002_ID = "002_subject_rules";

/** Keep in sync with src/migrations/001_init.sql as upgraded by 002. */
export const INIT_SQL = `
CREATE TABLE IF NOT EXISTS kyoka_subject (
  id text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT '',
  plan_slug text NOT NULL,
  status text NOT NULL,
  period_ends_at timestamptz NULL,
  grace_ends_at timestamptz NULL,
  trial_ends_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS kyoka_subject_tenant_id_idx
  ON kyoka_subject (tenant_id, id);
CREATE INDEX IF NOT EXISTS kyoka_subject_tenant_plan_idx
  ON kyoka_subject (tenant_id, plan_slug);

CREATE TABLE IF NOT EXISTS kyoka_alias (
  id text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT '',
  subject_id text NOT NULL REFERENCES kyoka_subject (id) ON DELETE CASCADE,
  kind text NOT NULL,
  value text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, kind, value)
);

CREATE INDEX IF NOT EXISTS kyoka_alias_tenant_value_idx
  ON kyoka_alias (tenant_id, value);

CREATE TABLE IF NOT EXISTS kyoka_plan (
  id text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT '',
  slug text NOT NULL,
  features jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS kyoka_feature (
  tenant_id text NOT NULL DEFAULT '',
  key text NOT NULL,
  group_name text NULL,
  kind text NOT NULL CHECK (kind IN ('boolean', 'limit')),
  label text NULL,
  lifecycle text NOT NULL DEFAULT 'active'
    CHECK (lifecycle IN ('active', 'deprecated', 'removed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE IF NOT EXISTS kyoka_subject_rule (
  tenant_id text NOT NULL DEFAULT '',
  subject_id text NOT NULL REFERENCES kyoka_subject (id) ON DELETE CASCADE,
  feature text NOT NULL,
  source text NOT NULL CHECK (source IN ('direct', 'force')),
  enabled boolean NOT NULL,
  "limit" integer NULL CHECK ("limit" IS NULL OR "limit" >= 0),
  expires_at timestamptz NULL,
  reason text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, subject_id, feature, source),
  FOREIGN KEY (tenant_id, feature)
    REFERENCES kyoka_feature (tenant_id, key)
);

CREATE INDEX IF NOT EXISTS kyoka_subject_rule_feature_idx
  ON kyoka_subject_rule (tenant_id, feature, source, enabled);

CREATE TABLE IF NOT EXISTS kyoka_processed_event (
  id text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT '',
  idempotency_key text NOT NULL,
  source text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source, idempotency_key)
);

CREATE TABLE IF NOT EXISTS kyoka_schema_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
`;

const MIGRATION_002_SQL = `
CREATE TABLE IF NOT EXISTS kyoka_feature (
  tenant_id text NOT NULL DEFAULT '',
  key text NOT NULL,
  group_name text NULL,
  kind text NOT NULL CHECK (kind IN ('boolean', 'limit')),
  label text NULL,
  lifecycle text NOT NULL DEFAULT 'active'
    CHECK (lifecycle IN ('active', 'deprecated', 'removed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE IF NOT EXISTS kyoka_subject_rule (
  tenant_id text NOT NULL DEFAULT '',
  subject_id text NOT NULL REFERENCES kyoka_subject (id) ON DELETE CASCADE,
  feature text NOT NULL,
  source text NOT NULL CHECK (source IN ('direct', 'force')),
  enabled boolean NOT NULL,
  "limit" integer NULL CHECK ("limit" IS NULL OR "limit" >= 0),
  expires_at timestamptz NULL,
  reason text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, subject_id, feature, source),
  FOREIGN KEY (tenant_id, feature)
    REFERENCES kyoka_feature (tenant_id, key)
);

CREATE INDEX IF NOT EXISTS kyoka_subject_rule_feature_idx
  ON kyoka_subject_rule (tenant_id, feature, source, enabled);
`;

async function backfill002(client: PoolClient): Promise<void> {
  const plansRes = await client.query(
    `SELECT id, tenant_id, features FROM kyoka_plan`,
  );
  const overridesRes = await client.query(
    `SELECT tenant_id, subject_id, feature, value FROM kyoka_override`,
  ).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));

  for (const row of plansRes.rows as Array<Record<string, unknown>>) {
    const features = (row.features ?? {}) as Record<string, unknown>;
    const normalized = resolvePlanFeatures(features);
    await client.query(
      `UPDATE kyoka_plan SET features = $2::jsonb WHERE id = $1`,
      [row.id, JSON.stringify(normalized)],
    );
  }

  const tenants = new Map<string, Map<string, unknown[]>>();
  const noteTenant = (tenantId: string, key: string, value: unknown) => {
    const byKey = tenants.get(tenantId) ?? new Map<string, unknown[]>();
    const list = byKey.get(key) ?? [];
    list.push(value);
    byKey.set(key, list);
    tenants.set(tenantId, byKey);
  };
  for (const row of plansRes.rows as Array<Record<string, unknown>>) {
    const tenantId = String(row.tenant_id ?? "");
    const features = (row.features ?? {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(features)) {
      noteTenant(tenantId, key, value);
    }
  }
  for (const row of overridesRes.rows) {
    noteTenant(String(row.tenant_id ?? ""), String(row.feature), row.value);
  }
  for (const [tenantId, byKey] of tenants) {
    for (const [key, values] of byKey) {
      await client.query(
        `INSERT INTO kyoka_feature (tenant_id, key, kind, label, lifecycle)
         VALUES ($1, $2, $3, $4, 'active')
         ON CONFLICT (tenant_id, key) DO NOTHING`,
        [tenantId, key, inferFeatureKind(values), key],
      );
    }
  }

  for (const row of overridesRes.rows) {
    const rule = resolveStoredRule(row.value);
    if (!rule) continue;
    await client.query(
      `INSERT INTO kyoka_subject_rule
         (tenant_id, subject_id, feature, source, enabled, "limit")
       VALUES ($1, $2, $3, 'force', $4, $5)
       ON CONFLICT (tenant_id, subject_id, feature, source) DO NOTHING`,
      [
        String(row.tenant_id ?? ""),
        String(row.subject_id),
        String(row.feature),
        rule.enabled,
        rule.enabled ? rule.limit : null,
      ],
    );
  }

  await client.query(`DROP TABLE IF EXISTS kyoka_override`);
}

export async function runPgMigrations(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS kyoka_schema_migrations (
      id text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const existing = await pool.query<{ id: string }>(
    `SELECT id FROM kyoka_schema_migrations`,
  );
  const applied = new Set(existing.rows.map((r) => r.id));
  if (applied.has(MIGRATION_002_ID)) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (!applied.has(MIGRATION_001_ID)) {
      await client.query(INIT_SQL);
      await client.query(
        `INSERT INTO kyoka_schema_migrations (id) VALUES ($1), ($2)
         ON CONFLICT DO NOTHING`,
        [MIGRATION_001_ID, MIGRATION_002_ID],
      );
    } else {
      await client.query(MIGRATION_002_SQL);
      await backfill002(client);
      await client.query(
        `INSERT INTO kyoka_schema_migrations (id) VALUES ($1)
         ON CONFLICT DO NOTHING`,
        [MIGRATION_002_ID],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
