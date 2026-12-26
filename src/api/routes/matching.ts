import { Hono } from "hono";
import { sql, desc } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { matchLabels, downloads } from "../../db/schema.js";
import { evalCorpus } from "../../matching/eval.js";

export const matchingRoutes = new Hono();

// GET /api/matching/stats — corpus size + verify-verdict coverage
matchingRoutes.get("/stats", (c) => {
  const db = getDb();

  const labelRows = db
    .select({
      label: matchLabels.label,
      source: matchLabels.source,
      count: sql<number>`count(*)`,
    })
    .from(matchLabels)
    .groupBy(matchLabels.label, matchLabels.source)
    .all();

  const verifyRows = db
    .select({
      verifyStatus: downloads.verifyStatus,
      count: sql<number>`count(*)`,
    })
    .from(downloads)
    .where(sql`${downloads.status} = 'done'`)
    .groupBy(downloads.verifyStatus)
    .all();

  return c.json({
    labels: labelRows,
    verify: verifyRows.map((r) => ({ status: r.verifyStatus ?? "unverified", count: r.count })),
  });
});

// GET /api/matching/labels?limit=50 — most recent labeled examples
matchingRoutes.get("/labels", (c) => {
  const db = getDb();
  const limit = Math.min(Number(c.req.query("limit") ?? 50), 200);

  const rows = db
    .select()
    .from(matchLabels)
    .orderBy(desc(matchLabels.createdAt))
    .limit(limit)
    .all();

  return c.json(
    rows.map((r) => ({
      id: r.id,
      label: r.label,
      source: r.source,
      context: r.context,
      score: r.score,
      expected: JSON.parse(r.expected),
      candidate: JSON.parse(r.candidate),
      createdAt: r.createdAt,
    })),
  );
});

// POST /api/matching/eval — score every labeled pair with the current matcher.
// Synchronous: blocks the server while it runs (~2 s for 16k labels, Dec 2026).
matchingRoutes.post("/eval", (c) => {
  const db = getDb();
  const labels = db.select().from(matchLabels).all();

  if (labels.length === 0) {
    return c.json({
      total: 0,
      falsePositives: { total: 0, fixed: 0, fooledCount: 0, fooled: [], byCause: {} },
      confirmedGood: { total: 0, kept: 0, regressedCount: 0, regressed: [] },
    });
  }

  const report = evalCorpus(labels);

  const sample = (outcomes: typeof report.outcomes) =>
    outcomes.slice(0, 25).map((o) => ({
      id: o.id,
      score: o.score,
      threshold: o.threshold,
      cause: o.cause,
      expected: `${o.expected.artist} - ${o.expected.title}`,
      candidate: `${o.candidate.artist} - ${o.candidate.title}`,
    }));

  return c.json({
    total: report.outcomes.length,
    falsePositives: {
      total: report.falsePositives.total,
      fixed: report.falsePositives.fixed,
      fooledCount: report.falsePositives.fooled.length,
      fooled: sample(report.falsePositives.fooled),
      byCause: report.falsePositives.byCause,
    },
    confirmedGood: {
      total: report.confirmedGood.total,
      kept: report.confirmedGood.kept,
      regressedCount: report.confirmedGood.regressed.length,
      regressed: sample(report.confirmedGood.regressed),
    },
  });
});
