//! Private branch metadata follows a local branch through git branch -m. Only the opaque
//! record id is kept in Git config, so notes and checklists can span many lines on Windows.
use crate::{Repo, cli, write::check_local_branch};
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::{fs, io::Write, path::PathBuf};

#[derive(Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BranchRecord {
    pub source: Option<String>,
    pub start: Option<String>,
    pub inferred: bool,
    pub data: Option<String>,
}

#[derive(Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BranchHistory {
    pub tip: String,
    pub base: Option<String>,
    pub commits: u32,
    pub merges: Vec<RecordedMerge>,
    pub limited: bool,
}

#[derive(Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RecordedMerge {
    pub commit: String,
    pub parents: Vec<String>,
    pub subject: String,
    pub timestamp: String,
    pub fast_forward: bool,
}

fn git(r: &Repo, args: &[&str]) -> IdeResult<String> {
    Ok(cli::run(r.root(), args, None)?.stdout_str().trim_end().to_owned())
}

pub(super) fn source_ref(r: &Repo, revision: &str) -> Option<String> {
    git(r, &["rev-parse", "--symbolic-full-name", "--verify", revision]).ok().filter(|s| s.starts_with("refs/"))
}

fn record_id(r: &Repo, name: &str) -> IdeResult<Option<String>> {
    let key = format!("branch.{name}.openideaRecordId");
    let args = ["config", "--local", "--get", "--", &key];
    let out = cli::run_raw(r.root(), &args, None)?;
    match out.code {
        Some(0) => Ok(Some(out.stdout_str().trim().to_owned())),
        Some(1) => Ok(None),
        _ => Err(cli::failure(&args, &out.stderr, &out.stdout, out.code)),
    }
}

fn path(r: &Repo, id: &str) -> IdeResult<PathBuf> {
    let dir = r.metadata_dirs()?[1].join("openidea").join("branch-records");
    Ok(dir.join(format!("{}.json", blake3::hash(id.as_bytes()))))
}

fn store(r: &Repo, name: &str, id: Option<String>, record: &BranchRecord) -> IdeResult<()> {
    let new = id.is_none();
    let id = id.unwrap_or_else(|| format!("{name}-{:?}", std::time::SystemTime::now()));
    let file = path(r, &id)?;
    let dir = file.parent().unwrap();
    fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(&serde_json::to_vec_pretty(record).map_err(|e| IdeError::invalid(e.to_string()))?)?;
    tmp.persist(file).map_err(|e| e.error)?;
    if new {
        git(r, &["config", "--local", "--replace-all", "--", &format!("branch.{name}.openideaRecordId"), &id])?;
    }
    Ok(())
}

pub(super) fn remember_creation(r: &Repo, name: &str, source: Option<String>, tip: &str) -> IdeResult<()> {
    store(r, name, None, &BranchRecord { source, start: Some(tip.to_owned()), ..Default::default() })
}

fn reflog(r: &Repo, reference: &str) -> String {
    git(r, &["reflog", "show", "--date=unix", "--format=%H%x09%gD%x09%gs", "-1000", reference, "--"])
        .unwrap_or_default()
}

fn entry(line: &str) -> Option<(&str, &str, &str)> {
    let mut parts = line.splitn(3, '\t');
    let sha = parts.next()?;
    let time = parts.next()?.rsplit_once("@{")?.1.strip_suffix('}')?;
    Some((sha, time, parts.next()?))
}

fn infer(r: &Repo, name: &str) -> BranchRecord {
    let log = reflog(r, &format!("refs/heads/{name}"));
    let Some((sha, time, source)) = log
        .lines()
        .filter_map(entry)
        .find_map(|(sha, time, msg)| Some((sha, time, msg.strip_prefix("branch: Created from ")?)))
    else {
        return BranchRecord::default();
    };
    let source = if source == "HEAD" {
        reflog(r, "HEAD").lines().filter_map(entry).find_map(|(id, when, msg)| {
            let (from, to) = msg.strip_prefix("checkout: moving from ")?.rsplit_once(" to ")?;
            (id == sha && time == when && to == name && from != sha).then(|| format!("refs/heads/{from}"))
        })
    } else if source == sha {
        None
    } else {
        Some(source_ref(r, source).unwrap_or_else(|| source.to_owned()))
    };
    BranchRecord { source, start: Some(sha.to_owned()), inferred: true, data: None }
}

fn load(r: &Repo, name: &str, id: Option<&str>) -> IdeResult<BranchRecord> {
    let Some(id) = id else { return Ok(infer(r, name)) };
    let bytes = fs::read(path(r, id)?)?;
    serde_json::from_slice(&bytes).map_err(|e| IdeError::invalid(e.to_string()))
}

impl Repo {
    pub fn branch_record(&self, name: &str) -> IdeResult<BranchRecord> {
        let _scope = self.execution_scope();
        check_local_branch(self, name)?;
        load(self, name, record_id(self, name)?.as_deref())
    }

    pub fn save_branch_record(&self, name: &str, data: &str) -> IdeResult<()> {
        let _scope = self.execution_scope();
        check_local_branch(self, name)?;
        let id = record_id(self, name)?;
        let mut record = load(self, name, id.as_deref())?;
        record.data = Some(data.to_owned());
        store(self, name, id, &record)
    }

    pub fn branch_history(&self, name: &str, comparison: Option<&str>) -> IdeResult<BranchHistory> {
        let _scope = self.execution_scope();
        let record = self.branch_record(name)?;
        let reference = format!("refs/heads/{name}");
        let tip = git(self, &["rev-parse", "--verify", &reference])?;
        let start = record.start.as_deref().filter(|s| self.contains_commit_id(s).unwrap_or(false));
        let base = match comparison.or(start) {
            Some(other) => self.merge_base(other, &tip)?,
            None => None,
        };
        let commits = if let Some(ref base) = base {
            git(self, &["rev-list", "--count", &format!("{base}..{tip}"), "--"])?
                .parse()
                .map_err(|_| IdeError::invalid("invalid Git commit count"))?
        } else {
            0
        };
        let mut merges = Vec::new();
        // Changing the comparison branch must not erase merges made since checkout.
        let anchor =
            start.filter(|s| self.merge_base(s, &tip).ok().flatten().as_deref() == Some(*s)).or(base.as_deref());
        if let Some(anchor) = anchor {
            let range = format!("{anchor}..{tip}");
            let rows = git(
                self,
                &["log", "--first-parent", "--merges", "-101", "--format=%H%x09%ct%x09%P%x09%s", &range, "--"],
            )?;
            for row in rows.lines() {
                let mut parts = row.splitn(4, '\t');
                let (Some(commit), Some(time), Some(parents)) = (parts.next(), parts.next(), parts.next()) else {
                    continue;
                };
                merges.push(RecordedMerge {
                    commit: commit.into(),
                    timestamp: time.into(),
                    fast_forward: false,
                    parents: parents.split_whitespace().skip(1).map(str::to_owned).collect(),
                    subject: parts.next().unwrap_or_default().into(),
                });
            }
        }
        // Fast-forwards have no merge commit. Only report operations explicitly named by Git.
        let log = reflog(self, &reference);
        for (sha, time, msg) in log.lines().filter_map(entry) {
            if msg.starts_with("branch: Created from ") {
                break;
            }
            if let Some(branch) = msg.strip_prefix("merge ").and_then(|s| s.strip_suffix(": Fast-forward")) {
                merges.push(RecordedMerge {
                    commit: sha.into(),
                    timestamp: time.into(),
                    fast_forward: true,
                    parents: vec![],
                    subject: branch.into(),
                });
            }
        }
        merges.sort_by_key(|m| std::cmp::Reverse(m.timestamp.parse::<u64>().unwrap_or(0)));
        let limited = merges.len() > 100 || log.lines().count() >= 1000;
        merges.truncate(100);
        Ok(BranchHistory { tip, base, commits, merges, limited })
    }
}
