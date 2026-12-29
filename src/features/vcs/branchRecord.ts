import { create } from "zustand";
import type { Branch, BranchHistory, BranchRecord, ChangedFile, RecordedMerge } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { repositoryPath } from "./repositoryPaths";
import { scanChanges, scannable, type Finding } from "./branchScan";

export type RecordTarget = { repo: string | null; name: string };
export const useRecordTarget = create<{ target: RecordTarget | null }>(() => ({ target: null }));
export const ref = (b: Branch) => "refs/" + (b.remote ? "remotes/" : "heads/") + b.name;
export const shortRef = (value: string) => value.replace(/^refs\/(?:heads|remotes|tags)\//, "");
export const areas = ["api", "schema", "candidate", "config"] as const;
export function areaLabel(area: Finding["area"]) {
  return {
    api: tx("HTTP endpoints"),
    schema: tx("Database migrations"),
    candidate: tx("Fields to review"),
    config: tx("Configuration and dependencies"),
  }[area];
}
export function changeLabel(change: Finding["change"]) {
  return { added: tx("Added"), modified: tx("Modified"), deleted: tx("Deleted") }[change];
}
export const checks = () => [
  tx("API documentation updated"),
  tx("Migration scripts ready"),
  tx("Test database updated"),
  tx("Production settings reviewed"),
];
export function initialData(record: BranchRecord, branches: Branch[]) {
  const base = branches.find((b) => ref(b) === record.source || b.name === record.source);
  const fallback = ["main", "master", "develop", "origin/main", "origin/master"]
    .map((name) => branches.find((b) => b.name === name))
    .find(Boolean);
  const saved = record.data ? JSON.parse(record.data) : {};
  const field = (name: string) => (typeof saved[name] === "string" ? String(saved[name]) : "");
  return {
    title: field("title"),
    source: field("source"),
    extraMerges: field("extraMerges"),
    base:
      typeof saved.base === "string"
        ? String(saved.base)
        : base
          ? ref(base)
          : record.start
            ? ""
            : fallback
              ? ref(fallback)
              : "",
    api: field("api"),
    database: field("database"),
    checked: checks().map((_, i) => saved.checked?.[i] === true),
    decisions: Object.fromEntries(
      Object.entries(saved.decisions ?? {}).filter(([, v]) => v === "confirmed" || v === "ignored"),
    ) as Record<string, string>,
  };
}
export type RecordData = ReturnType<typeof initialData>;
export const decisionKey = (f: Finding) => JSON.stringify([f.file.path, f.change, f.label]);
export function mergeLabel(m: RecordedMerge, branches: Branch[]) {
  if (m.fastForward) return shortRef(m.subject);
  const named = /^Merge (?:remote-tracking )?branch(?:es)? (.+?)(?: into |$)/i.exec(m.subject)?.[1];
  if (named) return named.replace(/'/g, "");
  const refs = branches.filter((b) => b.commit && m.parents.includes(b.commit)).map((b) => b.name);
  const hint = refs.length ? " · " + tx("Matching tips") + " " + refs.join(", ") : "";
  return (m.subject || tx("Unknown source")) + " · " + m.parents.map((p) => p.slice(0, 8)).join(", ") + hint;
}

export type Analysis = {
  history: BranchHistory;
  files: number;
  added: number;
  removed: number;
  findings: Finding[];
  skipped: number;
  worktree: boolean;
  comparison: string;
};
export async function analyze(
  repo: string,
  name: string,
  comparison: string,
  worktree: boolean,
  signal: AbortSignal,
): Promise<Analysis> {
  const history = await call(commands.vcsBranchHistory(repo, name, comparison || null));
  const result: Analysis = { history, files: 0, added: 0, removed: 0, findings: [], skipped: 0, worktree, comparison };
  const { base, tip } = history;
  if (!base) return result;
  signal.throwIfAborted();
  const [files, stats] = await Promise.all([
    call(worktree ? commands.vcsDiffWithWorktree(repo, base) : commands.vcsDiffRevisions(repo, base, tip)),
    call(commands.vcsDiffNumstat(repo, base, tip, [])),
  ]);
  result.files = files.length;
  for (const s of stats) {
    result.added += s.added;
    result.removed += s.removed;
  }
  const selected = files.filter((f) => scannable(f.path) || scannable(f.oldPath ?? ""));
  // Limit IPC and heap pressure for monorepos. Never treat a partial scan as a clean result.
  const limit = 150;
  result.skipped = Math.max(0, selected.length - limit);
  const inspect = async (f: ChangedFile) => {
    if (f.link) return null;
    const read = (path: string, rev: string) => call(commands.vcsFileAt(repositoryPath(repo, path), rev));
    const [before, after] = await Promise.all([
      f.kind === "added" || f.kind === "untracked" ? "" : read(f.oldPath ?? f.path, base),
      f.kind === "deleted" ? "" : read(f.path, worktree ? "WT" : tip),
    ]);
    if (before == null || after == null || before.length + after.length > 1_000_000) return null;
    return scanChanges(f, before, after);
  };
  for (let i = 0; i < Math.min(limit, selected.length); i += 4) {
    signal.throwIfAborted();
    // oxlint-disable-next-line no-await-in-loop -- bound the number of simultaneous file reads.
    const batch = await Promise.all(selected.slice(i, Math.min(i + 4, limit)).map((f) => inspect(f).catch(() => null)));
    for (const items of batch)
      if (items) result.findings.push(...items);
      else result.skipped++;
  }
  return result;
}

export function exportRecord(
  branch: Branch,
  branches: Branch[],
  record: BranchRecord,
  data: RecordData,
  description: string,
  result: Analysis,
) {
  const { history } = result;
  const lines = [
    "# " + (data.title || branch.name),
    "",
    tx("Branch") + " · " + branch.name,
    tx("Created from") +
      " · " +
      (record.source ? shortRef(record.source) : tx("Unknown source")) +
      (record.inferred ? " (" + tx("From local reflog") + ")" : "") +
      " " +
      (record.start ?? ""),
    data.source,
    tx("Comparison base") +
      " · " +
      (data.base ? shortRef(data.base) : tx("Starting commit")) +
      " " +
      (history.base ?? ""),
    tx("Head commit") + " · " + history.tip,
    "",
    description,
    "",
    "## " + tx("Merged branches"),
    ...history.merges.map(
      (m) =>
        "- " +
        mergeLabel(m, branches) +
        " · " +
        new Date(Number(m.timestamp) * 1000).toLocaleDateString() +
        " · " +
        m.commit.slice(0, 8) +
        (m.fastForward ? " · " + tx("Fast-forward") : ""),
    ),
    data.extraMerges,
  ];
  if (!history.merges.length) lines.push(tx("No traceable merges found."));
  if (history.limited) lines.push(tx("Showing recent merges only."));
  if (!history.base) lines.push(tx("Choose a comparison branch with a common ancestor."));
  else
    lines.push(
      tx("Commits") +
        " · " +
        history.commits +
        "   " +
        tx("Files") +
        " · " +
        result.files +
        "   +" +
        result.added +
        "   −" +
        result.removed,
    );
  if (result.worktree) lines.push(tx("Tracked working tree included. Line totals count committed changes only."));
  if (result.skipped) lines.push(tx("Files not scanned") + " · " + result.skipped);
  for (const area of areas) {
    const found = result.findings.filter((f) => f.area === area);
    lines.push("", "## " + areaLabel(area));
    if (!found.length && history.base) lines.push(tx("No matches detected."));
    for (const f of found) {
      const decision = area === "candidate" ? data.decisions[decisionKey(f)] : null;
      const status = decision === "confirmed" ? tx("Confirmed") : decision === "ignored" ? tx("Ignored") : "";
      lines.push("- " + [changeLabel(f.change), f.label, f.file.path, status].filter(Boolean).join(" · "));
    }
    if (area === "api") lines.push(data.api);
    if (area === "schema") lines.push(data.database);
  }
  lines.push(
    "",
    "## " + tx("Release checklist"),
    ...checks().map((s, i) => (data.checked[i] ? "- [x] " : "- [ ] ") + s),
  );
  return lines.join("\n");
}
