import { describe, it, expect } from "vitest";
import type { CatalogProvider } from "./api-client";
import {
  evaluateGate,
  gateChipText,
  gateForCatalog,
  providerCanRun,
  FAMILY_GATE_THRESHOLDS,
  type AcceptedQuota,
} from "./diversity-gate";

describe("diversity-gate chip states", () => {
  it("groq + openrouter gives 4 families and OK", () => {
    const gate = evaluateGate(["gpt-oss", "qwen", "gemma", "nemotron"], 2);
    expect(gate.level).toBe("OK");
    expect(gate.families_count).toBe(4);
    expect(gateChipText(gate)).toBe("4 families ready: gemma, gpt-oss, nemotron, qwen");
  });

  it("2 families gives WARN with a fix hint", () => {
    const gate = evaluateGate(["gpt-oss", "qwen"], 2);
    expect(gate.level).toBe("WARN");
    expect(gateChipText(gate)).toContain("2 families ready");
    expect(gate.reasons[0]).toContain("to reach 3 families");
  });

  it("1 family is blocked because independent reasoning needs 2 families", () => {
    const gate = evaluateGate(["llama"], 2);
    expect(gate.level).toBe("BLOCKED");
    expect(gate.families_count).toBe(1);
    expect(gateChipText(gate)).toBe("1 families ready: llama");
    expect(gate.reasons[0]).toContain("at least 2 distinct usable families");
  });

  it("0 families gives BLOCKED", () => {
    const gate = evaluateGate([], 0);
    expect(gate.level).toBe("BLOCKED");
    expect(gateChipText(gate)).toBe("0 families ready");
  });

  it("thresholds live in one constant", () => {
    expect(FAMILY_GATE_THRESHOLDS).toEqual({ ok: 3, warn: 2 });
  });

  it("same family twice counts once and remains blocked", () => {
    const gate = evaluateGate(["llama", "llama"], 2);
    expect(gate.level).toBe("BLOCKED");
    expect(gate.families_count).toBe(1);
  });

  it("blocks when a core role has no usable model", () => {
    const gate = evaluateGate(["llama", "qwen"], 2, ["solver"]);
    expect(gate.level).toBe("BLOCKED");
    expect(gate.roles_ready).toEqual(["solver"]);
    expect(gate.reasons[0]).toContain("critic");
  });
});

describe("gate for a catalog", () => {
  const provider = (id: string, families: string[], changes: Partial<CatalogProvider> = {}): CatalogProvider => ({
    id,
    enabled: true,
    limits_ready: true,
    key_url: "",
    models: families.map((family) => ({ id: `${id}-${family}`, family, roles: ["solver", "critic"], scope: "model" })),
    ...changes,
  });
  const old = { limits_ready: false, quota_last_verified: "2026-12-06", stale_quota_overridable: true };
  const groq = provider("groq", ["gpt-oss", "qwen"]);
  const gemini = provider("gemini", ["gemini"], old);
  const keys = ["groq", "gemini"];

  it("counts families of enabled providers with a key and fresh limits", () => {
    expect(gateForCatalog([groq, gemini], keys, []).families_ready).toEqual(["gpt-oss", "qwen"]);
    expect(gateForCatalog([groq, gemini], ["gemini"], []).level).toBe("BLOCKED");
    expect(gateForCatalog([{ ...groq, enabled: false }], keys, []).providers_count).toBe(0);
    expect(gateForCatalog([groq], keys, ["groq-qwen"]).families_ready).toEqual(["qwen"]);
    const researcher = { ...groq.models[0], id: "r", family: "llama", roles: ["researcher"] };
    expect(gateForCatalog([{ ...groq, models: [...groq.models, researcher] }], keys, []).families_count).toBe(2);
  });

  it("adds outdated limits only for the provider and date the user accepted", () => {
    expect(gateForCatalog([groq, gemini], keys, [], { gemini: "2026-12-06" }).level).toBe("OK");
    const others: AcceptedQuota[] = [{}, { gemini: "2026-12-05" }, { gemini: "" }, { groq: "2026-12-06" }];
    for (const other of others) expect(providerCanRun(gemini, keys, other)).toBe(false);
    const accepted = { gemini: "2026-12-06" };
    expect(providerCanRun(gemini, keys, accepted)).toBe(true);
    expect(providerCanRun(gemini, ["groq"], accepted)).toBe(false);
    expect(providerCanRun({ ...gemini, enabled: false }, keys, accepted)).toBe(false);
    expect(providerCanRun({ ...gemini, stale_quota_overridable: false }, keys, accepted)).toBe(false);
    expect(providerCanRun({ ...gemini, quota_last_verified: "" }, keys, { gemini: "" })).toBe(false);
  });
});
