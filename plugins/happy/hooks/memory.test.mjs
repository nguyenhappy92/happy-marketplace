// Tests for the happy memory store. Zero deps — uses Node's built-in runner:
//   node --test plugins/happy/hooks/memory.test.mjs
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
const CLI = path.join(HERE, "memory.mjs");

let tmp;
function mem(args) {
  return run("node", [CLI, ...args], {
    env: { ...process.env, HAPPY_MEMORY_DIR: tmp, HAPPY_PROJECT_ID: "testproj" },
  });
}

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "happy-mem-"));
});
after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

test("keep stores an entry and reports it", async () => {
  const { stdout } = await mem(["keep", "Chose JSONL for the store", "--kind", "decision"]);
  assert.match(stdout, /kept \(decision\)/);
});

test("recall finds a stored entry by term", async () => {
  await mem(["keep", "API base path is /api/v2", "--kind", "fact"]);
  const { stdout } = await mem(["recall", "api base"]);
  assert.match(stdout, /\/api\/v2/);
});

test("recall ranks the relevant entry first", async () => {
  await mem(["keep", "Login uses OAuth device flow", "--kind", "fact", "--tags", "auth"]);
  const { stdout } = await mem(["recall", "oauth device", "--limit", "1"]);
  assert.match(stdout, /OAuth device flow/);
});

test("kind filter returns only that kind", async () => {
  await mem(["keep", "Add rate limiting to login", "--kind", "todo"]);
  const { stdout } = await mem(["recall", "", "--kind", "todo"]);
  assert.match(stdout, /rate limiting/);
  assert.doesNotMatch(stdout, /OAuth device flow/);
});

test("reply prints a model-ready block", async () => {
  const { stdout } = await mem(["reply", "store"]);
  assert.match(stdout, /From memory/);
  assert.match(stdout, /JSONL/);
});

test("re-keeping identical text does not duplicate", async () => {
  await mem(["keep", "Unique dedupe line", "--kind", "note"]);
  await mem(["keep", "Unique dedupe line", "--kind", "note"]);
  const { stdout } = await mem(["recall", "Unique dedupe line", "--json"]);
  const hits = JSON.parse(stdout).filter((e) => e.text === "Unique dedupe line");
  assert.equal(hits.length, 1);
});

test("context emits an injectable memory block", async () => {
  const { stdout } = await mem(["context", "--limit", "5"]);
  assert.match(stdout, /Project memory/);
});

test("forget --all clears the store", async () => {
  await mem(["forget", "--all"]);
  const { stdout } = await mem(["recall", ""]);
  assert.match(stdout, /no matching memory/);
});

test("json output is valid JSON", async () => {
  await mem(["keep", "json check", "--kind", "note"]);
  const { stdout } = await mem(["recall", "json", "--json"]);
  assert.doesNotThrow(() => JSON.parse(stdout));
});
