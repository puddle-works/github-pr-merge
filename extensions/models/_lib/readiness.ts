/**
 * The pure part of github-pr-merge: checking the inputs, counting checks,
 * deciding whether a pull request is ready and why not, the one-line text,
 * and removing anything that looks like a token. No I/O here.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** How the base branch stands. */
export const BASE_STATES = [
  "default",
  "present",
  "merged",
  "moved",
  "merged-elsewhere",
  "deleted",
] as const;

/** What a run did to one pull request. */
export const ACTIONS = [
  "none",
  "retargeted",
  "merged",
  "stopped",
  "not reached",
] as const;

/** Check counts after duplicates are dropped. */
export const ChecksSchema = z.object({
  total: z.number().int(),
  passed: z.number().int(),
  failed: z.number().int(),
  pending: z.number().int(),
  skipped: z.number().int(),
});
/** Check counts. */
export type Checks = z.infer<typeof ChecksSchema>;

/** A failing job: its name, link and the end of its log. */
export const FailingJobSchema = z.object({
  name: z.string(),
  url: z.string(),
  logTail: z.string(),
});
/** A failing job. */
export type FailingJob = z.infer<typeof FailingJobSchema>;

/** One pull request in the result. */
export const ItemSchema = z.object({
  repo: z.string(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  state: z.string(),
  draft: z.boolean(),
  headSha: z.string(),
  baseBranch: z.string(),
  baseState: z.enum(BASE_STATES),
  baseMergedBy: z.number().int().nullable(),
  baseMergedInto: z.string().nullable(),
  defaultBranch: z.string(),
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  reviewDecision: z.string(),
  checks: ChecksSchema,
  failingJobs: z.array(FailingJobSchema),
  ready: z.boolean(),
  reasons: z.array(z.string()),
  action: z.enum(ACTIONS),
  retargetedTo: z.string().nullable(),
  mergeMethod: z.enum(["merge", "squash", "rebase"]).nullable(),
  mergeCommit: z.string().nullable(),
  text: z.string(),
  logTails: z.string(),
});
/** One pull request in the result. */
export type Item = z.infer<typeof ItemSchema>;

/** The text a PR with no checks gets, as agreed. */
export const NO_CHECKS = "No checks have run on this pull request.";

// ---------------------------------------------------------------- redaction

const TOKEN_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
];

const NAME = "(?:token|secret|password|passwd|api[_-]?key)";
const NAME_BEFORE = `${NAME}["']?\\s*[:=]\\s*`;
const OPTION_BEFORE = `--[\\w-]{0,40}${NAME}\\s+`;
const HEADER_BEFORE =
  `Authorization["']?\\s*[:=]\\s*["']?(?:Bearer|Basic|token)\\s+`;
/**
 * A secret's value, by what comes before it. That is only looked at, not
 * matched: in "token:", next line "password: x", the word "password:" is taken
 * for the value of "token:", and must still count as the name of x (ADR 0001).
 * All in one expression, so that each part sees the text as it came.
 */
const NAMED_VALUE = new RegExp(
  [
    // In quotes, after a name or an option: up to the closing quote, or to the
    // end of the line without it.
    `(?<=(?:${NAME_BEFORE}|${OPTION_BEFORE})(["']))(?:\\\\.|(?!\\1)[^\\n])+`,
    // x after a name, with "Bearer" or "Basic" before it or not.
    `(?=[^\\s"'])(?<=${NAME_BEFORE})(?:(?:Bearer|Basic)[ \\t]+)?[^\\s"']+`,
    // x after an option, unless it is the next option.
    `(?=[^\\s"'-])(?<=${OPTION_BEFORE})[^\\s"']+`,
    // x in an Authorization header.
    `(?=[^\\s"'])(?<=${HEADER_BEFORE})[^\\s"']+`,
    // 20 characters or more after Bearer, Basic or token.
    `(?=[A-Za-z0-9._~+/=-]{20})(?<=\\b(?:Bearer|Basic|token)\\s+)[^\\s"']+`,
    // 8 or more after Bearer or Basic, if one is a digit or "=": a title can
    // say "Basic authentication".
    `(?=[^\\s"'])(?<=\\b(?:Bearer|Basic)\\s+)(?=[^\\s"']*[\\d=])[^\\s"']{8,}`,
  ].join("|"),
  "gi",
);

/**
 * What a web address has before its host, up to the last "@": a password can
 * hold one. Or up to what was hidden, as a secret's name in the password takes
 * the rest of it, the "@" and the host for its value.
 */
const IN_ADDRESS = /:\/\/[^\s/]{1,500}(?:(@)|\[redacted\])/g;

/** Remove anything that looks like a token or a secret's value. SHAs stay. */
export function redact(text: string): string {
  // Named values first: a token's shape could take in the name after it.
  let out = text.replace(NAMED_VALUE, "[redacted]");
  for (const re of TOKEN_PATTERNS) out = out.replace(re, "[redacted]");
  // Last: before the names, it could hide a name and leave its value.
  return out.replace(IN_ADDRESS, "://[redacted]$1");
}

// ------------------------------------------------------------------- inputs

/** The run's inputs, as `run` receives them. */
export interface RunInputs {
  repo: string;
  number: number;
  merge: boolean;
  train: string;
  expectedHeads: string;
  waitMinutes: number;
}

/** The inputs once checked. */
export interface Plan {
  repo: string;
  numbers: number[];
  heads: Array<string | null>;
  merge: boolean;
  waitMinutes: number;
}

/** The longest wait a run may ask for, in minutes. */
export const MAX_WAIT_MINUTES = 180;

const REPO = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

/** Check the inputs before any gh call; throws a plain message on the first problem. */
export function checkInputs(input: RunInputs, allowedOwners: string): Plan {
  const m = input.repo.trim().match(REPO);
  if (!m || m[2] === "." || m[2] === "..") {
    throw new Error(`repo "${input.repo}" is not owner/name.`);
  }
  const owners = allowedOwners.split(",").map((o) => o.trim().toLowerCase())
    .filter((o) => o !== "");
  if (!owners.includes(m[1].toLowerCase())) {
    throw new Error(
      `${m[1]} is not in allowedOwners (${
        owners.join(", ") || "none set"
      }), so ${input.repo} is refused.`,
    );
  }
  if (!Number.isInteger(input.number) || input.number < 1) {
    throw new Error(`number must be a pull request number, 1 or more.`);
  }
  const numbers = [input.number];
  const train = input.train.trim();
  if (train !== "") {
    for (const part of train.split(",")) {
      const p = part.trim();
      if (!/^[1-9]\d{0,8}$/.test(p)) {
        throw new Error(
          `train must be pull request numbers separated by commas; "${p}" is not one.`,
        );
      }
      const n = Number(p);
      if (numbers.includes(n)) {
        throw new Error(`PR ${n} is in the train more than once.`);
      }
      numbers.push(n);
    }
  }
  const heads: Array<string | null> = numbers.map(() => null);
  const given = input.expectedHeads.trim();
  if (given !== "") {
    const parts = given.split(",").map((h) => h.trim());
    if (parts.length > numbers.length) {
      throw new Error(
        `expectedHeads has ${parts.length} entries for ${numbers.length} pull request(s).`,
      );
    }
    parts.forEach((h, i) => {
      if (h === "") return;
      if (!/^[0-9a-fA-F]{7,40}$/.test(h)) {
        throw new Error(
          `expectedHeads entry "${h}" is not a commit SHA (7 to 40 hex characters).`,
        );
      }
      heads[i] = h.toLowerCase();
    });
  }
  if (
    !Number.isInteger(input.waitMinutes) || input.waitMinutes < 0 ||
    input.waitMinutes > MAX_WAIT_MINUTES
  ) {
    throw new Error(
      `waitMinutes must be a whole number from 0 to ${MAX_WAIT_MINUTES}.`,
    );
  }
  return {
    repo: input.repo.trim(),
    numbers,
    heads,
    merge: input.merge,
    waitMinutes: input.waitMinutes,
  };
}

// ------------------------------------------------------------------- checks

/** One entry of gh's statusCheckRollup: a check run or a status context. */
export interface RollupEntry {
  __typename?: string;
  name?: string;
  workflowName?: string;
  status?: string;
  conclusion?: string;
  detailsUrl?: string;
  context?: string;
  state?: string;
  targetUrl?: string;
  startedAt?: string;
  completedAt?: string;
}

/** A failing check, with the Actions job id when it has one. */
export interface Failing {
  name: string;
  url: string;
  jobId: string | null;
}

/** Check counts plus who is failing or pending. */
export interface CheckSummary {
  checks: Checks;
  failing: Failing[];
  pendingNames: string[];
}

const PASSED = new Set(["SUCCESS", "NEUTRAL"]);

function isStatus(e: RollupEntry): boolean {
  return e.__typename === "StatusContext" ||
    (e.context !== undefined && e.name === undefined);
}

/** Count the checks, keeping only the latest run of each one. */
export function summariseChecks(
  rollup: RollupEntry[] | null | undefined,
): CheckSummary {
  const latest = new Map<string, RollupEntry>();
  for (const e of rollup ?? []) {
    const key = isStatus(e)
      ? `status:${e.context ?? ""}`
      : `run:${e.workflowName ?? ""}/${e.name ?? ""}`;
    const prev = latest.get(key);
    const at = (x: RollupEntry) => x.startedAt ?? x.completedAt ?? "";
    if (!prev || at(e) >= at(prev)) latest.set(key, e);
  }
  const checks: Checks = {
    total: 0,
    passed: 0,
    failed: 0,
    pending: 0,
    skipped: 0,
  };
  const failing: Failing[] = [];
  const pendingNames: string[] = [];
  for (const e of latest.values()) {
    checks.total++;
    if (isStatus(e)) {
      const name = e.context ?? "status";
      const s = (e.state ?? "").toUpperCase();
      if (s === "SUCCESS") checks.passed++;
      else if (s === "PENDING" || s === "EXPECTED" || s === "") {
        checks.pending++;
        pendingNames.push(name);
      } else {
        checks.failed++;
        failing.push({ name, url: e.targetUrl ?? "", jobId: null });
      }
      continue;
    }
    const name = e.name ?? "check";
    if ((e.status ?? "").toUpperCase() !== "COMPLETED") {
      checks.pending++;
      pendingNames.push(name);
      continue;
    }
    const c = (e.conclusion ?? "").toUpperCase();
    if (PASSED.has(c)) checks.passed++;
    else if (c === "SKIPPED") checks.skipped++;
    else {
      checks.failed++;
      const url = e.detailsUrl ?? "";
      const job = url.match(/\/actions\/runs\/\d+\/job\/(\d+)/);
      failing.push({ name, url, jobId: job ? job[1] : null });
    }
  }
  return { checks, failing, pendingNames };
}

/** The last `lines` lines of a job log, without timestamps or colour codes. */
export function logTail(log: string, lines = 20): string {
  const out = log.split("\n")
    .map((l) =>
      l.replace(/\r$/, "")
        // deno-lint-ignore no-control-regex
        .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
        // OSC (title, clipboard, links), then any other control byte but tab.
        // deno-lint-ignore no-control-regex
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
        // deno-lint-ignore no-control-regex
        .replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, "")
        .replace(/^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z ?/, "")
    )
    .filter((l) => l.trim() !== "");
  // One line more is read, as it can be the name of the first value kept.
  return redact(out.slice(-lines - 1).join("\n")).split("\n").slice(-lines)
    .join("\n");
}

// -------------------------------------------------------------- readiness

/** The pull request fields the judgement reads, from `gh pr view --json`. */
export interface PrView {
  number: number;
  title?: string;
  url?: string;
  state?: string;
  isDraft?: boolean;
  headRefOid?: string;
  headRefName?: string;
  baseRefName?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  reviewDecision?: string | null;
  statusCheckRollup?: RollupEntry[] | null;
  mergeCommit?: { oid?: string } | null;
}

/** How the base stands, worked out from GitHub. */
export interface Base {
  state: (typeof BASE_STATES)[number];
  mergedBy: number | null;
  mergedInto: string | null;
  /** Retargeting to the default branch is allowed (merged into it, or deleted after that). */
  retargetable: boolean;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Why a pull request is not ready to merge; empty when it is. */
export function reasonsNotReady(
  pr: PrView,
  checks: CheckSummary,
  base: Base,
  defaultBranch: string,
  expectedHead: string | null,
): string[] {
  const reasons: string[] = [];
  const add = (r: string) => {
    if (!reasons.includes(r)) reasons.push(r);
  };
  const state = (pr.state ?? "").toUpperCase();
  if (state === "MERGED") return ["It is already merged."];
  if (state === "CLOSED") add("It was closed without merging.");
  if (pr.isDraft) add("It is a draft.");
  const c = checks.checks;
  if (c.total === 0) add(NO_CHECKS);
  else if (c.passed === 0 && c.failed === 0 && c.pending === 0) {
    add("No check has passed; every check was skipped.");
  }
  if (c.failed > 0) {
    add(
      `${plural(c.failed, "check", "checks")} failed: ${
        checks.failing.map((f) => f.name).join(", ")
      }.`,
    );
  }
  if (c.pending > 0) {
    add(
      `${plural(c.pending, "check", "checks")} still running: ${
        checks.pendingNames.join(", ")
      }.`,
    );
  }
  const mergeable = (pr.mergeable ?? "").toUpperCase();
  const mss = (pr.mergeStateStatus ?? "").toUpperCase();
  if (mergeable === "CONFLICTING" || mss === "DIRTY") {
    add("It has merge conflicts.");
  } else if (mergeable !== "MERGEABLE" || mss === "UNKNOWN" || mss === "") {
    add("GitHub is still working out whether it can be merged.");
  }
  if (mss === "BEHIND") {
    add(`Its branch is behind ${pr.baseRefName ?? "its base"}.`);
  } else if (mss === "BLOCKED") add("Branch protection blocks the merge.");
  else if (mss === "UNSTABLE" && c.failed === 0) {
    add("GitHub reports a failing check.");
  } else if (
    !["CLEAN", "HAS_HOOKS", "DIRTY", "DRAFT", "UNKNOWN", "UNSTABLE", ""]
      .includes(mss)
  ) add(`GitHub reports its merge state as ${mss}.`);
  if (mss === "DRAFT") add("It is a draft.");
  const review = (pr.reviewDecision ?? "").toUpperCase();
  if (review === "CHANGES_REQUESTED") add("Changes were requested in review.");
  if (review === "REVIEW_REQUIRED") add("A review is required.");
  const b = pr.baseRefName ?? "";
  const by = base.mergedBy === null ? "" : ` (PR ${base.mergedBy})`;
  if (base.state === "merged") {
    add(
      `Its base ${b} has merged${by}: retarget it to ${defaultBranch} first.`,
    );
  } else if (base.state === "moved") {
    add(`Its base ${b} has commits not in ${defaultBranch}.`);
  } else if (base.state === "merged-elsewhere") {
    add(
      `Its base ${b} was merged into ${base.mergedInto}, not ${defaultBranch}.`,
    );
  } else if (base.state === "deleted") {
    add(
      base.retargetable
        ? `Its base ${b} has merged${by} and was deleted: retarget it to ${defaultBranch} first.`
        : `Its base ${b} was deleted without being merged.`,
    );
  }
  const head = (pr.headRefOid ?? "").toLowerCase();
  if (expectedHead !== null && !head.startsWith(expectedHead)) {
    add(
      `Its head is ${head.slice(0, 7)}, not the ${expectedHead} you reviewed.`,
    );
  }
  return reasons;
}

/** The one-line answer for an item, before the action is added. */
export function describe(item: Omit<Item, "text" | "logTails">): string {
  const c = item.checks;
  const failed = c.failed > 0
    ? `${c.failed} failed (${item.failingJobs.map((j) => j.name).join(", ")})`
    : "0 failed";
  const parts = [`${c.passed} passed`, failed, `${c.pending} pending`];
  if (c.skipped > 0) parts.push(`${c.skipped} skipped`);
  const checks = c.total === 0 ? "none" : parts.join(", ");
  const verdict = item.action === "merged"
    ? "merged by this run."
    : item.state === "MERGED"
    ? `already merged${
      item.mergeCommit ? ` (merge commit ${item.mergeCommit.slice(0, 7)})` : ""
    }.`
    : item.ready
    ? "ready to merge."
    : `not ready. ${item.reasons.join(" ")}`;
  const review = item.reviewDecision === ""
    ? "none"
    : item.reviewDecision.toLowerCase().replace(/_/g, " ");
  const base = item.baseState === "default"
    ? `base ${item.baseBranch} (default branch)`
    : `base ${item.baseBranch} (${item.baseState})`;
  const title = item.title ? ` "${item.title}"` : "";
  return `PR ${item.number} in ${item.repo}${title}: ${verdict} Checks: ${checks}; head ${
    item.headSha.slice(0, 7)
  }; mergeable: ${item.mergeable} (${item.mergeStateStatus}); review: ${review}; ${base}.`;
}

/** The failing jobs' log tails as lines for the recipe: "" when there are none. */
export function formatLogTails(jobs: FailingJob[]): string {
  return jobs.map((j) =>
    `\n  ${j.name}${j.url ? ` (${j.url})` : ""}:\n` +
    j.logTail.split("\n").map((l) => `    ${l}`).join("\n")
  ).join("");
}
