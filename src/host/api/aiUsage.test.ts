import { describe, expect, it } from "vitest";
import { loadUsage, nextWeeklyReset, parseOverride, remainingPct, withResetFallback, type UsageRow } from "./aiUsage";

const good = JSON.stringify({ limit: 200, current: 50 });
const claudeRows: UsageRow[] = [{ label: "5h", pctUsed: 20 }, { label: "7d", pctUsed: 60 }];

describe("parseOverride", () => {
  it("converts limit/current to pctUsed", () => {
    expect(parseOverride(good)).toEqual([{ label: "AI", pctUsed: 25, resetsAt: null }]);
  });
  it("supports stacked rows and labels", () => {
    const rows = parseOverride(JSON.stringify({ rows: [{ label: "A", limit: 10, current: 5, resetsAt: "x" }] }));
    expect(rows[0]).toEqual({ label: "A", pctUsed: 50, resetsAt: "x" });
  });
  it("applies one current to several limits (soft/hard)", () => {
    const rows = parseOverride(
      JSON.stringify({ current: 400, limits: [{ label: "Soft", limit: 500 }, { label: "Hard", limit: 1000 }] }),
    );
    expect(rows.map((r) => [r.label, r.pctUsed])).toEqual([["Soft", 80], ["Hard", 40]]);
  });
  it("rejects bad limits", () => {
    expect(() => parseOverride(JSON.stringify({ limit: 0, current: 1 }))).toThrow();
    expect(() => parseOverride("nope")).toThrow();
  });
});

describe("remainingPct", () => {
  it("is the clamped remainder", () => {
    expect(remainingPct(37)).toBe(63);
    expect(remainingPct(140)).toBe(0);
    expect(remainingPct(-5)).toBe(100);
  });
});

describe("nextWeeklyReset", () => {
  it("lands on Thursday 22:00 local in the future", () => {
    const wed = new Date(2026, 11, 16, 9, 0); // Wed
    const r = nextWeeklyReset(wed);
    expect([r.getDay(), r.getHours(), r.getMinutes()]).toEqual([4, 22, 0]);
    expect(r.getDate()).toBe(17);
  });
  it("rolls to next week once Thursday 22:00 has passed", () => {
    const thuLate = new Date(2026, 11, 17, 23, 0);
    expect(nextWeeklyReset(thuLate).getDate()).toBe(24);
  });
  it("fills only weekly rows lacking a reset", () => {
    const out = withResetFallback(claudeRows, new Date(2026, 11, 16));
    expect(out[0]!.resetsAt).toBeUndefined();
    expect(out[1]!.resetsAt).toBeTruthy();
  });
});

describe("loadUsage precedence", () => {
  const base = {
    filePath: "C:\\u.json",
    provider: "claude-cli" as const,
    lastGood: null,
    readFile: async () => good,
    claude: async () => claudeRows,
  };
  it("override wins over claude", async () => {
    expect((await loadUsage(base)).rows[0]!.pctUsed).toBe(25);
  });
  it("keeps last good override as stale on read failure", async () => {
    const lastGood = parseOverride(good);
    const r = await loadUsage({ ...base, lastGood, readFile: async () => Promise.reject(new Error("half written")) });
    expect(r).toMatchObject({ stale: true, error: "half written", rows: lastGood });
  });
  it("falls back to claude when override never read", async () => {
    const r = await loadUsage({ ...base, readFile: async () => Promise.reject(new Error("missing")) });
    expect(r.rows.map((x) => x.label)).toEqual(["5h", "7d"]);
    expect(r.error).toBe("missing");
  });
  it("is empty for other providers with no override", async () => {
    const r = await loadUsage({ ...base, filePath: "", provider: "openai-api" });
    expect(r.rows).toEqual([]);
  });
  it("reports claude errors", async () => {
    const r = await loadUsage({ ...base, filePath: "", claude: async () => Promise.reject("Claude token expired, run claude") });
    expect(r).toMatchObject({ rows: [], error: "Claude token expired, run claude" });
  });
});
