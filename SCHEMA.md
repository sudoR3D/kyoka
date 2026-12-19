# Kyoka — schema (MVP)

Logical schema for embed (app DB via adapter). Hosted adds a `tenant_id` on every row (see private `TENANCY.md`). Embed may omit `tenant_id` or use a constant.

IDs: string cuid/ulid; subjects prefixed `sub_` in application layer. Subject ids are server-generated only; callers never choose ids for creation. `kyoka_alias` uniqueness `(tenant_id, kind, value)` is the atomic ownership guard.

## Tables

### `kyoka_subject`

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | `sub_…` |
| `tenant_id` | text nullable | Hosted required |
| `plan_slug` | text | e.g. `free`, `pro` |
| `status` | text | See STATE_MACHINE |
| `period_ends_at` | timestamptz nullable | cancel-at-period-end |
| `grace_ends_at` | timestamptz nullable | |
| `trial_ends_at` | timestamptz nullable | |
| `created_at` | timestamptz | |
| `updated_at` | timestamptz | |

Indexes: `(tenant_id, id)`, `(tenant_id, plan_slug)` as needed.

### `kyoka_alias`

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | |
| `tenant_id` | text nullable | |
| `subject_id` | text FK → subject | |
| `kind` | text | `auth`, `app`, `stripe`, `polar`, … |
| `value` | text | External id string |
| `created_at` | timestamptz | |

**Unique:** `(tenant_id, kind, value)` (use `''` tenant for embed if needed).

### `kyoka_plan` (only when `planStore: "database"`)

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | |
| `tenant_id` | text nullable | |
| `slug` | text | `free`, `pro` |
| `features` | jsonb | Map feature → normalized `{ enabled: boolean, limit: number\|null }` (wire shorthand `true`/`false`/`number` normalized on write) |
| `created_at` | timestamptz | |
| `updated_at` | timestamptz | |

**Unique:** `(tenant_id, slug)`.

Empty table + `planStore: database` → runtime error (no auto-seed).

### `kyoka_feature`

| Column | Type | Notes |
|---|---|---|
| `tenant_id` | text | Part of PK |
| `key` | text | Part of PK — feature identity, never modified |
| `group_name` | text nullable | Organization only (no judging effect) |
| `kind` | text | `boolean` \| `limit` |
| `label` | text nullable | |
| `lifecycle` | text | `active` \| `deprecated` \| `removed` |

**PK:** `(tenant_id, key)`. Seeded via `features.seed` explicit-partial sync (see DECISIONS core-reset note).

### `kyoka_subject_rule`

| Column | Type | Notes |
|---|---|---|
| `tenant_id` | text | |
| `subject_id` | text FK → subject ON DELETE CASCADE | |
| `feature` | text | FK → `kyoka_feature (tenant_id, key)` |
| `source` | text | `direct` (billing pipe) \| `force` (admin pipe only) |
| `enabled` | boolean | `false` = explicit deny row |
| `limit` | integer nullable | `NULL` = unlimited |
| `expires_at` | timestamptz nullable | Force only; lazy expiry at check time |
| `reason` | text nullable | Force only |
| `created_at` / `updated_at` | timestamptz | |

**PK:** `(tenant_id, subject_id, feature, source)`. Replaces the former `kyoka_override` jsonb table (migration `002_subject_rules` backfills overrides as `source='force'`).

### `kyoka_processed_event`

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | |
| `tenant_id` | text nullable | |
| `idempotency_key` | text | Stripe `event.id` or client key |
| `source` | text | `stripe`, `generic`, … |
| `processed_at` | timestamptz | |

**Unique:** `(tenant_id, source, idempotency_key)`.

### Signing keys (embed env or table)

MVP embed: key material from env (`KYOKA_SECRET` / PEM paths). Optional later table for rotation metadata. JWKS built from configured public keys + `kid`.

Hosted: per-tenant or platform keys — private repo decision.

## Config-mode plans (not a table)

When `planStore: "config"`, plans live only in the `kyoka({ plans })` object. `kyoka_plan` unused for reads.

## Migrations

CLI / adapter generate migrations for the tables above. Re-run after schema changes. Plugins must not invent private tables in MVP (Stripe uses core event + subject tables only).
