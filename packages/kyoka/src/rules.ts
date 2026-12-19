import { InvalidInputError } from "./errors.js";
import type { FeatureInput, FeatureKind, FeatureRule, SubjectRecord } from "./types.js";

function assertLimit(value: unknown, context: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new InvalidInputError(
      `Kyoka: ${context} limit must be a non-negative integer or null`,
    );
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize any wire rule form to the explicit stored rule.
 *   true → {enabled:true, limit:null}   false → {enabled:false, limit:null}
 *   20   → {enabled:true, limit:20}     {limit:5} → {enabled:true, limit:5}
 * An empty object {} is invalid at write boundaries.
 */
export function normalizeFeatureInput(input: FeatureInput | unknown): FeatureRule {
  if (input === true) return { enabled: true, limit: null };
  if (input === false) return { enabled: false, limit: null };
  if (typeof input === "number") {
    return { enabled: true, limit: assertLimit(input, "feature") };
  }
  if (isPlainObject(input)) {
    const keys = Object.keys(input);
    for (const key of keys) {
      if (key !== "enabled" && key !== "limit") {
        throw new InvalidInputError(`Kyoka: unknown feature rule field "${key}"`);
      }
    }
    const hasEnabled = Object.prototype.hasOwnProperty.call(input, "enabled");
    const hasLimit = Object.prototype.hasOwnProperty.call(input, "limit");
    if (!hasEnabled && !hasLimit) {
      throw new InvalidInputError("Kyoka: feature rule must not be empty");
    }
    let enabled = true;
    if (hasEnabled) {
      if (typeof input.enabled !== "boolean") {
        throw new InvalidInputError("Kyoka: feature rule enabled must be a boolean");
      }
      enabled = input.enabled;
    }
    const limit = hasLimit ? assertLimit(input.limit, "feature") : null;
    return enabled ? { enabled: true, limit } : { enabled: false, limit: null };
  }
  throw new InvalidInputError(
    "Kyoka: feature rule must be true, false, a number, or {enabled, limit}",
  );
}

/**
 * Lenient resolution for already-stored legacy values (pre-normalization
 * plan jsonb / override jsonb). Returns null for no-op shapes like {}.
 */
export function resolveStoredRule(value: unknown): FeatureRule | null {
  if (value === true) return { enabled: true, limit: null };
  if (value === false) return { enabled: false, limit: null };
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0
      ? { enabled: true, limit: value }
      : null;
  }
  if (!isPlainObject(value)) return null;
  const hasEnabled = Object.prototype.hasOwnProperty.call(value, "enabled");
  const hasLimit = Object.prototype.hasOwnProperty.call(value, "limit");
  if (!hasEnabled && !hasLimit) return null;
  let enabled = true;
  if (hasEnabled) {
    enabled = value.enabled === true || (value.enabled !== false && hasLimit);
    if (value.enabled === false) enabled = false;
  }
  if (!enabled) return { enabled: false, limit: null };
  const limit =
    hasLimit && typeof value.limit === "number" && Number.isFinite(value.limit)
      ? value.limit
      : null;
  return { enabled: true, limit };
}

export function normalizePlanFeatures(
  features: Record<string, unknown> | undefined,
): Record<string, FeatureRule> {
  const out: Record<string, FeatureRule> = {};
  for (const [key, value] of Object.entries(features ?? {})) {
    out[key] = normalizeFeatureInput(value);
  }
  return out;
}

/** Lenient plan resolution for reads (config objects / legacy DB rows). */
export function resolvePlanFeatures(
  features: Record<string, unknown> | undefined,
): Record<string, FeatureRule> {
  const out: Record<string, FeatureRule> = {};
  for (const [key, value] of Object.entries(features ?? {})) {
    const rule = resolveStoredRule(value);
    if (rule) out[key] = rule;
  }
  return out;
}

/** Infer catalog kind from raw rule values (seed derivation / backfill). */
export function inferFeatureKind(values: unknown[]): FeatureKind {
  for (const value of values) {
    if (typeof value === "number") return "limit";
    if (isPlainObject(value) && typeof value.limit === "number") return "limit";
  }
  return "boolean";
}

/**
 * Entitled statuses evaluate against the subject's own plan; all others
 * against the default plan. canceling/grace are entitled until their
 * end dates (a null end date means still entitled).
 */
export function isEntitled(
  subject: Pick<SubjectRecord, "status" | "periodEndsAt" | "graceEndsAt">,
  now: Date,
): boolean {
  switch (subject.status) {
    case "trial":
    case "active":
      return true;
    case "canceling":
      return !subject.periodEndsAt || now.getTime() < subject.periodEndsAt.getTime();
    case "grace":
      return !subject.graceEndsAt || now.getTime() < subject.graceEndsAt.getTime();
    case "free":
    case "suspended":
    case "past_due":
      return false;
    default:
      return false;
  }
}

export function effectivePlanSlugFor(
  subject: Pick<SubjectRecord, "status" | "periodEndsAt" | "graceEndsAt" | "planSlug">,
  defaultPlan: string,
  now: Date,
): string {
  return isEntitled(subject, now) ? subject.planSlug : defaultPlan;
}
