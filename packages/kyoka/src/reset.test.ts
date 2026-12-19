import { describe, expect, test } from "bun:test";
import { memoryAdapter } from "./adapter/memory.js";
import { kyoka } from "./kyoka.js";
import { normalizeFeatureInput, resolveStoredRule } from "./rules.js";

const plans = {
  free: {
    features: {
      "export.csv": true,
      "export.png": 5,
      "branding.hide": false,
    },
  },
  pro: {
    features: {
      "export.csv": true,
      "export.png": true,
      "branding.hide": true,
    },
  },
};

function makeConfig(db = memoryAdapter()) {
  return { db, instance: kyoka({ database: db, planStore: "config", plans, defaultPlan: "free" }) };
}

function makeDatabase() {
  const db = memoryAdapter();
  const instance = kyoka({ database: db, planStore: "database", defaultPlan: "free" });
  return { db, instance };
}

describe("rule normalization", () => {
  test("wire forms normalize to explicit rules", () => {
    expect(normalizeFeatureInput(true)).toEqual({ enabled: true, limit: null });
    expect(normalizeFeatureInput(false)).toEqual({ enabled: false, limit: null });
    expect(normalizeFeatureInput(20)).toEqual({ enabled: true, limit: 20 });
    expect(normalizeFeatureInput({ limit: 5 })).toEqual({ enabled: true, limit: 5 });
    expect(normalizeFeatureInput({ enabled: true })).toEqual({ enabled: true, limit: null });
    expect(normalizeFeatureInput({ enabled: false, limit: 9 })).toEqual({
      enabled: false,
      limit: null,
    });
  });

  test("invalid forms throw", () => {
    expect(() => normalizeFeatureInput({})).toThrow(/must not be empty/);
    expect(() => normalizeFeatureInput(-1)).toThrow(/non-negative/);
    expect(() => normalizeFeatureInput(1.5)).toThrow(/non-negative/);
    expect(() => normalizeFeatureInput({ enabled: "yes" })).toThrow(/boolean/);
    expect(() => normalizeFeatureInput({ wat: true })).toThrow(/unknown/);
  });

  test("legacy stored resolution is lenient", () => {
    expect(resolveStoredRule({})).toBeNull();
    expect(resolveStoredRule({ limit: null })).toEqual({ enabled: true, limit: null });
    expect(resolveStoredRule({ enabled: true })).toEqual({ enabled: true, limit: null });
    expect(resolveStoredRule(7)).toEqual({ enabled: true, limit: 7 });
  });
});

describe("direct rules via billing events", () => {
  test("direct allow grants on free plan; partial event leaves plan/status untouched", async () => {
    const { instance } = makeConfig();
    await instance.api.subjects.ensure({ aliases: [{ kind: "auth", value: "user_ada" }] });

    const applied = await instance.api.applyBillingEvent({
      idempotencyKey: "evt_direct_1",
      aliases: [{ kind: "auth", value: "user_ada" }],
      features: { "branding.hide": true },
    });
    expect(applied.applied).toBe(true);

    const view = await instance.api.subjects.get("user_ada");
    expect(view?.subject.planSlug).toBe("free");
    expect(view?.subject.status).toBe("free");

    const check = await instance.api.check({ subject: "user_ada", feature: "branding.hide" });
    expect(check.allowed).toBe(true);
    expect(check.reason).toBe("direct");
  });

  test("direct deny blocks plan allow; unset falls back to plan; re-allow works", async () => {
    const { instance } = makeConfig();
    await instance.api.applyBillingEvent({
      idempotencyKey: "evt_pro",
      aliases: [{ kind: "auth", value: "user_pro" }],
      plan: "pro",
      status: "active",
    });

    await instance.api.applyBillingEvent({
      idempotencyKey: "evt_deny",
      aliases: [{ kind: "auth", value: "user_pro" }],
      features: { "branding.hide": false },
    });
    let check = await instance.api.check({ subject: "user_pro", feature: "branding.hide" });
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe("direct:disabled");

    await instance.api.applyBillingEvent({
      idempotencyKey: "evt_unset",
      aliases: [{ kind: "auth", value: "user_pro" }],
      unsetFeatures: ["branding.hide"],
    });
    check = await instance.api.check({ subject: "user_pro", feature: "branding.hide" });
    expect(check.allowed).toBe(true);
    expect(check.reason).toBe("plan:pro");

    await instance.api.applyBillingEvent({
      idempotencyKey: "evt_reallow",
      aliases: [{ kind: "auth", value: "user_pro" }],
      features: { "branding.hide": true },
    });
    check = await instance.api.check({ subject: "user_pro", feature: "branding.hide" });
    expect(check.allowed).toBe(true);
    expect(check.reason).toBe("direct");
  });

  test("direct numeric wholesale wins over unlimited plan", async () => {
    const { instance } = makeConfig();
    await instance.api.applyBillingEvent({
      idempotencyKey: "evt_num",
      aliases: [{ kind: "auth", value: "user_num" }],
      plan: "pro",
      status: "active",
      features: { "export.png": 5 },
    });
    const under = await instance.api.check({ subject: "user_num", feature: "export.png", used: 4 });
    expect(under.allowed).toBe(true);
    expect(under.limit).toBe(5);
    expect(under.reason).toBe("direct");
    const over = await instance.api.check({ subject: "user_num", feature: "export.png", used: 5 });
    expect(over.allowed).toBe(false);
    expect(over.reason).toBe("limit_reached");
  });

  test("features/unsetFeatures conflict rejects", async () => {
    const { instance } = makeConfig();
    await expect(
      instance.api.applyBillingEvent({
        idempotencyKey: "evt_conflict",
        aliases: [{ kind: "auth", value: "user_x" }],
        features: { "branding.hide": true },
        unsetFeatures: ["branding.hide"],
      }),
    ).rejects.toThrow(/conflict/);
  });

  test("strict catalog rejects unknown feature and unknown plan on events", async () => {
    const { instance } = makeConfig();
    await expect(
      instance.api.applyBillingEvent({
        idempotencyKey: "evt_bad_feature",
        aliases: [{ kind: "auth", value: "user_bad" }],
        features: { "nope.feature": true },
      }),
    ).rejects.toThrow(/unknown or inactive feature/);

    await expect(
      instance.api.applyBillingEvent({
        idempotencyKey: "evt_bad_plan",
        aliases: [{ kind: "auth", value: "user_bad2" }],
        plan: "nope",
        status: "active",
      }),
    ).rejects.toThrow(/unknown plan/);
  });

  test("explicit direct rule wins even when subject plan slug is unknown", async () => {
    const { db, instance } = makeConfig();
    const created = await instance.api.subjects.ensure({
      aliases: [{ kind: "auth", value: "user_orphan" }],
    });
    db.setSubjectBilling("", created.subjectId, { planSlug: "nope", status: "active" });
    await instance.api.applyBillingEvent({
      idempotencyKey: "evt_orphan",
      aliases: [{ kind: "auth", value: "user_orphan" }],
      features: { "branding.hide": true },
    });
    const check = await instance.api.check({ subject: "user_orphan", feature: "branding.hide" });
    expect(check.allowed).toBe(true);
    expect(check.reason).toBe("direct");
  });
});

describe("force rules (admin pipe)", () => {
  test("force deny beats direct allow; clear resumes direct", async () => {
    const { instance } = makeConfig();
    await instance.api.applyBillingEvent({
      idempotencyKey: "evt_force_base",
      aliases: [{ kind: "auth", value: "user_f" }],
      features: { "branding.hide": true },
    });
    await instance.api.subjects.setOverride({
      subject: "user_f",
      feature: "branding.hide",
      enabled: false,
      reason: "abuse",
    });
    let check = await instance.api.check({ subject: "user_f", feature: "branding.hide" });
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe("force:disabled");

    await instance.api.subjects.clearOverride({ subject: "user_f", feature: "branding.hide" });
    check = await instance.api.check({ subject: "user_f", feature: "branding.hide" });
    expect(check.allowed).toBe(true);
    expect(check.reason).toBe("direct");
  });

  test("expired force falls back to lower layers", async () => {
    const { instance } = makeConfig();
    await instance.api.subjects.ensure({ aliases: [{ kind: "auth", value: "user_exp" }] });
    await instance.api.subjects.setOverride({
      subject: "user_exp",
      feature: "branding.hide",
      enabled: true,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      reason: "expired comp",
    });
    const check = await instance.api.check({ subject: "user_exp", feature: "branding.hide" });
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe("plan:free:disabled");
  });

  test("setOverride rejects unknown features", async () => {
    const { instance } = makeConfig();
    await instance.api.subjects.ensure({ aliases: [{ kind: "auth", value: "user_s" }] });
    await expect(
      instance.api.subjects.setOverride({
        subject: "user_s",
        feature: "nope.feature",
        enabled: true,
      }),
    ).rejects.toThrow(/unknown or inactive feature/);
  });
});

describe("feature catalog seeding (database mode)", () => {
  test("seed is explicit-partial: modifies sent fields, no duplicates, absent untouched", async () => {
    const { instance } = makeDatabase();
    await instance.api.features.seed([
      { key: "export.csv", kind: "boolean", label: "CSV export" },
      { key: "branding.hide", kind: "boolean" },
    ]);
    await instance.api.features.seed([{ key: "export.csv", label: "CSV v2" }]);

    const list = await instance.api.features.list();
    expect(list).toHaveLength(2);
    const csv = list.find((f) => f.key === "export.csv");
    expect(csv?.label).toBe("CSV v2");
    expect(csv?.kind).toBe("boolean");

    await instance.api.features.seed([{ key: "other.feature", kind: "limit" }]);
    const after = await instance.api.features.list();
    expect(after).toHaveLength(3);
    expect(after.find((f) => f.key === "export.csv")?.label).toBe("CSV v2");
  });

  test("explicit delete tombstones feature and removes connections", async () => {
    const { instance } = makeDatabase();
    await instance.api.features.seed([
      { key: "export.csv", kind: "boolean" },
      { key: "branding.hide", kind: "boolean" },
    ]);
    await instance.api.plans.upsert({
      slug: "free",
      features: { "export.csv": true, "branding.hide": true },
    });
    await instance.api.applyBillingEvent({
      idempotencyKey: "evt_seed_del",
      aliases: [{ kind: "auth", value: "user_del" }],
      features: { "branding.hide": true },
    });

    await instance.api.features.seed([{ key: "branding.hide", delete: true }]);
    const list = await instance.api.features.list();
    expect(list.find((f) => f.key === "branding.hide")?.lifecycle).toBe("removed");

    const view = await instance.api.subjects.get("user_del");
    expect(view?.rules.some((r) => r.feature === "branding.hide")).toBe(false);
    const plan = await instance.api.plans.get("free");
    expect(plan?.features).not.toHaveProperty("branding.hide");

    const check = await instance.api.check({ subject: "user_del", feature: "branding.hide" });
    expect(check.allowed).toBe(false);
    expect(check.reason).toBe("unknown_feature");

    await expect(
      instance.api.applyBillingEvent({
        idempotencyKey: "evt_seed_del_2",
        aliases: [{ kind: "auth", value: "user_del" }],
        features: { "branding.hide": true },
      }),
    ).rejects.toThrow(/unknown or inactive feature/);
  });

  test("seed mutations reject in config mode", async () => {
    const { instance } = makeConfig();
    await expect(
      instance.api.features.seed([{ key: "export.csv" }]),
    ).rejects.toThrow(/planStore "database"/);
    const list = await instance.api.features.list();
    expect(list.map((f) => f.key).sort()).toEqual([
      "branding.hide",
      "export.csv",
      "export.png",
    ]);
  });
});
