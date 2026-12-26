import { useMatchingStats, useMatchingLabels, useRunMatcherEval } from "../api/hooks.js";
import type { MatcherEvalOutcome } from "../api/client.js";

function formatTime(ms: number) {
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "Artist — Title", or whichever half the label has. */
function trackName(t: { artist: string; title: string }) {
  return [t.artist, t.title].filter(Boolean).join(" — ") || "—";
}

const CAUSE_LABELS: Record<string, string> = {
  "unknown-artist": "Unknown artist (title-only match)",
  "remix-strip-collision": "Remix-strip collision",
  "dj-strip-collision": "DJ-suffix-strip collision",
  "duration-conflict": "Duration conflict",
  "string-collision": "String collision",
};

function OutcomeTable({ title, rows, tone }: { title: string; rows: MatcherEvalOutcome[]; tone: "danger" | "warn" }) {
  if (rows.length === 0) return null;
  return (
    <div className="card" style={{ marginTop: "1rem", overflow: "hidden" }}>
      <h3 style={{ margin: "0 0 0.5rem" }}>{title}</h3>
      <table style={{ width: "100%", tableLayout: "fixed" }}>
        <colgroup>
          <col style={{ width: 70 }} />
          <col style={{ width: "34%" }} />
          <col style={{ width: "34%" }} />
          <col />
        </colgroup>
        <thead>
          <tr>
            <th style={{ textAlign: "left" }}>Score</th>
            <th style={{ textAlign: "left" }}>Expected</th>
            <th style={{ textAlign: "left" }}>Candidate</th>
            <th style={{ textAlign: "left" }}>Cause</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.id}>
              <td>
                <span className={`badge ${tone === "danger" ? "badge-red" : "badge-yellow"}`}>
                  {(o.score * 100).toFixed(0)}%
                </span>
              </td>
              <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={o.expected}>
                {o.expected}
              </td>
              <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={o.candidate}>
                {o.candidate}
              </td>
              <td className="text-muted text-sm">{o.cause ? (CAUSE_LABELS[o.cause] ?? o.cause) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Matcher() {
  const { data: stats, isLoading } = useMatchingStats();
  const { data: labels } = useMatchingLabels(30);
  const evalRun = useRunMatcherEval();

  if (isLoading) return <p className="text-muted">Loading matcher stats...</p>;

  const labelCount = (label: string) =>
    stats?.labels.filter((l) => l.label === label).reduce((sum, l) => sum + l.count, 0) ?? 0;
  const verifyCount = (status: string) =>
    stats?.verify.find((v) => v.status === status)?.count ?? 0;

  const report = evalRun.data;

  return (
    <>
      <div className="page-header">
        <h2>Matcher</h2>
        <div className="flex gap-1">
          <button
            className="primary"
            onClick={() => evalRun.mutate()}
            disabled={evalRun.isPending}
            title="Score every labeled pair with the current matcher"
          >
            {evalRun.isPending ? "Running..." : "Run Eval"}
          </button>
        </div>
      </div>

      <div className="grid-stats">
        <div className="stat-card">
          <div className="label">False-positive labels</div>
          <div className="value">{labelCount("false_positive")}</div>
        </div>
        <div className="stat-card">
          <div className="label">Confirmed-good labels</div>
          <div className="value">{labelCount("confirmed_good")}</div>
        </div>
        <div className="stat-card">
          <div className="label">Verified downloads</div>
          <div className="value">{verifyCount("passed")}</div>
        </div>
        <div className="stat-card">
          <div className="label">Suspect</div>
          <div className="value">{verifyCount("suspect")}</div>
        </div>
        <div className="stat-card">
          <div className="label">Unverified</div>
          <div className="value">{verifyCount("unverified")}</div>
        </div>
      </div>

      {evalRun.isError && (
        <p style={{ color: "var(--danger)" }}>Eval failed: {String(evalRun.error)}</p>
      )}

      {report && (
        <>
          <p className="text-muted text-sm" style={{ marginTop: "1rem" }}>
            Scores each labeled pair on its own with the current matcher. To compare with the previous run use{" "}
            <code>mise run matcher:eval</code>; to simulate downloads, <code>mise run matcher:backtest</code>.
          </p>
          <div className="grid-stats" style={{ marginTop: "1rem" }}>
            <div className="stat-card">
              <div className="label">False positives fixed</div>
              <div className="value" style={{ color: "var(--accent)" }}>
                {report.falsePositives.fixed}/{report.falsePositives.total}
              </div>
            </div>
            <div className="stat-card">
              <div className="label">Still fooled</div>
              <div className="value" style={{ color: report.falsePositives.fooledCount > 0 ? "var(--warning)" : undefined }}>
                {report.falsePositives.fooledCount}
              </div>
            </div>
            <div className="stat-card">
              <div className="label">Good matches kept</div>
              <div className="value">
                {report.confirmedGood.kept}/{report.confirmedGood.total}
              </div>
            </div>
            <div className="stat-card">
              <div className="label">Good below review threshold</div>
              <div className="value" style={{ color: report.confirmedGood.regressedCount > 0 ? "var(--danger)" : undefined }}>
                {report.confirmedGood.regressedCount}
              </div>
            </div>
          </div>

          {Object.keys(report.falsePositives.byCause).length > 0 && (
            <div className="card" style={{ marginTop: "1rem" }}>
              <h3 style={{ margin: "0 0 0.5rem" }}>Still-fooled false positives by cause</h3>
              {Object.entries(report.falsePositives.byCause)
                .sort((a, b) => b[1] - a[1])
                .map(([cause, count]) => (
                  <div key={cause} className="flex items-center gap-1" style={{ padding: "0.15rem 0" }}>
                    <span className="badge badge-yellow">{count}</span>
                    <span>{CAUSE_LABELS[cause] ?? cause}</span>
                  </div>
                ))}
            </div>
          )}

          <OutcomeTable title="Good matches below the review threshold" rows={report.confirmedGood.regressed} tone="danger" />
          <OutcomeTable title="Still-fooled false positives (sample)" rows={report.falsePositives.fooled} tone="warn" />
        </>
      )}

      <div className="card" style={{ marginTop: "1rem", overflow: "hidden" }}>
        <h3 style={{ margin: "0 0 0.5rem" }}>Recent labels</h3>
        {(labels?.length ?? 0) === 0 ? (
          <p className="text-muted">
            No labels yet — confirm/reject matches in Review, or run <code>mise run labels:backfill</code>.
          </p>
        ) : (
          <table style={{ width: "100%", tableLayout: "fixed" }}>
            <colgroup>
              <col style={{ width: 110 }} />
              <col style={{ width: "32%" }} />
              <col style={{ width: "32%" }} />
              <col style={{ width: 80 }} />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th style={{ textAlign: "left" }}>Label</th>
                <th style={{ textAlign: "left" }}>Expected</th>
                <th style={{ textAlign: "left" }}>Candidate</th>
                <th style={{ textAlign: "left" }}>Source</th>
                <th style={{ textAlign: "left" }}>When</th>
              </tr>
            </thead>
            <tbody>
              {labels!.map((l) => (
                <tr key={l.id}>
                  <td>
                    <span className={`badge ${l.label === "false_positive" ? "badge-red" : "badge-green"}`}>
                      {l.label === "false_positive" ? "false pos." : "good"}
                    </span>
                  </td>
                  <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={trackName(l.expected)}>
                    {trackName(l.expected)}
                  </td>
                  <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={trackName(l.candidate)}>
                    {trackName(l.candidate)}
                  </td>
                  <td>
                    <span className="badge badge-gray">{l.source}</span>
                  </td>
                  <td className="text-muted text-sm mono">{formatTime(l.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
