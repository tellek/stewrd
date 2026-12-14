import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AiProvider } from "../state/hostSettings";

/** One meter row. `pctUsed` is 0-100; the meter shows the remaining percent. */
export interface UsageRow {
  label: string;
  pctUsed: number;
  resetsAt?: string | null;
}

export interface UsageState {
  rows: UsageRow[];
  /** Override file failed this poll; rows are the last good read. */
  stale: boolean;
  error: string | null;
}

export const POLL_MS = 30_000;

export const remainingPct = (pctUsed: number): number => Math.round(Math.min(100, Math.max(0, 100 - pctUsed)));

function toRow(v: unknown, fallbackLabel: string): UsageRow {
  const o = (v ?? {}) as Record<string, unknown>;
  const limit = Number(o.limit);
  const current = Number(o.current);
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(current)) {
    throw new Error("usage file needs a positive numeric limit and a numeric current");
  }
  return {
    label: typeof o.label === "string" && o.label ? o.label : fallbackLabel,
    pctUsed: (current / limit) * 100,
    resetsAt: typeof o.resetsAt === "string" ? o.resetsAt : null,
  };
}

/** Override file: `{ limit, current, resetsAt?, label? }` (current = used);
 * `{ current, limits: [{ label, limit, resetsAt? }] }` for several limits (e.g.
 * soft/hard) against one usage value; or
 * `{ rows: [{ label, limit, current, resetsAt? }] }` for fully independent bars. */
export function parseOverride(text: string): UsageRow[] {
  const v = JSON.parse(text) as Record<string, unknown>;
  if (Array.isArray(v.limits)) {
    if (v.limits.length === 0) throw new Error("usage file limits is empty");
    return v.limits.map((l, i) => toRow({ current: v.current, resetsAt: v.resetsAt, ...l }, `Limit ${i + 1}`));
  }
  if (Array.isArray(v.rows)) {
    if (v.rows.length === 0) throw new Error("usage file rows is empty");
    return v.rows.map((r) => toRow(r, "AI"));
  }
  return [toRow(v, "AI")];
}

/** Next Thursday 22:00 local; strictly in the future. */
export function nextWeeklyReset(now: Date): Date {
  const d = new Date(now);
  d.setHours(22, 0, 0, 0);
  d.setDate(d.getDate() + ((4 - d.getDay() + 7) % 7));
  if (d <= now) d.setDate(d.getDate() + 7);
  return d;
}

/** Fills the weekly rows' missing reset with the Thursday-10pm default. */
export function withResetFallback(rows: UsageRow[], now: Date = new Date()): UsageRow[] {
  return rows.map((r) =>
    !r.resetsAt && (r.label === "7d" || r.label === "Fable")
      ? { ...r, resetsAt: nextWeeklyReset(now).toISOString() }
      : r,
  );
}

export interface LoadDeps {
  filePath: string;
  provider: AiProvider;
  lastGood: UsageRow[] | null;
  readFile: (path: string) => Promise<string>;
  claude: () => Promise<UsageRow[]>;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Override wins; a failed read keeps the last good override (stale). With no
 * good override yet, falls back to the built-in Claude source, else errors. */
export async function loadUsage(d: LoadDeps): Promise<UsageState & { lastGood: UsageRow[] | null }> {
  let overrideError: string | null = null;
  if (d.filePath) {
    try {
      const rows = parseOverride(await d.readFile(d.filePath));
      return { rows, stale: false, error: null, lastGood: rows };
    } catch (e) {
      overrideError = msg(e);
      if (d.lastGood) return { rows: d.lastGood, stale: true, error: overrideError, lastGood: d.lastGood };
    }
  }
  if (d.provider === "claude-cli") {
    try {
      return { rows: withResetFallback(await d.claude()), stale: false, error: overrideError, lastGood: null };
    } catch (e) {
      return { rows: [], stale: false, error: msg(e), lastGood: null };
    }
  }
  return { rows: [], stale: false, error: overrideError, lastGood: null };
}

const EMPTY: UsageState = { rows: [], stale: false, error: null };

export function useAiUsage(enabled: boolean, filePath: string, provider: AiProvider): UsageState {
  const [state, setState] = useState<UsageState>(EMPTY);
  const lastGood = useRef<UsageRow[] | null>(null);

  useEffect(() => {
    lastGood.current = null;
    if (!enabled) {
      setState(EMPTY);
      return;
    }
    let cancelled = false;
    const poll = async () => {
      const r = await loadUsage({
        filePath,
        provider,
        lastGood: lastGood.current,
        readFile: (path) => invoke<string>("ai_usage_read_file", { path }),
        claude: () => invoke<UsageRow[]>("ai_usage_claude"),
      });
      if (cancelled) return;
      lastGood.current = r.lastGood;
      setState({ rows: r.rows, stale: r.stale, error: r.error });
    };
    void poll();
    const id = setInterval(() => void poll(), POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [enabled, filePath, provider]);

  return state;
}
