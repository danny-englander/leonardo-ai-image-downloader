// Shared helpers for the tests: build fake generations, run the scripts against the fake API,
// and inspect the output folder.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const root = path.join(import.meta.dirname, "..");
export const DOWNLOAD = path.join(root, "leonardo-download.mjs");
export const EMBED = path.join(root, "leonardo-embed-metadata.mjs");
export const DELETE = path.join(root, "leonardo-delete.mjs");
export const MOCK = path.join(import.meta.dirname, "mock-api.mjs");
const CDN = "https://cdn.leonardo.ai/users/user-1/generations";

export const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "leonardo-test-"));

// A completed upscale of an image, named the way Leonardo names them.
export const upscale = (id, upscaler) => ({
  id,
  url: `${CDN}/variation/${id}/${upscaler}_-0.jpg`,
  transformType: "UPSCALE",
  status: "COMPLETE",
});

export const image = (id, name, upscales = [], extra = {}) => ({
  id,
  url: `${CDN}/${name}`,
  generated_image_variation_generics: upscales,
  ...extra,
});

export const generation = (id, createdAt, prompt, images, extra = {}) => ({
  id,
  createdAt, // Leonardo sends UTC without a "Z"
  prompt,
  modelId: "model-flux",
  sdVersion: "FLUX",
  imageWidth: 1024,
  imageHeight: 768,
  seed: 42,
  outputType: "IMAGE",
  generated_images: images,
  ...extra,
});

export const MODELS = [{ id: "model-flux", name: "Flux Schnell" }];

// Run a script with the fake API. Returns { status, stdout, stderr, deleted }, where deleted
// lists the generation IDs the fake API has had deleted. Pass the same deletedFile to several
// runs to keep deleted generations gone between them.
export function run(script, args, { scenario, key = "test-api-key", deletedFile } = {}) {
  const env = { ...process.env, TZ: "UTC", LEONARDO_API_KEY: key };
  const nodeArgs = [];
  const dir = tempDir();
  env.MOCK_DELETED = deletedFile ?? path.join(dir, "deleted.txt");
  if (scenario) {
    const file = path.join(dir, "scenario.json");
    fs.writeFileSync(file, JSON.stringify({ models: MODELS, ...scenario }));
    env.MOCK_SCENARIO = file;
    nodeArgs.push("--import", MOCK);
  }
  if (key === null) delete env.LEONARDO_API_KEY;
  const result = spawnSync(process.execPath, [...nodeArgs, script, ...args], { env, encoding: "utf8" });
  let deleted = [];
  try { deleted = fs.readFileSync(env.MOCK_DELETED, "utf8").split("\n").filter(Boolean); } catch {}
  return { ...result, deleted };
}

// Every file under dir (relative paths, sorted), excluding the hidden tracking file and the embed log.
export function listFiles(dir) {
  return fs.readdirSync(dir, { recursive: true })
    .filter((f) => fs.statSync(path.join(dir, f)).isFile()
      && !f.endsWith(".leonardo-downloaded.json") && !/^~leonardo-(embed|delete)-log_/.test(f))
    .sort();
}

// A fingerprint of every file's contents, to check that a run changed nothing.
export function snapshot(dir) {
  return Object.fromEntries(listFiles(dir).map((f) => [
    f,
    crypto.createHash("md5").update(fs.readFileSync(path.join(dir, f))).digest("hex"),
  ]));
}

export const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

export const hasExifTool = () => spawnSync("exiftool", ["-ver"]).status === 0;
