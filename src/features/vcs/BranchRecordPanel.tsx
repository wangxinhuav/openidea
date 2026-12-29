import { useEffect, useRef, useState } from "react";
import type { Branch, BranchRecord } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { isOpenable, openExternalUrl } from "@/platform/openUrl";
import { writeClipboardText } from "@/platform/clipboard";
import { writeDesktopText } from "@/platform/desktopFiles";
import { Button, Checkbox, Icon, Input, Select } from "@/ui";
import { editorService, maybeAgentsService } from "@/workbench/contributions";
import { useActiveRepository, useWidgetBranch } from "./activeRepository";
import { loadBranches, rootOfKind, useVcs } from "./store";
import { errorMessage } from "./ops";
import { splitBranchNote } from "./BranchNotes";
import { revealCommit } from "./logStore";
import { repositoryPath } from "./repositoryPaths";
import { commitFileDiffData, openDiff } from "./diffInput";
import {
  analyze,
  areas,
  areaLabel,
  changeLabel,
  checks,
  decisionKey,
  exportRecord,
  initialData,
  mergeLabel,
  ref,
  shortRef,
  useRecordTarget,
  type Analysis,
  type RecordData,
} from "./branchRecord";
import type { Finding } from "./branchScan";
import common from "./common.module.css";
import styles from "./BranchRecordPanel.module.css";

type Loaded = { branch: Branch; branches: Branch[]; record: BranchRecord };
type Draft = { data: RecordData; note: string; link: string };
const drafts = new WeakMap<object, Map<string, Draft>>();

export function BranchRecordPanel() {
  const target = useRecordTarget((s) => s.target);
  const active = useActiveRepository();
  const repo = rootOfKind(target?.repo ?? active);
  const head = useWidgetBranch(repo);
  const project = useProject((s) => s.project);
  const name = target?.name ?? head?.head;
  const current = name === head?.head;
  const tip = head?.headCommit;
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState<(Loaded & { key: string }) | null>(null);
  const [error, setError] = useState("");
  const key = JSON.stringify([project?.root, repo, name]);
  const previous = useRef({ repo, head: head?.head });
  useEffect(() => {
    const old = previous.current;
    if (old.repo === repo && old.head && head?.head && old.head !== head.head)
      useRecordTarget.setState({ target: null });
    previous.current = { repo, head: head?.head };
  }, [repo, head?.head]);
  useEffect(
    () => () => {
      useRecordTarget.setState({ target: null });
    },
    [],
  );
  useEffect(() => {
    if (!repo || !name || !project) return;
    let active = true;
    void Promise.all([call(commands.vcsBranches(repo)), call(commands.vcsBranchRecord(repo, name))])
      .then(([branches, record]) => {
        if (!active) return;
        const branch = branches.find((b) => !b.remote && b.name === name);
        if (!branch) throw new Error(tx("Branch not found"));
        setError("");
        if (record.data && !JSON.parse(record.data)) throw new Error(tx("Invalid branch record"));
        setLoaded({ branch, branches, record, key });
      })
      .catch((e) => {
        if (active) setError(errorMessage(e));
      });
    return () => {
      active = false;
    };
  }, [key, repo, name, project, retry]);
  if (!project || !repo || !name)
    return <div className={styles.message}>{tx("Check out a local Git branch to see its development record.")}</div>;
  if (error)
    return (
      <div className={styles.message} role="alert">
        {error}
        <Button onClick={() => setRetry((n) => n + 1)}>Retry</Button>
      </div>
    );
  if (loaded?.key !== key) return <div className={styles.message}>{tx("Loading…")}</div>;
  return (
    <RecordView
      key={key}
      branch={loaded.branch}
      branches={loaded.branches}
      record={loaded.record}
      repo={repo}
      current={current}
      tip={current ? tip : loaded.branch.commit}
      draftKey={key}
      project={project}
    />
  );
}

function RecordView({
  branch,
  branches,
  record,
  repo,
  current,
  tip,
  draftKey,
  project,
}: Loaded & { repo: string; current: boolean; tip?: string | null; draftKey: string; project: object }) {
  const bases = branches.filter((b) => b !== branch && !b.name.endsWith("/HEAD"));
  const [original, setOriginal] = useState<Draft>(() => ({
    data: initialData(record, bases),
    ...splitBranchNote(branch.description),
  }));
  const [draft, setDraft] = useState(() => drafts.get(project)?.get(draftKey) ?? original);
  const { data, note, link } = draft;
  const dirty = JSON.stringify(draft) !== JSON.stringify(original);
  const update = (part: Partial<Draft>) => {
    const next = { ...draft, ...part };
    setDraft(next);
    const cache = drafts.get(project) ?? new Map<string, Draft>();
    cache.set(draftKey, next);
    drafts.set(project, cache);
    setMessage("");
  };
  const edit = (part: Partial<RecordData>) => update({ data: { ...data, ...part } });
  const [revision, setRevision] = useState(0);
  const [worktree, setWorktree] = useState(false);
  const [snapshot, setAnalysis] = useState<Analysis | null>(null);
  const [scanError, setScanError] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [suggestion, setSuggestion] = useState("");
  const agentRequest = useRef<AbortController | null>(null);
  const title = branch.name;
  const include = current && worktree;
  const baseHead = useVcs((s) => s.repoRefsVersion[repo]);
  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(() => {
      setScanError("");
      setAnalysis(null);
      setSuggestion("");
      void analyze(repo, title, data.base, include, abort.signal)
        .then((result) => {
          if (!abort.signal.aborted) setAnalysis(result);
        })
        .catch((e) => {
          if (!abort.signal.aborted) setScanError(errorMessage(e));
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      abort.abort();
      agentRequest.current?.abort();
    };
  }, [repo, title, tip, data.base, include, revision, baseHead]);
  const analysis =
    snapshot?.comparison === data.base &&
    snapshot.worktree === include &&
    (!tip || !current || snapshot.history.tip === tip)
      ? snapshot
      : null;
  const history = analysis?.history;
  const [expanded, setExpanded] = useState(false);
  const description = [note.trimEnd(), link.trim()].filter(Boolean).join("\n");
  const save = async () => {
    if (saving || project !== useProject.getState().project) return;
    setSaving(true);
    setError("");
    try {
      await call(commands.vcsSaveBranchRecord(repo, title, JSON.stringify(data)));
      if (note !== original.note || link !== original.link) {
        if (project !== useProject.getState().project) return;
        await call(commands.vcsSetBranchDescription(repo, title, description));
        void loadBranches();
      }
      if (drafts.get(project)?.get(draftKey) === draft) drafts.get(project)?.delete(draftKey);
      setOriginal(draft);
      setMessage(tx("Saved locally"));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  const generate = async () => {
    if (!analysis || busy) return;
    const controller = new AbortController();
    agentRequest.current = controller;
    setBusy(true);
    setError("");
    setSuggestion("");
    try {
      const agent = maybeAgentsService()?.generateBranchNote;
      if (!agent) throw new Error(tx("No coding agent available"));
      const { base, tip } = analysis.history;
      if (!base) return;
      const commits = await call(
        commands.vcsLog(repo, {
          branch: null,
          range: base + ".." + tip,
          path: null,
          author: null,
          text: null,
          skip: 0,
          limit: 30,
          noMerges: true,
        }),
      );
      const sanitize = (s: string) =>
        s.replace(/https?:\/\/\S+|(?:token|secret|password|api[_-]?key)\s*[:=]\s*\S+/gi, "…").slice(0, 240);
      controller.signal.throwIfAborted();
      if (project !== useProject.getState().project) return;
      const summary = analysis.findings
        .filter((f) => f.area !== "config" && data.decisions[decisionKey(f)] !== "ignored")
        .slice(0, 60)
        .map((f) => sanitize([f.area, f.change, f.label].join(" ")));
      const text = await agent(
        sanitize(title),
        commits.map((c) => sanitize(c.summary)),
        controller.signal,
        summary,
      );
      if (!controller.signal.aborted) setSuggestion(text);
    } catch (e) {
      if (!controller.signal.aborted) setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const share = async (copy: boolean) => {
    if (!analysis) return;
    setError("");
    try {
      const text = exportRecord(branch, branches, record, data, description, analysis);
      if (copy) await writeClipboardText(text);
      else {
        const { save } = await import("@/platform/dialog");
        const path = await save({
          defaultPath: title.replace(/[^\w.-]/g, "_") + ".md",
          filters: [{ name: "Markdown", extensions: ["md"] }],
        });
        if (!path) return;
        await writeDesktopText(path, text);
      }
      setMessage(copy ? tx("Copied") : tx("Exported"));
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const inspect = async (f: Finding, diff: boolean) => {
    if (!analysis?.history.base) return;
    const { base, tip } = analysis.history;
    if (!diff && current && f.change !== "deleted")
      return editorService().openFile(repositoryPath(repo, f.file.path), { selection: { line: f.line, col: 0 } });
    const info = commitFileDiffData({ id: tip, shortId: tip.slice(0, 8), parents: [base], repo }, f.file);
    if (analysis.worktree && f.file.kind !== "deleted") info.right = { type: "worktree" };
    await openDiff({ ...info, line: f.line });
  };
  const baseline = bases.map((b) => ({ value: ref(b), label: b.name, verbatim: true }));
  if (record.start)
    baseline.unshift({ value: "", label: tx("Starting commit") + " · " + record.start.slice(0, 8), verbatim: true });
  if (data.base && !baseline.some((b) => b.value === data.base))
    baseline.push({ value: data.base, label: shortRef(data.base), verbatim: true });
  const additions = analysis?.findings.filter((f) => f.area === "api" && f.change === "added").length;
  const schema = analysis?.findings.filter(
    (f) => f.area === "schema" || (f.area === "candidate" && data.decisions[decisionKey(f)] === "confirmed"),
  ).length;
  const pending = analysis?.findings.filter((f) => f.area === "candidate" && !data.decisions[decisionKey(f)]).length;
  const source = record.source ? shortRef(record.source) : tx("Unknown source");
  return (
    <div className={styles.panel}>
      <div className={styles.toolbar}>
        <strong title={repo + " · " + title}>
          <Icon name="branch" size={15} />
          {title}
          <span className={styles.summary} title={data.title || note}>
            {data.title || note.split("\n", 1)[0]}
          </span>
        </strong>
        {!current && (
          <Button size="small" onClick={() => useRecordTarget.setState({ target: null })}>
            Current Branch
          </Button>
        )}
        <Button size="small" icon="refresh" onClick={() => setRevision((v) => v + 1)}>
          Rescan
        </Button>
        <Button
          size="small"
          icon="toolwindow-agents"
          disabled={!history?.base || busy}
          title="Send branch name, up to 30 commit titles and 60 change labels to the selected agent"
          onClick={() => void generate()}
        >
          {busy ? tx("Generating…") : tx("AI summary")}
        </Button>
        <Button size="small" disabled={!analysis} onClick={() => void share(true)}>
          Copy
        </Button>
        <Button size="small" disabled={!analysis} onClick={() => void share(false)}>
          Export Markdown
        </Button>
        <Button size="small" variant="primary" disabled={!dirty || saving} onClick={() => void save()}>
          Save
        </Button>
        <span role="status">{dirty ? tx("Unsaved changes") : message}</span>
      </div>
      {(error || scanError) && (
        <div role="alert" className={common.error}>
          {error || scanError}
        </div>
      )}
      <div className={styles.grid}>
        <div className={styles.column}>
          <section>
            <h3>{tx("Branch history")}</h3>
            <div className={styles.row}>
              {tx("Created from")} <b>{source}</b>
              {record.inferred && <small>{tx("From local reflog")}</small>}
              {record.start && (
                <button type="button" title={record.start} onClick={() => void revealCommit(record.start!, repo)}>
                  {record.start.slice(0, 8)}
                </button>
              )}
            </div>
            {!record.source && (
              <Input
                aria-label="Source branch note"
                placeholder={tx("Source branch note")}
                value={data.source}
                onChange={(e) => edit({ source: e.target.value })}
              />
            )}
            <div className={styles.row}>
              {tx("Comparison base")}
              <Select
                aria-label="Comparison base"
                value={data.base || (!record.start ? null : "")}
                options={baseline}
                onChange={(value) => edit({ base: value ?? "" })}
              />
            </div>
            <div className={styles.row}>
              <b>{tx("Merged branches")}</b>
              <small>{tx("First-parent history and local fast-forwards")}</small>
            </div>
            {history?.merges.slice(0, expanded ? undefined : 4).map((m) => (
              <div key={m.commit + m.timestamp + m.subject} className={styles.row}>
                <button type="button" title={m.subject} onClick={() => void revealCommit(m.commit, repo)}>
                  {mergeLabel(m, branches)}
                </button>
                <small>
                  {m.fastForward ? tx("Fast-forward") : ""} {m.commit.slice(0, 8)} ·{" "}
                  {new Date(Number(m.timestamp) * 1000).toLocaleDateString()}
                </small>
              </div>
            ))}
            {history && history.merges.length > 4 && (
              <Button size="small" onClick={() => setExpanded(!expanded)}>
                {expanded ? tx("Show less") : tx("Show all merges")}
              </Button>
            )}
            {history && !history.merges.length && <small>{tx("No traceable merges found.")}</small>}
            {history?.limited && <small>{tx("Showing recent merges only.")}</small>}
            <Input
              aria-label="Additional merge notes"
              value={data.extraMerges}
              placeholder={tx("Additional merge notes")}
              onChange={(e) => edit({ extraMerges: e.target.value })}
            />
          </section>
          <section>
            <h3>{tx("Requirement")}</h3>
            <Input
              aria-label="Requirement name"
              placeholder={tx("Requirement name")}
              value={data.title}
              onChange={(e) => edit({ title: e.target.value })}
            />
            <textarea
              aria-label={tx("Branch note")}
              placeholder={tx("What is this branch for? (optional)")}
              className={common.textarea}
              rows={4}
              value={note}
              onChange={(e) => update({ note: e.target.value })}
            />
            <div className={styles.row}>
              <Input
                aria-label="Requirement link"
                placeholder={tx("Requirement link")}
                value={link}
                onChange={(e) => update({ link: e.target.value })}
              />
              {/^https?:\/\//i.test(link) && isOpenable(link) && (
                <Button size="small" onClick={() => void openExternalUrl(link)}>
                  Open Requirement Link
                </Button>
              )}
            </div>
            {suggestion && (
              <>
                <div className={styles.suggestion}>{suggestion}</div>
                <Button
                  size="small"
                  onClick={() => {
                    update({ note: [note, suggestion].filter(Boolean).join("\n") });
                    setSuggestion("");
                  }}
                >
                  Append to note
                </Button>
              </>
            )}
          </section>
        </div>
        <div className={styles.column}>
          <section>
            <div className={styles.row}>
              <h3>{tx("Change overview")}</h3>
              {current && (
                <Checkbox label="Include tracked working tree changes" checked={worktree} onChange={setWorktree} />
              )}
            </div>
            {analysis && history?.base ? (
              <>
                <div className={styles.row}>
                  <span>
                    {tx("Commits")} <b>{history.commits}</b>
                  </span>
                  <span>
                    {tx("Files")} <b>{analysis.files}</b>
                  </span>
                  <span className={styles.added}>+{analysis.added}</span>
                  <span className={styles.deleted}>−{analysis.removed}</span>
                  <small>
                    {history.base.slice(0, 8)} … {history.tip.slice(0, 8)}
                  </small>
                </div>
                <div className={styles.row}>
                  <b>
                    {tx("New endpoints")} {additions}
                  </b>
                  <b>
                    {tx("Schema changes")} {schema}
                  </b>
                  {!!pending && (
                    <b className={styles.pending}>
                      {tx("Needs review")} {pending}
                    </b>
                  )}
                </div>
                {include && (
                  <small>{tx("Tracked working tree included. Line totals count committed changes only.")}</small>
                )}
                {analysis.skipped > 0 && (
                  <span className={styles.pending}>
                    {tx("Files not scanned")} · {analysis.skipped}
                  </span>
                )}
                <small>{tx("Rule-based scan. Verify the diff before release.")}</small>
              </>
            ) : (
              <small>
                {history ? tx("Choose a comparison branch with a common ancestor.") : scanError || tx("Scanning…")}
              </small>
            )}
          </section>
          {areas.map((area) => {
            const findings = analysis?.findings.filter((f) => f.area === area) ?? [];
            return (
              <section key={area}>
                <h3>
                  {areaLabel(area)} <small>{history?.base ? findings.length : ""}</small>
                </h3>
                {findings.map((f) => (
                  <div className={styles.row} key={decisionKey(f)}>
                    <span className={styles[f.change]}>{changeLabel(f.change)}</span>
                    <button
                      type="button"
                      title={f.file.path}
                      onClick={() => void inspect(f, false).catch((e) => setError(errorMessage(e)))}
                    >
                      {f.label}
                    </button>
                    <button
                      type="button"
                      title={f.file.path}
                      onClick={() => void inspect(f, true).catch((e) => setError(errorMessage(e)))}
                    >
                      <small>{f.file.path.split("/").pop()}</small>
                    </button>
                    {area === "candidate" && (
                      <Select
                        aria-label={tx("Review status")}
                        value={data.decisions[decisionKey(f)] ?? "pending"}
                        options={[
                          { value: "pending", label: "Needs review" },
                          { value: "confirmed", label: "Confirmed" },
                          { value: "ignored", label: "Ignored" },
                        ]}
                        onChange={(v) =>
                          edit({ decisions: { ...data.decisions, [decisionKey(f)]: v === "pending" ? "" : (v ?? "") } })
                        }
                      />
                    )}
                  </div>
                ))}
                {(area === "api" || area === "schema") && (
                  <textarea
                    rows={2}
                    className={common.textarea}
                    aria-label={areaLabel(area)}
                    placeholder={
                      area === "api"
                        ? tx("Additional endpoint changes")
                        : tx("Additional database changes or migration scripts")
                    }
                    value={area === "api" ? data.api : data.database}
                    onChange={(e) => edit(area === "api" ? { api: e.target.value } : { database: e.target.value })}
                  />
                )}
              </section>
            );
          })}
          <section>
            <h3>{tx("Release checklist")}</h3>
            <div className={styles.row}>
              {checks().map((label, i) => (
                <Checkbox
                  key={label}
                  label={label}
                  checked={!!data.checked[i]}
                  onChange={(value) => edit({ checked: data.checked.map((v, j) => (i === j ? value : v)) })}
                />
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
