// Tests for the happy pipeline store. Zero deps — Node's built-in runner:
//   node --test plugins/happy/hooks/pipeline.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "pipeline.mjs");

let tmp;
function pipe(args) {
  return run("node", [CLI, ...args], {
    env: {
      ...process.env,
      HAPPY_MEMORY_DIR: tmp,
      HAPPY_PROJECT_ID: "testpipe",
      HAPPY_TICKET_PREFIX: "HZ",
    },
  });
}

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "happy-pipe-"));
});
after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

test("new mints a sequential id, branch, and todo steps", async () => {
  const { stdout } = await pipe(["new", "Add wishlist API", "--type", "story"]);
  const t = JSON.parse(stdout);
  assert.equal(t.id, "HZ-1");
  assert.equal(t.type, "story");
  assert.equal(t.branch, "story/HZ-1-add-wishlist-api");
  assert.equal(t.steps.plan.status, "todo");
});

test("next returns the first incomplete step", async () => {
  const { stdout } = await pipe(["next", "HZ-1"]);
  assert.equal(stdout.trim(), "plan");
});

test("step marks progress and next advances", async () => {
  await pipe(["step", "HZ-1", "plan", "done", "--note", "designed"]);
  const { stdout } = await pipe(["next", "HZ-1"]);
  assert.equal(stdout.trim(), "track");
});

test("ticket status rolls up to in_progress after a step is done", async () => {
  const { stdout } = await pipe(["show", "HZ-1"]);
  assert.equal(JSON.parse(stdout).status, "in_progress");
});

test("a failed step rolls the ticket up to failed", async () => {
  await pipe(["step", "HZ-1", "review", "failed", "--note", "2 findings"]);
  const { stdout } = await pipe(["show", "HZ-1"]);
  assert.equal(JSON.parse(stdout).status, "failed");
});

test("resolving by title substring works", async () => {
  const { stdout } = await pipe(["show", "wishlist"]);
  assert.equal(JSON.parse(stdout).id, "HZ-1");
});

test("completing all steps marks the ticket done", async () => {
  for (const s of ["plan", "track", "implement", "review", "pr"]) {
    await pipe(["step", "HZ-1", s, "done"]);
  }
  const show = JSON.parse((await pipe(["show", "HZ-1"])).stdout);
  assert.equal(show.status, "done");
  const { stdout } = await pipe(["next", "HZ-1"]);
  assert.equal(stdout.trim(), "complete");
});

test("second ticket gets the next sequential id", async () => {
  const t = JSON.parse((await pipe(["new", "Second thing"])).stdout);
  assert.equal(t.id, "HZ-2");
  assert.equal(t.type, "task");
});

test("invalid step name is rejected", async () => {
  await assert.rejects(() => pipe(["step", "HZ-1", "bogus", "done"]));
});

test("invalid status is rejected", async () => {
  await assert.rejects(() => pipe(["step", "HZ-1", "plan", "bogus"]));
});

test("list --json returns an array of tickets", async () => {
  const { stdout } = await pipe(["list", "--json"]);
  const arr = JSON.parse(stdout);
  assert.ok(Array.isArray(arr));
  assert.ok(arr.length >= 2);
});
