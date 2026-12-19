import { AliasConflictError, SubjectNotFoundError } from "../errors.js";
import { createId } from "../ids.js";
import { inferFeatureKind, resolveStoredRule } from "../rules.js";
import type {
  AliasRecord,
  FeatureRecord,
  KyokaDatabase,
  PlanRecord,
  RuleSource,
  SubjectBillingUpdate,
  SubjectRecord,
  SubjectRuleRecord,
  SubjectStatus,
} from "../types.js";

/**
 * In-memory adapter for unit tests. Not a supported production adapter.
 */
export function memoryAdapter(): KyokaDatabase & {
  seedPlan(tenantId: string, slug: string, features: PlanRecord["features"]): void;
  setSubjectStatus(tenantId: string, subjectId: string, status: SubjectStatus): void;
  setSubjectBilling(
    tenantId: string,
    subjectId: string,
    update: SubjectBillingUpdate,
  ): void;
  /** Test helper — prefer api/database upsertSubjectRule in production paths */
  seedRule(
    tenantId: string,
    subjectId: string,
    feature: string,
    source: RuleSource,
    enabled: boolean,
    limit: number | null,
  ): void;
  /** @deprecated Prefer seedRule / api.subjects.setOverride */
  seedOverride(
    tenantId: string,
    subjectId: string,
    feature: string,
    value: unknown,
  ): void;
} {
  const subjects = new Map<string, SubjectRecord>();
  const aliases: AliasRecord[] = [];
  const plans = new Map<string, PlanRecord>();
  const featureCatalog = new Map<string, FeatureRecord>();
  const rules = new Map<string, SubjectRuleRecord>();
  const processed = new Set<string>();

  const subjectKey = (tenantId: string, id: string) => `${tenantId}::${id}`;
  const planKey = (tenantId: string, slug: string) => `${tenantId}::${slug}`;
  const featureKey = (tenantId: string, key: string) => `${tenantId}::${key}`;
  const ruleKey = (
    tenantId: string,
    subjectId: string,
    feature: string,
    source: RuleSource,
  ) => `${tenantId}::${subjectId}::${feature}::${source}`;
  const eventKey = (tenantId: string, source: string, idempotencyKey: string) =>
    `${tenantId}::${source}::${idempotencyKey}`;

  function applyBilling(
    tenantId: string,
    subjectId: string,
    update: SubjectBillingUpdate,
  ): SubjectRecord {
    const key = subjectKey(tenantId, subjectId);
    const subject = subjects.get(key);
    if (!subject) throw new Error("subject not found");
    const next: SubjectRecord = {
      ...subject,
      planSlug: update.planSlug ?? subject.planSlug,
      status: update.status ?? subject.status,
      periodEndsAt:
        update.periodEndsAt !== undefined
          ? update.periodEndsAt
          : subject.periodEndsAt,
      graceEndsAt:
        update.graceEndsAt !== undefined
          ? update.graceEndsAt
          : subject.graceEndsAt,
      trialEndsAt:
        update.trialEndsAt !== undefined
          ? update.trialEndsAt
          : subject.trialEndsAt,
      updatedAt: new Date(),
    };
    subjects.set(key, next);
    return next;
  }

  return {
    async migrate() {
      // no-op
    },

    seedPlan(tenantId, slug, features) {
      const now = new Date();
      plans.set(planKey(tenantId, slug), {
        id: createId(),
        tenantId,
        slug,
        features,
        createdAt: now,
        updatedAt: now,
      });
      for (const [key, value] of Object.entries(features)) {
        const fk = featureKey(tenantId, key);
        if (!featureCatalog.has(fk)) {
          featureCatalog.set(fk, {
            tenantId,
            key,
            group: null,
            kind: inferFeatureKind([value]),
            label: key,
            lifecycle: "active",
            createdAt: now,
            updatedAt: now,
          });
        }
      }
    },

    setSubjectStatus(tenantId, subjectId, status) {
      applyBilling(tenantId, subjectId, { status });
    },

    setSubjectBilling(tenantId, subjectId, update) {
      applyBilling(tenantId, subjectId, update);
    },

    seedRule(tenantId, subjectId, feature, source, enabled, limit) {
      const now = new Date();
      rules.set(ruleKey(tenantId, subjectId, feature, source), {
        tenantId,
        subjectId,
        feature,
        source,
        enabled,
        limit: enabled ? limit : null,
        expiresAt: null,
        reason: null,
        createdAt: now,
        updatedAt: now,
      });
    },

    seedOverride(tenantId, subjectId, feature, value) {
      const rule = resolveStoredRule(value);
      if (!rule) return;
      const now = new Date();
      rules.set(ruleKey(tenantId, subjectId, feature, "force"), {
        tenantId,
        subjectId,
        feature,
        source: "force",
        enabled: rule.enabled,
        limit: rule.enabled ? rule.limit : null,
        expiresAt: null,
        reason: null,
        createdAt: now,
        updatedAt: now,
      });
    },

    async getSubjectById(tenantId, id) {
      return subjects.get(subjectKey(tenantId, id)) ?? null;
    },

    async findAlias(tenantId, value, kind?) {
      return (
        aliases.find(
          (a) =>
            a.tenantId === tenantId &&
            a.value === value &&
            (kind ? a.kind === kind : true),
        ) ?? null
      );
    },

    async createSubjectWithAlias(input) {
      const now = new Date();
      const subject: SubjectRecord = {
        id: input.subjectId,
        tenantId: input.tenantId,
        planSlug: input.planSlug,
        status: input.status,
        periodEndsAt: null,
        graceEndsAt: null,
        trialEndsAt: null,
        createdAt: now,
        updatedAt: now,
      };
      subjects.set(subjectKey(input.tenantId, input.subjectId), subject);
      aliases.push({
        id: createId(),
        tenantId: input.tenantId,
        subjectId: input.subjectId,
        kind: input.aliasKind,
        value: input.aliasValue,
        createdAt: now,
      });
      return subject;
    },

    async ensureSubject(input) {
      const matching = aliases.filter(
        (a) =>
          a.tenantId === input.tenantId &&
          input.aliases.some(
            (ref) => ref.kind === a.kind && ref.value === a.value,
          ),
      );
      const subjectIds = new Set(matching.map((a) => a.subjectId));

      if (subjectIds.size > 1) {
        throw new AliasConflictError();
      }

      if (subjectIds.size === 1) {
        const subjectId = [...subjectIds][0]!;
        const subject = subjects.get(subjectKey(input.tenantId, subjectId));
        if (!subject) {
          throw new Error(
            `Kyoka: alias points to missing subject ${subjectId}`,
          );
        }
        const now = new Date();
        for (const ref of input.aliases) {
          const existing = aliases.find(
            (a) =>
              a.tenantId === input.tenantId &&
              a.kind === ref.kind &&
              a.value === ref.value,
          );
          if (existing) {
            if (existing.subjectId !== subjectId) {
              throw new AliasConflictError();
            }
            continue;
          }
          aliases.push({
            id: createId(),
            tenantId: input.tenantId,
            subjectId,
            kind: ref.kind,
            value: ref.value,
            createdAt: now,
          });
        }
        return { subject, created: false };
      }

      const now = new Date();
      const subject: SubjectRecord = {
        id: input.subjectId,
        tenantId: input.tenantId,
        planSlug: input.planSlug,
        status: input.status,
        periodEndsAt: null,
        graceEndsAt: null,
        trialEndsAt: null,
        createdAt: now,
        updatedAt: now,
      };
      subjects.set(subjectKey(input.tenantId, input.subjectId), subject);
      for (const ref of input.aliases) {
        aliases.push({
          id: createId(),
          tenantId: input.tenantId,
          subjectId: input.subjectId,
          kind: ref.kind,
          value: ref.value,
          createdAt: now,
        });
      }
      return { subject, created: true };
    },

    async linkAliases(input) {
      const subject = subjects.get(subjectKey(input.tenantId, input.subjectId));
      if (!subject) throw new SubjectNotFoundError();

      const records: AliasRecord[] = [];
      const pending: AliasRecord[] = [];
      for (const ref of input.aliases) {
        const existing = aliases.find(
          (a) =>
            a.tenantId === input.tenantId &&
            a.kind === ref.kind &&
            a.value === ref.value,
        );
        if (existing) {
          if (existing.subjectId !== input.subjectId) {
            throw new AliasConflictError();
          }
          records.push(existing);
          continue;
        }
        const record: AliasRecord = {
          id: createId(),
          tenantId: input.tenantId,
          subjectId: input.subjectId,
          kind: ref.kind,
          value: ref.value,
          createdAt: new Date(),
        };
        pending.push(record);
        records.push(record);
      }
      aliases.push(...pending);
      return records;
    },

    async addAlias(input) {
      const existing = aliases.find(
        (a) =>
          a.tenantId === input.tenantId &&
          a.kind === input.kind &&
          a.value === input.value,
      );
      if (existing) {
        if (existing.subjectId !== input.subjectId) {
          throw new Error(
            `Kyoka: alias ${input.kind}:${input.value} belongs to another subject`,
          );
        }
        return existing;
      }
      const record: AliasRecord = {
        id: createId(),
        tenantId: input.tenantId,
        subjectId: input.subjectId,
        kind: input.kind,
        value: input.value,
        createdAt: new Date(),
      };
      aliases.push(record);
      return record;
    },

    async updateSubjectBilling(tenantId, subjectId, update) {
      return applyBilling(tenantId, subjectId, update);
    },

    async hasProcessedEvent(tenantId, source, idempotencyKey) {
      return processed.has(eventKey(tenantId, source, idempotencyKey));
    },

    async recordProcessedEvent(input) {
      processed.add(
        eventKey(input.tenantId, input.source, input.idempotencyKey),
      );
    },

    async getPlan(tenantId, slug) {
      return plans.get(planKey(tenantId, slug)) ?? null;
    },

    async listPlans(tenantId) {
      return [...plans.values()]
        .filter((p) => p.tenantId === tenantId)
        .sort((a, b) => a.slug.localeCompare(b.slug));
    },

    async upsertPlan(input) {
      const now = new Date();
      const key = planKey(input.tenantId, input.slug);
      const existing = plans.get(key);
      const record: PlanRecord = {
        id: existing?.id ?? createId(),
        tenantId: input.tenantId,
        slug: input.slug,
        features: input.features,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      plans.set(key, record);
      return record;
    },

    async deletePlan(tenantId, slug) {
      return plans.delete(planKey(tenantId, slug));
    },

    async listFeatures(tenantId) {
      return [...featureCatalog.values()]
        .filter((f) => f.tenantId === tenantId)
        .sort((a, b) => a.key.localeCompare(b.key));
    },

    async upsertFeature(input) {
      const key = featureKey(input.tenantId, input.key);
      const existing = featureCatalog.get(key);
      const now = new Date();
      const record: FeatureRecord = {
        tenantId: input.tenantId,
        key: input.key,
        group: input.group,
        kind: input.kind,
        label: input.label,
        lifecycle: input.lifecycle,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      featureCatalog.set(key, record);
      return record;
    },

    async removeFeatureConnections(tenantId, feature) {
      for (const [key, rule] of [...rules.entries()]) {
        if (rule.tenantId === tenantId && rule.feature === feature) {
          rules.delete(key);
        }
      }
      for (const [key, plan] of [...plans.entries()]) {
        if (plan.tenantId !== tenantId) continue;
        if (!Object.prototype.hasOwnProperty.call(plan.features, feature)) continue;
        const next = { ...plan.features };
        delete next[feature];
        plans.set(key, { ...plan, features: next, updatedAt: new Date() });
      }
    },

    async getSubjectRule(tenantId, subjectId, feature, source) {
      return rules.get(ruleKey(tenantId, subjectId, feature, source)) ?? null;
    },

    async listSubjectRules(tenantId, subjectId) {
      return [...rules.values()]
        .filter((r) => r.tenantId === tenantId && r.subjectId === subjectId)
        .sort((a, b) => a.feature.localeCompare(b.feature) || a.source.localeCompare(b.source));
    },

    async upsertSubjectRule(input) {
      const key = ruleKey(input.tenantId, input.subjectId, input.feature, input.source);
      const existing = rules.get(key);
      const now = new Date();
      const record: SubjectRuleRecord = {
        tenantId: input.tenantId,
        subjectId: input.subjectId,
        feature: input.feature,
        source: input.source,
        enabled: input.enabled,
        limit: input.enabled ? input.limit : null,
        expiresAt: input.expiresAt,
        reason: input.reason,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      rules.set(key, record);
      return record;
    },

    async deleteSubjectRule(tenantId, subjectId, feature, source) {
      return rules.delete(ruleKey(tenantId, subjectId, feature, source));
    },

    async applyBillingEvent(input) {
      // No awaits in this body: executes as one synchronous critical section.
      const eKey = eventKey(input.tenantId, input.source, input.idempotencyKey);
      if (processed.has(eKey)) {
        return {
          duplicate: true,
          subjectId: input.subjectId ?? null,
          created: false,
        } as const;
      }

      const linkSync = (subjectId: string) => {
        for (const ref of input.aliases) {
          const existing = aliases.find(
            (a) => a.tenantId === input.tenantId && a.kind === ref.kind && a.value === ref.value,
          );
          if (existing && existing.subjectId !== subjectId) {
            throw new AliasConflictError();
          }
        }
        for (const ref of input.aliases) {
          const existing = aliases.find(
            (a) => a.tenantId === input.tenantId && a.kind === ref.kind && a.value === ref.value,
          );
          if (!existing) {
            aliases.push({
              id: createId(),
              tenantId: input.tenantId,
              subjectId,
              kind: ref.kind,
              value: ref.value,
              createdAt: new Date(),
            });
          }
        }
      };

      let subjectId: string;
      let created = false;
      if (input.subjectId) {
        if (!subjects.has(subjectKey(input.tenantId, input.subjectId))) {
          throw new SubjectNotFoundError();
        }
        subjectId = input.subjectId;
        linkSync(subjectId);
      } else {
        const matching = aliases.filter(
          (a) =>
            a.tenantId === input.tenantId &&
            input.aliases.some((ref) => ref.kind === a.kind && ref.value === a.value),
        );
        const ids = new Set(matching.map((a) => a.subjectId));
        if (ids.size > 1) throw new AliasConflictError();
        if (ids.size === 1) {
          subjectId = [...ids][0]!;
          linkSync(subjectId);
        } else {
          subjectId = input.newSubjectId;
          created = true;
          const now = new Date();
          subjects.set(subjectKey(input.tenantId, subjectId), {
            id: subjectId,
            tenantId: input.tenantId,
            planSlug: input.newSubjectPlanSlug,
            status: input.newSubjectStatus,
            periodEndsAt: null,
            graceEndsAt: null,
            trialEndsAt: null,
            createdAt: now,
            updatedAt: now,
          });
          linkSync(subjectId);
        }
      }

      applyBilling(input.tenantId, subjectId, input.billingUpdate);

      for (const feature of input.directDeletes) {
        rules.delete(ruleKey(input.tenantId, subjectId, feature, "direct"));
      }
      for (const op of input.directUpserts) {
        const key = ruleKey(input.tenantId, subjectId, op.feature, "direct");
        const existing = rules.get(key);
        const now = new Date();
        rules.set(key, {
          tenantId: input.tenantId,
          subjectId,
          feature: op.feature,
          source: "direct",
          enabled: op.enabled,
          limit: op.enabled ? op.limit : null,
          expiresAt: null,
          reason: null,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        });
      }

      processed.add(eKey);
      return { duplicate: false, subjectId, created } as const;
    },

    async listAliases(tenantId, subjectId) {
      return aliases.filter(
        (a) => a.tenantId === tenantId && a.subjectId === subjectId,
      );
    },

    async removeAlias(tenantId, kind, value) {
      const idx = aliases.findIndex(
        (a) =>
          a.tenantId === tenantId && a.kind === kind && a.value === value,
      );
      if (idx < 0) return false;
      aliases.splice(idx, 1);
      return true;
    },
  };
}
