import { eq } from "drizzle-orm";
import { matchLabels, type MatchLabel, type NewMatchLabel } from "../schema.js";
import type { IMatchLabelRepository } from "../../ports/repositories.js";
import type { getDb } from "../client.js";

type Db = ReturnType<typeof getDb>;

export class DrizzleMatchLabelRepository implements IMatchLabelRepository {
  constructor(private db: Db) {}

  insert(data: NewMatchLabel): void {
    this.db.insert(matchLabels).values(data).run();
  }

  findByLabel(label: MatchLabel["label"]): MatchLabel[] {
    return this.db
      .select()
      .from(matchLabels)
      .where(eq(matchLabels.label, label))
      .all();
  }

  findAll(): MatchLabel[] {
    return this.db.select().from(matchLabels).all();
  }

  /** A match row may be confirmed then later rejected (or vice versa) — the
   *  corpus keeps the latest decision per originating match. */
  deleteByMatchId(matchId: string): void {
    this.db.delete(matchLabels).where(eq(matchLabels.matchId, matchId)).run();
  }
}
