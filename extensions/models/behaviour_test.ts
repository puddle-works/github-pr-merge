/**
 * Tests of github-pr-merge's behaviour: `run` with a scripted fake `gh`, a
 * fake clock and fake sleep. The pull request fixtures in `testdata/` are real
 * `gh pr view --json …` and `gh repo view --json …` output; other cases are
 * those files with fields changed.
 *
 * Run with: make test
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1";
import { type Deps, type Item, run } from "./github_pr_merge.ts";
import type { GhResult } from "./_lib/gh.ts";
import { makeRealGh } from "./_lib/gh.ts";
import { logTail, redact } from "./_lib/readiness.ts";

// ---------------------------------------------------------------- fixtures

const testdata = new URL("../../testdata/", import.meta.url);
function fixture(name: string): Record<string, unknown> {
  return JSON.parse(Deno.readTextFileSync(new URL(name, testdata)));
}
const PR159 = fixture("factory-159.pr.json");
const PR102 = fixture("rave-swamp-102.pr.json");
const REPO = fixture("factory.repo.json");

type Check = Record<string, unknown>;
const rollup102 = PR102.statusCheckRollup as Check[];

/** A passing check run, shaped like the fixtures'. */
function passing(name: string, startedAt = "2026-12-01T10:00:00Z"): Check {
  return {
    __typename: "CheckRun",
    name,
    workflowName: "ci",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    startedAt,
    completedAt: startedAt.replace("10:00:00", "10:05:00"),
    detailsUrl:
      "https://github.com/puddle-works/demo/actions/runs/1000/job/2000",
  };
}

const HEAD = "a1168fbf795a0ba2e952b17216d15db2fef1c3a3";

/** An open, mergeable pull request whose checks all passed (from #102). */
function openPr(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...PR102,
    state: "OPEN",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    mergeCommit: null,
    statusCheckRollup: rollup102.map((c) => ({ ...c, conclusion: "SUCCESS" })),
    ...over,
  };
}

// ------------------------------------------------------------ fake gh, clock

type Reply = GhResult | Record<string, unknown> | unknown[] | string;
type Route = [RegExp, (cmd: string, t: number) => Reply];

function ok(out: unknown): GhResult {
  return {
    code: 0,
    stdout: typeof out === "string" ? out : JSON.stringify(out),
    stderr: "",
    timedOut: false,
  };
}
function fail(stderr: string, code = 1): GhResult {
  return { code, stdout: "", stderr, timedOut: false };
}
function isResult(r: Reply): r is GhResult {
  return typeof r === "object" && r !== null && "timedOut" in r;
}

/** A fake gh: the first route whose pattern matches the joined args replies. */
function fake(routes: Route[]) {
  let t = 0;
  const calls: string[] = [];
  const deps: Deps = {
    gh: (args) => {
      const cmd = args.join(" ");
      calls.push(cmd);
      for (const [re, reply] of routes) {
        if (re.test(cmd)) {
          const r = reply(cmd, t);
          return Promise.resolve(isResult(r) ? r : ok(r));
        }
      }
      throw new Error(`fake gh has no route for: gh ${cmd}`);
    },
    sleep: (ms) => {
      t += ms;
      return Promise.resolve();
    },
    now: () => 1_765_000_000_000 + t,
  };
  return { deps, calls, elapsed: () => t };
}

const SETTINGS = { allowedOwners: "puddle-works,mesgme" };
const R = "puddle-works/demo";

function args(over: Record<string, unknown> = {}) {
  return {
    repo: R,
    number: 7,
    merge: false,
    train: "",
    expectedHeads: "",
    waitMinutes: 30,
    ...over,
  };
}

/** Routes for one repo: repo view, and a base on the default branch. */
function repoRoutes(repo: Record<string, unknown> = REPO): Route[] {
  return [[/^repo view /, () => repo]];
}
function prRoute(n: number, pr: () => Record<string, unknown>): Route {
  return [new RegExp(`^pr view ${n} `), () => pr()];
}
const WRITE =
  /^(pr (edit|merge|close|ready|review|comment)|api .*(-X|--method))/;
function writes(calls: string[]): string[] {
  return calls.filter((c) => WRITE.test(c));
}

// ------------------------------------------------------------------ AC1, AC2

Deno.test("AC1: PR 159 in puddle-works/puddleworks-factory is reported with checks, head, mergeability, review, base and verdict", async () => {
  const f = fake([
    ...repoRoutes(),
    [/^pr view 159 -R puddle-works\/puddleworks-factory /, () => PR159],
  ]);
  const items = await run(
    args({ repo: "puddle-works/puddleworks-factory", number: 159 }),
    SETTINGS,
    f.deps,
  );
  assertEquals(items.length, 1);
  const it = items[0];
  assertEquals(it.number, 159);
  assertEquals(it.state, "MERGED");
  assertEquals(it.headSha, PR159.headRefOid);
  assertEquals(it.checks, {
    total: 1,
    passed: 1,
    failed: 0,
    pending: 0,
    skipped: 0,
  });
  assertEquals(it.mergeable, "UNKNOWN");
  assertEquals(it.reviewDecision, "");
  assertEquals(it.baseBranch, "main");
  assertEquals(it.baseState, "default");
  assertEquals(it.ready, false);
  assertEquals(it.mergeCommit, "7d07bc0e06327cf56fcfac2d040c08701edb36d8");
  assertEquals(it.action, "none");
  assertStringIncludes(it.text, "PR 159 in puddle-works/puddleworks-factory");
  assertStringIncludes(it.text, "already merged");
  assertStringIncludes(it.text, "dba066c");
  assertStringIncludes(it.text, "1 passed");
  assertStringIncludes(it.text, "review: none");
  assertStringIncludes(it.text, "base main");
  // A merged PR is not read again for mergeability, and no log is fetched.
  assertEquals(f.calls.filter((c) => c.startsWith("pr view")).length, 1);
  assertEquals(writes(f.calls), []);
});

Deno.test("AC1: an open PR with a failing job reports the job's name, link and redacted log tail", async () => {
  const token = "ghp_" + "A".repeat(36);
  const log = [
    ...Array.from(
      { length: 30 },
      (_, i) =>
        `2026-12-01T10:00:${String(i).padStart(2, "0")}.1234567Z line ${i}`,
    ),
    `2026-12-01T10:00:59.0000000Z using ${token} to fetch`,
    "",
  ].join("\n");
  const rollup = rollup102.map((c) =>
    c.name === "cve-scan" ? c : { ...c, conclusion: "SUCCESS" }
  );
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ statusCheckRollup: rollup })),
    [
      /^api (--allow-escape-sequences )?repos\/puddle-works\/demo\/actions\/jobs\/\d+\/logs$/,
      () => log,
    ],
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.ready, false);
  assertEquals(it.checks.failed, 1);
  assertEquals(it.checks.passed, 12);
  assertEquals(it.failingJobs.length, 1);
  assertEquals(it.failingJobs[0].name, "cve-scan");
  assertMatch(it.failingJobs[0].url, /\/actions\/runs\/\d+\/job\/\d+$/);
  const tail = it.failingJobs[0].logTail.split("\n");
  assertEquals(tail.length, 20);
  assertEquals(tail[0], "line 11");
  assertEquals(tail[19], "using [redacted] to fetch");
  assert(!JSON.stringify(it).includes(token), "the token is not recorded");
  assert(it.reasons.some((r) => r.includes("1 check failed: cve-scan")));
  assertStringIncludes(it.logTails, "cve-scan");
  assertStringIncludes(it.logTails, "using [redacted] to fetch");
  assert(it.logTails.startsWith("\n"));
});

Deno.test("AC2: PR 102 in mesgme/rave-swamp is reported the same way, with its three failing jobs", async () => {
  const f = fake([
    ...repoRoutes(fixture("rave-swamp.repo.json")),
    [/^pr view 102 -R mesgme\/rave-swamp /, () => PR102],
  ]);
  const [it] = await run(
    args({ repo: "mesgme/rave-swamp", number: 102 }),
    SETTINGS,
    f.deps,
  );
  assertEquals(it.repo, "mesgme/rave-swamp");
  assertEquals(it.state, "MERGED");
  assertEquals(it.headSha, HEAD);
  assertEquals(it.checks, {
    total: 13,
    passed: 10,
    failed: 3,
    pending: 0,
    skipped: 0,
  });
  assertEquals(it.failingJobs.map((j) => j.name).sort(), [
    "cve-scan",
    "swamp-models",
    "swamp-workflows",
  ]);
  // Merged: no log fetched, so the recipe stays fast.
  assertEquals(it.failingJobs[0].logTail, "log not fetched: already merged");
  assertEquals(it.ready, false);
  assertEquals(it.mergeCommit, "5c3b77484aa5e26dd5a7b2d573b99a8fbd1581f7");
  assertStringIncludes(it.text, "PR 102 in mesgme/rave-swamp");
  assertStringIncludes(
    it.text,
    "3 failed (cve-scan, swamp-models, swamp-workflows)",
  );
  assertEquals(writes(f.calls), []);
});

Deno.test("AC1: an open PR whose checks passed and that GitHub can merge is ready", async () => {
  const f = fake([...repoRoutes(), prRoute(7, () => openPr())]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.ready, true);
  assertEquals(it.reasons, []);
  assertStringIncludes(it.text, "ready to merge");
  assertEquals(it.logTails, "");
});

Deno.test("AC1: a failed log fetch keeps the job with 'log not available'", async () => {
  const rollup = rollup102.map((c) =>
    c.name === "cve-scan" ? c : { ...c, conclusion: "SUCCESS" }
  );
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ statusCheckRollup: rollup })),
    [/\/logs$/, () => fail("HTTP 410: Gone")],
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.failingJobs[0].logTail, "log not available");
});

Deno.test("AC1: in a report, log fetches stop at one deadline about 5 s after the start", async () => {
  const rollup = rollup102.map((c) =>
    c.name === "cve-scan" ? c : { ...c, conclusion: "SUCCESS" }
  );
  const seen: number[] = [];
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ statusCheckRollup: rollup })),
    [/\/logs$/, () => ok("x")],
  ]);
  const gh = f.deps.gh;
  f.deps.gh = (a, o) => {
    if (a.join(" ").endsWith("/logs")) seen.push(o?.timeoutMs ?? -1);
    return gh(a, o);
  };
  await run(args(), SETTINGS, f.deps);
  assertEquals(seen.length, 1);
  assert(seen[0] > 0 && seen[0] <= 5000, `log limit ${seen[0]}`);
});

Deno.test("AC1: an UNKNOWN mergeability on an open PR is read once more in a report, then said plainly", async () => {
  const f = fake([
    ...repoRoutes(),
    prRoute(
      7,
      () => openPr({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }),
    ),
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(f.calls.filter((c) => c.startsWith("pr view")).length, 2);
  assertEquals(it.ready, false);
  assert(
    it.reasons.includes(
      "GitHub is still working out whether it can be merged.",
    ),
  );
});

for (
  const [what, over, reason] of [
    ["a draft", { isDraft: true, mergeStateStatus: "DRAFT" }, "It is a draft."],
    [
      "conflicts",
      { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
      "It has merge conflicts.",
    ],
    ["behind", { mergeStateStatus: "BEHIND" }, "Its branch is behind main."],
    [
      "blocked",
      { mergeStateStatus: "BLOCKED" },
      "Branch protection blocks the merge.",
    ],
    [
      "changes requested",
      { reviewDecision: "CHANGES_REQUESTED" },
      "Changes were requested in review.",
    ],
    [
      "review required",
      { reviewDecision: "REVIEW_REQUIRED" },
      "A review is required.",
    ],
    ["closed", { state: "CLOSED" }, "It was closed without merging."],
  ] as Array<[string, Record<string, unknown>, string]>
) {
  Deno.test(`AC1: ${what} is not ready, with the reason`, async () => {
    const f = fake([...repoRoutes(), prRoute(7, () => openPr(over))]);
    const [it] = await run(args(), SETTINGS, f.deps);
    assertEquals(it.ready, false);
    assert(it.reasons.includes(reason), `${it.reasons}`);
    assertStringIncludes(it.text, reason);
  });
}

Deno.test("AC1: an approved review is reported", async () => {
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ reviewDecision: "APPROVED" })),
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.ready, true);
  assertStringIncludes(it.text, "review: approved");
});

Deno.test("AC1: an expectedHeads prefix matches the head, and a different one does not", async () => {
  const f = fake([...repoRoutes(), prRoute(7, () => openPr())]);
  const [good] = await run(
    args({ expectedHeads: HEAD.slice(0, 7).toUpperCase() }),
    SETTINGS,
    f.deps,
  );
  assertEquals(good.ready, true);
  const [bad] = await run(args({ expectedHeads: "0db4e25" }), SETTINGS, f.deps);
  assertEquals(bad.ready, false);
  assert(
    bad.reasons.includes(
      `Its head is ${HEAD.slice(0, 7)}, not the 0db4e25 you reviewed.`,
    ),
  );
});

Deno.test("AC1: one check run several times counts only its latest run", async () => {
  const old = {
    ...passing("test", "2026-12-01T09:00:00Z"),
    conclusion: "FAILURE",
  };
  const newer = passing("test", "2026-12-01T11:00:00Z");
  const status = {
    __typename: "StatusContext",
    context: "ci/legacy",
    state: "SUCCESS",
    targetUrl: "https://ci.example/1",
    startedAt: "2026-12-01T10:00:00Z",
  };
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ statusCheckRollup: [old, newer, status] })),
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.checks, {
    total: 2,
    passed: 2,
    failed: 0,
    pending: 0,
    skipped: 0,
  });
  assertEquals(it.ready, true);
});

Deno.test("AC1: a failing status context is named with its link and no log", async () => {
  const status = {
    __typename: "StatusContext",
    context: "ci/legacy",
    state: "FAILURE",
    targetUrl: "https://ci.example/1",
    startedAt: "2026-12-01T10:00:00Z",
  };
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ statusCheckRollup: [passing("t"), status] })),
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.failingJobs, [{
    name: "ci/legacy",
    url: "https://ci.example/1",
    logTail: "no log: not a GitHub Actions job",
  }]);
});

Deno.test("AC1: pending checks are not ready in a report, which does not wait", async () => {
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () =>
      openPr({
        statusCheckRollup: [{
          ...passing("t"),
          status: "IN_PROGRESS",
          conclusion: "",
        }],
      })),
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.ready, false);
  assert(it.reasons.includes("1 check still running: t."));
  assertEquals(f.elapsed() < 5000, true);
});

Deno.test("AC1: when every check was skipped, it is not ready", async () => {
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () =>
      openPr({
        statusCheckRollup: rollup102.map((c) => ({
          ...c,
          conclusion: "SKIPPED",
        })),
      })),
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.ready, false);
  assert(it.reasons.includes("No check has passed; every check was skipped."));
});

// --------------------------------------------------------------------- AC3

Deno.test("AC3: a PR with no checks says 'No checks have run on this pull request.'", async () => {
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ statusCheckRollup: [] })),
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.ready, false);
  assertEquals(it.checks.total, 0);
  assertStringIncludes(it.text, "No checks have run on this pull request.");
});

Deno.test("AC3: with merge, a PR with no checks is not merged", async () => {
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ statusCheckRollup: [] })),
  ]);
  const [it] = await run(
    args({ merge: true, waitMinutes: 0 }),
    SETTINGS,
    f.deps,
  );
  assertEquals(it.action, "stopped");
  assertEquals(writes(f.calls), []);
});

// ------------------------------------------------------------- base states

/** Routes for a PR based on `base`, with the branch and merged-PR answers given. */
function stacked(
  base: string,
  branch: Reply,
  merged: unknown[],
  aheadBy = "3",
): Route[] {
  return [
    ...repoRoutes(),
    [
      new RegExp(`^api repos/puddle-works/demo/branches/${base}$`),
      () => branch,
    ],
    [
      new RegExp(`^pr list -R ${R} --head ${base} --state merged `),
      () => merged,
    ],
    [
      new RegExp(`^api repos/puddle-works/demo/compare/main\\.\\.\\.${base} `),
      () => aheadBy,
    ],
  ];
}
const NOT_FOUND = fail("gh: Branch not found (HTTP 404)");
const TIP = "b".repeat(40);
const branch = (protectedBranch = false) => ({
  name: "feat-a",
  commit: { sha: TIP },
  protected: protectedBranch,
});

for (
  const [what, routes, state, reason] of [
    [
      "a base merged into main at its tip is merged",
      stacked("feat-a", branch(), [{
        number: 5,
        headRefOid: TIP,
        baseRefName: "main",
      }]),
      "merged",
      "Its base feat-a has merged (PR 5): retarget it to main first.",
    ],
    [
      "a base merged then moved on is moved",
      stacked("feat-a", branch(), [{
        number: 5,
        headRefOid: "c".repeat(40),
        baseRefName: "main",
      }]),
      "moved",
      "Its base feat-a has commits not in main.",
    ],
    [
      "a base merged into another branch is not merged into main",
      stacked("feat-a", branch(), [{
        number: 5,
        headRefOid: TIP,
        baseRefName: "feat-b",
      }]),
      "merged-elsewhere",
      "Its base feat-a was merged into feat-b, not main.",
    ],
    [
      "a deleted base whose PR merged into main is deleted",
      stacked("feat-a", NOT_FOUND, [{
        number: 5,
        headRefOid: TIP,
        baseRefName: "main",
      }]),
      "deleted",
      "Its base feat-a has merged (PR 5) and was deleted: retarget it to main first.",
    ],
    [
      "a deleted base that never merged is deleted, not retargetable",
      stacked("feat-a", NOT_FOUND, []),
      "deleted",
      "Its base feat-a was deleted without being merged.",
    ],
  ] as Array<[string, Route[], string, string]>
) {
  Deno.test(`AC1: ${what}`, async () => {
    const f = fake([
      ...routes,
      prRoute(7, () => openPr({ baseRefName: "feat-a" })),
    ]);
    const [it] = await run(args(), SETTINGS, f.deps);
    assertEquals(it.baseState, state);
    assertEquals(it.ready, false);
    assert(it.reasons.includes(reason), `${it.reasons}`);
    assertEquals(writes(f.calls), []);
  });
}

Deno.test("AC1: a protected base is present whatever merged before it", async () => {
  const f = fake([
    ...stacked("feat-a", branch(true), [{
      number: 5,
      headRefOid: TIP,
      baseRefName: "main",
    }]),
    prRoute(7, () => openPr({ baseRefName: "feat-a" })),
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.baseState, "present");
  assertEquals(it.ready, true);
});

Deno.test("AC1: a base level with main and no merged PR is present, ready, and never retargeted", async () => {
  const f = fake([
    ...stacked("feat-a", branch(), [], "0"),
    prRoute(7, () => openPr({ baseRefName: "feat-a" })),
    [/^pr merge /, () => ok("")],
  ]);
  const [rep] = await run(args(), SETTINGS, f.deps);
  assertEquals(rep.baseState, "present");
  assertEquals(rep.ready, true);
  const g = fake([
    ...stacked("feat-a", branch(), [], "0"),
    prRoute(7, () => openPr({ baseRefName: "feat-a" })),
  ]);
  await run(args({ merge: true, waitMinutes: 0 }), SETTINGS, g.deps).catch(
    () => {},
  );
  assertEquals(g.calls.filter((c) => c.startsWith("pr edit")), []);
});

Deno.test("AC1: a base merged into main that is level with main counts as merged", async () => {
  const f = fake([
    ...stacked("feat-a", branch(), [{
      number: 5,
      headRefOid: "c".repeat(40),
      baseRefName: "main",
    }], "0"),
    prRoute(7, () => openPr({ baseRefName: "feat-a" })),
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  assertEquals(it.baseState, "merged");
  assertEquals(it.baseMergedBy, 5);
});

// --------------------------------------------------------------------- AC4

/** A PR that reads open and ready until merged, then merged with commit M. */
function mergeable(n: number, pr: Record<string, unknown> = {}) {
  let merged = false;
  const routes: Route[] = [
    [new RegExp(`^pr view ${n} `), () =>
      merged
        ? openPr({
          number: n,
          ...pr,
          state: "MERGED",
          mergeCommit: { oid: `${n}`.padStart(40, "e") },
        })
        : openPr({ number: n, ...pr })],
    [new RegExp(`^pr merge ${n} `), () => {
      merged = true;
      return ok("");
    }],
  ];
  return routes;
}

Deno.test("AC4: with merge, a ready PR is merged with its head pinned and the merge commit read back", async () => {
  const f = fake([...repoRoutes(), ...mergeable(7)]);
  const [it] = await run(args({ merge: true }), SETTINGS, f.deps);
  assertEquals(writes(f.calls), [
    `pr merge 7 -R ${R} --merge --match-head-commit ${HEAD}`,
  ]);
  assertEquals(it.action, "merged");
  assertEquals(it.mergeMethod, "merge");
  assertEquals(it.mergeCommit, "7".padStart(40, "e"));
  assertStringIncludes(it.text, "Merged");
  assertStringIncludes(it.text, "eeeeeee");
});

Deno.test("AC4: a short expectedHeads prefix still pins the full head", async () => {
  const f = fake([...repoRoutes(), ...mergeable(7)]);
  await run(
    args({ merge: true, expectedHeads: HEAD.slice(0, 7) }),
    SETTINGS,
    f.deps,
  );
  assertEquals(writes(f.calls), [
    `pr merge 7 -R ${R} --merge --match-head-commit ${HEAD}`,
  ]);
});

Deno.test("AC4: with merge, failed checks mean no merge", async () => {
  const rollup = [passing("a"), { ...passing("b"), conclusion: "FAILURE" }];
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ statusCheckRollup: rollup })),
    [/\/logs$/, () => ok("boom")],
  ]);
  const [it] = await run(args({ merge: true }), SETTINGS, f.deps);
  assertEquals(it.action, "stopped");
  assert(it.reasons.includes("1 check failed: b."));
  assertEquals(writes(f.calls), []);
});

Deno.test("AC4: with merge, a head that is not the one reviewed is not merged", async () => {
  const f = fake([...repoRoutes(), ...mergeable(7)]);
  const [it] = await run(
    args({ merge: true, expectedHeads: "0db4e25" }),
    SETTINGS,
    f.deps,
  );
  assertEquals(it.action, "stopped");
  assertEquals(writes(f.calls), []);
});

Deno.test("AC4: when GitHub refuses the merge (a newer push), it stops and says why", async () => {
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr()),
    [
      /^pr merge 7 /,
      () =>
        fail(
          "GraphQL: Head branch was modified. Review and try the merge again.",
        ),
    ],
  ]);
  const [it] = await run(args({ merge: true }), SETTINGS, f.deps);
  assertEquals(it.action, "stopped");
  assert(
    it.reasons.some((r) =>
      r.startsWith(
        "GitHub refused the merge: GraphQL: Head branch was modified",
      )
    ),
    `${it.reasons}`,
  );
  assertEquals(it.mergeCommit, null);
});

Deno.test("AC4: a merge GitHub accepts but does not confirm stops the run, saying it may still complete", async () => {
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr()),
    [/^pr merge 7 /, () => ok("")],
  ]);
  const [it] = await run(args({ merge: true }), SETTINGS, f.deps);
  assertEquals(it.action, "stopped");
  assert(
    it.reasons.some((r) => r.startsWith("Merge requested but not confirmed")),
  );
  assertStringIncludes(it.text, "may still complete");
});

Deno.test("AC4: a merge call that timed out but merged is read back as merged", async () => {
  let merged = false;
  const f = fake([
    ...repoRoutes(),
    prRoute(
      7,
      () =>
        merged
          ? openPr({ state: "MERGED", mergeCommit: { oid: "f".repeat(40) } })
          : openPr(),
    ),
    [/^pr merge 7 /, () => {
      merged = true;
      return { code: null, stdout: "", stderr: "", timedOut: true };
    }],
  ]);
  const [it] = await run(args({ merge: true }), SETTINGS, f.deps);
  assertEquals(it.action, "merged");
  assertEquals(it.mergeCommit, "f".repeat(40));
});

for (
  const [what, repo, flag] of [
    ["squash when merge commits are off", {
      mergeCommitAllowed: false,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
    }, "--squash"],
    ["rebase when only rebase is on", {
      mergeCommitAllowed: false,
      squashMergeAllowed: false,
      rebaseMergeAllowed: true,
    }, "--rebase"],
  ] as Array<[string, Record<string, unknown>, string]>
) {
  Deno.test(`AC4: ${what}`, async () => {
    const f = fake([
      ...repoRoutes({ defaultBranchRef: { name: "main" }, ...repo }),
      ...mergeable(7),
    ]);
    const [it] = await run(args({ merge: true }), SETTINGS, f.deps);
    assertEquals(writes(f.calls), [
      `pr merge 7 -R ${R} ${flag} --match-head-commit ${HEAD}`,
    ]);
    assertEquals(it.mergeMethod, flag.slice(2));
  });
}

Deno.test("AC4: pending checks are waited for, then the PR is merged", async () => {
  let merged = false;
  const f = fake([
    ...repoRoutes(),
    [/^pr view 7 /, (_c, t) => {
      if (merged) {
        return openPr({
          state: "MERGED",
          mergeCommit: { oid: "d".repeat(40) },
        });
      }
      const done = t >= 60_000;
      return openPr({
        statusCheckRollup: [
          done
            ? passing("t")
            : { ...passing("t"), status: "IN_PROGRESS", conclusion: "" },
        ],
      });
    }],
    [/^pr merge 7 /, (_c, t) => {
      assert(t >= 60_000, "merged before the checks finished");
      merged = true;
      return ok("");
    }],
  ]);
  const [it] = await run(
    args({ merge: true, waitMinutes: 5 }),
    SETTINGS,
    f.deps,
  );
  assertEquals(it.action, "merged");
});

Deno.test("AC4: checks still pending at the deadline stop the merge", async () => {
  const f = fake([
    ...repoRoutes(),
    prRoute(7, () =>
      openPr({
        statusCheckRollup: [{
          ...passing("t"),
          status: "QUEUED",
          conclusion: "",
        }],
      })),
  ]);
  const [it] = await run(
    args({ merge: true, waitMinutes: 2 }),
    SETTINGS,
    f.deps,
  );
  assertEquals(it.action, "stopped");
  assert(it.reasons.includes("1 check still running: t."));
  assert(f.elapsed() >= 120_000 && f.elapsed() <= 140_000, `${f.elapsed()}`);
  assertEquals(writes(f.calls), []);
});

// --------------------------------------------------------------------- AC5

Deno.test("AC5: a train merges in order and stops at the first PR that is not ready, naming it and why", async () => {
  const f = fake([
    ...repoRoutes(),
    ...mergeable(7),
    prRoute(
      8,
      () => openPr({ number: 8, reviewDecision: "CHANGES_REQUESTED" }),
    ),
    prRoute(9, () => openPr({ number: 9 })),
    [/^pr merge (8|9) /, () => ok("")],
  ]);
  const items = await run(
    args({ merge: true, train: "8, 9" }),
    SETTINGS,
    f.deps,
  );
  assertEquals(items.map((i) => [i.number, i.action]), [
    [7, "merged"],
    [8, "stopped"],
    [9, "not reached"],
  ]);
  assert(items[1].reasons.includes("Changes were requested in review."));
  assertStringIncludes(items[1].text, "Stopped");
  assertStringIncludes(items[2].text, "PR 8 stopped the train");
  assertEquals(writes(f.calls), [
    `pr merge 7 -R ${R} --merge --match-head-commit ${HEAD}`,
  ]);
});

Deno.test("AC5: an already merged PR in a train is passed over and the train goes on", async () => {
  const f = fake([
    ...repoRoutes(),
    prRoute(
      7,
      () => openPr({ state: "MERGED", mergeCommit: { oid: "a".repeat(40) } }),
    ),
    ...mergeable(8),
  ]);
  const items = await run(args({ merge: true, train: "8" }), SETTINGS, f.deps);
  assertEquals(items.map((i) => i.action), ["none", "merged"]);
});

Deno.test("AC5: a stacked PR whose base merged is retargeted to main, then merged", async () => {
  let base = "feat-a";
  let merged = false;
  const f = fake([
    ...stacked("feat-a", branch(), [{
      number: 5,
      headRefOid: TIP,
      baseRefName: "main",
    }]),
    [
      /^pr view 7 /,
      () =>
        merged
          ? openPr({
            baseRefName: base,
            state: "MERGED",
            mergeCommit: { oid: "9".repeat(40) },
          })
          : openPr({ baseRefName: base }),
    ],
    [/^pr edit 7 -R puddle-works\/demo --base main$/, () => {
      base = "main";
      return ok("");
    }],
    [/^pr merge 7 /, () => {
      merged = true;
      return ok("");
    }],
  ]);
  const [it] = await run(args({ merge: true }), SETTINGS, f.deps);
  assertEquals(writes(f.calls), [
    `pr edit 7 -R ${R} --base main`,
    `pr merge 7 -R ${R} --merge --match-head-commit ${HEAD}`,
  ]);
  assertEquals(it.action, "merged");
  assertEquals(it.retargetedTo, "main");
  assertStringIncludes(it.text, "Retargeted from feat-a to main");
});

Deno.test("AC5: after a retarget, checks the retarget starts are waited for before merging", async () => {
  let base = "feat-a";
  let retargetedAt = -1;
  let merged = false;
  const f = fake([
    ...stacked("feat-a", branch(), [{
      number: 5,
      headRefOid: TIP,
      baseRefName: "main",
    }]),
    [/^pr view 7 /, (_c, t) => {
      if (merged) {
        return openPr({
          state: "MERGED",
          mergeCommit: { oid: "9".repeat(40) },
        });
      }
      if (retargetedAt < 0) return openPr({ baseRefName: base });
      const since = t - retargetedAt;
      // Old SUCCESS rollup at first, then a new run starts, then it passes.
      if (since < 15_000) return openPr({ baseRefName: base });
      if (since < 90_000) {
        return openPr({
          baseRefName: base,
          statusCheckRollup: [{
            ...passing("t"),
            status: "IN_PROGRESS",
            conclusion: "",
          }],
        });
      }
      return openPr({ baseRefName: base, statusCheckRollup: [passing("t")] });
    }],
    [/^pr edit 7 /, (_c, t) => {
      base = "main";
      retargetedAt = t;
      return ok("");
    }],
    [/^pr merge 7 /, (_c, t) => {
      assert(t - retargetedAt >= 90_000, "merged before the new run finished");
      merged = true;
      return ok("");
    }],
  ]);
  const [it] = await run(args({ merge: true }), SETTINGS, f.deps);
  assertEquals(it.action, "merged");
});

Deno.test("AC5: a base merged into another branch is not retargeted and nothing is merged", async () => {
  const f = fake([
    ...stacked("feat-a", branch(), [{
      number: 5,
      headRefOid: TIP,
      baseRefName: "feat-b",
    }]),
    prRoute(7, () => openPr({ baseRefName: "feat-a" })),
  ]);
  const [it] = await run(
    args({ merge: true, waitMinutes: 0 }),
    SETTINGS,
    f.deps,
  );
  assertEquals(it.action, "stopped");
  assertEquals(writes(f.calls), []);
});

Deno.test("AC5: a base merged then moved on is not retargeted", async () => {
  const f = fake([
    ...stacked("feat-a", branch(), [{
      number: 5,
      headRefOid: "c".repeat(40),
      baseRefName: "main",
    }]),
    prRoute(7, () => openPr({ baseRefName: "feat-a" })),
  ]);
  const [it] = await run(
    args({ merge: true, waitMinutes: 0 }),
    SETTINGS,
    f.deps,
  );
  assertEquals(it.action, "stopped");
  assertEquals(writes(f.calls), []);
});

Deno.test("AC5: a train shares one deadline for the whole run", async () => {
  let merged7 = false;
  const f = fake([
    ...repoRoutes(),
    [
      /^pr view 7 /,
      (_c, t) =>
        merged7
          ? openPr({
            number: 7,
            state: "MERGED",
            mergeCommit: { oid: "7".repeat(40) },
          })
          : openPr({
            number: 7,
            statusCheckRollup: [
              t >= 50_000
                ? passing("t")
                : { ...passing("t"), status: "QUEUED", conclusion: "" },
            ],
          }),
    ],
    [/^pr merge 7 /, () => {
      merged7 = true;
      return ok("");
    }],
    prRoute(8, () =>
      openPr({
        number: 8,
        statusCheckRollup: [{
          ...passing("t"),
          status: "QUEUED",
          conclusion: "",
        }],
      })),
  ]);
  const items = await run(
    args({ merge: true, train: "8", waitMinutes: 1 }),
    SETTINGS,
    f.deps,
  );
  assertEquals(items.map((i) => i.action), ["merged", "stopped"]);
  assert(
    f.elapsed() <= 90_000,
    `waited ${f.elapsed()} ms, past the one deadline`,
  );
});

// --------------------------------------------------------------------- AC6

Deno.test("AC6: without merge, a single PR and a train with a gone base change nothing", async () => {
  const f = fake([
    ...stacked("feat-a", NOT_FOUND, [{
      number: 5,
      headRefOid: TIP,
      baseRefName: "main",
    }]),
    prRoute(7, () => openPr()),
    prRoute(8, () => openPr({ number: 8, baseRefName: "feat-a" })),
    prRoute(
      9,
      () =>
        openPr({
          number: 9,
          state: "MERGED",
          mergeCommit: { oid: "1".repeat(40) },
        }),
    ),
  ]);
  const one = await run(args(), SETTINGS, f.deps);
  const train = await run(args({ train: "8,9" }), SETTINGS, f.deps);
  assertEquals(one.map((i) => i.action), ["none"]);
  assertEquals(train.map((i) => i.action), ["none", "none", "none"]);
  assertEquals(train[1].baseState, "deleted");
  assertEquals(writes(f.calls), []);
  for (const c of f.calls) {
    assertMatch(
      c,
      /^(pr view|pr list|repo view|api repos\/[^ ]+( --jq [.\w]+)?$)/,
    );
  }
});

// ------------------------------------------------------------------ inputs

for (
  const [what, over, settings, message] of [
    [
      "an owner not allowed",
      { repo: "someone/else" },
      SETTINGS,
      "not in allowedOwners",
    ],
    [
      "a repo that is not owner/name",
      { repo: "puddle-works" },
      SETTINGS,
      "owner/name",
    ],
    ["a number below 1", { number: 0 }, SETTINGS, "number"],
    ["a train that is not numbers", { train: "8,x" }, SETTINGS, "train"],
    ["a train that repeats a PR", { train: "8,7" }, SETTINGS, "more than once"],
    [
      "expectedHeads that are not hex",
      { expectedHeads: "zzzzzzz" },
      SETTINGS,
      "expectedHeads",
    ],
    [
      "more expectedHeads than PRs",
      { expectedHeads: "abcdef1,abcdef2" },
      SETTINGS,
      "expectedHeads",
    ],
    ["waitMinutes over 180", { waitMinutes: 181 }, SETTINGS, "waitMinutes"],
    ["waitMinutes below 0", { waitMinutes: -1 }, SETTINGS, "waitMinutes"],
    [
      "empty allowedOwners",
      {},
      { allowedOwners: " , " },
      "not in allowedOwners",
    ],
  ] as Array<
    [string, Record<string, unknown>, { allowedOwners: string }, string]
  >
) {
  Deno.test(`inputs: ${what} is refused before any gh call`, async () => {
    const f = fake([]);
    await assertRejects(
      () => run(args(over), settings, f.deps),
      Error,
      message,
    );
    assertEquals(f.calls, []);
  });
}

Deno.test("inputs: owners are matched without regard to case", async () => {
  const f = fake([...repoRoutes(), [
    /^pr view 7 -R Puddle-Works\/demo /,
    () => openPr(),
  ]]);
  const items = await run(
    args({ repo: "Puddle-Works/demo" }),
    SETTINGS,
    f.deps,
  );
  assertEquals(items.length, 1);
});

Deno.test("gh failures throw a plain, redacted message, never an empty list", async () => {
  const pat = ["github", "pat", "B".repeat(40)].join("_");
  const f = fake([
    ...repoRoutes(),
    [/^pr view /, () => fail(`HTTP 401: Bad credentials (token ${pat})`)],
  ]);
  const err = await assertRejects(() => run(args(), SETTINGS, f.deps), Error);
  assertStringIncludes(err.message, "gh pr view failed");
  assert(!err.message.includes(pat));
});

Deno.test("a secret in the title, a retarget's error or GitHub's refusal is hidden", async () => {
  const leak = "bad password=hunter22 end";
  const hidden = "bad password=[redacted] end";
  const title = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ title: leak })),
  ]);
  const [read] = await run(args(), SETTINGS, title.deps);
  assertEquals(read.title, hidden);
  assert(!JSON.stringify(read).includes("hunter22"));

  const retarget = fake([
    ...stacked("feat-a", branch(), [{
      number: 5,
      headRefOid: TIP,
      baseRefName: "main",
    }]),
    prRoute(7, () => openPr({ baseRefName: "feat-a" })),
    [/^pr edit 7 /, () => fail(leak)],
  ]);
  const [stopped] = await run(args({ merge: true }), SETTINGS, retarget.deps);
  assert(
    stopped.reasons.includes(`Retarget to main failed: ${hidden}`),
    `${stopped.reasons}`,
  );
  assert(!JSON.stringify(stopped).includes("hunter22"));

  const refusal = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr()),
    [/^pr merge 7 /, () => fail(leak)],
  ]);
  const [refused] = await run(args({ merge: true }), SETTINGS, refusal.deps);
  assert(
    refused.reasons.includes(`GitHub refused the merge: ${hidden}`),
    `${refused.reasons}`,
  );
  assert(!JSON.stringify(refused).includes("hunter22"));
});

Deno.test("gh not signed in says how to sign in", async () => {
  const f = fake([
    [
      /^repo view /,
      () =>
        fail("To get started with GitHub CLI, please run:  gh auth login", 4),
    ],
    [/^pr view /, () => openPr()],
  ]);
  await assertRejects(
    () => run(args(), SETTINGS, f.deps),
    Error,
    "gh auth login",
  );
});

// --------------------------------------------------------------- redaction

Deno.test("redaction removes tokens, keeps SHAs and ordinary hyphenated words", () => {
  const sha = "dba066c36cd8464b897dfaf4f438e753923555dd";
  const cases: Array<[string, string]> = [
    ["ghp_" + "a".repeat(36), "[redacted]"],
    ["gho_" + "Z9".repeat(18), "[redacted]"],
    ["github_pat_" + "x_".repeat(20), "[redacted]"],
    ["AKIA" + "ABCDEFGHIJKLMNOP", "[redacted]"],
    ["xoxb-" + "1234567890-abc", "[redacted]"],
    ["sk-" + "q".repeat(24), "[redacted]"],
    [
      "Authorization: Bearer " + "t".repeat(30),
      "Authorization: Bearer [redacted]",
    ],
    ["pass" + "word=" + "hunter2".repeat(2), "pass" + "word=[redacted]"],
    ["API_KEY: abc123", "API_KEY: [redacted]"],
    [sha, sha],
    ["puddleworks-desk-build failed", "puddleworks-desk-build failed"],
    ["task-runner disk-full", "task-runner disk-full"],
    ["tokens = 5", "tokens = 5"],
  ];
  for (const [input, want] of cases) assertEquals(redact(input), want, input);
});

Deno.test("redaction: a name before another name doesn't leave that one's value readable", () => {
  for (
    const text of [
      "token:\npassword: hunter22secretXYZ",
      "token:\r\npassword: hunter22secretXYZ\r\n",
      "secret=\napi_key: hunter22secretXYZ",
      "token:\nDB_PASSWORD: hunter22secretXYZ",
      "token:\nsecret:\npassword: hunter22secretXYZ",
      'token:\npassword: "two hunter22secretXYZ words"',
      'token:\n"password": "two hunter22secretXYZ words"',
      'token:\n"password": hunter22secretXYZ',
      "invalid token: password: hunter22secretXYZ",
      "--token\n--password hunter22secretXYZ",
      "--token\npassword: hunter22secretXYZ",
      "--token password=\nhunter22secretXYZ",
      "token: Bearer hunter22secretXYZ",
      // The opening quote belongs to the second name's value.
      "secret=token='two hunter22secretXYZ words'",
      '--secret\ntoken="hunter22secretXYZ',
      "Bearer the-name-of-this-password: hunter22secretXYZ",
      "sk-learn-and-the-other-password: hunter22secretXYZ",
    ]
  ) {
    const kept = redact(text);
    assert(!kept.includes("hunter22"), JSON.stringify([text, kept]));
  }
});

Deno.test("redaction: values in quotes and after options go whole; other text stays", () => {
  for (
    const [text, kept] of [
      ["token:\npassword: hunter22secretXYZ", "token:\n[redacted] [redacted]"],
      ['password: "two words" end', 'password: "[redacted]" end'],
      ["DB_PASSWORD='two words' end", "DB_PASSWORD='[redacted]' end"],
      ['t --password "two words" --all', 't --password "[redacted]" --all'],
      ["t --db-token hunter2 --all", "t --db-token [redacted] --all"],
      // At most 40 characters before the word, as the README says.
      [
        `--${"x".repeat(40)}token hunter2`,
        `--${"x".repeat(40)}token [redacted]`,
      ],
      [`--${"x".repeat(41)}token hunter2`, `--${"x".repeat(41)}token hunter2`],
      // Tabs and line ends count as spaces.
      ["--password\n\thunter2 end", "--password\n\t[redacted] end"],
      ["password\n:\n\nhunter2 end", "password\n:\n\n[redacted] end"],
      [
        "Authorization: Bearer\tabc end",
        "Authorization: Bearer\t[redacted] end",
      ],
      ["Authorization: token\nabc end", "Authorization: token\n[redacted] end"],
      [
        "Authorization:\tBearer abc end",
        "Authorization:\tBearer [redacted] end",
      ],
      [
        "Authorization\n: token abc end",
        "Authorization\n: token [redacted] end",
      ],
      ["token: Bearer\thunter end", "token: [redacted] end"],
      ["Bearer\tabcdefg1 end", "Bearer\t[redacted] end"],
      [`token\n${"t".repeat(20)} end`, "token\n[redacted] end"],
      [
        "Authorization:\nBearer abc end",
        "Authorization:\nBearer [redacted] end",
      ],
      [
        "Authorization\t: token abc end",
        "Authorization\t: token [redacted] end",
      ],
      [`token\t${"t".repeat(20)} end`, "token\t[redacted] end"],
      ["Bearer\nabcdefg1 end", "Bearer\n[redacted] end"],
      ["password\t:\thunter2 end", "password\t:\t[redacted] end"],
      ["token: Bearer  hunter end", "token: [redacted] end"],
      // A line end can be two characters, and a header's sign needs no space.
      ["password\r\n:\r\nhunter2 end", "password\r\n:\r\n[redacted] end"],
      ["--password\r\nhunter2 end", "--password\r\n[redacted] end"],
      [
        "Authorization\r\n:\r\nBearer\r\nabc end",
        "Authorization\r\n:\r\nBearer\r\n[redacted] end",
      ],
      ["Authorization:Bearer abc end", "Authorization:Bearer [redacted] end"],
      [`token\r\n${"t".repeat(20)} end`, "token\r\n[redacted] end"],
      ["Bearer\r\nabcdefg1 end", "Bearer\r\n[redacted] end"],
      // Every sign that counts among the 20 characters.
      ["use token a0._~+/=-a0._~+/=-a0 end", "use token [redacted] end"],
      // Before the word in an option: letters, digits, "_" and "-" only.
      ["--db2_password hunter2 end", "--db2_password [redacted] end"],
      ["--db.password hunter2 end", "--db.password hunter2 end"],
      ["--auth:token hunter2 end", "--auth:token hunter2 end"],
      ["--db.password=hunter2 end", "--db.password=[redacted] end"],
      // A single quote, "=" or Basic where the lines above have the other one.
      ["'password': 'hunter2' end", "'password': '[redacted]' end"],
      [
        "'Authorization': 'Bearer abc' end",
        "'Authorization': 'Bearer [redacted]' end",
      ],
      ["Authorization=Bearer abc end", "Authorization=Bearer [redacted] end"],
      ["token: Basic abc end", "token: [redacted] end"],
      ["password: -hunter2 end", "password: [redacted] end"],
      ["--password ab=cd end", "--password [redacted] end"],
      ["Authorization: token 1abc end", "Authorization: token [redacted] end"],
      [`Basic ${"abcdefghij".repeat(2)} end`, "Basic [redacted] end"],
      [`key sk-${"a".repeat(20)} end`, "key [redacted] end"],
      [`key sk-${"abcdefghij_klmnopqrst"} end`, "key [redacted] end"],
      // The last "--" before the word counts.
      ["--db.--password hunter2 end", "--db.--password [redacted] end"],
      // Cut off before its closing quote.
      ['--password "hunter2', '--password "[redacted]'],
      ["--secret --all", "--secret --all"],
      ['the password "two words"', 'the password "two words"'],
      ['password: "" next', 'password: "" next'],
      ["the token\npassed: 12 tests", "the token\npassed: 12 tests"],
      ["Fix token-refresh: handle expiry", "Fix token-refresh: handle expiry"],
      // Hidden before this version too.
      ["password:\nhunter2\nnext", "password:\n[redacted]\nnext"],
      ["password: x", "password: [redacted]"],
      [
        "Bearer\npassword=abcdefghijklmnop;hunter2 end",
        "Bearer\n[redacted] end",
      ],
      ['token="x"', 'token="[redacted]"'],
      ["passwd: hunter2 end", "passwd: [redacted] end"],
      ["api-key=hunter2 end", "api-key=[redacted] end"],
      ["apikey: hunter2 end", "apikey: [redacted] end"],
    ]
  ) assertEquals(redact(text), kept);
});

Deno.test("redaction: a value goes whole when its quote isn't closed or is escaped, and in an address or header", () => {
  for (
    const [text, kept] of [
      ["password=\"two it's hunter22\nnext", 'password="[redacted]\nnext'],
      ["--token 'ab two hunter22\nnext", "--token '[redacted]\nnext"],
      ['password="ab\\"two hunter22" end', 'password="[redacted]" end'],
      // A Windows folder: its last sign isn't an escape, so more goes.
      [
        'password="C:\\" token="ab hunter22"',
        'password="[redacted]"[redacted]"',
      ],
      ["password=ab,hunter22;two end", "password=[redacted] end"],
      [
        "https://me:a@hunter22@example.com/x",
        "https://[redacted]@example.com/x",
      ],
      ["https://me:a!hunter22!b@localhost/x", "https://[redacted]@localhost/x"],
      // Another name in the address: its value goes too.
      [
        "https://a@password=b@hunter22",
        "https://[redacted]",
      ],
      [
        "see https://example.com/package/@std/assert",
        "see https://example.com/package/@std/assert",
      ],
      [
        "Authorization: Bearer hunter22 end",
        "Authorization: Bearer [redacted] end",
      ],
      [
        '"authorization": "token hunter22"',
        '"authorization": "token [redacted]"',
      ],
      [
        "Authorization: Basic hunter,x$y end",
        "Authorization: Basic [redacted] end",
      ],
      ["use Bearer hunter22, then", "use Bearer [redacted] then"],
      ["use Bearer hunter22 then", "use Bearer [redacted] then"],
      ["password: Bearer abc end", "password: [redacted] end"],
      [`use token ${"t".repeat(20)} then`, "use token [redacted] then"],
      [`use token ${"t".repeat(19)} then`, `use token ${"t".repeat(19)} then`],
      ["use Basic token=a,hunter22 then", "use Basic [redacted] then"],
      ["use Basic aHVudGVy= then", "use Basic [redacted] then"],
      // Words in a title, not values.
      ["Basic authentication support", "Basic authentication support"],
      ["Bearer hunter2 is short", "Bearer hunter2 is short"],
    ]
  ) assertEquals(redact(text), kept);
});

Deno.test("redaction: exactly the characters, lengths and edges that the rules name count", () => {
  const small = "abcdefghijklmnopqrstuvwxyz";
  const letters = small + small.toUpperCase();
  const digits = "0123456789";
  const word = `${letters}${digits}_`;
  const space = " \t\n\r\u00a0";
  const quote = "\"'";
  // Every printable ASCII character, the spaces above and a letter beyond z.
  const all = [
    ...Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)),
    ...space,
    "é",
  ];
  const H = "[redacted]";
  const a = (n: number) => "a".repeat(n);
  const wrong: string[] = [];
  const is = (text: string, want: string) => {
    const got = redact(text);
    if (got !== want) wrong.push(JSON.stringify({ text, got, want }));
  };
  const stays = (text: string) => is(text, text);
  /** `want` when `c` is one of `chars`, else the text as it came. */
  const iff = (chars: string, c: string, text: string, want: string) =>
    is(text, chars.includes(c) ? want : text);

  // Known tokens: how they start, what they hold and at least how much of it.
  const kinds: [string, string, number][] = [
    ...[..."pousr"].map((k): [string, string, number] => [
      `gh${k}_`,
      letters + digits,
      30,
    ]),
    ["github_pat_", word, 30],
    ...[..."abprs"].map((k): [string, string, number] => [
      `xox${k}-`,
      `${letters}${digits}-`,
      10,
    ]),
    ["sk-", `${word}-`, 20],
  ];
  for (const [start, chars, least] of kinds) {
    const token = start + a(least);
    for (const c of all) {
      iff(chars, c, start + c.repeat(least), H);
      is(`${token}${c}!`, chars.includes(c) ? `${H}!` : `${H}${c}!`);
      is(c + token, word.includes(c) ? c + token : c + H);
      iff(chars, c, `${start}${a(least - 1)}${c}`, H);
    }
    is(`${token} ${token}`, `${H} ${H}`);
    is(start + a(2000), H);
    stays(start + a(least - 1));
    stays(start.toUpperCase() + a(least));
  }
  const key = `AKIA${"A".repeat(16)}`;
  is(`${key} ${key}`, `${H} ${H}`);
  stays(`${key}A`);
  stays(`akia${"A".repeat(16)}`);

  for (const c of all) {
    iff("pousr", c, `gh${c}_${a(30)}`, H);
    iff("abprs", c, `xox${c}-${a(10)}`, H);
    iff(small.toUpperCase() + digits, c, `AKIA${c.repeat(16)}`, H);
    stays(`AKIA${"A".repeat(15)}${word.includes(c) ? "" : c}`);
    iff(
      small.toUpperCase() + digits,
      c,
      `AKIA${"A".repeat(8)}${c}${"A".repeat(7)}`,
      H,
    );
    is(`${key}${c}`, word.includes(c) ? `${key}${c}` : `${H}${c}`);
    is(`${c}${key}`, word.includes(c) ? `${c}${key}` : `${c}${H}`);

    /** What is left of a value in which `c` stands: a space or quote ends it. */
    const cut = (rest: string) =>
      (space + quote).includes(c) ? `${H}${c}${rest} end` : `${H} end`;
    /** The same, with `c` as the value's first character. */
    const first = (kept: string) =>
      space.includes(c)
        ? `${c}${H} end`
        : quote.includes(c)
        ? kept
        : `${H} end`;

    // A name, a quote or not, spaces, the sign, spaces, the value.
    is(`${c}password: hunter2 end`, `${c}password: ${H} end`);
    iff("_-", c, `api${c}key: hunter2 end`, `api${c}key: ${H} end`);
    is(
      `password${c}: hunter2 end`,
      ":=".includes(c)
        ? `password${c}${H} hunter2 end`
        : (space + quote).includes(c)
        ? `password${c}: ${H} end`
        : `password${c}: hunter2 end`,
    );
    iff(":=", c, `password${c}hunter2 end`, `password${c}${H} end`);
    is(`password:${c}hunter2 end`, `password:${first(`${c}${H}`)}`);
    is(`password:hunt${c}er2 end`, `password:${cut("er2")}`);
    for (const q of quote) {
      is(
        `password:${q}hunt${c}er2${q} end`,
        `password:${q}${H}${c === q || c === "\n" ? `${c}er2` : ""}${q} end`,
      );
      is(
        `password:${q}hunt\\${c}er2${q} end`,
        `password:${q}${H}${c === "\n" ? `${c}er2` : ""}${q} end`,
      );
    }
    // A sign that isn't a quote doesn't open a value in quotes.
    for (const before of ["password:", "--password "]) {
      if (c === "-" && before[0] === "-") {
        stays(`${before}- two words end`);
        stays(`${before}-"two words" end`);
        continue;
      }
      if (":=".includes(c) && before[0] === "-") {
        // Both the option's value and the sign after a name.
        is(`${before}${c} two words end`, `${before}${H} ${H} words end`);
        is(`${before}${c}"two words" end`, `${before}${H}"${H}" end`);
        continue;
      }
      is(
        `${before}${c} two words end`,
        before +
          (space.includes(c)
            ? `${c} ${H} words end`
            : quote.includes(c)
            ? `${c}${H}`
            : `${H} two words end`),
      );
      is(
        `${before}${c}"two words" end`,
        before +
          (space.includes(c)
            ? `${c}"${H}" end`
            : c === '"'
            ? '""two words" end'
            : c === "'"
            ? `'${H}`
            : `${H}"two words" end`),
      );
    }
    // "Bearer" or "Basic" there takes the next word on its line along.
    for (const kind of ["Bearer", "Basic"]) {
      is(
        `password:${kind}${c}abc end`,
        `password:${" \t".includes(c) ? `${H} end` : cut("abc")}`,
      );
      is(
        `password:${kind} ${c}abc end`,
        " \t".includes(c) || !(space + quote).includes(c)
          ? `password:${H} end`
          : `password:${H} ${c}abc end`,
      );
      is(`password:${kind} a${c}bc end`, `password:${cut("bc")}`);
      is(
        `password:${kind}${c} abc end`,
        `password:${H}${
          " \t".includes(c)
            ? ""
            : (space + quote).includes(c)
            ? `${c} abc`
            : " abc"
        } end`,
      );
    }

    // An option, spaces, the value.
    iff("-", c, `-${c}password hunter2 end`, `-${c}password ${H} end`);
    iff(`${word}-`, c, `--${c}password hunter2 end`, `--${c}password ${H} end`);
    iff(
      `${space}:=`,
      c,
      `--password${c}hunter2 end`,
      `--password${c}${H} end`,
    );
    is(
      `--password ${c}hunter2 end`,
      `--password ${c === "-" ? "-hunter2 end" : first(`${c}${H}`)}`,
    );
    is(`--password hunt${c}er2 end`, `--password ${cut("er2")}`);
    is(`${c}--password hunter2 end`, `${c}--password ${H} end`);
    is(`${c}--password "two words" end`, `${c}--password "${H}" end`);

    // A header, and the word after its Bearer, Basic or token.
    iff(
      space + quote,
      c,
      `Authorization${c}: Bearer abc end`,
      `Authorization${c}: Bearer ${H} end`,
    );
    iff(
      ":=",
      c,
      `Authorization${c}Bearer abc end`,
      `Authorization${c}Bearer ${H} end`,
    );
    iff(
      space + quote,
      c,
      `Authorization:${c}Bearer abc end`,
      `Authorization:${c}Bearer ${H} end`,
    );
    is(
      `${c}Authorization: Bearer abc end`,
      `${c}Authorization: Bearer ${H} end`,
    );
    for (const kind of ["Bearer", "Basic", "token"]) {
      const header = `Authorization:${kind}`;
      if (kind !== "token" || !":=".includes(c)) {
        iff(space, c, `${header}${c}abc end`, `${header}${c}${H} end`);
        is(
          `${header} ${c}abc end`,
          `${header} ${first(`${c}abc end`)}`,
        );
      }
      is(`${header} a${c}bc end`, `${header} ${cut("bc")}`);
      is(`${header} abc${c} end`, `${header} ${cut("")}`);
      // Elsewhere: 20 characters of these, after the whole word.
      const long = a(20);
      if (kind !== "token" || !":=".includes(c)) {
        iff(
          `${word}.~+/=-`,
          c,
          `${kind} ${c.repeat(20)} end`,
          `${kind} ${H} end`,
        );
        iff(space, c, `${kind}${c}${long} end`, `${kind}${c}${H} end`);
      }
      is(`${kind} ${long}${c}! end`, `${kind} ${cut("!")}`);
      is(
        `${c}${kind} ${long} end`,
        `${c}${kind} ${word.includes(c) ? long : H} end`,
      );
    }
    // Or 8 characters after Bearer or Basic, one of them a digit or "=".
    for (const kind of ["Bearer", "Basic"]) {
      iff(`${digits}=`, c, `${kind} abcdefg${c} end`, `${kind} ${H} end`);
      iff(`${digits}=`, c, `${kind} ${c}bcdefgh end`, `${kind} ${H} end`);
      iff(space, c, `${kind}${c}abcdefg1 end`, `${kind}${c}${H} end`);
      is(
        `${c}${kind} abcdefg1 end`,
        `${c}${kind} ${word.includes(c) ? "abcdefg1" : H} end`,
      );
      for (
        const text of [
          ...[`123456${c}8`, `${c}bcdefg1`, `abc${c}def1`],
          `abcdefgh${c}1`,
        ]
      ) {
        const whole = !(space + quote).includes(c);
        is(`${kind} ${text} end`, `${kind} ${whole ? H : text} end`);
      }
      is(`${kind} 1234567890${c}! end`, `${kind} ${cut("!")}`);
    }

    // A web address.
    is(
      `x://me${c}x@h end`,
      `${space}/`.includes(c) ? `x://me${c}x@h end` : `x://${H}@h end`,
    );
    iff("@", c, `x://me${c}h end`, `x://${H}${c}h end`);
    is(`x${c}://me@h end`, `x${c}://${H}@h end`);
    iff(":", c, `x${c}//me@h end`, `x${c}//${H}@h end`);
    iff("/", c, `x:${c}/me@h end`, `x:${c}/${H}@h end`);
    iff("/", c, `x:/${c}me@h end`, `x:/${c}${H}@h end`);
  }

  // The names, in capitals or not, with something before them or not.
  for (
    const name of [
      ...["token", "secret", "password", "passwd"],
      ...["api_key", "api-key", "apikey"],
    ]
  ) {
    for (const n of [name, name.toUpperCase(), `DB_${name}`, `my${name}`]) {
      is(`${n}: hunter2 end`, `${n}: ${H} end`);
      is(`${n}: "two words" end`, `${n}: "${H}" end`);
      is(`--${n} hunter2 end`, `--${n} ${H} end`);
      is(`--${n} "two words" end`, `--${n} "${H}" end`);
    }
    for (const q of quote) {
      is(`${q}${name}${q}: ${q}two words${q}`, `${q}${name}${q}: ${q}${H}${q}`);
      is(`${q}--${name} hunter2${q} end`, `${q}--${name} ${H}${q} end`);
    }
    // Not when the name goes on.
    for (const n of [`${name}s`, `${name}_prod`, `${name}-file`]) {
      stays(`${n}: hunter2 end`);
      stays(`--${n} hunter2 end`);
    }
  }
  for (
    const name of [
      ...["key", "pass", "pwd", "credential", "auth", "passphrase", "cookie"],
      ...["toke", "secre", "passwor", "apike", "pa\u017f\u017fword"],
    ]
  ) {
    stays(`${name}: hunter2 end`);
    stays(`--${name} hunter2 end`);
  }
  for (const kind of ["bearer", "BASIC", "Token"]) {
    is(`AUTHORIZATION: ${kind} abc end`, `AUTHORIZATION: ${kind} ${H} end`);
    is(`${kind} ${a(20)} end`, `${kind} ${H} end`);
  }
  for (const kind of ["Digest", "Beare", "Bearers", "Basi", "Basics", "toke"]) {
    stays(`Authorization: ${kind} abc end`);
    stays(`${kind} ${a(20)} end`);
    is(`password: ${kind} abc end`, `password: ${H} abc end`);
  }
  stays("Authorizatio: Bearer abc end");
  stays("Authorizations: Bearer abc end");
  // Only one quote on each side of the sign.
  stays('password"": hunter2 end');
  stays('Authorization"": Bearer abc end');
  stays('Authorization: ""Bearer abc end');
  is("password: token abc end", `password: ${H} abc end`);
  is("password: Bearer Basic abc end", `password: ${H} abc end`);
  is('--password::"two words" end', `--password:${H}"two words" end`);
  stays("api__key: hunter2 end");
  for (const q of quote) {
    for (const kind of ["Bearer", "Basic", "token"]) {
      is(
        `Authorization: ${q}${kind} abc${q} end`,
        `Authorization: ${q}${kind} ${H}${q} end`,
      );
    }
  }
  // Of two backslashes before a quote, the first belongs to the second.
  is('password: "ab\\\\" cd" end', `password: "${H}" cd" end`);

  // No limit on the spaces, nor on a value's length.
  const wide = " ".repeat(2000);
  is(`password${wide}:${wide}hunter2 end`, `password${wide}:${wide}${H} end`);
  is(`password: Bearer${wide}abc end`, `password: ${H} end`);
  is(`--password${wide}hunter2 end`, `--password${wide}${H} end`);
  is(
    `Authorization${wide}:${wide}Bearer${wide}abc end`,
    `Authorization${wide}:${wide}Bearer${wide}${H} end`,
  );
  is(`token${wide}${a(20)} end`, `token${wide}${H} end`);
  is(`Bearer${wide}abcdefg1 end`, `Bearer${wide}${H} end`);
  const huge = a(2000);
  for (
    const before of [
      ...["password: ", "password: Bearer ", "--password "],
      ...["Authorization: token ", "token ", "Bearer 1"],
    ]
  ) {
    const kept = before.replace(/(?<=: )Bearer $|1$/, "");
    is(`${before}${huge} end`, `${kept}${H} end`);
  }
  is(`password: "${huge}" end`, `password: "${H}" end`);
  for (const text of [`${huge}1`, `,${huge}1`, `,1${huge}`]) {
    is(`Bearer ${text} end`, `Bearer ${H} end`);
  }
  // Nor on what stands before a name, an option or a header.
  for (
    const before of [
      ...["password: ", 'password: "', "--password ", '--password "'],
      "Authorization: Bearer ",
    ]
  ) is(`${huge}${before}hunter2`, `${huge}${before}${H}`);

  // The shortest value: one character, and in an address too.
  for (const before of ["password: ", "--password ", "Authorization: token "]) {
    is(`${before}x end`, `${before}${H} end`);
  }
  is('--password "x" end', `--password "${H}" end`);
  is("x://a@h", `x://${H}@h`);
  stays("x://@h");
  stays(`token ${a(19)} end`);
  stays("Bearer abcdef1 end");
  // At most 500 there, and what was hidden before counts as "[redacted]".
  is(`x://${a(500)}@h`, `x://${H}@h`);
  stays(`x://${a(501)}@h`);
  // Lengths are in UTF-16 code units: most emoji are two.
  const emoji = "\u{1f600}";
  is(`x://${emoji.repeat(250)}@h`, `x://${H}@h`);
  stays(`x://${emoji.repeat(250)}a@h`);
  is(`Bearer ${emoji.repeat(3)}12 end`, `Bearer ${H} end`);
  stays(`Bearer ${emoji.repeat(3)}1 end`);
  is(`x://${a(484)}token=${huge}`, `x://${H}`);
  is(`x://${a(484)}token="${huge}"@h`, `x://${H}"@h`);
  stays("x://a[REDACTED]");
  is("x://a@h x://b@h", `x://${H}@h x://${H}@h`);
  // The last "--" before the word counts.
  is("--db.--password hunter2 end", `--db.--password ${H} end`);
  is("--auth:--token hunter2 end", `--auth:--token ${H} end`);
  is(`--${a(45)}--password hunter2 end`, `--${a(45)}--password ${H} end`);
  is(`---${a(40)}token hunter2 end`, `---${a(40)}token ${H} end`);
  is("x--password hunter2 end", `x--password ${H} end`);

  assertEquals(wrong, []);
});

Deno.test("redaction: in a web address, what a password holds between its last @ and a secret's name goes", () => {
  for (
    const [text, kept] of [
      // The host goes with the value of that name.
      [
        "https://me:ab@hunter22-password=cdef@example.com/x",
        "https://[redacted]",
      ],
      [
        "https://me:ab@hunter22,api_key='cd ef'gh@example.com/x",
        "https://[redacted]@example.com/x",
      ],
      // The "@" can be part of the password, so the host goes here too.
      ["https://me:x@example.com?token=y end", "https://[redacted] end"],
      // The value of the name holds the only "@".
      ["https://me:hunter22DB_SECRET='@example.com/x", "https://[redacted]"],
      // Nothing says that this one has no password.
      ["https://example.com?token=y end", "https://[redacted] end"],
      // A "/" before the name: the host stays.
      ["https://example.com/?token=y", "https://example.com/?token=[redacted]"],
      [
        "https://me:x@example.com/x?token=y",
        "https://[redacted]@example.com/x?token=[redacted]",
      ],
    ]
  ) assertEquals(redact(text), kept);
});

Deno.test("redaction: in a web address, up to 500 characters before the @ go", () => {
  const long = `https://me:${"x".repeat(497)}@example.com end`;
  assertEquals(redact(long), "https://[redacted]@example.com end");
  const longer = `https://me:${"x".repeat(498)}@example.com end`;
  assertEquals(redact(longer), longer);
});

Deno.test("redaction: in a web address, 500 characters before a final [redacted] go", () => {
  // "token=" is 6 of the 500; the ten of [redacted] aren't counted.
  assertEquals(redact(`x://${"x".repeat(494)}token=val`), "x://[redacted]");
});

Deno.test("redaction: in a web address, 501 characters before a final [redacted] stay", () => {
  const long = "x".repeat(495);
  assertEquals(redact(`x://${long}token=val`), `x://${long}token=[redacted]`);
});

Deno.test("redaction: in a web address, a password that goes on after a secret's name and empty quotes goes", () => {
  for (
    const [text, kept] of [
      [
        'https://me:ab@password=""cd@hunter22@example.com/x',
        "https://[redacted]@example.com/x",
      ],
      [
        "https://me:ab@password=''hunter22-token=cdef@example.com",
        "https://[redacted]",
      ],
    ]
  ) assertEquals(redact(text), kept);
});

Deno.test("logTail hides a value whose name is on the line above the ones kept", () => {
  const log = ["first", "password:", "hunter22secretXYZ", "two", "three"];
  assertEquals(logTail(log.join("\n"), 3), "[redacted]\ntwo\nthree");
  assertEquals(logTail(log.join("\n"), 9).split("\n").length, 5);
});

// ---------------------------------------------------------------- real gh

Deno.test("realGh runs gh, returning its output and exit code, and kills it at the time limit", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const gh = `${dir}/gh`;
    await Deno.writeTextFile(
      gh,
      '#!/bin/sh\nif [ "$1" = sleep ]; then sleep 5; fi\necho "args:$*"\necho "err" >&2\nexit 3\n',
    );
    await Deno.chmod(gh, 0o755);
    const real = makeRealGh(gh);
    const r = await real(["pr", "view", "1"]);
    assertEquals(r, {
      code: 3,
      stdout: "args:pr view 1\n",
      stderr: "err\n",
      timedOut: false,
    });
    const slow = await real(["sleep"], { timeoutMs: 200 });
    assertEquals(slow.timedOut, true);
    assertEquals(slow.code, null);
    const missing = await makeRealGh(`${dir}/nothing`)(["x"]);
    assertEquals(missing.code, null);
    assertStringIncludes(missing.stderr, "could not start");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ------------------------------------------------------------------ recipe

const wf = (name: string) =>
  parse(
    Deno.readTextFileSync(new URL(`../../workflows/${name}`, import.meta.url)),
  ) as {
    tags: Record<string, string>;
    jobs: Array<
      { steps: Array<{ task: { inputs: Record<string, unknown> } }> }
    >;
  };

Deno.test("recipe: the pattern takes both agreed phrases with the right captures", () => {
  const tag = JSON.parse(
    wf("workflow-github-pr-merge-recipe.yaml").tags.puddlerouterRecipe,
  );
  const re = new RegExp(`^(?:${tag.pattern})$`, "i");
  const a = "is PR 159 in puddle-works/puddleworks-factory ready to merge"
    .match(re);
  const b = "is PR 102 in mesgme/rave-swamp ready to merge".match(re);
  assertEquals([a?.[1], a?.[2]], ["159", "puddle-works/puddleworks-factory"]);
  assertEquals([b?.[1], b?.[2]], ["102", "mesgme/rave-swamp"]);
  assertEquals(tag.empty, "No checks have run on this pull request.");
});

Deno.test("recipe: each.line renders an item's text and log tails", async () => {
  const tag = JSON.parse(
    wf("workflow-github-pr-merge-recipe.yaml").tags.puddlerouterRecipe,
  );
  const f = fake([
    ...repoRoutes(),
    prRoute(
      7,
      () =>
        openPr({
          statusCheckRollup: [passing("a"), {
            ...passing("b"),
            conclusion: "FAILURE",
          }],
        }),
    ),
    [/\/logs$/, () => ok("boom\n")],
  ]);
  const [it] = await run(args(), SETTINGS, f.deps);
  const fill = (t: string, d: Record<string, unknown>) =>
    t.replace(/\{([\w.]+)\}/g, (_w, k) => String(d[k] ?? ""));
  const line = fill(tag.each.line, it as unknown as Record<string, unknown>);
  assertStringIncludes(line, it.text);
  assertStringIncludes(line, "boom");
  assertEquals(fill(tag.template, { lines: line }), line);
});

Deno.test("recipe: it passes only repo and number, so merge stays off under effects-read", () => {
  const steps = wf("workflow-github-pr-merge-recipe.yaml").jobs.flatMap((j) =>
    j.steps
  );
  assertEquals(steps.length, 1);
  assertEquals(Object.keys(steps[0].task.inputs).sort(), ["number", "repo"]);
  const manifest = parse(
    Deno.readTextFileSync(new URL("../../manifest.yaml", import.meta.url)),
  ) as { labels: string[] };
  assert(manifest.labels.includes("effects-read"));
});

Deno.test("the main workflow's time limit is above the longest wait", () => {
  const limit = wf("workflow-github-pr-merge.yaml").tags.maxWallClock;
  const m = limit.match(/^(\d+)([mh])$/);
  assert(m, limit);
  const minutes = Number(m[1]) * (m[2] === "h" ? 60 : 1);
  assert(minutes >= 180 + 30, `${limit} is not above 180 minutes plus margin`);
});

// Keep the type import used.
export type { Item };

Deno.test("AC1: a log with terminal escape sequences is fetched, and an older gh without the flag still works", async () => {
  const rollup = [passing("a"), { ...passing("b"), conclusion: "FAILURE" }];
  const escLog =
    "2026-12-01T10:00:00.0Z \x1b[31mERROR: set the secrets\x1b[0m\n";
  const newer = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ statusCheckRollup: rollup })),
    [/^api --allow-escape-sequences repos\/.*\/logs$/, () => escLog],
    [
      /^api repos\/.*\/logs$/,
      () =>
        fail(
          "the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway",
        ),
    ],
  ]);
  const [a] = await run(args(), SETTINGS, newer.deps);
  assertEquals(a.failingJobs[0].logTail, "ERROR: set the secrets");
  const older = fake([
    ...repoRoutes(),
    prRoute(7, () => openPr({ statusCheckRollup: rollup })),
    [
      /^api --allow-escape-sequences /,
      () => fail("unknown flag: --allow-escape-sequences"),
    ],
    [/^api repos\/.*\/logs$/, () => "plain log line\n"],
  ]);
  const [b] = await run(args(), SETTINGS, older.deps);
  assertEquals(b.failingJobs[0].logTail, "plain log line");
});

Deno.test("logTail removes OSC sequences and other control bytes a CI log may hold", () => {
  const log = [
    "2026-12-01T10:00:00.0Z before\x1b]52;c;ZXZpbA==\x07after",
    "title\x1b]0;owned\x1b\\ link \x1b]8;;https://x.test\x1b\\x\x1b]8;;\x1b\\",
    "back\x08space\x00nul\x7fdel\x9bc1 \x1b[31mred\x1b[0m",
    "carriage\rreturn\ttab",
  ].join("\n");
  assertEquals(
    logTail(log),
    "beforeafter\ntitle link x\nbackspacenuldelc1 red\ncarriagereturn\ttab",
  );
});

Deno.test("a gh failure after a train merged a PR says what was merged", async () => {
  const f = fake([
    ...repoRoutes(),
    ...mergeable(7),
    [/^pr view 8 /, () => fail("HTTP 502: Bad Gateway")],
  ]);
  const err = await assertRejects(() =>
    run(args({ merge: true, train: "8" }), SETTINGS, f.deps)
  );
  assertStringIncludes(
    (err as Error).message,
    "PR 7 merged (merge commit eeeeeee). Then: ",
  );
  assertStringIncludes((err as Error).message, "Bad Gateway");
});
