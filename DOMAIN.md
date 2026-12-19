# Kyoka — domain model

## Entities

### Tenant (install / customer)

Who embeds Kyoka or holds a hosted API key. In **embed**, the app install is implicit (one DB). In **hosted**, an explicit tenant row scopes all data.

### Subject

Kyoka’s canonical entitlement holder. Internal id: `sub_…` (stable forever).

Holds:

- Current **plan** slug (e.g. `free`, `pro`)
- Billing **status** (see [STATE_MACHINE.md](./STATE_MACHINE.md))
- Period / grace timestamps as needed
- Per-feature **direct rules** (billing pipe) and **force rules** (admin pipe) — see below

Not a Kyoka login user. Not necessarily a Clerk user — aliases bridge external systems.

### Alias

External identifier → one subject.

- Unique per tenant: `(kind, value)`
- Kinds (MVP): `auth`, `app`, `stripe`, `polar`, plus `custom:…` if needed
- Examples: `auth:user_ada`, `app:a1b2-…`, `stripe:cus_ada`

`check({ subject })` and billing events resolve any known alias (or `sub_…`) to the same subject.

Bare string subject (not `sub_…`): look up any `(kind, value)` match. With `lazyCreate: true`, create using default alias kind **`auth`**; without it, missing subjects return `404`.

### Plan

Named bundle (`free`, `pro`, …) with a feature map.

Feature entry shapes:

```text
"export.pdf": { enabled: true }           # boolean, no cap
"export.png": { limit: 5 }                # capped; null limit = unlimited
"export.png": { enabled: true, limit: 5 } # enabled implied if limit set
```

### Feature

String key the app checks: `export.csv`, `branding.hide`, `seat.add`, …

The seeded catalog (`kyoka_feature`, identity `(tenant_id, key)`) holds optional metadata per key: `group`, `kind` (`boolean`|`limit`), `label`, `lifecycle` (`active`|`deprecated`|`removed`). Writes referencing unknown/deprecated/removed keys are rejected; `check` never requires the catalog. In `config` mode the catalog derives from plan keys.

Every rule value (plan, direct, force) normalizes at write time to `{enabled: boolean, limit: number|null}`. Wire shorthand: `true` → allow unlimited, `number` → allow capped, `false` → explicit deny. **Absent key ≠ false**: absent means that layer has no rule for the feature.

### Direct rule (billing pipe)

Per-subject, per-feature rule sent by the tenant's billing system via billing-event `features` (partial: only mentioned keys change). `unsetFeatures` deletes the direct rule, falling back to the plan. Wins over plan; loses to force.

### Force rule (admin pipe, formerly "override")

Per-subject, per-feature rule written only via the admin API/console. Wins over direct and plan. Optional `expiresAt` (lazy, compared at check time) and `reason`.

Does **not** change plan slug or billing status. VIP free user can get `export.png` limit 10 while remaining on `free`.

### Entitlement (effective)

Computed at `check` time — not a stored row per feature:

```text
1. Active force rule for feature? → use it
2. Else direct rule for feature? → use it
3. Else feature from the *effective* plan → use it
   (entitled status → subject's plan_slug, otherwise defaultPlan)
4. Else deny
```

Highest present rule wins entirely (no merging). Plan templates are shared and computed at check time — editing a plan applies to all its subjects immediately.

### Billing event (normalized)

Ingress shape after plugins/generic events (all billing fields optional-partial; only mentioned fields change):

- Aliases to link/create (or `subjectId` target)
- Plan slug
- Status / period end / grace
- `features` — partial direct rules (allow/deny per key)
- `unsetFeatures` — delete direct rules for listed keys
- Idempotency key (applied atomically with the state change)

## planStore

| Mode | Plan caps source |
|---|---|
| `config` | `kyoka({ plans })` object — live |
| `database` | Plan tables only; empty → error |

No hybrid. No auto-seed from code into DB.

## Usage vs caps

| | Owner |
|---|---|
| Cap / limit / enabled | Kyoka (plan or override) |
| How many already used | **Integrator DB**; pass `used` into `check` |

## Alias linking (happy path)

1. App calls `subjects.ensure({ aliases: [{ kind: "auth", value: saasUserId }] })` (or `check(..., { lazyCreate: true })`) → subject + alias + `defaultPlan`
2. Checkout metadata includes **same** `saasUserId` (or the existing `sub_…` as `kyokaSubjectId`)
3. Stripe webhook carries `cus_…` + metadata → both aliases on one `sub_…`

## Id changes

Never rename `sub_…`. Add/remove aliases via admin API.
