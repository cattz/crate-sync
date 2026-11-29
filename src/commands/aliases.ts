import { Command } from "commander";
import chalk from "chalk";
import { eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import * as schema from "../db/schema.js";
import { setArtistAliases } from "../matching/normalize.js";

/** Artist alias table for the matcher (bg84): "OMD" = "Orchestral Manoeuvres In The Dark". */
export function registerAliasCommands(program: Command): void {
  const aliases = program.command("aliases").description("Artist aliases the matcher treats as one artist");

  aliases
    .command("list")
    .description("List artist aliases")
    .action(() => {
      const rows = getDb().select().from(schema.artistAliases).all();
      if (rows.length === 0) return console.log(chalk.dim("No aliases."));
      for (const r of rows.sort((a, b) => a.alias.localeCompare(b.alias))) {
        console.log(`${r.alias} ${chalk.dim("→")} ${r.canonical}${r.note ? chalk.dim(`  (${r.note})`) : ""}`);
      }
    });

  aliases
    .command("add <alias> <canonical>")
    .description('Add or update an alias, e.g. aliases add "OMD" "Orchestral Manoeuvres In The Dark"')
    .option("-n, --note <note>", "Why / where it was seen")
    .action((alias: string, canonical: string, opts: { note?: string }) => {
      const db = getDb();
      db.insert(schema.artistAliases)
        .values({ alias, canonical, note: opts.note ?? null })
        .onConflictDoUpdate({ target: schema.artistAliases.alias, set: { canonical, note: opts.note ?? null } })
        .run();
      setArtistAliases(db.select().from(schema.artistAliases).all());
      console.log(chalk.green(`${alias} → ${canonical}`), chalk.dim("(restart serve to apply there)"));
    });

  aliases
    .command("remove <alias>")
    .description("Remove an alias")
    .action((alias: string) => {
      const db = getDb();
      const res = db.delete(schema.artistAliases).where(eq(schema.artistAliases.alias, alias)).run();
      setArtistAliases(db.select().from(schema.artistAliases).all());
      console.log(res.changes ? chalk.green(`removed ${alias}`) : chalk.yellow(`no alias "${alias}"`));
    });
}
