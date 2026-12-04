import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { DOWNLOAD, DELETE, run, tempDir, listFiles, generation, image, upscale } from "./helpers.mjs";
import { takePromptOptions, promptMatcher } from "../lib/prompt-filter.mjs";

const RANGE = ["2026-09-01", "2026-09-30"];

const september = () => ({
  generations: [
    generation("gen-light-1111", "2026-09-20T10:00:00", "A lighthouse at dusk", [
      image("img-1", "flux_lighthouse-0.jpg", [upscale("up-1", "aurora-upscaler-creative")]),
      image("img-2", "flux_lighthouse-1.jpg"),
    ]),
    generation("gen-storm-2222", "2026-09-15T10:00:00", "Two lighthouses in a storm", [
      image("img-3", "flux_storm-0.jpg"),
    ]),
    generation("gen-cat-3333", "2026-09-10T10:00:00", "a cat reading the catalog", [
      image("img-4", "flux_cat-0.jpg"),
    ]),
    generation("gen-doll-4444", "2026-09-05T10:00:00", "a doll", [
      image("img-5", "hailuo_doll-0.jpg", [], { motionMP4URL: "https://cdn.leonardo.ai/users/user-1/generations/gen-doll/hailuo_doll-0.mp4" }),
    ], { outputType: "VIDEO" }),
    generation("gen-old-5555", "2026-08-15T10:00:00", "an old lighthouse", [image("img-old", "flux_old-0.jpg")]),
  ],
});

// ---------- Prompt matching ----------

test("prompt matching ignores case, needs whole words, and takes * and phrases", () => {
  const m = (prompts, excepts = []) => promptMatcher(prompts, excepts);
  assert.ok(m(["Lighthouse"])("A lighthouse at dusk"));
  assert.ok(!m(["lighthouse"])("Two lighthouses"));
  assert.ok(m(["lighthouse*"])("Two lighthouses"));
  assert.ok(!m(["cat"])("a catalog"));
  assert.ok(m(["cat"])("a cat, reading"));
  assert.ok(m(["red barn"])("a RED   barn in snow"));
  assert.ok(!m(["red barn"])("a barn, red"));
  assert.ok(m(["café"])("Un café noir"));
  assert.ok(m(["dog", "cat"])("just a cat"));
  assert.ok(!m(["lighthouse*"], ["storm"])("lighthouses in a storm"));
  assert.ok(m([], ["storm"])("calm sea"));
  assert.ok(!m(["anything"])(null));
  assert.ok(m([])(null));
  assert.ok(m(["a.b"])("see a.b here") && !m(["a.b"])("see axb here")); // no regex surprises
});

test("prompt options take a value, with a space or an =", () => {
  assert.deepEqual(takePromptOptions(["a", "--prompt", "red barn", "--except=storm", "b", "--dry-run"]),
    { prompts: ["red barn"], excepts: ["storm"], rest: ["a", "b", "--dry-run"] });
  assert.match(takePromptOptions(["--prompt"]).error, /needs a word/);
  assert.match(takePromptOptions(["--prompt", "--dry-run"]).error, /needs a word/);
  assert.match(takePromptOptions(["--except", "*"]).error, /no letters/);
});

// ---------- Downloading with a prompt filter ----------

test("download --prompt saves only matching generations", () => {
  const out = tempDir();
  const result = run(DOWNLOAD, [...RANGE, out, "--prompt", "lighthouse*", "--except", "storm"], { scenario: september() });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(listFiles(out), [
    "flux_lighthouse-0/flux_lighthouse-0.jpg",
    "flux_lighthouse-0/flux_lighthouse-0_aurora-upscaler-creative.jpg",
    "flux_lighthouse-0/flux_lighthouse_info.json",
    "flux_lighthouse-1.jpg",
    "flux_lighthouse_info.json",
  ]);
  assert.match(result.stdout, /Prompt filter: 1 of 4 generation\(s\) in the date range matched/);
});

test("download rejects --prompt without a word", () => {
  const result = run(DOWNLOAD, [...RANGE, tempDir(), "--prompt"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /needs a word/);
});

// ---------- Deleting ----------

test("delete needs a folder that has been downloaded into", () => {
  const usage = run(DELETE, RANGE);
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /Usage:/);

  const empty = run(DELETE, [...RANGE, tempDir(), "--confirm"], { scenario: september() });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /No \.leonardo-downloaded\.json/);
  assert.deepEqual(empty.deleted, []);
});

test("without --confirm, delete only previews", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  const files = listFiles(out);

  const preview = run(DELETE, [...RANGE, out], { scenario: september() });
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(preview.deleted, []);
  assert.deepEqual(listFiles(out), files);
  assert.match(preview.stdout, /^Would delete gen-light-1111 \(2026-09-20, 3 file\(s\): A lighthouse at dusk\)$/m);
  assert.match(preview.stdout, /^Would delete gen-doll-4444 /m);
  assert.doesNotMatch(preview.stdout, /gen-old-5555/);
  assert.match(preview.stdout, /Preview done\. Would delete 4 generation\(s\) \(6 file\(s\)/);

  // --dry-run wins over --confirm.
  const dry = run(DELETE, [...RANGE, out, "--confirm", "--dry-run"], { scenario: september() });
  assert.deepEqual(dry.deleted, []);
  assert.match(dry.stdout, /Preview done/);
});

test("delete --confirm deletes matching generations that are fully backed up, and logs them", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  // One upscale missing from the backup: that generation must be kept.
  fs.rmSync(path.join(out, "flux_lighthouse-0/flux_lighthouse-0_aurora-upscaler-creative.jpg"));

  const result = run(DELETE, [...RANGE, out, "--prompt", "lighthouse*", "--confirm"], { scenario: september() });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.deleted, ["gen-storm-2222"]);
  assert.match(result.stdout, /Kept gen-light-1111 \(not backed up: 1 of 3 file\(s\) missing/);
  assert.match(result.stdout, /Done\. Deleted 1 generation\(s\) from Leonardo\. Kept 1/);

  const log = fs.readdirSync(out).find((f) => f.startsWith("~leonardo-delete-log_"));
  assert.match(fs.readFileSync(path.join(out, log), "utf8"), /^gen-storm-2222 {2}2026-09-15, 1 file\(s\): Two lighthouses in a storm$/m);
  // The local backup is untouched.
  assert.ok(listFiles(out).includes("flux_storm-0.jpg"));
});

test("delete keeps generations downloaded only in part (e.g. upscales only)", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out, "--upscaled"], { scenario: september() });
  const result = run(DELETE, [...RANGE, out, "--confirm"], { scenario: september() });
  assert.deepEqual(result.deleted, []);
  assert.match(result.stdout, /Kept gen-light-1111 \(not backed up: 2 of 3/);
  assert.match(result.stdout, /Done\. Nothing to delete\. Kept 4/);
});

test("delete --only limits the run to the listed generations", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  const result = run(DELETE, [...RANGE, out, "--only=gen-cat-3333,gen-gone-9999", "--confirm"], { scenario: september() });
  assert.deepEqual(result.deleted, ["gen-cat-3333"]);
  assert.match(result.stdout, /Kept gen-gone-9999 \(no longer found/);
});

test("a failed delete is reported and exits with an error", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  const result = run(DELETE, [...RANGE, out, "--prompt", "cat", "--confirm"], { scenario: { ...september(), failDelete: ["gen-cat-3333"] } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Failed to delete gen-cat-3333: 404/);
  assert.match(result.stdout, /Deleted 0 generation\(s\)/);
});
