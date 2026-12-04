/**
 * Pure planner for the Lexicon playlist reorganisation (bean bg94).
 *
 * Simulates a list of declarative actions on a copy of the live tree,
 * refusing anything unsafe, and returns the concrete operations to run.
 * Nothing here talks to Lexicon.
 *
 * Safety rules (each refusal is reported, never silently dropped):
 * - linked copies (crate-sync pushes into them by id) are never renamed or
 *   deleted; moving them is fine;
 * - a plain playlist is deleted only with 0 tracks, or exactly the count the
 *   action names;
 * - a smartlist is deleted only when the action says `smartlist: true`;
 * - a folder is deleted only when it is empty at that point of the
 *   simulation (Lexicon deletes a folder's contents with it);
 * - every action names the playlist it expects (`expect`); a different live
 *   name means the tree changed, so the action is refused.
 */

export type NodeType = "1" | "2" | "3"; // folder, playlist, smartlist

export interface PNode {
  id: string;
  name: string;
  type: NodeType;
  /** null only for ROOT. */
  parentId: string | null;
  /** Plain playlists: number of tracks. null when unknown (folders, smartlists). */
  trackCount: number | null;
}

export type Action =
  | { kind: "folder"; path: string[] }
  | { kind: "move"; id: string; expect: string; to: string[] }
  | { kind: "rename"; id: string; expect: string; name: string }
  | { kind: "delete"; id: string; expect: string; allowTracks?: number; smartlist?: boolean }
  /** Delete every folder left empty, deepest first, except `keep` paths. */
  | { kind: "prune-empty-folders"; keep: string[][] };

/** Parent references: an existing id, or `new:<path>` for a folder created earlier in the plan. */
export type Op =
  | { op: "create-folder"; ref: string; name: string; parent: string }
  | { op: "move"; id: string; parent: string; from: string; to: string }
  | { op: "rename"; id: string; name: string; from: string }
  | { op: "delete"; id: string; name: string; type: NodeType; path: string; trackCount: number | null };

export interface Plan {
  ops: Op[];
  refused: Array<{ action: Action; reason: string }>;
  /** The simulated tree after all ops. */
  final: PNode[];
}

export const ROOT_NAME = "ROOT";

export class Tree {
  readonly nodes = new Map<string, PNode>();

  constructor(nodes: PNode[]) {
    for (const n of nodes) this.nodes.set(n.id, { ...n });
  }

  root(): PNode {
    const roots = [...this.nodes.values()].filter((n) => n.parentId === null);
    if (roots.length !== 1) throw new Error(`expected one ROOT, found ${roots.length}`);
    return roots[0];
  }

  children(id: string): PNode[] {
    return [...this.nodes.values()].filter((n) => n.parentId === id);
  }

  /** Folder names from ROOT (exclusive) down to the node's parent. */
  pathOf(id: string): string[] {
    const out: string[] = [];
    let cur = this.nodes.get(id);
    while (cur && cur.parentId !== null) {
      const parent = this.nodes.get(cur.parentId);
      if (!parent || parent.parentId === null) break;
      out.unshift(parent.name);
      cur = parent;
    }
    return out;
  }

  fullPath(id: string): string {
    const n = this.nodes.get(id)!;
    return [...this.pathOf(id), n.name].join(" / ");
  }

  /** Resolve a folder path from ROOT. Throws if a level is ambiguous. */
  findFolder(path: string[]): PNode | null {
    let cur = this.root();
    for (const name of path) {
      const matches = this.children(cur.id).filter((c) => c.type === "1" && c.name === name);
      if (matches.length > 1) throw new Error(`ambiguous folder "${name}" under ${cur.name}`);
      if (matches.length === 0) return null;
      cur = matches[0];
    }
    return cur;
  }

  isInside(id: string, ancestorId: string): boolean {
    let cur = this.nodes.get(id);
    while (cur && cur.parentId !== null) {
      if (cur.parentId === ancestorId) return true;
      cur = this.nodes.get(cur.parentId);
    }
    return false;
  }

  list(): PNode[] {
    return [...this.nodes.values()];
  }
}

export function plan(nodes: PNode[], actions: Action[], linkedIds: ReadonlySet<string>): Plan {
  const tree = new Tree(nodes);
  const ops: Op[] = [];
  const refused: Plan["refused"] = [];
  const refuse = (action: Action, reason: string) => refused.push({ action, reason });

  const checkExpected = (action: Action & { id: string; expect: string }): PNode | null => {
    const n = tree.nodes.get(action.id);
    if (!n) {
      refuse(action, `#${action.id} not in the live tree`);
      return null;
    }
    if (n.name !== action.expect) {
      refuse(action, `#${action.id} is "${n.name}", expected "${action.expect}"`);
      return null;
    }
    return n;
  };

  const deleteNode = (n: PNode) => {
    ops.push({ op: "delete", id: n.id, name: n.name, type: n.type, path: tree.fullPath(n.id), trackCount: n.trackCount });
    tree.nodes.delete(n.id);
  };

  for (const action of actions) {
    switch (action.kind) {
      case "folder": {
        let cur = tree.root();
        try {
          for (let i = 0; i < action.path.length; i++) {
            const name = action.path[i];
            const found = tree.findFolder(action.path.slice(0, i + 1));
            if (found) {
              cur = found;
              continue;
            }
            const ref = `new:${action.path.slice(0, i + 1).join("/")}`;
            ops.push({ op: "create-folder", ref, name, parent: cur.id });
            const created: PNode = { id: ref, name, type: "1", parentId: cur.id, trackCount: null };
            tree.nodes.set(ref, created);
            cur = created;
          }
        } catch (err) {
          refuse(action, (err as Error).message);
        }
        break;
      }

      case "move": {
        const n = checkExpected(action);
        if (!n) break;
        let target: PNode | null;
        try {
          target = tree.findFolder(action.to);
        } catch (err) {
          refuse(action, (err as Error).message);
          break;
        }
        if (!target) {
          refuse(action, `target folder ${action.to.join(" / ") || ROOT_NAME} does not exist`);
          break;
        }
        if (target.id === n.id || tree.isInside(target.id, n.id)) {
          refuse(action, "cannot move a folder into itself");
          break;
        }
        if (n.parentId === target.id) break; // already there
        const from = tree.fullPath(n.id);
        n.parentId = target.id;
        ops.push({ op: "move", id: n.id, parent: target.id, from, to: tree.fullPath(n.id) });
        break;
      }

      case "rename": {
        const n = checkExpected(action);
        if (!n) break;
        if (linkedIds.has(n.id)) {
          refuse(action, `#${n.id} is a linked crate-sync copy; keep its name`);
          break;
        }
        if (n.name === action.name) break;
        ops.push({ op: "rename", id: n.id, name: action.name, from: n.name });
        n.name = action.name;
        break;
      }

      case "delete": {
        const n = checkExpected(action);
        if (!n) break;
        if (linkedIds.has(n.id)) {
          refuse(action, `#${n.id} is a linked crate-sync copy`);
          break;
        }
        if (n.type === "1") {
          if (tree.children(n.id).length > 0) {
            refuse(action, `folder #${n.id} is not empty (deleting it would delete its contents)`);
            break;
          }
        } else if (n.type === "3") {
          if (!action.smartlist) {
            refuse(action, `#${n.id} is a smartlist; deleting needs smartlist: true`);
            break;
          }
        } else {
          const ok = n.trackCount === 0 || (action.allowTracks !== undefined && n.trackCount === action.allowTracks);
          if (!ok) {
            refuse(action, `#${n.id} has ${n.trackCount ?? "unknown"} tracks (allowed: ${action.allowTracks ?? 0})`);
            break;
          }
        }
        deleteNode(n);
        break;
      }

      case "prune-empty-folders": {
        const keep = new Set(action.keep.map((p) => p.join("\u0000")));
        for (;;) {
          const empty = tree
            .list()
            .filter(
              (n) =>
                n.type === "1" &&
                n.parentId !== null &&
                !n.id.startsWith("new:") &&
                tree.children(n.id).length === 0 &&
                !keep.has([...tree.pathOf(n.id), n.name].join("\u0000")),
            );
          if (empty.length === 0) break;
          for (const n of empty) deleteNode(n);
        }
        break;
      }
    }
  }

  return { ops, refused, final: tree.list() };
}

/** Indented text rendering of a tree (for the before/after preview). */
export function render(nodes: PNode[], linkedIds: ReadonlySet<string> = new Set()): string {
  const tree = new Tree(nodes);
  const lines: string[] = [];
  const icon = { "1": "📁", "2": "▸", "3": "⚡" } as const;
  const walk = (id: string, depth: number) => {
    const kids = tree
      .children(id)
      .sort((a, b) => Number(b.type === "1") - Number(a.type === "1") || a.name.localeCompare(b.name));
    for (const k of kids) {
      const count = k.type === "2" ? ` (${k.trackCount ?? "?"})` : "";
      const link = linkedIds.has(k.id) ? " 🔗" : "";
      lines.push(`${"  ".repeat(depth)}${icon[k.type]} ${k.name}${count}${link}`);
      walk(k.id, depth + 1);
    }
  };
  walk(tree.root().id, 0);
  return lines.join("\n");
}

/** Plain-playlist names used more than once in a tree. */
export function duplicateNames(nodes: PNode[]): string[] {
  const counts = new Map<string, number>();
  for (const n of nodes) if (n.type === "2") counts.set(n.name, (counts.get(n.name) ?? 0) + 1);
  return [...counts].filter(([, c]) => c > 1).map(([name]) => name).sort();
}
