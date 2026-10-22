import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DOWNLOAD, EMBED, run, tempDir, snapshot, generation, image, upscale, hasExifTool } from "./helpers.mjs";

const skip = hasExifTool() ? false : "ExifTool is not installed";

const scenario = {
  generations: [
    generation("gen-pool-1111", "2026-09-20T10:00:00", "a pool at night", [
      image("img-1", "flux_a_pool-0.jpg", [upscale("up-1", "aurora-upscaler-creative")]),
      image("img-2", "flux_a_pool-1.jpg?serve=png"),
    ]),
  ],
};

const readTags = (file) => {
  const r = spawnSync("exiftool", ["-j", "-G1", "-XMP-dc:all", "-XMP-xmp:CreatorTool", "-IPTC:Keywords", file],
    { encoding: "utf8" });
  return JSON.parse(r.stdout)[0];
};

test("reports a missing folder clearly", () => {
  const result = run(EMBED, [path.join(tempDir(), "missing")]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Folder not found/);
});

test("embeds the prompt, model and upscaler into images", { skip }, () => {
  const out = tempDir();
  run(DOWNLOAD, ["2026-09-01", "2026-09-30", out], { scenario });

  const result = run(EMBED, [out]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Updated 3 file\(s\), 0 error\(s\)/);

  const upscaled = readTags(path.join(out, "flux_a_pool-0/flux_a_pool-0_aurora-upscaler-creative.jpg"));
  assert.equal(upscaled["XMP-dc:Description"], "a pool at night");
  assert.equal(upscaled["XMP-xmp:CreatorTool"], "Leonardo.ai Flux Schnell, upscaled with aurora-upscaler-creative");
  assert.ok(upscaled["IPTC:Keywords"].includes("aurora-upscaler-creative"));

  const png = readTags(path.join(out, "flux_a_pool-1.png"));
  assert.equal(png["XMP-dc:Description"], "a pool at night");
});

test("re-running only tags new files and leaves tagged ones untouched", { skip }, () => {
  const out = tempDir();
  run(DOWNLOAD, ["2026-09-01", "2026-09-30", out], { scenario });
  run(EMBED, [out]);
  const before = snapshot(out);

  const again = run(EMBED, [out]);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /Nothing new to tag\. 3 already tagged/);
  assert.deepEqual(snapshot(out), before);
});

test("--dry-run lists the files it would tag and changes nothing, log included", { skip }, () => {
  const out = tempDir();
  run(DOWNLOAD, ["2026-09-01", "2026-09-30", out], { scenario });
  const before = fs.readdirSync(out, { recursive: true }).sort();
  const files = snapshot(out);

  const result = run(EMBED, [out, "--dry-run"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Would tag .*flux_a_pool-1\.png/);
  assert.match(result.stdout, /Dry run done\. Would tag 3 file\(s\), 0 already tagged/);
  assert.deepEqual(fs.readdirSync(out, { recursive: true }).sort(), before, "no log written");
  assert.deepEqual(snapshot(out), files);
});

test("writes a timestamped log for each run with the files tagged and the errors", { skip }, () => {
  const logs = (dir) => fs.readdirSync(dir).filter((f) => f.startsWith("~leonardo-embed-log_")).sort();
  const out = tempDir();
  run(DOWNLOAD, ["2026-09-01", "2026-09-30", out], { scenario });
  fs.writeFileSync(path.join(out, "flux_a_pool-1.png"), "not really an image");

  const result = run(EMBED, [out]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Updated 2 file\(s\), 1 error\(s\)/);

  assert.equal(logs(out).length, 1);
  assert.match(logs(out)[0], /^~leonardo-embed-log_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.txt$/);
  const log = fs.readFileSync(path.join(out, logs(out)[0]), "utf8");
  assert.match(log, /^Options {2}none$/m);
  assert.match(log, /^ {2}Tagged {10} {5}2$/m);
  assert.match(log, /^Tagged \(2\)\n {2}flux_a_pool-0\/flux_a_pool-0\.jpg\n {2}flux_a_pool-0\/flux_a_pool-0_aurora-upscaler-creative\.jpg$/m);
  assert.match(log, /^Errors \(1\)\n {2}flux_a_pool-1\.png\n {6}Error: .+$/m);
  assert.doesNotMatch(log, /Error: .+ - \//, "file path not repeated in the error");

  // A second run gets its own log, numbered if it lands in the same second.
  run(EMBED, [out, "--force"]);
  assert.equal(logs(out).length, 2);
  const second = logs(out).map((f) => fs.readFileSync(path.join(out, f), "utf8")).find((l) => /--force/.test(l));
  assert.match(second, /^Options {2}--force$/m);
});
