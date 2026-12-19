-- 002_subject_rules: seeded feature catalog + source-tagged subject rules.
-- Replaces kyoka_override (jsonb) with kyoka_feature + kyoka_subject_rule.
-- Backfill (normalizing plan jsonb, deriving catalog rows from plan/override
-- keys, copying overrides as source='force', dropping kyoka_override) is
-- performed transactionally in adapter/migrate.ts (runPgMigrations).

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
