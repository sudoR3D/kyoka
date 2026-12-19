import {
  InvalidInputError,
  PlansNotConfiguredError,
  SubjectNotFoundError,
  UnsupportedOperationError,
} from "./errors.js";
import { normalizeTenantId } from "./ids.js";
import {
  effectivePlanSlugFor,
  inferFeatureKind,
  normalizeFeatureInput,
  normalizePlanFeatures,
} from "./rules.js";
import { findSubject } from "./subjects.js";
import { computeEffectiveFeatures, loadPlanFeatures } from "./check.js";
import type {
  FeatureLifecycle,
  FeatureRecord,
  FeatureSeedEntry,
  KyokaOptions,
  PlanRecord,
  SubjectRuleRecord,
  SubjectView,
} from "./types.js";

function requireDatabasePlanStore(options: KyokaOptions): void {
  if (options.planStore !== "database") {
    throw new UnsupportedOperationError(
      'Kyoka: plan mutations require planStore "database" (config mode rejects admin plan writes)',
    );
  }
}

function tenantOf(options: KyokaOptions): string {
  return normalizeTenantId(options.tenantId);
}

/**
 * Catalog for a tenant. Database mode: kyoka_feature rows.
 * Config mode: derived from the live `plans` object keys, overlaid
 * with `options.features` metadata. Read-only in config mode.
 */
export async function getCatalogMap(
  options: KyokaOptions,
  tenantId: string,
): Promise<Map<string, FeatureRecord>> {
  const map = new Map<string, FeatureRecord>();
  if (options.planStore === "database") {
    for (const rec of await options.database.listFeatures(tenantId)) {
      map.set(rec.key, rec);
    }
    return map;
  }

  const rawValues = new Map<string, unknown[]>();
  for (const def of Object.values(options.plans ?? {})) {
    for (const [key, value] of Object.entries(def.features ?? {})) {
      const list = rawValues.get(key) ?? [];
      list.push(value);
      rawValues.set(key, list);
    }
  }
  const epoch = new Date(0);
  for (const [key, values] of rawValues) {
    map.set(key, {
      tenantId,
      key,
      group: null,
      kind: inferFeatureKind(values),
      label: key,
      lifecycle: "active",
      createdAt: epoch,
      updatedAt: epoch,
    });
  }
  for (const [key, meta] of Object.entries(options.features ?? {})) {
    const existing = map.get(key);
    map.set(key, {
      tenantId,
      key,
      group: meta.group ?? existing?.group ?? null,
      kind: meta.kind ?? existing?.kind ?? "boolean",
      label: meta.label ?? existing?.label ?? key,
      lifecycle: meta.lifecycle ?? existing?.lifecycle ?? "active",
      createdAt: existing?.createdAt ?? epoch,
      updatedAt: existing?.updatedAt ?? epoch,
    });
  }
  return map;
}

export async function assertActiveFeatureKeys(
  options: KyokaOptions,
  tenantId: string,
  keys: Iterable<string>,
): Promise<void> {
  const catalog = await getCatalogMap(options, tenantId);
  for (const key of keys) {
    const rec = catalog.get(key);
    if (!rec || rec.lifecycle !== "active") {
      throw new InvalidInputError(
        `Kyoka: unknown or inactive feature "${key}" — seed it via the features API first`,
      );
    }
  }
}

export async function listFeatures(options: KyokaOptions): Promise<FeatureRecord[]> {
  const catalog = await getCatalogMap(options, tenantOf(options));
  return [...catalog.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export async function seedFeatures(
  options: KyokaOptions,
  entries: FeatureSeedEntry[],
): Promise<FeatureRecord[]> {
  requireDatabasePlanStore(options);
  const tenantId = tenantOf(options);
  if (!Array.isArray(entries)) {
    throw new InvalidInputError("Kyoka: seed entries must be an array");
  }
  const catalog = await getCatalogMap(options, tenantId);
  const results: FeatureRecord[] = [];

  for (const entry of entries) {
    if (!entry || typeof entry.key !== "string" || !entry.key) {
      throw new InvalidInputError("Kyoka: seed entry key is required");
    }
    if (
      entry.kind !== undefined &&
      entry.kind !== "boolean" &&
      entry.kind !== "limit"
    ) {
      throw new InvalidInputError(`Kyoka: invalid feature kind for "${entry.key}"`);
    }
    if (
      entry.lifecycle !== undefined &&
      entry.lifecycle !== "active" &&
      entry.lifecycle !== "deprecated" &&
      entry.lifecycle !== "removed"
    ) {
      throw new InvalidInputError(
        `Kyoka: invalid feature lifecycle for "${entry.key}"`,
      );
    }

    const existing = catalog.get(entry.key);
    const wantsDelete = entry.delete === true || entry.lifecycle === "removed";
    const lifecycle: FeatureLifecycle = wantsDelete
      ? "removed"
      : (entry.lifecycle ?? existing?.lifecycle ?? "active");
    const record = await options.database.upsertFeature({
      tenantId,
      key: entry.key,
      group: entry.group !== undefined ? entry.group : (existing?.group ?? null),
      kind: entry.kind ?? existing?.kind ?? "boolean",
      label: entry.label !== undefined ? entry.label : (existing?.label ?? entry.key),
      lifecycle,
    });
    catalog.set(entry.key, record);
    if (wantsDelete) {
      await options.database.removeFeatureConnections(tenantId, entry.key);
    }
    results.push(record);
  }
  return results;
}

export async function upsertFeature(
  options: KyokaOptions,
  input: FeatureSeedEntry,
): Promise<FeatureRecord> {
  const [record] = await seedFeatures(options, [input]);
  return record!;
}

export async function removeFeature(
  options: KyokaOptions,
  key: string,
): Promise<FeatureRecord> {
  const [record] = await seedFeatures(options, [{ key, delete: true }]);
  return record!;
}

export async function listPlans(options: KyokaOptions): Promise<PlanRecord[]> {
  requireDatabasePlanStore(options);
  return options.database.listPlans(tenantOf(options));
}

export async function getPlan(
  options: KyokaOptions,
  slug: string,
): Promise<PlanRecord | null> {
  requireDatabasePlanStore(options);
  return options.database.getPlan(tenantOf(options), slug);
}

export async function upsertPlan(
  options: KyokaOptions,
  input: { slug: string; features: Record<string, unknown> },
): Promise<PlanRecord> {
  requireDatabasePlanStore(options);
  const tenantId = tenantOf(options);
  if (!input.slug) throw new Error("Kyoka: plan slug is required");
  const features = normalizePlanFeatures(input.features ?? {});
  await assertActiveFeatureKeys(options, tenantId, Object.keys(features));
  return options.database.upsertPlan({
    tenantId,
    slug: input.slug,
    features,
  });
}

export async function deletePlan(
  options: KyokaOptions,
  slug: string,
): Promise<boolean> {
  requireDatabasePlanStore(options);
  return options.database.deletePlan(tenantOf(options), slug);
}

export async function getSubject(
  options: KyokaOptions,
  subjectOrAlias: string,
): Promise<SubjectView | null> {
  const tenantId = tenantOf(options);
  const subject = await findSubject(options, tenantId, subjectOrAlias);
  if (!subject) return null;

  const [aliases, rules] = await Promise.all([
    options.database.listAliases(tenantId, subject.id),
    options.database.listSubjectRules(tenantId, subject.id),
  ]);

  const now = new Date();
  const effectiveSlug = effectivePlanSlugFor(subject, options.defaultPlan, now);
  let planFeatures: Awaited<ReturnType<typeof loadPlanFeatures>> = null;
  try {
    planFeatures = await loadPlanFeatures(options, tenantId, effectiveSlug);
  } catch (err) {
    if (!(err instanceof PlansNotConfiguredError)) throw err;
  }
  let catalogKeys: string[] = [];
  try {
    catalogKeys = [...(await getCatalogMap(options, tenantId)).values()]
      .filter((r) => r.lifecycle !== "removed")
      .map((r) => r.key);
  } catch {
    catalogKeys = [];
  }

  return {
    subject,
    aliases,
    rules,
    effective: computeEffectiveFeatures({
      subject,
      rules,
      planFeatures,
      planSlug: effectiveSlug,
      catalogKeys,
      now,
    }),
  };
}

export async function addAlias(
  options: KyokaOptions,
  input: { subject: string; kind: string; value: string },
): Promise<import("./types.js").AliasRecord> {
  if (!input.kind || !input.value) {
    throw new InvalidInputError("Kyoka: kind and value are required");
  }
  const tenantId = tenantOf(options);
  const subject = await findSubject(options, tenantId, input.subject);
  if (!subject) throw new SubjectNotFoundError();
  const [alias] = await options.database.linkAliases({
    tenantId,
    subjectId: subject.id,
    aliases: [{ kind: input.kind, value: input.value }],
  });
  if (!alias) throw new Error("Kyoka: failed to link alias");
  return alias;
}

export async function removeAlias(
  options: KyokaOptions,
  input: { kind: string; value: string },
): Promise<boolean> {
  return options.database.removeAlias(tenantOf(options), input.kind, input.value);
}

function parseExpiresAt(value: string | Date | null | undefined): Date | null {
  if (value === undefined || value === null) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new InvalidInputError("Kyoka: invalid expiresAt");
  }
  return d;
}

export async function setOverride(
  options: KyokaOptions,
  input: {
    subject: string;
    feature: string;
    enabled?: boolean;
    limit?: number | null;
    expiresAt?: string | Date | null;
    reason?: string | null;
  },
): Promise<SubjectRuleRecord> {
  const tenantId = tenantOf(options);
  const subject = await findSubject(options, tenantId, input.subject);
  if (!subject) throw new SubjectNotFoundError();
  await assertActiveFeatureKeys(options, tenantId, [input.feature]);

  const raw: Record<string, unknown> = {};
  if (input.enabled !== undefined) raw.enabled = input.enabled;
  if (Object.prototype.hasOwnProperty.call(input, "limit")) raw.limit = input.limit;
  const rule = normalizeFeatureInput(raw);

  const reason =
    input.reason === undefined || input.reason === null
      ? null
      : typeof input.reason === "string"
        ? input.reason
        : (() => {
            throw new InvalidInputError("Kyoka: reason must be a string");
          })();

  return options.database.upsertSubjectRule({
    tenantId,
    subjectId: subject.id,
    feature: input.feature,
    source: "force",
    enabled: rule.enabled,
    limit: rule.limit,
    expiresAt: parseExpiresAt(input.expiresAt),
    reason,
  });
}

export async function clearOverride(
  options: KyokaOptions,
  input: { subject: string; feature: string },
): Promise<boolean> {
  const tenantId = tenantOf(options);
  const subject = await findSubject(options, tenantId, input.subject);
  if (!subject) throw new SubjectNotFoundError();
  return options.database.deleteSubjectRule(
    tenantId,
    subject.id,
    input.feature,
    "force",
  );
}
