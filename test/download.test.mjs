import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { DOWNLOAD, run, tempDir, listFiles, snapshot, readJson, generation, image, upscale } from "./helpers.mjs";

const RANGE = ["2026-09-01", "2026-09-30"];

// Two generations: one with an upscaled image (upscaled twice with the same upscaler) and a
// plain image, and one video.
const september = () => ({
  generations: [
    generation("gen-pool-1111", "2026-09-20T10:00:00", "a pool at night", [
      image("img-1", "flux_a_pool-0.jpg", [
        upscale("up-1", "aurora-upscaler-creative"),
        upscale("up-2", "aurora-upscaler-precise"),
        upscale("up-3", "aurora-upscaler-creative"),
        { ...upscale("up-failed", "aurora-upscaler-precise"), status: "FAILED" },
      ]),
      image("img-2", "flux_a_pool-1.jpg"),
    ]),
    generation("gen-doll-2222", "2026-09-12T10:00:00", "a doll", [
      image("img-3", "hailuo-2_3_a_doll-0.jpg", [], {
        motionMP4URL: "https://cdn.leonardo.ai/users/user-1/generations/gen-doll/hailuo-2_3_a_doll-0.mp4",
      }),
    ], { outputType: "VIDEO", motionModel: "HAILUO2_3", sdVersion: null, modelId: "model-hailuo" }),
    // Outside the date range: must be ignored.
    generation("gen-old-3333", "2026-08-15T10:00:00", "too old", [image("img-old", "flux_old-0.jpg")]),
  ],
});

test("rejects missing arguments, bad dates and a placeholder key", () => {
  const usage = run(DOWNLOAD, []);
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /Usage:/);

  const badDate = run(DOWNLOAD, ["2026-9-1", "2026-09-30"]);
  assert.equal(badDate.status, 1);
  assert.match(badDate.stderr, /YYYY-MM-DD/);

  const reversed = run(DOWNLOAD, ["2026-09-30", "2026-09-01"]);
  assert.equal(reversed.status, 1);
  assert.match(reversed.stderr, /on or before/);

  const placeholder = run(DOWNLOAD, RANGE, { key: "paste-your-key-here" });
  assert.equal(placeholder.status, 1);
  assert.match(placeholder.stderr, /placeholder/);
});

test("downloads originals, upscales and videos, grouping upscaled images in folders", () => {
  const out = tempDir();
  const result = run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  assert.equal(result.status, 0, result.stderr);

  assert.deepEqual(listFiles(out), [
    "flux_a_pool-0/flux_a_pool-0.jpg",
    "flux_a_pool-0/flux_a_pool-0_aurora-upscaler-creative.jpg",
    "flux_a_pool-0/flux_a_pool-0_aurora-upscaler-creative_2.jpg",
    "flux_a_pool-0/flux_a_pool-0_aurora-upscaler-precise.jpg",
    "flux_a_pool-0/flux_a_pool_info.json",
    "flux_a_pool-1.jpg",
    "flux_a_pool_info.json",
    "hailuo-2_3_a_doll-0.mp4",
    "hailuo-2_3_a_doll_info.json",
  ]);
});

test("writes info JSON with prompt, model, settings and the files it covers", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out], { scenario: september() });

  const pool = readJson(path.join(out, "flux_a_pool-0/flux_a_pool_info.json"));
  assert.equal(pool.prompt, "a pool at night");
  assert.equal(pool.model, "Flux Schnell"); // from the platform model list
  assert.equal(pool.seed, 42);
  assert.equal(pool.createdUtc, "2026-09-20T10:00:00.000Z"); // timestamp read as UTC
  assert.deepEqual(pool.files.map((f) => f.type), ["original", "upscale", "upscale", "upscale"]);
  assert.deepEqual(pool.upscales.map((u) => u.upscaler),
    ["aurora-upscaler-creative", "aurora-upscaler-precise", "aurora-upscaler-creative_2"]);

  const doll = readJson(path.join(out, "hailuo-2_3_a_doll_info.json"));
  assert.equal(doll.model, "HAILUO2_3"); // videos use the video model
  assert.equal(doll.settings.motionModel, "HAILUO2_3");
  assert.deepEqual(doll.files.map((f) => f.file), ["hailuo-2_3_a_doll-0.mp4"]); // no reference JPG

  // File dates are set to the generation time.
  const mtime = fs.statSync(path.join(out, "flux_a_pool-1.jpg")).mtime.toISOString();
  assert.equal(mtime, "2026-09-20T10:00:00.000Z");
});

test("saves files with the extension matching their real format", () => {
  const out = tempDir();
  const scenario = {
    generations: [generation("gen-png-4444", "2026-09-05T10:00:00", "png named jpg", [
      image("img-png", "ideogram_card-0.jpg?serve=png"),
    ])],
  };
  run(DOWNLOAD, [...RANGE, out], { scenario });
  assert.deepEqual(listFiles(out), ["ideogram_card-0.png", "ideogram_card_info.json"]);
});

test("adds the generation ID when two images would share a name", () => {
  const out = tempDir();
  const scenario = {
    generations: [
      generation("gen-aaaaaaaa", "2026-09-06T10:00:00", "first", [image("img-a", "flux_cat-0.jpg")]),
      generation("gen-bbbbbbbb", "2026-09-05T10:00:00", "second", [image("img-b", "flux_cat-0.jpg")]),
    ],
  };
  run(DOWNLOAD, [...RANGE, out], { scenario });
  const images = listFiles(out).filter((f) => f.endsWith(".jpg"));
  assert.deepEqual(images, ["flux_cat-0.jpg", "flux_cat-0_gen-bbbb.jpg"]);
});

test("re-running downloads nothing new and leaves every file untouched", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  const before = snapshot(out);

  const again = run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /Saved 0 new file\(s\)/);
  assert.match(again.stdout, /Info files: 0 new, 0 updated/);
  assert.deepEqual(snapshot(out), before);
});

test("downloads again any file deleted since the last run", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  fs.rmSync(path.join(out, "flux_a_pool-1.jpg"));
  fs.rmSync(path.join(out, "flux_a_pool-0"), { recursive: true });

  const again = run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /Saved 5 new file\(s\), skipped 1 already downloaded/);
  assert.ok(listFiles(out).includes("flux_a_pool-1.jpg"));
  assert.ok(listFiles(out).includes("flux_a_pool-0/flux_a_pool-0_aurora-upscaler-precise.jpg"));
});

test("--dry-run lists what it would save and writes nothing, not even the folder", () => {
  const out = path.join(tempDir(), "new-folder");
  const result = run(DOWNLOAD, [...RANGE, out, "--dry-run"], { scenario: september() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Would save .*flux_a_pool-0\/flux_a_pool-0_aurora-upscaler-creative_2\.jpg/);
  assert.match(result.stdout, /Dry run done\. Would save 6 new file\(s\), skip 0 already downloaded/);
  assert.match(result.stdout, /Info files: would write 3 new/);
  assert.equal(fs.existsSync(out), false);
});

test("--dry-run after a real run reports the moves and new files without making them", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  const before = snapshot(out);
  const manifest = fs.readFileSync(path.join(out, ".leonardo-downloaded.json"), "utf8");

  const later = september();
  later.generations[0].generated_images[1].generated_image_variation_generics.push(
    upscale("up-5", "aurora-upscaler-precise"));
  const result = run(DOWNLOAD, [...RANGE, out, "--dry-run"], { scenario: later });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Would move .*flux_a_pool-1\/flux_a_pool-1\.jpg/);
  assert.match(result.stdout, /Would save 1 new file\(s\), skip 6 already downloaded/);
  assert.deepEqual(snapshot(out), before);
  assert.equal(fs.readFileSync(path.join(out, ".leonardo-downloaded.json"), "utf8"), manifest);
});

test("later runs add new upscales and move newly upscaled images into a folder", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  const before = snapshot(out);

  // End of month: img-1 gets another upscale, the loose img-2 gets its first one.
  const later = september();
  later.generations[0].generated_images[0].generated_image_variation_generics.push(
    upscale("up-4", "universal-upscaler-ultra"));
  later.generations[0].generated_images[1].generated_image_variation_generics.push(
    upscale("up-5", "aurora-upscaler-precise"));

  const result = run(DOWNLOAD, [...RANGE, out], { scenario: later });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Saved 2 new file\(s\)/);
  assert.match(result.stdout, /Moved 1 file\(s\)/);

  const files = listFiles(out);
  assert.ok(files.includes("flux_a_pool-0/flux_a_pool-0_universal-upscaler-ultra.jpg"));
  assert.ok(files.includes("flux_a_pool-1/flux_a_pool-1.jpg"), "original moved into its new folder");
  assert.ok(files.includes("flux_a_pool-1/flux_a_pool-1_aurora-upscaler-precise.jpg"));
  assert.ok(!files.includes("flux_a_pool-1.jpg"));
  assert.ok(!files.includes("flux_a_pool_info.json"), "loose info file removed once empty");

  // Files that already existed keep their contents (the moved image included).
  const after = snapshot(out);
  assert.equal(after["flux_a_pool-0/flux_a_pool-0.jpg"], before["flux_a_pool-0/flux_a_pool-0.jpg"]);
  assert.equal(after["flux_a_pool-1/flux_a_pool-1.jpg"], before["flux_a_pool-1.jpg"]);
  assert.equal(readJson(path.join(out, "flux_a_pool-0/flux_a_pool_info.json")).upscales.length, 4);
});

test("--flat saves everything in the one folder, with one info file per generation", () => {
  const out = tempDir();
  const result = run(DOWNLOAD, [...RANGE, out, "--flat"], { scenario: september() });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(listFiles(out), [
    "flux_a_pool-0.jpg",
    "flux_a_pool-0_aurora-upscaler-creative.jpg",
    "flux_a_pool-0_aurora-upscaler-creative_2.jpg",
    "flux_a_pool-0_aurora-upscaler-precise.jpg",
    "flux_a_pool-1.jpg",
    "flux_a_pool_info.json",
    "hailuo-2_3_a_doll-0.mp4",
    "hailuo-2_3_a_doll_info.json",
  ]);
  const pool = readJson(path.join(out, "flux_a_pool_info.json"));
  assert.deepEqual(pool.files.map((f) => f.type), ["original", "upscale", "upscale", "upscale", "original"]);
  assert.equal(pool.upscales.length, 3);
});

test("--flat moves files out of folders made by earlier runs and removes the folders", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  const before = snapshot(out);
  fs.writeFileSync(path.join(out, "flux_a_pool-0/.DS_Store"), ""); // Finder's, shouldn't keep the folder

  const dry = run(DOWNLOAD, [...RANGE, out, "--flat", "--dry-run"], { scenario: september() });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Would move 4 file\(s\) out of subfolders/);
  assert.match(dry.stdout, /Would remove 1 emptied subfolder/);
  assert.ok(fs.existsSync(path.join(out, "flux_a_pool-0/flux_a_pool-0.jpg")));

  const result = run(DOWNLOAD, [...RANGE, out, "--flat"], { scenario: september() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Saved 0 new file\(s\)/);
  assert.match(result.stdout, /Moved 4 file\(s\) out of subfolders/);
  assert.match(result.stdout, /Removed 1 emptied subfolder/);
  const files = listFiles(out);
  assert.ok(files.every((f) => !f.includes("/")), files.join(", "));
  assert.equal(snapshot(out)["flux_a_pool-0.jpg"], before["flux_a_pool-0/flux_a_pool-0.jpg"]);
  assert.equal(readJson(path.join(out, "flux_a_pool_info.json")).files.length, 5);

  // And back again: without --flat, the upscaled image is grouped in a folder once more.
  const back = run(DOWNLOAD, [...RANGE, out], { scenario: september() });
  assert.equal(back.status, 0, back.stderr);
  assert.ok(listFiles(out).includes("flux_a_pool-0/flux_a_pool-0_aurora-upscaler-precise.jpg"));
});

test("--upscaled --videos downloads upscales and videos but no original images", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out, "--upscaled", "--videos"], { scenario: september() });
  assert.deepEqual(listFiles(out), [
    "flux_a_pool-0/flux_a_pool-0_aurora-upscaler-creative.jpg",
    "flux_a_pool-0/flux_a_pool-0_aurora-upscaler-creative_2.jpg",
    "flux_a_pool-0/flux_a_pool-0_aurora-upscaler-precise.jpg",
    "flux_a_pool-0/flux_a_pool_info.json",
    "hailuo-2_3_a_doll-0.mp4",
    "hailuo-2_3_a_doll_info.json",
  ]);
});

test("--originals downloads original images only, without folders or video reference images", () => {
  const out = tempDir();
  run(DOWNLOAD, [...RANGE, out, "--originals"], { scenario: september() });
  assert.deepEqual(listFiles(out).filter((f) => !f.endsWith(".json")),
    ["flux_a_pool-0.jpg", "flux_a_pool-1.jpg"]);
});
