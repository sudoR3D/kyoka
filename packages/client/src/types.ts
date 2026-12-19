// ── Shared enums ──

export type SubjectStatus =
  | "free"
  | "trial"
  | "active"
  | "canceling"
  | "past_due"
  | "grace"
  | "suspended";

// ── Config ──

export type ClientOptions = {
  /** Full base URL for self-hosted Kyoka. Wins over tenantId if both set. */
  baseUrl?: string;
  /** Tenant ID for Kyoka Cloud (e.g. "ten_abc123"). */
  tenantId?: string;
  /** API key (e.g. "kyo_live_xxxx"). */
  apiKey?: string;
  /** Custom fetch implementation (for testing or custom transports). */
  fetch?: typeof globalThis.fetch;
};

export type ResolvedConfig = {
  baseUrl: string;
  apiKey: string | undefined;
  fetch: typeof globalThis.fetch;
};

// ── Check ──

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
  token?: string;
  expiresAt?: string;
};

// ── Subjects ──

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

// ── Events ──

export type FeatureInput =
  | boolean
  | number
  | { enabled?: boolean; limit?: number | null };

export type PushEventInput = {
  idempotencyKey: string;
  subjectId?: string;
  aliases?: AliasRef[];
  plan?: string;
  status?: SubjectStatus;
  periodEndsAt?: string | null;
  graceEndsAt?: string | null;
  trialEndsAt?: string | null;
  features?: Record<string, FeatureInput>;
  unsetFeatures?: string[];
};

export type PushEventResult = {
  applied: boolean;
  duplicate: boolean;
  subjectId: string | null;
  created: boolean;
};

// ── Admin: Plans ──

export type FeatureRule = {
  enabled: boolean;
  limit: number | null;
};

export type PlanRecord = {
  id: string;
  tenantId: string;
  slug: string;
  features: Record<string, FeatureRule>;
  createdAt: string;
  updatedAt: string;
};

export type UpsertPlanInput = {
  slug: string;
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
  createdAt: string;
  updatedAt: string;
};

export type FeatureSeedEntry = {
  key: string;
  group?: string | null;
  kind?: FeatureKind;
  label?: string | null;
  lifecycle?: FeatureLifecycle;
  delete?: boolean;
};

// ── Admin: Subjects ──

export type SubjectRecord = {
  id: string;
  tenantId: string;
  planSlug: string;
  status: SubjectStatus;
  periodEndsAt: string | null;
  graceEndsAt: string | null;
  trialEndsAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AliasRecord = {
  id: string;
  tenantId: string;
  subjectId: string;
  kind: string;
  value: string;
  createdAt: string;
};

export type RuleSource = "direct" | "force";

export type SubjectRuleRecord = {
  tenantId: string;
  subjectId: string;
  feature: string;
  source: RuleSource;
  enabled: boolean;
  limit: number | null;
  expiresAt: string | null;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
};

/** @deprecated Use SubjectRuleRecord. */
export type OverrideRecord = SubjectRuleRecord;

export type EffectiveFeatureView = {
  feature: string;
  enabled: boolean;
  limit: number | null;
  source: RuleSource | "plan" | "none";
  reason: string;
};

export type SubjectView = {
  subject: SubjectRecord;
  aliases: AliasRecord[];
  rules: SubjectRuleRecord[];
  effective: EffectiveFeatureView[];
};

export type SetOverrideInput = {
  subject: string;
  feature: string;
  enabled?: boolean;
  limit?: number | null;
  expiresAt?: string | null;
  reason?: string | null;
};

export type AddAliasInput = {
  subject: string;
  kind: string;
  value: string;
};

export type RemoveAliasInput = {
  kind: string;
  value: string;
};

// ── Verify ──

export type KyokaTokenClaims = {
  sub: string;
  feature: string;
  allowed: boolean;
  plan: string;
  reason: string;
  limit?: number | null;
  iss: string;
  iat: number;
  exp: number;
};
