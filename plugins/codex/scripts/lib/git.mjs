import fs from "node:fs";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { formatCommandFailure, remainingCommandMs, runCommand, runCommandChecked } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const DEFAULT_INLINE_DIFF_MAX_FILES = 2;
const DEFAULT_INLINE_DIFF_MAX_BYTES = 256 * 1024;

// Git is directly executable on Windows. Repository-derived arguments must never pass through a shell.
function git(cwd, args, options = {}) {
  return runCommand("git", args, { cwd, ...options, shell: false });
}

function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", args, { cwd, ...options, shell: false });
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineFiles(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_FILES;
  }
  return Math.floor(parsed);
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function measureGitOutputBytes(cwd, args, maxBytes) {
  const result = git(cwd, args, { maxBuffer: maxBytes + 1 });
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOBUFS") {
    return maxBytes + 1;
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return Buffer.byteLength(result.stdout, "utf8");
}

function measureCombinedGitOutputBytes(cwd, argSets, maxBytes) {
  let totalBytes = 0;
  for (const args of argSets) {
    const remainingBytes = maxBytes - totalBytes;
    if (remainingBytes < 0) {
      return maxBytes + 1;
    }
    totalBytes += measureGitOutputBytes(cwd, args, remainingBytes);
    if (totalBytes > maxBytes) {
      return totalBytes;
    }
  }
  return totalBytes;
}

function buildBranchComparison(cwd, baseRef) {
  const mergeBase = gitChecked(cwd, ["merge-base", "HEAD", baseRef]).stdout.trim();
  return {
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    reviewRange: `${baseRef}...HEAD`
  };
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

export function getRepoRoot(cwd) {
  return gitChecked(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      return remoteHead.replace("refs/remotes/origin/", "");
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return candidate;
    }
    const remote = git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
    if (remote.status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

export function getWorkingTreeState(cwd) {
  const staged = gitChecked(cwd, ["diff", "--cached", "--name-only"]).stdout.trim().split("\n").filter(Boolean);
  const unstaged = gitChecked(cwd, ["diff", "--name-only"]).stdout.trim().split("\n").filter(Boolean);
  const untracked = gitChecked(cwd, ["ls-files", "--others", "--exclude-standard"]).stdout.trim().split("\n").filter(Boolean);

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

export function resolveReviewTarget(cwd, options = {}) {
  ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;
  const state = getWorkingTreeState(cwd);
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(cwd);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true
    };
  }

  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false
  };
}

function formatSection(title, body) {
  return [`## ${title}`, "", body.trim() ? body.trim() : "(none)", ""].join("\n");
}

function formatUntrackedFile(cwd, relativePath) {
  const absolutePath = path.join(cwd, relativePath);
  remainingCommandMs();
  let fd;
  let buffer;
  try {
    const stat = fs.lstatSync(absolutePath);
    if (stat.isDirectory()) return `### ${relativePath}\n(skipped: directory)`;
    if (stat.isSymbolicLink()) return `### ${relativePath}\n(skipped: symlink)`;
    if (!stat.isFile()) return `### ${relativePath}\n(skipped: not a regular file)`;
    // Refuse a swapped-in symlink or FIFO between lstat and open. Limit the
    // read itself even if the file grows after the size check.
    fd = fs.openSync(absolutePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return `### ${relativePath}\n(skipped: not a regular file)`;
    if (opened.size > MAX_UNTRACKED_BYTES) {
      return `### ${relativePath}\n(skipped: ${opened.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`;
    }
    buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    buffer = buffer.subarray(0, offset);
  } catch {
    return `### ${relativePath}\n(skipped: broken symlink or unreadable file)`;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  if (!isProbablyText(buffer)) {
    return `### ${relativePath}\n(skipped: binary file)`;
  }

  return [`### ${relativePath}`, "```", buffer.toString("utf8").trimEnd(), "```"].join("\n");
}

function collectWorkingTreeContext(cwd, state, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const status = gitChecked(cwd, ["status", "--short", "--untracked-files=all"]).stdout.trim();
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);

  let parts;
  if (includeDiff) {
    const stagedDiff = gitChecked(cwd, ["diff", "--cached", "--binary", "--no-ext-diff", "--submodule=diff"]).stdout;
    const unstagedDiff = gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff"]).stdout;
    const untrackedBody = state.untracked.map((file) => formatUntrackedFile(cwd, file)).join("\n\n");
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff", stagedDiff),
      formatSection("Unstaged Diff", unstagedDiff),
      formatSection("Untracked Files", untrackedBody)
    ];
  } else {
    const stagedStat = gitChecked(cwd, ["diff", "--shortstat", "--cached"]).stdout.trim();
    const unstagedStat = gitChecked(cwd, ["diff", "--shortstat"]).stdout.trim();
    const untrackedBody = state.untracked.map((file) => formatUntrackedFile(cwd, file)).join("\n\n");
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff Stat", stagedStat),
      formatSection("Unstaged Diff Stat", unstagedStat),
      formatSection("Changed Files", changedFiles.join("\n")),
      formatSection("Untracked Files", untrackedBody)
    ];
  }

  return {
    mode: "working-tree",
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: parts.join("\n"),
    changedFiles
  };
}

function collectBranchContext(cwd, baseRef, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const comparison = options.comparison ?? buildBranchComparison(cwd, baseRef);
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles = gitChecked(cwd, ["diff", "--name-only", comparison.commitRange]).stdout.trim().split("\n").filter(Boolean);
  const logOutput = gitChecked(cwd, ["log", "--oneline", "--decorate", comparison.commitRange]).stdout.trim();
  const diffStat = gitChecked(cwd, ["diff", "--stat", comparison.commitRange]).stdout.trim();

  return {
    mode: "branch",
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content: includeDiff
      ? [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection(
            "Branch Diff",
            gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff", comparison.commitRange]).stdout
          )
        ].join("\n")
      : [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection("Changed Files", changedFiles.join("\n"))
        ].join("\n"),
    changedFiles,
    comparison
  };
}

function buildAdversarialCollectionGuidance(options = {}) {
  if (options.includeDiff !== false) {
    return "Use the repository context below as primary evidence.";
  }

  return "The repository context below is a lightweight summary. Inspect the target diff yourself with read-only git commands before finalizing findings.";
}

// Worktree isolation for write-capable rescue (write-race fix, openai#135).
// Ported from @peterdrier's openai/codex-plugin-cc#137, refactored to a
// "leave-branch" cleanup model: the worktree is NEVER auto-removed by this library —
// keep applies the tracked patch and leaves the worktree + branch for the user to
// inspect and remove manually. The original capture-then-remove model had a deep
// fail-open class (git add -A skips ignored files; dirty submodules and
// binary content can't be fully captured; TOCTOU between snapshot and remove)
// — removing the Destroy path removes the class by construction.

export function createWorktree(repoRoot) {
  const ts = Date.now();
  const worktreesDir = path.join(repoRoot, ".worktrees");
  // SECURITY (#14): if `.worktrees` already exists as a symlink, Node's recursive
  // mkdirSync follows it and `git worktree add` would populate the symlink TARGET —
  // a crafted repo (or a prior malicious run that did `ln -s ~/.config .worktrees`)
  // would redirect the Codex workspace-write root into ~/.ssh, ~/.config, etc.
  // Refuse any symlink at .worktrees, and verify the resolved path stays inside the repo.
  if (fs.existsSync(worktreesDir) && fs.lstatSync(worktreesDir).isSymbolicLink()) {
    throw new Error(
      `Refusing to create worktree: ${worktreesDir} is a symlink (possible sandbox-escape attempt). Remove it manually if expected.`
    );
  }
  fs.mkdirSync(worktreesDir, { recursive: true });
  const realRepoRoot = fs.realpathSync(repoRoot);
  const realWorktreesDir = fs.realpathSync(worktreesDir);
  if (realWorktreesDir !== realRepoRoot && !realWorktreesDir.startsWith(realRepoRoot + path.sep)) {
    throw new Error(
      `Refusing to create worktree: ${worktreesDir} resolves outside the repository (to ${realWorktreesDir}).`
    );
  }

  // SECURITY (#16, redesign — eliminate, not detect): the original code wrote
  // `.worktrees/` into <gitDir>/info/exclude to keep the worktree dir out of
  // `git status`. That write was the entire #16 vulnerability: if gitDir resolved
  // outside repoRoot (separate-git-dir, crafted .git gitfile, linked worktree),
  // the exclude write landed at an attacker-controlled location. Detection-based
  // fixes (boundary checks) broke legit linked worktrees and couldn't distinguish
  // them from attack — git introspection can't authenticate external common-dirs.
  //
  // Eliminate the write entirely: git worktree add works WITHOUT the exclude
  // (it was cosmetic, added in openai#137 commit 4bca062). Instead, keep
  // `.worktrees/` out of git status via an in-repo `.worktrees/.gitignore`
  // containing `*`, written inside the already-validated worktreesDir (#14 guard
  // ensures it's inside repoRoot and not a symlink). No git-dir metadata write.
  const dotGitignore = path.join(worktreesDir, ".gitignore");
  // SECURITY: if .gitignore already exists as a symlink (crafted repo ships it as
  // a dangling symlink to an external path), existsSync follows it and returns
  // false, then writeFileSync would create a file at the symlink target outside
  // repoRoot. lstat (not stat/existsSync) detects the symlink itself.
  if (fs.existsSync(dotGitignore) && fs.lstatSync(dotGitignore).isSymbolicLink()) {
    throw new Error(
      `Refusing to create worktree: ${dotGitignore} is a symlink (possible redirect attempt). Remove it manually if expected.`
    );
  }
  if (!fs.existsSync(dotGitignore)) {
    fs.writeFileSync(dotGitignore, "*\n", "utf8");
  }

  const worktreePath = path.join(worktreesDir, `codex-${ts}`);
  const branch = `codex/${ts}`;
  const baseCommit = gitChecked(repoRoot, ["rev-parse", "HEAD"]).stdout.trim();
  gitChecked(repoRoot, ["worktree", "add", worktreePath, "-b", branch]);
  return { worktreePath, branch, repoRoot, baseCommit, timestamp: ts };
}

export function getWorktreeDiff(worktreePath, baseCommit) {
  // gitChecked (not git): a failed snapshot must throw, not be misclassified as
  // "no changes" — that was the fail-open root of the capture-then-remove bugs.
  gitChecked(worktreePath, ["add", "-A"]);
  const result = git(worktreePath, ["diff", "--cached", baseCommit, "--stat"]);
  if (result.status !== 0) {
    throw new Error(`Failed to diff worktree: ${result.stderr.trim()}`);
  }
  if (!result.stdout.trim()) {
    return { stat: "", patch: "" };
  }
  const stat = result.stdout.trim();
  const patchResult = gitChecked(worktreePath, ["diff", "--cached", baseCommit]);
  return { stat, patch: patchResult.stdout };
}

export function applyWorktreePatch(repoRoot, worktreePath, baseCommit) {
  const patchPath = path.join(
    repoRoot,
    ".codex-worktree-" + Date.now() + "-" + Math.random().toString(16).slice(2) + ".patch"
  );
  try {
    // Byte-preserving: write the patch via `git diff --cached --binary --output`
    // (git→file, never through a JS string). runCommand decodes stdout as UTF-8,
    // which would replace invalid bytes (0xff, NUL, legacy encodings) with U+FFFD.
    // --no-ext-diff/--no-textconv pin diff to built-in behavior so a poisoned
    // diff.external driver (writable via the linked-worktree shared commondir)
    // cannot affect patch generation.
    gitChecked(worktreePath, ["add", "-A"]);
    gitChecked(worktreePath, [
      "diff", "--no-ext-diff", "--no-textconv", "--binary", "--cached", baseCommit, "--output", patchPath
    ]);
    if (!fs.existsSync(patchPath) || fs.statSync(patchPath).size === 0) {
      return { applied: false, detail: "No tracked changes to apply." };
    }
    // SECURITY (#15, redesign — neutralize, not detect): a symlink created or
    // retargeted in the worktree would be replayed by `git apply` into repoRoot
    // pointing at an attacker-chosen host path → exfil/append primitive. Four
    // cycles of DETECTION (patch-text scan, --raw, frozen-tree) each found a new
    // TOCTOU/mutable-indirection bypass (index, refs/replace, …). git has too many
    // layers of mutable object resolution to make two-phase detection airtight.
    //
    // Instead, NEUTRALIZE: apply with `core.symlinks=false`. git then materializes
    // any symlink-mode entry as a regular text file containing the target path,
    // NOT as a symlink — it cannot point at a host file, cannot exfil, cannot
    // append. The symlink-replay class disappears by construction, with no
    // detection race to win. Legitimate symlinks in the worktree also land as
    // text files (rare in code; the render layer already warns to inspect
    // special files manually).
    const applyResult = git(repoRoot, ["-c", "core.symlinks=false", "apply", "--index", patchPath]);
    if (applyResult.status !== 0) {
      return { applied: false, detail: applyResult.stderr.trim() || "Patch apply failed (conflicts?)." };
    }
    return { applied: true, detail: "Tracked changes applied and staged." };
  } finally {
    fs.rmSync(patchPath, { force: true });
  }
}

export function collectReviewContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const maxInlineFiles = normalizeMaxInlineFiles(options.maxInlineFiles);
  const maxInlineDiffBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  let details;
  let includeDiff;
  let diffBytes;

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    diffBytes = measureCombinedGitOutputBytes(
      repoRoot,
      [
        ["diff", "--cached", "--binary", "--no-ext-diff", "--submodule=diff"],
        ["diff", "--binary", "--no-ext-diff", "--submodule=diff"]
      ],
      maxInlineDiffBytes
    );
    includeDiff =
      options.includeDiff ??
      (listUniqueFiles(state.staged, state.unstaged, state.untracked).length <= maxInlineFiles &&
        diffBytes <= maxInlineDiffBytes);
    details = collectWorkingTreeContext(repoRoot, state, { includeDiff });
  } else {
    const comparison = buildBranchComparison(repoRoot, target.baseRef);
    const fileCount = gitChecked(repoRoot, ["diff", "--name-only", comparison.commitRange]).stdout.trim().split("\n").filter(Boolean).length;
    diffBytes = measureGitOutputBytes(
      repoRoot,
      ["diff", "--binary", "--no-ext-diff", "--submodule=diff", comparison.commitRange],
      maxInlineDiffBytes
    );
    includeDiff = options.includeDiff ?? (fileCount <= maxInlineFiles && diffBytes <= maxInlineDiffBytes);
    details = collectBranchContext(repoRoot, target.baseRef, { includeDiff, comparison });
  }

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    diffBytes,
    inputMode: includeDiff ? "inline-diff" : "self-collect",
    collectionGuidance: buildAdversarialCollectionGuidance({ includeDiff }),
    ...details
  };
}
