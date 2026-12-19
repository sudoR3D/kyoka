# Kyoka — billing state machine

Money events change capability. App code should not reimplement this per feature.

## States

| State | Entitled? | Notes |
|---|---|---|
| `trial` | Yes (per plan rules) | Capabilities from trial plan; branding may still show via separate feature key |
| `active` | Yes | Paid |
| `canceling` | Yes until `periodEndsAt` | Cancel at period end |
| `past_due` | Transition | Payment failed; usually moves to `grace` |
| `grace` | Yes until `graceEndsAt` | Do not yank features at 00:01 |
| `suspended` | No | Grace ended / hard fail |
| `free` | Per free plan only | Default after signup or revoke |

Exact naming in code may use these string enums. Map provider events onto them in plugins.

## Transitions

```mermaid
stateDiagram-v2
  [*] --> trial: signup_or_default
  [*] --> free: subject_ensure_or_lazy_check
  trial --> active: paid
  trial --> free: trial_ended
  free --> active: paid
  active --> canceling: cancel_at_period_end
  active --> past_due: payment_failed
  canceling --> free: period_ended
  canceling --> active: reactivated
  past_due --> grace: enter_grace
  grace --> active: payment_recovered
  grace --> suspended: grace_ended
  suspended --> free: revoked
  active --> free: refund_or_revoke
  trial --> free: revoked
```

## Entitlement evaluation vs state (S1, supersedes O2 hard gate)

Status **selects the effective plan** — it is not a separate hard gate:

1. Active force rule (admin pipe) — decides entirely, including on non-entitled subjects
2. Direct rule (billing pipe) — decides entirely
3. Plan feature map for the **effective plan slug**: subject's `plan_slug` when entitled, else `defaultPlan`
4. Else deny

Entitled = `trial`/`active` always; `canceling` before `periodEndsAt`; `grace` before `graceEndsAt` (null end date = still entitled). Non-entitled (`free`, `suspended`, `past_due`, expired `canceling`/`grace`) evaluate against the default (free) plan — explicit direct/force rules can still enable features beyond it. This supersedes the O2 hard-deny (`period_ended`/`grace_ended`/`status:past_due` total denies). Token `exp` is a snapshot TTL (default 1h), not a replacement for period/grace timestamps.

## Provider mapping (Stripe plugin intent)

| Stripe-ish event | Toward |
|---|---|
| subscription created/active | `active` + plan from price map |
| `cancel_at_period_end` | `canceling` + `periodEndsAt` |
| payment failed | `past_due` → `grace` (config grace days) |
| subscription deleted / revoked | `free` |
| period ended while canceling | `free` |

Exact Stripe event names live in `@kyoka-js/stripe`; core only sees normalized status.

## Idempotency

Every ingress event carries an idempotency key (Stripe `event.id` or client key). Replays no-op after first apply.
