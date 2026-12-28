/**
 * Tests for @puddleworks/github-pr-merge.
 *
 * Run with the "Test it" command in README.md.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { assertSpyCallArgs, stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type GlobalArgs,
  GlobalArgsSchema,
  model,
  ResultSchema,
  RunArgsSchema,
} from "./github_pr_merge.ts";

/** Values for the required inputs. */
const REQUIRED = { repo: "example", number: 2 };

/**
 * Placeholders that only need to pass the schema: these tests stub `run`.
 * Tests of the real behaviour call `run` with working settings of their own.
 */
const SETTINGS: GlobalArgs = { allowedOwners: "example" };

Deno.test("model type matches the app spec", () => {
  assertEquals(model.type, "@puddleworks/github-pr-merge");
});

Deno.test("one upgrade entry leads to this version and changes no setting", async () => {
  const manifest = await Deno.readTextFile(
    new URL("../../manifest.yaml", import.meta.url),
  );
  assertEquals(manifest.match(/^version: "(.+)"$/m)?.[1], model.version);
  assertEquals(model.upgrades.map((u) => u.toVersion), [model.version]);
  const old = { allowedOwners: "example" };
  assertEquals(model.upgrades[0].upgradeAttributes(old), old);
});

Deno.test("run arguments are exactly the specification inputs", () => {
  assertEquals(Object.keys(RunArgsSchema.shape).sort(), [
    "expectedHeads",
    "merge",
    "number",
    "repo",
    "train",
    "waitMinutes",
  ]);
});

Deno.test("run arguments apply the specification defaults", () => {
  assertEquals(RunArgsSchema.parse(REQUIRED), {
    ...REQUIRED,
    merge: false,
    train: "",
    expectedHeads: "",
    waitMinutes: 30,
  });
});

Deno.test("run arguments require repo", () => {
  assertEquals(
    RunArgsSchema.safeParse({ ...REQUIRED, repo: undefined }).success,
    false,
  );
});

Deno.test("run arguments require number", () => {
  assertEquals(
    RunArgsSchema.safeParse({ ...REQUIRED, number: undefined }).success,
    false,
  );
});

Deno.test("run arguments reject values of the wrong type", () => {
  const wrong: Array<[string, unknown]> = [
    ["repo", 1],
    ["number", 1.5],
    ["merge", "yes"],
    ["train", 1],
    ["expectedHeads", 1],
    ["waitMinutes", 1.5],
  ];
  for (const [name, value] of wrong) {
    assertEquals(
      RunArgsSchema.safeParse({ ...REQUIRED, [name]: value }).success,
      false,
      name,
    );
  }
});

Deno.test("every setting must be set", () => {
  assertEquals(GlobalArgsSchema.safeParse({}).success, false);
  assertEquals(GlobalArgsSchema.safeParse(SETTINGS).success, true);
});

Deno.test("run writes one result resource with the arguments it ran with", async () => {
  using runStub = stub(behaviour, "run", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const out = await model.methods.run.execute(args, {
    globalArgs: SETTINGS,
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(out.dataHandles.length, 1);
  assertSpyCallArgs(runStub, 0, [args, SETTINGS]);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "result");
  assertEquals(writes[0].data.args, args);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
});
