import { assertActiveFeatureKeys, getCatalogMap } from "./admin.js";
import { loadPlanFeatures } from "./check.js";
import { InvalidInputError, PlansNotConfiguredError } from "./errors.js";
import { createSubjectId, normalizeTenantId } from "./ids.js";
import { normalizeFeatureInput } from "./rules.js";
import { normalizeAliases } from "./subjects.js";
import type {
  AliasRef,
  ApplyBillingEventResult,
  BillingEventInput,
  DirectRuleOp,
  KyokaOptions,
  SubjectBillingUpdate,
  SubjectStatus,
} from "./types.js";

const SUBJECT_STATUSES: ReadonlySet<string> = new Set([
  "free",
  "trial",
  "active",
  "canceling",
  "past_due",
  "grace",
  "suspended",
]);

function toDate(value: string | Date | null | undefined): Date | null {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new InvalidInputError(`Kyoka: invalid date ${value}`);
  }
  return d;
}

function normalizeSource(source: string | undefined): string {
  const value = source ?? "generic";
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(value)) {
    throw new InvalidInputError("Kyoka: invalid event source");
  }
  return value;
}

function validateEventInput(input: BillingEventInput): {
  source: string;
  aliases: AliasRef[];
  directUpserts: DirectRuleOp[];
  directDeletes: string[];
} {
  if (
    typeof input.idempotencyKey !== "string" ||
    input.idempotencyKey.length === 0
  ) {
    throw new InvalidInputError("Kyoka: idempotencyKey is required");
  }
  if (
    input.status !== undefined &&
    (typeof input.status !== "string" || !SUBJECT_STATUSES.has(input.status))
  ) {
    throw new InvalidInputError("Kyoka: invalid status");
  }
  if (
    input.plan !== undefined &&
    (typeof input.plan !== "string" || input.plan.length === 0)
  ) {
    throw new InvalidInputError("Kyoka: plan must be a non-empty string");
  }
  if (input.subjectId !== undefined) {
    if (
      typeof input.subjectId !== "string" ||
      !input.subjectId.startsWith("sub_")
    ) {
      throw new InvalidInputError("Kyoka: subjectId must be a sub_ id");
    }
  }

  const aliases = normalizeAliases(input.aliases);
  if (!input.subjectId && aliases.length === 0) {
    throw new InvalidInputError(
      "Kyoka: billing event requires a subjectId or at least one alias",
    );
  }

  const directUpserts: DirectRuleOp[] = [];
  if (input.features !== undefined) {
    if (
      typeof input.features !== "object" ||
      input.features === null ||
      Array.isArray(input.features)
    ) {
      throw new InvalidInputError("Kyoka: features must be an object");
    }
    for (const [feature, value] of Object.entries(input.features)) {
      if (!feature) {
        throw new InvalidInputError("Kyoka: feature keys must be non-empty");
      }
      const rule = normalizeFeatureInput(value);
      directUpserts.push({ feature, enabled: rule.enabled, limit: rule.limit });
    }
  }

  const directDeletes: string[] = [];
  if (input.unsetFeatures !== undefined) {
    if (!Array.isArray(input.unsetFeatures)) {
      throw new InvalidInputError("Kyoka: unsetFeatures must be an array");
    }
    for (const feature of input.unsetFeatures) {
      if (typeof feature !== "string" || !feature) {
        throw new InvalidInputError(
          "Kyoka: unsetFeatures entries must be non-empty strings",
        );
      }
      if (!directDeletes.includes(feature)) directDeletes.push(feature);
    }
  }

  const overlap = directUpserts
    .map((op) => op.feature)
    .filter((feature) => directDeletes.includes(feature));
  if (overlap.length > 0) {
    throw new InvalidInputError(
      `Kyoka: features and unsetFeatures conflict on: ${overlap.join(", ")}`,
    );
  }

  return { source: normalizeSource(input.source), aliases, directUpserts, directDeletes };
}

export async function applyBillingEvent(
  options: KyokaOptions,
  input: BillingEventInput,
): Promise<ApplyBillingEventResult> {
  const tenantId = normalizeTenantId(options.tenantId);
  const db = options.database;
  const { source, aliases, directUpserts, directDeletes } =
    validateEventInput(input);

  if (await db.hasProcessedEvent(tenantId, source, input.idempotencyKey)) {
    // Replays still report which subject the event concerns: echo an explicit
    // subjectId, otherwise resolve it from the event's aliases.
    let subjectId = input.subjectId ?? null;
    if (!subjectId) {
      const resolved = new Set<string>();
      for (const alias of aliases) {
        const match = await db.findAlias(tenantId, alias.value, alias.kind);
        if (match) resolved.add(match.subjectId);
      }
      if (resolved.size === 1) subjectId = [...resolved][0]!;
    }
    return {
      applied: false,
      duplicate: true,
      subjectId,
      created: false,
    };
  }

  // Strict catalog: plan template (when sent) must exist, and every
  // referenced feature must be seeded and active.
  const planKeys: string[] = [];
  if (input.plan !== undefined) {
    let planFeatures: Awaited<ReturnType<typeof loadPlanFeatures>> = null;
    try {
      planFeatures = await loadPlanFeatures(options, tenantId, input.plan);
    } catch (err) {
      if (err instanceof PlansNotConfiguredError) {
        throw new InvalidInputError(`Kyoka: unknown plan "${input.plan}"`);
      }
      throw err;
    }
    if (!planFeatures) {
      throw new InvalidInputError(`Kyoka: unknown plan "${input.plan}"`);
    }
    planKeys.push(...Object.keys(planFeatures));
  }
  await assertActiveFeatureKeys(options, tenantId, [
    ...planKeys,
    ...directUpserts.map((op) => op.feature),
  ]);
  if (directDeletes.length > 0) {
    const catalog = await getCatalogMap(options, tenantId);
    for (const feature of directDeletes) {
      if (!catalog.has(feature)) {
        throw new InvalidInputError(
          `Kyoka: unknown feature "${feature}" in unsetFeatures`,
        );
      }
    }
  }

  const billingUpdate: SubjectBillingUpdate = {};
  if (input.plan !== undefined) billingUpdate.planSlug = input.plan;
  if (input.status !== undefined) billingUpdate.status = input.status;
  if (Object.prototype.hasOwnProperty.call(input, "periodEndsAt")) {
    billingUpdate.periodEndsAt = toDate(input.periodEndsAt);
  }
  if (Object.prototype.hasOwnProperty.call(input, "graceEndsAt")) {
    billingUpdate.graceEndsAt = toDate(input.graceEndsAt);
  }
  if (Object.prototype.hasOwnProperty.call(input, "trialEndsAt")) {
    billingUpdate.trialEndsAt = toDate(input.trialEndsAt);
  }

  const result = await db.applyBillingEvent({
    tenantId,
    source,
    idempotencyKey: input.idempotencyKey,
    subjectId: input.subjectId,
    aliases,
    newSubjectId: createSubjectId(),
    newSubjectPlanSlug: input.plan ?? options.defaultPlan,
    newSubjectStatus: (input.status ?? "free") as SubjectStatus,
    billingUpdate,
    directUpserts,
    directDeletes,
  });

  if (result.duplicate) {
    return {
      applied: false,
      duplicate: true,
      subjectId: result.subjectId ?? input.subjectId ?? null,
      created: false,
    };
  }
  return {
    applied: true,
    duplicate: false,
    subjectId: result.subjectId,
    created: result.created,
  };
}
