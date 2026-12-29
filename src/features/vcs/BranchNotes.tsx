import { useEffect, useId, useRef, useState } from "react";
import type { Branch } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { isOpenable } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import { Button, Dialog, Input, Select, T } from "@/ui";
import { maybeAgentsService } from "@/workbench/contributions";
import { openDialog } from "./dialogs";
import { errorMessage, runOp } from "./ops";
import { currentRepoRoot, useVcs } from "./store";
import styles from "./common.module.css";

// A final URL on its own line keeps the description readable in git branch --edit-description.
export function splitBranchNote(description?: string | null) {
  const text = description?.trimEnd() ?? "";
  const last = text.slice(text.lastIndexOf("\n") + 1);
  return /^https?:\/\/\S+$/i.test(last) && isOpenable(last)
    ? { note: text.slice(0, -last.length).trimEnd(), link: last }
    : { note: text, link: "" };
}

export function BranchNoteFields({
  initial,
  onChange,
  generate,
}: {
  initial?: string | null;
  onChange: (value: string) => void;
  generate?: (signal: AbortSignal) => Promise<string>;
}) {
  const id = useId();
  const [{ note, link }, setFields] = useState(() => splitBranchNote(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [suggestion, setSuggestion] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const change = (next: string, url: string) => {
    setFields({ note: next, link: url });
    onChange([next.trimEnd(), url.trim()].filter(Boolean).join("\n"));
  };
  const suggest = async () => {
    if (!generate || busy) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    setSuggestion("");
    try {
      const draft = await generate(controller.signal);
      if (!draft) throw new Error(tx("The agent did not return a branch note."));
      setSuggestion(draft);
    } catch (e) {
      if (!controller.signal.aborted) setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <label className={styles.fieldLabel} htmlFor={id}>
        <T>Branch note</T>
      </label>
      <textarea
        id={id}
        data-autofocus={generate ? true : undefined}
        className={styles.textarea}
        rows={3}
        placeholder={tx("What is this branch for? (optional)")}
        value={note}
        onChange={(e) => change(e.target.value, link)}
      />
      <label className={styles.fieldLabel} htmlFor={id + "-link"}>
        <T>Requirement link</T>
      </label>
      <Input id={id + "-link"} value={link} placeholder="https://…" onChange={(e) => change(note, e.target.value)} />
      {generate && (
        <>
          <div className={styles.inlinePromptOptions}>
            <Button
              size="small"
              icon="toolwindow-agents"
              disabled={busy}
              onClick={() => void suggest()}
              title="Send the branch name and up to 30 commit titles to the selected agent"
            >
              {busy ? tx("Generating…") : tx("Generate branch note with AI")}
            </Button>
          </div>
          {error && (
            <div role="alert" className={styles.error}>
              {error}
            </div>
          )}
          {suggestion && (
            <div className={styles.inlinePromptOptions}>
              <span className={styles.hint}>{suggestion}</span>
              <Button
                size="small"
                onClick={() => {
                  change(suggestion, link);
                  setSuggestion("");
                }}
              >
                Use suggestion
              </Button>
            </div>
          )}
        </>
      )}
    </>
  );
}

export async function editBranchNote(target?: { repo: string | null; name: string }) {
  const repo = target?.repo ?? currentRepoRoot();
  const project = useProject.getState().project;
  const name = target?.name ?? useVcs.getState().branch?.head;
  if (!name || !project) return;
  const branches = await runOp(tx("Load branches"), () => call(commands.vcsBranches(repo)), { refresh: false });
  const branch = branches?.find((b) => !b.remote && b.name === name);
  if (!branches || !branch || useProject.getState().project !== project) return;
  openDialog((close) => <BranchNoteDialog {...{ branch, branches, repo, close }} />);
}

function BranchNoteDialog({
  branch,
  branches,
  repo,
  close,
}: {
  branch: Branch;
  branches: Branch[];
  repo: string | null;
  close: () => void;
}) {
  const project = useProject((s) => s.project);
  const [original] = useState(project);
  const [description, setDescription] = useState(branch.description ?? "");
  const [saving, setSaving] = useState(false);
  const bases = branches.filter((b) => b !== branch && !b.name.endsWith("/HEAD"));
  const preferred = ["main", "master", "develop", "origin/main", "origin/master"]
    .map((name) => bases.find((b) => b.name === name && b.name !== branch.upstream))
    .find(Boolean);
  const [base, setBase] = useState(preferred ?? bases.find((b) => b.current) ?? bases[0]);
  const ref = (b: Branch) => `refs/${b.remote ? "remotes" : "heads"}/${b.name}`;
  const generate = async (signal: AbortSignal) => {
    const agent = maybeAgentsService()?.generateBranchNote;
    if (!agent) throw new Error(tx("No coding agent available"));
    if (!base) throw new Error(tx("Select a base branch first."));
    const commits = await call(
      commands.vcsLog(repo, {
        branch: null,
        range: `${ref(base)}..${ref(branch)}`,
        path: null,
        author: null,
        text: null,
        skip: 0,
        limit: 30,
        noMerges: true,
      }),
    );
    signal.throwIfAborted();
    if (useProject.getState().project !== original) throw new Error(tx("The open project has changed"));
    if (!commits.length) throw new Error(tx("No new commits compared with the base branch."));
    return agent(
      branch.name,
      commits.map((c) => c.summary.slice(0, 240)),
      signal,
    );
  };
  const save = async () => {
    if (saving || useProject.getState().project !== original) return;
    setSaving(true);
    const result = await runOp(tx("Save branch note"), () =>
      call(commands.vcsSetBranchDescription(repo, branch.name, description)),
    );
    setSaving(false);
    if (result !== undefined) close();
  };
  return (
    <Dialog
      open
      title={tx`Edit Branch Note for ${branch.name}`}
      width={520}
      onClose={close}
      buttons={[
        {
          label: "Save",
          role: "default",
          disabled: saving || original !== project || description === (branch.description ?? ""),
          onClick: () => void save(),
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form + " " + styles.inlinePrompt}>
        <label className={styles.fieldLabel} htmlFor="note-base">
          <T>Base for AI</T>
        </label>
        <Select
          id="note-base"
          aria-label="Base for AI"
          value={base ? ref(base) : null}
          options={bases.map((b) => ({ value: ref(b), label: b.name, verbatim: true }))}
          onChange={(value) => setBase(bases.find((b) => ref(b) === value))}
        />
        <BranchNoteFields initial={branch.description} onChange={setDescription} generate={generate} />
      </div>
    </Dialog>
  );
}
