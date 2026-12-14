import { useAppStore } from "../state/appStore";
import { remainingPct, useAiUsage, type UsageRow } from "../api/aiUsage";

const BAR_HEIGHT = 4;

function resetTitle(row: UsageRow): string {
  if (!row.resetsAt) return `${row.label} usage`;
  const d = new Date(row.resetsAt);
  return Number.isNaN(d.getTime()) ? `${row.label} usage` : `${row.label} resets ${d.toLocaleString()}`;
}

export function AiUsageRow({ row, stale = false }: { row: UsageRow; stale?: boolean }) {
  const palette = useAppStore((s) => s.palette);
  const remaining = remainingPct(row.pctUsed);
  const fill = remaining < 10 ? palette.status.error : remaining < 25 ? palette.status.warning : palette.accent;

  return (
    <div
      title={resetTitle(row)}
      style={{ display: "flex", alignItems: "center", gap: 6, height: 16, fontSize: 11, color: palette.textMuted }}
    >
      <span style={{ minWidth: 64, whiteSpace: "nowrap" }}>
        {row.label} {remaining}%{stale ? "*" : ""}:
      </span>
      <div
        role="meter"
        aria-label={`${row.label} remaining`}
        aria-valuenow={remaining}
        aria-valuemin={0}
        aria-valuemax={100}
        style={{ position: "relative", flex: 1, height: BAR_HEIGHT }}
      >
        <div
          style={{ position: "absolute", left: 0, right: 0, top: "50%", height: 1, background: palette.border }}
        />
        <div
          data-testid="usage-fill"
          style={{ position: "absolute", left: 0, top: 0, height: BAR_HEIGHT, width: `${remaining}%`, background: fill }}
        />
      </div>
    </div>
  );
}

/** Sidebar usage meter: one row per window ("5h 80%:" + thick-to-percent,
 * thin-to-100% bar). Rendered only when enabled in Settings > AI. */
export function AiUsageMeter() {
  const palette = useAppStore((s) => s.palette);
  const enabled = useAppStore((s) => s.aiUsageMeterEnabled);
  const filePath = useAppStore((s) => s.aiUsageFilePath);
  const provider = useAppStore((s) => s.aiProvider);
  const { rows, stale, error } = useAiUsage(enabled, filePath, provider);

  if (!enabled) return null;
  if (rows.length === 0 && !error) return null;

  return (
    <div
      style={{
        padding: "6px 12px",
        borderTop: `1px solid ${palette.border}`,
        background: palette.surface,
      }}
    >
      {rows.length === 0 ? (
        <div title={error ?? undefined} style={{ fontSize: 11, color: palette.textMuted }}>
          AI --
        </div>
      ) : (
        rows.map((row) => <AiUsageRow key={row.label} row={row} stale={stale} />)
      )}
    </div>
  );
}
