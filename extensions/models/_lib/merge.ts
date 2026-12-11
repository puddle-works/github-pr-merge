/**
 * The report and the guarded merge: reads each pull request through gh and,
 * only with `merge`, retargets a stacked one whose base merged into the
 * default branch and merges it pinned to its head commit, in train order,
 * stopping at the first that is not ready.
 *
 * @module
 */
import type { Gh, GhResult } from "./gh.ts";
import {
  type Base,
  checkInputs,
  type CheckSummary,
  describe,
  type FailingJob,
  formatLogTails,
  type Item,
  logTail,
  type Plan,
  type PrView,
  reasonsNotReady,
  redact,
  type RunInputs,
  summariseChecks,
} from "./readiness.ts";

/** What the run needs from outside: gh, a clock and a way to wait. */
export interface Deps {
  /** Runs the gh CLI. */
  gh: Gh;
  /** Waits this many milliseconds. */
  sleep: (ms: number) => Promise<void>;
  /** Milliseconds since the epoch. */
  now: () => number;
}

/** Which log fetches a read makes: within the report budget, a full fetch, or none. */
type LogMode = "report" | "merge" | "skip";

/** How often checks are read again while waiting. */
export const POLL_MS = 20_000;
/** In a report, every call after the first pr view finishes within this. */
export const REPORT_BUDGET_MS = 5_000;
/** How many times a merge is read back, and how far apart. */
const READ_BACK_TRIES = 5;
const READ_BACK_MS = 3_000;

const PR_FIELDS = [
  "number",
  "title",
  "url",
  "state",
  "isDraft",
  "headRefOid",
  "headRefName",
  "baseRefName",
  "mergeable",
  "mergeStateStatus",
  "reviewDecision",
  "statusCheckRollup",
  "mergeCommit",
].join(",");

interface RepoInfo {
  defaultBranch: string;
  method: "merge" | "squash" | "rebase" | null;
}

function failure(what: string, r: GhResult): Error {
  const msg = redact(r.stderr.trim());
  if (r.timedOut) return new Error(`gh ${what} timed out.`);
  if (/gh auth login|not logged in/i.test(msg)) {
    return new Error(
      `gh is not signed in to GitHub: run gh auth login. (${msg})`,
    );
  }
  return new Error(`gh ${what} failed: ${msg || `exit code ${r.code}`}`);
}

async function ghJson<T>(deps: Deps, what: string, args: string[]): Promise<T> {
  const r = await deps.gh(args);
  if (r.code !== 0) throw failure(what, r);
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    throw new Error(`gh ${what} gave output that is not JSON.`);
  }
}

class Run {
  private repoInfo: RepoInfo | null = null;
  private readonly start: number;
  /** What this run changed so far, by PR, so an error later can say so. */
  private readonly done = new Map<number, string>();

  constructor(private readonly plan: Plan, private readonly deps: Deps) {
    this.start = deps.now();
  }

  private get repo(): string {
    return this.plan.repo;
  }

  async repoView(): Promise<RepoInfo> {
    if (this.repoInfo) return this.repoInfo;
    const r = await ghJson<{
      defaultBranchRef?: { name?: string };
      mergeCommitAllowed?: boolean;
      squashMergeAllowed?: boolean;
      rebaseMergeAllowed?: boolean;
    }>(this.deps, "repo view", [
      "repo",
      "view",
      this.repo,
      "--json",
      "defaultBranchRef,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed",
    ]);
    const defaultBranch = r.defaultBranchRef?.name;
    if (!defaultBranch) throw new Error(`${this.repo} has no default branch.`);
    const method = r.mergeCommitAllowed !== false
      ? "merge"
      : r.squashMergeAllowed
      ? "squash"
      : r.rebaseMergeAllowed
      ? "rebase"
      : null;
    this.repoInfo = { defaultBranch, method };
    return this.repoInfo;
  }

  prView(n: number): Promise<PrView> {
    return ghJson<PrView>(this.deps, "pr view", [
      "pr",
      "view",
      String(n),
      "-R",
      this.repo,
      "--json",
      PR_FIELDS,
    ]);
  }

  /** How the base stands. Only a merged PR into the default branch counts as merged. */
  async base(pr: PrView, defaultBranch: string): Promise<Base> {
    const name = pr.baseRefName ?? "";
    const none: Base = {
      state: "present",
      mergedBy: null,
      mergedInto: null,
      retargetable: false,
    };
    if (name === "" || name === defaultBranch) {
      return { ...none, state: "default" };
    }
    const [branch, list] = await Promise.all([
      this.deps.gh([
        "api",
        `repos/${this.repo}/branches/${encodeURIComponent(name)}`,
      ]),
      ghJson<
        Array<{ number: number; headRefOid?: string; baseRefName?: string }>
      >(
        this.deps,
        "pr list",
        [
          "pr",
          "list",
          "-R",
          this.repo,
          "--head",
          name,
          "--state",
          "merged",
          "--json",
          "number,headRefOid,baseRefName",
          "--limit",
          "5",
        ],
      ),
    ]);
    const intoDefault = list.find((p) => p.baseRefName === defaultBranch);
    const elsewhere = list.find((p) => p.baseRefName !== defaultBranch);
    let tip: string | null = null;
    let isProtected = false;
    if (branch.code === 0) {
      try {
        const b = JSON.parse(branch.stdout) as {
          commit?: { sha?: string };
          protected?: boolean;
        };
        tip = b.commit?.sha ?? null;
        isProtected = b.protected === true;
      } catch {
        throw new Error(`gh api branches gave output that is not JSON.`);
      }
    } else if (!/404|not found/i.test(branch.stderr)) {
      throw failure("api branches", branch);
    }
    if (tip !== null) {
      if (isProtected) return none;
      if (intoDefault) {
        let merged = intoDefault.headRefOid === tip;
        if (!merged) {
          const cmp = await this.deps.gh([
            "api",
            `repos/${this.repo}/compare/${
              encodeURIComponent(defaultBranch)
            }...${encodeURIComponent(name)}`,
            "--jq",
            ".ahead_by",
          ]);
          if (cmp.code !== 0) throw failure("api compare", cmp);
          merged = cmp.stdout.trim() === "0";
        }
        return merged
          ? {
            state: "merged",
            mergedBy: intoDefault.number,
            mergedInto: defaultBranch,
            retargetable: true,
          }
          : {
            state: "moved",
            mergedBy: intoDefault.number,
            mergedInto: defaultBranch,
            retargetable: false,
          };
      }
      if (elsewhere) {
        return {
          state: "merged-elsewhere",
          mergedBy: elsewhere.number,
          mergedInto: elsewhere.baseRefName ?? null,
          retargetable: false,
        };
      }
      return none;
    }
    if (intoDefault) {
      return {
        state: "deleted",
        mergedBy: intoDefault.number,
        mergedInto: defaultBranch,
        retargetable: true,
      };
    }
    if (elsewhere) {
      return {
        state: "merged-elsewhere",
        mergedBy: elsewhere.number,
        mergedInto: elsewhere.baseRefName ?? null,
        retargetable: false,
      };
    }
    return {
      state: "deleted",
      mergedBy: null,
      mergedInto: null,
      retargetable: false,
    };
  }

  /** The end of each failing Actions job's log; never fails the report. */
  async logs(
    pr: PrView,
    checks: CheckSummary,
    mode: LogMode,
  ): Promise<FailingJob[]> {
    const state = (pr.state ?? "").toUpperCase();
    const settled = state === "MERGED" || state === "CLOSED";
    let fetched = 0;
    return await Promise.all(checks.failing.map(async (f) => {
      if (mode === "skip") {
        return { name: f.name, url: f.url, logTail: "log not fetched" };
      }
      if (settled) {
        return {
          name: f.name,
          url: f.url,
          logTail: `log not fetched: already ${state.toLowerCase()}`,
        };
      }
      if (f.jobId === null) {
        return {
          name: f.name,
          url: f.url,
          logTail: "no log: not a GitHub Actions job",
        };
      }
      if (++fetched > 5) {
        return {
          name: f.name,
          url: f.url,
          logTail: "log not fetched: more than 5 failing jobs",
        };
      }
      const limit = mode === "report"
        ? this.start + REPORT_BUDGET_MS - this.deps.now()
        : 60_000;
      if (limit <= 0) {
        return { name: f.name, url: f.url, logTail: "log not available" };
      }
      const path = `repos/${this.repo}/actions/jobs/${f.jobId}/logs`;
      // gh refuses a log with terminal escape sequences unless told; an older
      // gh doesn't know the flag, so try once without it.
      let r = await this.deps.gh(
        ["api", "--allow-escape-sequences", path],
        { timeoutMs: limit },
      );
      if (r.code !== 0 && /unknown flag/i.test(r.stderr)) {
        r = await this.deps.gh(["api", path], { timeoutMs: limit });
      }
      if (r.code !== 0) {
        return { name: f.name, url: f.url, logTail: "log not available" };
      }
      return {
        name: f.name,
        url: f.url,
        logTail: logTail(r.stdout) || "(the log is empty)",
      };
    }));
  }

  /** Read one PR and judge it; no writes. */
  async read(n: number, i: number, mode: LogMode, againIfUnknown = false) {
    const info = await this.repoView();
    let pr = await this.prView(n);
    const open = (pr.state ?? "").toUpperCase() === "OPEN";
    if (
      againIfUnknown && open && (pr.mergeable ?? "").toUpperCase() === "UNKNOWN"
    ) {
      await this.deps.sleep(1_500);
      pr = await this.prView(n);
    }
    const checks = summariseChecks(pr.statusCheckRollup);
    const [base, failingJobs] = await Promise.all([
      this.base(pr, info.defaultBranch),
      this.logs(pr, checks, mode),
    ]);
    const reasons = reasonsNotReady(
      pr,
      checks,
      base,
      info.defaultBranch,
      this.plan.heads[i],
    );
    return { info, pr, checks, base, failingJobs, reasons };
  }

  item(
    n: number,
    r: Awaited<ReturnType<Run["read"]>>,
    action: Item["action"],
    extra: Partial<Item> = {},
    note = "",
  ): Item {
    const pr = r.pr;
    const base: Omit<Item, "text" | "logTails"> = {
      repo: this.repo,
      number: pr.number ?? n,
      title: redact(pr.title ?? ""),
      url: pr.url ?? "",
      state: (pr.state ?? "").toUpperCase(),
      draft: pr.isDraft === true,
      headSha: pr.headRefOid ?? "",
      baseBranch: pr.baseRefName ?? "",
      baseState: r.base.state,
      baseMergedBy: r.base.mergedBy,
      baseMergedInto: r.base.mergedInto,
      defaultBranch: r.info.defaultBranch,
      mergeable: (pr.mergeable ?? "").toUpperCase(),
      mergeStateStatus: (pr.mergeStateStatus ?? "").toUpperCase(),
      reviewDecision: (pr.reviewDecision ?? "").toUpperCase(),
      checks: r.checks.checks,
      failingJobs: r.failingJobs,
      ready: r.reasons.length === 0,
      reasons: r.reasons,
      action,
      retargetedTo: null,
      mergeMethod: null,
      mergeCommit: pr.mergeCommit?.oid ?? null,
      ...extra,
    };
    const text = describe(base) + (note ? ` ${note}` : "");
    return { ...base, text, logTails: formatLogTails(base.failingJobs) };
  }

  async report(): Promise<Item[]> {
    const items: Item[] = [];
    for (const [i, n] of this.plan.numbers.entries()) {
      items.push(this.item(n, await this.read(n, i, "report", true), "none"));
    }
    return items;
  }

  async mergeTrain(): Promise<Item[]> {
    const deadline = this.start + this.plan.waitMinutes * 60_000;
    try {
      return await this.train(deadline);
    } catch (e) {
      if (this.done.size === 0) throw e;
      const message = e instanceof Error ? e.message : String(e);
      throw new Error(`${[...this.done.values()].join(" ")} Then: ${message}`);
    }
  }

  private async train(deadline: number): Promise<Item[]> {
    const items: Item[] = [];
    let stoppedAt: number | null = null;
    for (const [i, n] of this.plan.numbers.entries()) {
      if (stoppedAt !== null) {
        const r = await this.read(n, i, "skip");
        items.push(
          this.item(
            n,
            r,
            "not reached",
            {},
            `Not reached: PR ${stoppedAt} stopped the train.`,
          ),
        );
        continue;
      }
      const it = await this.mergeOne(n, i, deadline);
      items.push(it);
      if (it.action === "stopped") stoppedAt = n;
    }
    return items;
  }

  private async mergeOne(
    n: number,
    i: number,
    deadline: number,
  ): Promise<Item> {
    let r = await this.read(n, i, "skip");
    const state = (r.pr.state ?? "").toUpperCase();
    if (state === "MERGED") return this.item(n, r, "none");
    if (state === "CLOSED") return this.item(n, r, "stopped", {}, "Stopped.");
    let retargetedFrom: string | null = null;
    let judgeAfter = 0;
    if (r.base.retargetable && r.base.state !== "default") {
      const to = r.info.defaultBranch;
      const e = await this.deps.gh([
        "pr",
        "edit",
        String(n),
        "-R",
        this.repo,
        "--base",
        to,
      ]);
      if (e.code !== 0) {
        const msg = `Retarget to ${to} failed: ${
          redact(e.stderr.trim()) || "no message"
        }`;
        return this.item(
          n,
          { ...r, reasons: [...r.reasons, msg] },
          "stopped",
          {},
          "Stopped.",
        );
      }
      retargetedFrom = r.pr.baseRefName ?? "";
      this.done.set(n, `PR ${n} retargeted from ${retargetedFrom} to ${to}.`);
      judgeAfter = this.deps.now() + POLL_MS;
    }
    const extra = (): Partial<Item> =>
      retargetedFrom === null ? {} : { retargetedTo: r.info.defaultBranch };
    const retargetNote = () =>
      retargetedFrom === null
        ? ""
        : `Retargeted from ${retargetedFrom} to ${r.info.defaultBranch}.`;
    // Wait for checks and mergeability, and after a retarget at least one poll.
    while (true) {
      const now = this.deps.now();
      if (retargetedFrom !== null && now < judgeAfter) {
        await this.deps.sleep(Math.min(POLL_MS, judgeAfter - now));
        r = await this.read(n, i, "skip");
        continue;
      }
      // A failed check won't pass by waiting: judge now.
      const unknown = (r.pr.mergeable ?? "").toUpperCase() === "UNKNOWN" ||
        (r.pr.mergeStateStatus ?? "").toUpperCase() === "UNKNOWN";
      const waiting = r.checks.checks.failed === 0 &&
        (r.checks.checks.pending > 0 || unknown);
      if (!waiting || now >= deadline) break;
      await this.deps.sleep(Math.min(POLL_MS, deadline - now));
      r = await this.read(n, i, "skip");
    }
    if (r.reasons.length > 0) {
      if (r.checks.failing.length > 0) {
        r = { ...r, failingJobs: await this.logs(r.pr, r.checks, "merge") };
      }
      return this.item(
        n,
        r,
        "stopped",
        extra(),
        `${retargetNote()} Stopped.`.trim(),
      );
    }
    const method = r.info.method;
    if (method === null) {
      const reasons = ["The repository allows no merge method."];
      return this.item(
        n,
        { ...r, reasons },
        "stopped",
        extra(),
        `${retargetNote()} Stopped.`.trim(),
      );
    }
    const head = r.pr.headRefOid ?? "";
    const m = await this.deps.gh([
      "pr",
      "merge",
      String(n),
      "-R",
      this.repo,
      `--${method}`,
      "--match-head-commit",
      head,
    ]);
    this.done.set(
      n,
      `PR ${n} merge requested at ${head.slice(0, 7)} (not yet read back).`,
    );
    // Read back, also when the call failed or timed out: GitHub may have acted.
    let back = r;
    for (let t = 0; t < READ_BACK_TRIES; t++) {
      back = await this.read(n, i, "skip");
      const s = (back.pr.state ?? "").toUpperCase();
      if (s === "MERGED" && back.pr.mergeCommit?.oid) break;
      if (m.code !== 0 && !m.timedOut) break;
      if (t < READ_BACK_TRIES - 1) await this.deps.sleep(READ_BACK_MS);
    }
    const commit = back.pr.mergeCommit?.oid ?? null;
    if ((back.pr.state ?? "").toUpperCase() === "MERGED" && commit) {
      this.done.set(n, `PR ${n} merged (merge commit ${commit.slice(0, 7)}).`);
      return this.item(
        n,
        { ...back, reasons: [] },
        "merged",
        { ...extra(), mergeMethod: method, mergeCommit: commit },
        `${retargetNote()} Merged (${method}) at ${
          head.slice(0, 7)
        }; merge commit ${commit.slice(0, 7)}.`.trim(),
      );
    }
    const why = m.code !== 0 && !m.timedOut
      ? `GitHub refused the merge: ${
        redact(m.stderr.trim()) || `exit code ${m.code}`
      }`
      : "Merge requested but not confirmed: it may still complete, so check the pull request before running merge again.";
    return this.item(
      n,
      {
        ...back,
        reasons: [
          ...back.reasons.filter((x) => x !== "It is already merged."),
          why,
        ],
      },
      "stopped",
      { ...extra(), mergeMethod: method, mergeCommit: null },
      `${retargetNote()} Stopped.`.trim(),
    );
  }
}

/** Report on, or with `merge` merge, the pull requests the inputs name. */
export async function runWith(
  input: RunInputs,
  allowedOwners: string,
  deps: Deps,
): Promise<Item[]> {
  const plan = checkInputs(input, allowedOwners);
  const run = new Run(plan, deps);
  return plan.merge ? await run.mergeTrain() : await run.report();
}
