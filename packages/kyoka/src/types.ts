export type PlanStore = "config" | "database";

/** Stored, normalized rule. `limit: null` means unlimited. */
export type FeatureRule = {
  enabled: boolean;
  limit: number | null;
};

/** Wire form accepted at write boundaries; normalized to FeatureRule. */
export type FeatureInput =
  | boolean
  | number
  | { enabled?: boolean; limit?: number | null };

export type PlanDefinition = {
  features: Record<string, FeatureInput>;
};

export type FeatureKind = "boolean" | "limit";

export type FeatureLifecycle = "active" | "deprecated" | "removed";

export type FeatureRecord = {
  tenantId: string;
  key: string;
  group: string | null;
  kind: FeatureKind;
  label: string | null;
  lifecycle: FeatureLifecycle;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Explicit-partial seed entry. Fields present modify existing rows;
 * absent entries are untouched. `delete: true` (or lifecycle "removed")
 * explicitly removes the feature (tombstone + connection cleanup).
 */
export type FeatureSeedEntry = {
  key: string;
  group?: string | null;
  kind?: FeatureKind;
  label?: string | null;
  lifecycle?: FeatureLifecycle;
  delete?: boolean;
};

export type RuleSource = "direct" | "force";

export type SubjectRuleRecord = {
  tenantId: string;
  subjectId: string;
  feature: string;
  source: RuleSource;
  enabled: boolean;
  limit: number | null;
  expiresAt: Date | null;
  reason: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** @deprecated Use SubjectRuleRecord (force rules). */
export type OverrideRecord = SubjectRuleRecord;

export type EffectiveFeatureView = {
  feature: string;
  enabled: boolean;
  limit: number | null;
  source: RuleSource | "plan" | "none";
  reason: string;
};

export type PlansMap = Record<string, PlanDefinition>;

export type SubjectStatus =
  | "free"
  | "trial"
  | "active"
  | "canceling"
  | "past_due"
  | "grace"
  | "suspended";

export type SubjectRecord = {
  id: string;
  tenantId: string;
  planSlug: string;
  status: SubjectStatus;
  periodEndsAt: Date | null;
  graceEndsAt: Date | null;
  trialEndsAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type AliasRecord = {
  id: string;
  tenantId: string;
  subjectId: string;
  kind: string;
  value: string;
  createdAt: Date;
};

export type PlanRecord = {
  id: string;
  tenantId: string;
  slug: string;
  features: Record<string, FeatureRule>;
  createdAt: Date;
  updatedAt: Date;
};

export type CheckInput = {
  subject: string;
  feature: string;
  used?: number;
  lazyCreate?: boolean;
};

export type CheckResult = {
  allowed: boolean;
  feature: string;
  subject: string;
  subjectId: string;
  plan: string;
  status: SubjectStatus;
  limit: number | null;
  used?: number;
  reason: string;
  /** Present when issuer + privateKey configured */
  token?: string;
  expiresAt?: string;
};

export type AliasRef = {
  kind: string;
  value: string;
};

export type EnsureSubjectInput = {
  aliases: AliasRef[];
};

export type EnsureSubjectResult = {
  subjectId: string;
  created: boolean;
};

export type EnsureSubjectRecordInput = {
  tenantId: string;
  subjectId: string;
  planSlug: string;
  status: SubjectStatus;
  aliases: AliasRef[];
};

export type EnsureSubjectRecordResult = {
  subject: SubjectRecord;
  created: boolean;
};

export type BillingEventInput = {
  idempotencyKey: string;
  source?: "generic" | "stripe" | "polar" | string;
  /** Target an existing subject. Never creates a subject. */
  subjectId?: string;
  aliases?: AliasRef[];
  /** Partial: only mentioned billing fields change. */
  plan?: string;
  status?: SubjectStatus;
  periodEndsAt?: string | Date | null;
  graceEndsAt?: string | Date | null;
  trialEndsAt?: string | Date | null;
  /** Partial direct rules: mentioned keys upsert (true/number allow, false deny). */
  features?: Record<string, FeatureInput>;
  /** Deletes direct rules for these keys only (falls back to plan). */
  unsetFeatures?: string[];
};

export type ApplyBillingEventResult = {
  applied: boolean;
  duplicate: boolean;
  subjectId: string | null;
  created: boolean;
};

export type KyokaPlugin = {
  id: string;
  routes?: Record<
    string,
    (req: Request, ctx: { instance: KyokaInstance }) => Promise<Response> | Response
  >;
};

export type KyokaOptions = {
  database: KyokaDatabase;
  planStore: PlanStore;
  plans?: PlansMap;
  /** Config-mode feature catalog metadata, keyed by feature key. */
  features?: Record<
    string,
    {
      group?: string | null;
      kind?: FeatureKind;
      label?: string | null;
      lifecycle?: FeatureLifecycle;
    }
  >;
  defaultPlan: string;
  /** Embed: omit or `""`. Hosted: required tenant id. */
  tenantId?: string;
  plugins?: KyokaPlugin[];
  /** JWT issuer (required to mint tokens) */
  issuer?: string;
  /** PKCS8 PEM ES256 private key */
  privateKey?: string;
  /** SPKI PEM ES256 public key (optional; derived from private if omitted) */
  publicKey?: string;
  /** JWT kid header, default kyoka-1 */
  kid?: string;
  /** Token TTL seconds, default 3600 */
  tokenTtlSeconds?: number;
  /** Mount base path, default `/api/kyoka` */
  basePath?: string;
};

export type SubjectView = {
  subject: SubjectRecord;
  aliases: AliasRecord[];
  rules: SubjectRuleRecord[];
  effective: EffectiveFeatureView[];
};

export type KyokaApi = {
  check: (input: CheckInput) => Promise<CheckResult>;
  applyBillingEvent: (
    input: BillingEventInput,
  ) => Promise<ApplyBillingEventResult>;
  plans: {
    list: () => Promise<PlanRecord[]>;
    get: (slug: string) => Promise<PlanRecord | null>;
    upsert: (input: {
      slug: string;
      features: Record<string, FeatureInput>;
    }) => Promise<PlanRecord>;
    delete: (slug: string) => Promise<boolean>;
  };
  features: {
    list: () => Promise<FeatureRecord[]>;
    upsert: (input: FeatureSeedEntry) => Promise<FeatureRecord>;
    seed: (entries: FeatureSeedEntry[]) => Promise<FeatureRecord[]>;
    remove: (key: string) => Promise<FeatureRecord>;
  };
  subjects: {
    ensure: (input: EnsureSubjectInput) => Promise<EnsureSubjectResult>;
    get: (subjectOrAlias: string) => Promise<SubjectView | null>;
    setOverride: (input: {
      subject: string;
      feature: string;
      enabled?: boolean;
      limit?: number | null;
      expiresAt?: string | Date | null;
      reason?: string | null;
    }) => Promise<SubjectRuleRecord>;
    clearOverride: (input: {
      subject: string;
      feature: string;
    }) => Promise<boolean>;
  };
  aliases: {
    add: (input: {
      subject: string;
      kind: string;
      value: string;
    }) => Promise<AliasRecord>;
    remove: (input: {
      kind: string;
      value: string;
    }) => Promise<boolean>;
  };
};

export type KyokaInstance = {
  api: KyokaApi;
  handler: (req: Request) => Promise<Response>;
  options: KyokaOptions;
};

export type SubjectBillingUpdate = {
  planSlug?: string;
  status?: SubjectStatus;
  periodEndsAt?: Date | null;
  graceEndsAt?: Date | null;
  trialEndsAt?: Date | null;
};

export type DirectRuleOp = {
  feature: string;
  enabled: boolean;
  limit: number | null;
};

/**
 * Atomic billing-event application (idempotency record + subject
 * find/create + billing fields + direct rules in one transaction).
 */
export type ApplyBillingEventStoreInput = {
  tenantId: string;
  source: string;
  idempotencyKey: string;
  subjectId?: string;
  aliases: AliasRef[];
  newSubjectId: string;
  newSubjectPlanSlug: string;
  newSubjectStatus: SubjectStatus;
  billingUpdate: SubjectBillingUpdate;
  directUpserts: DirectRuleOp[];
  directDeletes: string[];
};

export type ApplyBillingEventStoreResult =
  | { duplicate: true; subjectId: string | null; created: false }
  | { duplicate: false; subjectId: string; created: boolean };

export type KyokaDatabase = {
  getSubjectById(tenantId: string, id: string): Promise<SubjectRecord | null>;
  findAlias(
    tenantId: string,
    value: string,
    kind?: string,
  ): Promise<AliasRecord | null>;
  createSubjectWithAlias(input: {
    tenantId: string;
    subjectId: string;
    planSlug: string;
    status: SubjectStatus;
    aliasKind: string;
    aliasValue: string;
  }): Promise<SubjectRecord>;
  ensureSubject(input: EnsureSubjectRecordInput): Promise<EnsureSubjectRecordResult>;
  linkAliases(input: {
    tenantId: string;
    subjectId: string;
    aliases: AliasRef[];
  }): Promise<AliasRecord[]>;
  addAlias(input: {
    tenantId: string;
    subjectId: string;
    kind: string;
    value: string;
  }): Promise<AliasRecord>;
  updateSubjectBilling(
    tenantId: string,
    subjectId: string,
    update: SubjectBillingUpdate,
  ): Promise<SubjectRecord>;
  hasProcessedEvent(
    tenantId: string,
    source: string,
    idempotencyKey: string,
  ): Promise<boolean>;
  recordProcessedEvent(input: {
    tenantId: string;
    source: string;
    idempotencyKey: string;
  }): Promise<void>;
  getPlan(tenantId: string, slug: string): Promise<PlanRecord | null>;
  listPlans(tenantId: string): Promise<PlanRecord[]>;
  upsertPlan(input: {
    tenantId: string;
    slug: string;
    features: Record<string, FeatureRule>;
  }): Promise<PlanRecord>;
  deletePlan(tenantId: string, slug: string): Promise<boolean>;
  listFeatures(tenantId: string): Promise<FeatureRecord[]>;
  upsertFeature(input: {
    tenantId: string;
    key: string;
    group: string | null;
    kind: FeatureKind;
    label: string | null;
    lifecycle: FeatureLifecycle;
  }): Promise<FeatureRecord>;
  /** Deletes all subject rules for a feature and strips it from DB plan templates. */
  removeFeatureConnections(tenantId: string, feature: string): Promise<void>;
  getSubjectRule(
    tenantId: string,
    subjectId: string,
    feature: string,
    source: RuleSource,
  ): Promise<SubjectRuleRecord | null>;
  listSubjectRules(
    tenantId: string,
    subjectId: string,
  ): Promise<SubjectRuleRecord[]>;
  upsertSubjectRule(input: {
    tenantId: string;
    subjectId: string;
    feature: string;
    source: RuleSource;
    enabled: boolean;
    limit: number | null;
    expiresAt: Date | null;
    reason: string | null;
  }): Promise<SubjectRuleRecord>;
  deleteSubjectRule(
    tenantId: string,
    subjectId: string,
    feature: string,
    source: RuleSource,
  ): Promise<boolean>;
  applyBillingEvent(
    input: ApplyBillingEventStoreInput,
  ): Promise<ApplyBillingEventStoreResult>;
  listAliases(tenantId: string, subjectId: string): Promise<AliasRecord[]>;
  removeAlias(
    tenantId: string,
    kind: string,
    value: string,
  ): Promise<boolean>;
  migrate(): Promise<void>;
};
