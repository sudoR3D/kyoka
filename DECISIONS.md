# Kyoka — locked decisions

Source: kickoff workshop (2026-11). Change only with an explicit new decision note.

## Product

| Topic | Decision |
|---|---|
| Name | **Kyoka** (KYOH-kah) |
| Company shape | Separate product; not an EzyForm feature |
| EzyForm | Later customer when automation exists |
| MoR | Never Kyoka; Stripe/Polar/Lemon take money |
| First-party checkout | Not MVP |
| Surface | `can()` + signed token; not LaunchDarkly / Keygen-complete |
| API versioning | `/v1/` on HTTP surfaces from day one |
| License | **MIT** |

## Architecture

| Topic | Decision |
|---|---|
| Shape | Better Auth–style **library-first** embed |
| Runtime | TypeScript library; Node 22+; **Bun** for workspace tooling / local scripts |
| Hosted thin API | Same library on **Node + Hono** (private repo) |
| Hosted UI | Next.js console (private repo) |
| Go core | Not MVP |
| Self-host default | Mount in app + app DB; no Compose required |
| OSS boundary | Core + adapters + Stripe plugin + CLI public; cloud private |
| Package manager | **Bun** workspaces (`packages/kyoka`, `packages/stripe`, …) |
| npm org / packages | Org **`kyoka-js`** → `@kyoka-js/kyoka`, `@kyoka-js/stripe` |
| Publish auth | **Trusted Publishing (OIDC)** on GitHub Actions; no long-lived CI npm token |

## Database adapters

| Topic | Decision |
|---|---|
| Model | Adapter **interface**; Kyoka owns `kyoka_*` tables |
| First adapter (O1) | **`pg`** — direct SQL on the same Postgres as the host app |
| Host ORM | **Not required** — Prisma/Drizzle apps still use the `pg` adapter + same `DATABASE_URL` |
| Later | Optional Prisma / Drizzle adapters for DX only |
| Overrides column | `kyoka_override.value` **jsonb** (not separate enabled/limit columns) |
| Bare `check` subject | Resolve any alias with that value (or `sub_…`); lazy-create only on `lazyCreate: true`, default kind **`auth`** |
| IDs | `sub_…` subjects; other ids ulid/cuid strings |

## Hosted value

| Topic | Decision |
|---|---|
| Not selling | “Easier than npm” |
| Selling | Control plane, shared `baseURL`, stable webhook ingress, analytics later |
| Build order | Library first; cloud monetizes later |
| Dual MVP | OSS v1 (publishable embed) then Cloud MVP — see parent `MVP.md` |

## Remote / Cloud consumers

| Topic | Decision |
|---|---|
| Protocol | Language-agnostic HTTP: `baseURL` + API key (`kyo_…`) + public JWKS |
| Embed (Node) | In-process `kyoka()` + mount — not HTTP to own process |
| Node on Cloud (MVP) | Same as Go/Python: `fetch` / curl to hosted API — **no** dedicated cloud client package |
| JWT verify | Small `verify` helper (or snippet) against JWKS; no API key |
| Later | Optional thin typed HTTP client (`@kyoka-js/client` or similar) during Cloud / Docs-SDK track if needed |

## Token + auth

| Topic | Decision |
|---|---|
| Format | JWT **ES256** + **JWKS** + `kid` rotation |
| Default TTL | **1 hour** |
| Sign | Allow **and** deny |
| Verify | Public JWKS only (no API key) |
| Scope | One subject + one feature per token |
| Enforcement | Trusted server/BFF authoritative; UI booleans soft-only |
| Cookie KISS | HttpOnly + Secure entitlement cookie; loader JSON for UI |
| Topology | Same-origin path gateway default; `Domain=.` / BFF advanced |
| Generic events auth | API key (hosted) / same-app trust (embed) |
| Provider webhooks | Provider signature (not Kyoka API key) |
| Mint without keys | If `issuer` / `privateKey` omitted, `check` still works but **omits** `token` / `expiresAt` |
| Default `kid` | `kyoka-1` when unset |
| Cookie name | `kyoka_entitlement` |

## Status gating (O2)

| Topic | Decision |
|---|---|
| free / suspended | Evaluate features against `defaultPlan` (not paid `planSlug`) |
| canceling / grace expiry | Hard deny (`period_ended` / `grace_ended`) — no free-plan fallback at check time |
| past_due | Not entitled until an event moves to `grace` / `active` |
| Event alias conflict | Same `(kind, value)` on another subject → **error** |

## Subject + limits

| Topic | Decision |
|---|---|
| Identity | Canonical `sub_…` + **aliases** `(kind, value)` |
| `check` subject | Any alias or `sub_…` |
| Lazy create | Opt-in per check (`lazyCreate`) + **defaultPlan** (usually `free`); explicit `subjects.ensure` for upfront creation |
| `sub_…` in responses | Exposed; optional for callers to store |
| Hierarchy | Flat (no org tree in MVP) |
| Usage counts | **SaaS DB only**; pass `used` into `check` |
| Feature shapes | Boolean and/or `limit: N \| null` |
| Response | `allowed` + `limit` (+ echo `used`) + `token` |
| Checkout hygiene | Same saas user id in provider **metadata** |

## Plans store

| Topic | Decision |
|---|---|
| Modes | **`config` XOR `database`** only — no hybrid |
| Config | Live `plans` object in `kyoka({…})` |
| Database | Plan rows only; empty table → **clear error** (no auto-seed) |
| Overrides | Per-subject feature overrides; override > plan |
| Env | Secrets only — never plan matrices |
| Hosted | `database` + console |

## Plugins

| Topic | Decision |
|---|---|
| Generic events | **Core**, day one |
| First provider | **Stripe** (`@kyoka-js/stripe`) |
| Second | Polar (same adapter pattern) |
| Embed select | `plugins: [stripe()]` |
| Hosted select | Console dropdown + secrets |
| Plugin job | Verify + map → core `applyBillingEvent`; not MoR |

## Ingress

| Topic | Decision |
|---|---|
| Primitive | Normalized grant/revoke/status event |
| Adapters | Named webhooks map onto that event |
| Idempotency | Provider `event.id` / client idempotency key |

## Core reset (2026-12) — supersedes O2 status gating + override jsonb column

| Topic | Decision |
|---|---|
| Rule shape | All stored rules normalized at write boundaries to explicit `{enabled: boolean, limit: number\|null}`. Wire accepts `true`/`false`/`number`/`{enabled?,limit?}`; `{}` is invalid. Absent key ≠ explicit `false` |
| Judgment | Computed, never materialized: `force → direct → effective plan → deny`. Highest present rule wins entirely (wholesale) |
| Status (S1) | Status only *selects* the effective plan: entitled (`trial`/`active`, `canceling`/`grace` before end dates) → subject `plan_slug`; otherwise → `defaultPlan`. No hard status gate; explicit direct/force rules can enable beyond the default plan. Supersedes O2 hard-deny rows above |
| Unknown plan | Denies only if judgment reaches the plan step (`unknown_plan:<slug>`); explicit rules above still decide |
| Direct rules | Billing pipe writes per-subject `direct` rules via event `features` (partial; only mentioned keys change) and deletes them via `unsetFeatures` (falls back to plan). Direct `false` is a stored explicit deny |
| Force rules | Admin pipe only (`source='force'`, formerly overrides): allow/deny/limit + optional `expiresAt`/`reason`. Wins over direct/plan. Billing pipe never touches force rows; admin pipe never touches direct/plan/status |
| Billing events | All billing fields optional-partial (only mentioned fields change; `null` date clears, absent date keeps). Applied atomically with the idempotency record (single transaction) |
| Feature catalog | `kyoka_feature` seeded table, identity `(tenant_id, key)` PK (no surrogate id). **Strict writes:** references to unknown/deprecated/removed keys are rejected; `check` on unknown features still denies `unknown_feature`. Config mode derives the catalog from `plans` keys (+ `options.features` metadata) |
| Seed sync | Explicit-partial like billing events: mentioned entries upsert by key (only sent fields modify; key never changes, duplicates impossible); only explicitly marked deletions (`delete:true`/`lifecycle:'removed'`) remove — tombstone row, rule connections deleted, DB plan templates stripped. Absent entries untouched |
| Storage | `kyoka_subject_rule` (source-tagged `direct`/`force`, composite PK incl. `source`) replaces `kyoka_override` jsonb. Migration `002_subject_rules` backfills catalog from plan/override keys and normalizes stored rules |
| `check` `plan` field (0.3.1) | Reports the **effective** plan used for judgment (status-selected), not the raw stored slug. Also the JWT `plan` claim |
| Config-mode admin errors (0.3.1) | Typed `400 plan_store_config` instead of generic `admin_failed` |
| Stripe mapping (0.3.1) | `checkout.session.completed` is linking-only (no `status`); unknown subscription statuses map to `free` (fail closed) |
| Duplicate event response (0.3.1) | Replays still report the subject: explicit `subjectId` echoed, else resolved from aliases |
