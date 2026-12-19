import { PlansNotConfiguredError, SubjectNotFoundError } from "./errors.js";
import { normalizeTenantId } from "./ids.js";
import { effectivePlanSlugFor, resolvePlanFeatures } from "./rules.js";
import { ensureSubjectRecord, findSubject, isSubjectId } from "./subjects.js";
import { loadTokenContext, mintToken } from "./token.js";
import type {
  CheckInput,
  CheckResult,
  EffectiveFeatureView,
  FeatureRule,
  KyokaOptions,
  RuleSource,
  SubjectRecord,
  SubjectRuleRecord,
} from "./types.js";

export type JudgeSource = RuleSource | "plan" | "none";

export type JudgeDecision = {
  allowed: boolean;
  limit: number | null;
  reason: string;
  source: JudgeSource;
};

function activeForce(
  rule: SubjectRuleRecord | null | undefined,
  now: Date,
): SubjectRuleRecord | null {
  if (!rule) return null;
  if (rule.expiresAt && now.getTime() >= rule.expiresAt.getTime()) return null;
  return rule;
}

function decideRule(
  rule: { enabled: boolean; limit: number | null },
  source: JudgeSource,
  allowedReason: string,
  disabledReason: string,
  used?: number,
): JudgeDecision {
  if (!rule.enabled) {
    return { allowed: false, limit: null, reason: disabledReason, source };
  }
  if (rule.limit != null && used != null && used >= rule.limit) {
    return { allowed: false, limit: rule.limit, reason: "limit_reached", source };
  }
  return { allowed: true, limit: rule.limit, reason: allowedReason, source };
}

/**
 * Pure judgment: highest present rule wins entirely.
 * force (active) → direct → plan → deny.
 */
export function evaluateRule(args: {
  force?: SubjectRuleRecord | null;
  direct?: SubjectRuleRecord | null;
  planRule?: FeatureRule | null;
  planSlug: string;
  used?: number;
  now?: Date;
}): JudgeDecision {
  const now = args.now ?? new Date();
  const force = activeForce(args.force, now);
  if (force) {
    return decideRule(force, "force", "force", "force:disabled", args.used);
  }
  if (args.direct) {
    return decideRule(
      args.direct,
      "direct",
      "direct",
      "direct:disabled",
      args.used,
    );
  }
  if (args.planRule) {
    return decideRule(
      args.planRule,
      "plan",
      `plan:${args.planSlug}`,
      `plan:${args.planSlug}:disabled`,
      args.used,
    );
  }
  return { allowed: false, limit: null, reason: "unknown_feature", source: "none" };
}

/**
 * Load one plan's normalized features. Returns null when the slug is
 * unknown (plans exist but slug missing); throws when no plans are
 * configured at all.
 */
export async function loadPlanFeatures(
  options: KyokaOptions,
  tenantId: string,
  slug: string,
): Promise<Record<string, FeatureRule> | null> {
  if (options.planStore === "config") {
    if (!options.plans || Object.keys(options.plans).length === 0) {
      throw new PlansNotConfiguredError(
        'Kyoka: planStore "config" requires a non-empty plans object',
      );
    }
    const def = options.plans[slug];
    return def ? resolvePlanFeatures(def.features) : null;
  }
  const plan = await options.database.getPlan(tenantId, slug);
  if (plan) return resolvePlanFeatures(plan.features);
  const plans = await options.database.listPlans(tenantId);
  if (plans.length === 0) {
    throw new PlansNotConfiguredError(
      'Kyoka: planStore "database" has no plans — upsert plans via admin API (no auto-seed)',
    );
  }
  return null;
}

export function computeEffectiveFeatures(args: {
  subject: SubjectRecord;
  rules: SubjectRuleRecord[];
  planFeatures: Record<string, FeatureRule> | null;
  planSlug: string;
  catalogKeys?: string[];
  now?: Date;
}): EffectiveFeatureView[] {
  const now = args.now ?? new Date();
  const keys = new Set<string>([
    ...Object.keys(args.planFeatures ?? {}),
    ...args.rules.map((r) => r.feature),
    ...(args.catalogKeys ?? []),
  ]);
  return [...keys].sort().map((feature) => {
    const decision = evaluateRule({
      force: args.rules.find((r) => r.feature === feature && r.source === "force"),
      direct: args.rules.find((r) => r.feature === feature && r.source === "direct"),
      planRule: args.planFeatures?.[feature] ?? null,
      planSlug: args.planSlug,
      now,
    });
    return {
      feature,
      enabled: decision.allowed,
      limit: decision.limit,
      source: decision.source,
      reason: decision.reason,
    };
  });
}

async function attachToken(
  options: KyokaOptions,
  result: CheckResult,
): Promise<CheckResult> {
  const ctx = await loadTokenContext(options);
  if (!ctx) return result;
  const minted = await mintToken(ctx, result);
  return {
    ...result,
    token: minted.token,
    expiresAt: minted.expiresAt,
  };
}

export async function runCheck(
  options: KyokaOptions,
  input: CheckInput,
): Promise<CheckResult> {
  const tenantId = normalizeTenantId(options.tenantId);
  let existing = await findSubject(options, tenantId, input.subject);

  if (!existing) {
    if (input.lazyCreate !== true || isSubjectId(input.subject)) {
      throw new SubjectNotFoundError();
    }
    const ensured = await ensureSubjectRecord(options, tenantId, {
      aliases: [{ kind: "auth", value: input.subject }],
      planSlug: options.defaultPlan,
      status: "free",
    });
    existing = ensured.subject;
  }

  const subject = existing;
  const now = new Date();
  const rules = await options.database.listSubjectRules(tenantId, subject.id);
  const force = activeForce(
    rules.find((r) => r.feature === input.feature && r.source === "force"),
    now,
  );
  const direct =
    rules.find((r) => r.feature === input.feature && r.source === "direct") ?? null;

  // `plan` reports the plan that governs judgment (status-selected), not the
  // raw stored slug: a past_due pro subject is evaluated against defaultPlan.
  const effectiveSlug = effectivePlanSlugFor(subject, options.defaultPlan, now);

  const base: Omit<CheckResult, "allowed" | "limit" | "reason"> = {
    feature: input.feature,
    subject: input.subject,
    subjectId: subject.id,
    plan: effectiveSlug,
    status: subject.status,
    used: input.used,
  };
  const finish = (d: JudgeDecision) =>
    attachToken(options, {
      ...base,
      allowed: d.allowed,
      limit: d.limit,
      reason: d.reason,
    });

  if (force || direct) {
    return finish(
      evaluateRule({
        force,
        direct,
        planSlug: subject.planSlug,
        used: input.used,
        now,
      }),
    );
  }

  const planFeatures = await loadPlanFeatures(options, tenantId, effectiveSlug);
  if (!planFeatures) {
    return finish({
      allowed: false,
      limit: null,
      reason: `unknown_plan:${effectiveSlug}`,
      source: "none",
    });
  }
  return finish(
    evaluateRule({
      planRule: planFeatures[input.feature] ?? null,
      planSlug: effectiveSlug,
      used: input.used,
      now,
    }),
  );
}
