// Download your Leonardo.ai images within a date range.
//
// Usage:
//   LEONARDO_API_KEY=your_key node leonardo-download.mjs 2026-09-01 2026-09-30 ./leonardo-images
//
// By default this downloads each original image plus every upscale of it. Upscales are
// named after the original with the upscaler added, so they sort next to it:
//   <original>.jpg, <original>_aurora-upscaler-creative.jpg, <original>_aurora-upscaler-precise.jpg
// To download only some kinds of file, name them (they can be combined):
//   --originals  original images (and music)
//   --upscaled   upscales
//   --videos     video MP4s
// e.g. --upscaled --videos downloads upscales and videos but not the original images.
//
// Dates are inclusive (the end date includes that whole day).
// Images keep the filenames Leonardo gave them. If two share a name, the
// generation ID is added to the later one. Each image that has upscales gets its
// own folder holding the original, its upscales and a JSON info file (prompt,
// model, size, seed, date and upscalers). Videos are saved as MP4s next to their thumbnails.
//
// Add --flat to save everything straight into the output folder, with no subfolders (easier
// to import into Lightroom). Each generation then has one info file covering its originals and
// upscales. Files that earlier runs put in subfolders are moved up, and the emptied subfolders
// removed. Running again without --flat sorts upscaled images back into subfolders.
//
// Re-running only downloads what's new: existing files are never overwritten (the hidden
// .leonardo-downloaded.json in the folder tracks what's been saved), and info files are only
// rewritten when new files are added to them.
// Add --dry-run to list what would be downloaded, moved and written without changing anything.
//
// To download only generations whose prompt contains a word or phrase, add --prompt (and
// --except to leave some out). Matching ignores case and works on whole words; * matches any
// letters, e.g. --prompt "lighthouse*" --except storm. See lib/prompt-filter.mjs.
// Requires Node 24 (see .nvmrc). No npm packages needed.

import fs from "node:fs/promises";
import path from "node:path";
import { isUpscale, videoUrlOf } from "./lib/generation-files.mjs";
import { takePromptOptions, promptMatcher, describeFilter } from "./lib/prompt-filter.mjs";

const API = "https://cloud.leonardo.ai/api/rest/v1";
const KEY = process.env.LEONARDO_API_KEY;
// --prompt and --except take a value, so take them out before reading the other arguments.
const promptOptions = takePromptOptions(process.argv.slice(2));
if (promptOptions.error) {
  console.error(promptOptions.error);
  process.exit(1);
}
const { prompts, excepts, rest: args } = promptOptions;
const matchesPrompt = promptMatcher(prompts, excepts);
const FILTER = describeFilter(prompts, excepts);
// Which kinds of file to download. With none of these options given, everything is downloaded.
const KINDS = { originals: "--originals", upscales: "--upscaled", videos: "--videos" };
const anyKind = Object.values(KINDS).some((flag) => args.includes(flag));
const WANT = Object.fromEntries(Object.entries(KINDS).map(([k, flag]) => [k, !anyKind || args.includes(flag)]));
const DRY = args.includes("--dry-run");
const FLAT = args.includes("--flat");
const [startArg, endArg, outArg = "./leonardo-images"] = args.filter((a) => !a.startsWith("--"));

if (!KEY || !startArg || !endArg) {
  console.error("Usage: LEONARDO_API_KEY=key node leonardo-download.mjs START END [OUTDIR] [--originals] [--upscaled] [--videos] [--prompt WORD] [--except WORD] [--flat] [--dry-run]");
  console.error("Example: LEONARDO_API_KEY=abc123 node leonardo-download.mjs 2026-09-01 2026-09-30");
  process.exit(1);
}

if (/paste|your[_-]?key/i.test(KEY)) {
  console.error("LEONARDO_API_KEY is still the placeholder. Put your real key in the .env file.");
  process.exit(1);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const start = new Date(`${startArg}T00:00:00`);
const end = new Date(`${endArg}T23:59:59.999`);
if (!DATE_RE.test(startArg) || !DATE_RE.test(endArg) || isNaN(start) || isNaN(end)) {
  console.error("Dates must be in YYYY-MM-DD format, e.g. 2026-09-01");
  process.exit(1);
}
if (start > end) {
  console.error("START date must be on or before END date.");
  process.exit(1);
}
const PAGE_SIZE = 50;

const headers = { accept: "application/json", authorization: `Bearer ${KEY}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry on rate limits (429) and server errors (5xx) with backoff.
async function fetchWithRetry(url, options, tries = 5) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, options);
    if (res.ok || attempt >= tries || (res.status !== 429 && res.status < 500)) return res;
    const wait = 1000 * 2 ** (attempt - 1);
    console.warn(`${res.status} from server, retrying in ${wait / 1000}s...`);
    await sleep(wait);
  }
}

async function getJson(url) {
  const res = await fetchWithRetry(url, { headers });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}\n${await res.text()}`);
  return res.json();
}

// Paths a dry run would have created, so later names in the same run still avoid them.
const planned = new Set();

async function exists(p) {
  if (planned.has(p)) return true;
  try { await fs.access(p); return true; } catch { return false; }
}

// The filename Leonardo gave the image (the last part of its URL), made safe for macOS/Windows.
function originalName(url, fallback) {
  const pathname = new URL(url).pathname;
  let name = path.basename(pathname);
  try { name = decodeURIComponent(name); } catch {}
  name = name.replace(/[\/\\:*?"<>|\x00-\x1f]/g, "_").trim();
  if (!path.extname(name)) name += path.extname(pathname) || ".jpg";
  return name && name !== path.extname(name) ? name : `${fallback}.jpg`;
}

// The upscaler's name, taken from the start of the upscale's filename,
// e.g. "aurora-upscaler-creative_-0.jpg" -> "aurora-upscaler-creative".
function upscalerLabel(url) {
  const label = originalName(url, "").split("_")[0].replace(/\.[^.]+$/, "").replace(/-\d*$/, "").toLowerCase();
  return /[a-z]/.test(label) ? label : "upscaled";
}

// The extension matching a file's actual contents. Leonardo sometimes serves PNG or WebP
// data under a .jpg name, which confuses photo apps and metadata tools.
function realExtension(buf, fallback) {
  const ascii = (start, end) => buf.subarray(start, end).toString("latin1");
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
  if (ascii(1, 4) === "PNG") return ".png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return ".webp";
  if (ascii(0, 3) === "GIF") return ".gif";
  if (ascii(4, 8) === "ftyp") return ".mp4";
  return fallback;
}

// Set the file's dates to when the image was generated, so Finder sorts them correctly.
async function setFileTimes(file, date) {
  try { await fs.utimes(file, date, date); } catch {}
}

// Other settings to include in the info file when they're set (Leonardo's own field names).
const EXTRA_SETTINGS = [
  "negativePrompt", "presetStyle", "guidanceScale", "inferenceSteps", "scheduler", "initStrength",
  "promptMagic", "promptMagicVersion", "promptMagicStrength", "photoReal", "photoRealStrength",
  "alchemy", "ultra", "motionModel", "motionStrength", "imageToVideo", "public",
];

// An image's info file contents: prompt, model, size, seed, date, other settings and upscales.
// `files` lists the files this info covers, e.g. { file, type: "original" | "video" | "upscale", upscaler }.
function buildInfo(gen, created, modelName, imageName, files) {
  const prefix = imageName.split("_")[0];
  const fromFilename = /^[a-z][a-z0-9.-]*$/i.test(prefix) && !/^[0-9a-f-]{20,}$/i.test(prefix) ? prefix : null;
  // Videos: the filename prefix can be cut short (e.g. "hailuo-2_3"), so use the video model.
  const settings = {};
  for (const key of EXTRA_SETTINGS) {
    const v = gen[key];
    if (v === null || v === undefined || v === "" || v === false || v === 0) continue;
    settings[key] = v;
  }
  return {
    prompt: gen.prompt ?? "",
    model: modelName ?? gen.motionModel ?? fromFilename ?? gen.sdVersion ?? "Unknown",
    modelVersion: gen.sdVersion ?? null,
    modelId: gen.modelId ?? null,
    created: created.toLocaleString("en-US", { dateStyle: "long", timeStyle: "short" }),
    createdUtc: created.toISOString(),
    width: gen.imageWidth ?? null,
    height: gen.imageHeight ?? null,
    seed: gen.seed ?? null,
    outputType: gen.outputType ?? "IMAGE",
    settings,
    upscales: files.filter((f) => f.type === "upscale").map(({ upscaler, file }) => ({ upscaler, file })),
    files,
    generationId: gen.id,
  };
}

async function main() {
  const me = await getJson(`${API}/me`);
  const userId = me.user_details?.[0]?.user?.id;
  if (!userId) throw new Error("Could not find your user ID in the /me response.");

  if (DRY) console.log("Dry run: nothing will be downloaded, moved or written.\n");
  else await fs.mkdir(outArg, { recursive: true });

  // Readable names for Leonardo's platform models (others fall back to the name in the filename).
  const modelNames = {};
  try {
    const pm = await getJson(`${API}/platformModels`);
    for (const m of pm.custom_models ?? []) modelNames[m.id] = m.name;
  } catch {}

  // Tracks which images are already downloaded, keyed by Leonardo image ID.
  const manifestFile = path.join(outArg, ".leonardo-downloaded.json");
  const manifest = (await exists(manifestFile))
    ? JSON.parse(await fs.readFile(manifestFile, "utf8"))
    : {};
  // A dry run still updates the manifest in memory, so the rest of the run sees what it would hold.
  const saveManifest = async () => { if (!DRY) await fs.writeFile(manifestFile, JSON.stringify(manifest, null, 2)); };

  // If the name is taken (e.g. the same prompt run twice), add the generation ID.
  // `dir` is a subfolder of the output folder ("" for the output folder itself).
  async function uniquePath(dir, name, genId) {
    const file = path.join(outArg, dir, name);
    if (!(await exists(file))) return file;
    const { name: base, ext } = path.parse(name);
    for (let n = 0; ; n++) {
      const alt = path.join(outArg, dir, `${base}_${genId.slice(0, 8)}${n ? `_${n}` : ""}${ext}`);
      if (!(await exists(alt))) return alt;
    }
  }

  // The subfolder that groups an image with its upscales, named after the image.
  // Remembered in the manifest so later runs add new upscales to the same folder.
  async function groupFolder(imageId, name, genId) {
    const key = `folder:${imageId}`;
    if (!manifest[key]) {
      // Folder names have no extension, so don't let uniquePath treat ".5-flash..." as one.
      const base = path.parse(name).name;
      let folder = base;
      for (let n = 0; await exists(path.join(outArg, folder)); n++) {
        folder = `${base}_${genId.slice(0, 8)}${n ? `_${n}` : ""}`;
      }
      manifest[key] = folder;
      await saveManifest();
    }
    if (DRY) planned.add(path.join(outArg, manifest[key]));
    else await fs.mkdir(path.join(outArg, manifest[key]), { recursive: true });
    return manifest[key];
  }

  // Existing info files are left alone unless the files they cover have changed
  // (e.g. a new upscale was downloaded), so re-runs don't rewrite them needlessly.
  async function writeInfo(dir, key, base, info, genId, created) {
    const file = manifest[key]
      ? path.join(outArg, manifest[key])
      : await uniquePath(dir, `${base}_info.json`, genId);
    try {
      const existing = JSON.parse(await fs.readFile(file, "utf8"));
      if (JSON.stringify(existing.files) === JSON.stringify(info.files)) return;
      infoUpdated++;
    } catch {
      infoCreated++;
    }
    if (DRY) {
      planned.add(file);
    } else {
      await fs.writeFile(file, JSON.stringify(info, null, 2) + "\n");
      await setFileTimes(file, created);
    }
    if (!manifest[key]) {
      manifest[key] = path.relative(outArg, file);
      await saveManifest();
    }
  }

  let offset = 0;
  let saved = 0;
  let skipped = 0;
  let moved = 0;
  let infoCreated = 0;
  let infoUpdated = 0;
  let foldersRemoved = 0;
  let done = false;
  let inRange = 0; // generations in the date range
  let matched = 0; // of those, the ones the prompt filter keeps
  const movedOut = new Set(); // files a dry run would have moved out of their folder
  const variationTypes = {};
  if (FILTER) console.log(`Only generations whose ${FILTER}.\n`);

  while (!done) {
    const data = await getJson(`${API}/generations/user/${userId}?offset=${offset}&limit=${PAGE_SIZE}`);
    const gens = data.generations ?? [];
    if (gens.length === 0) break;

    for (const gen of gens) {
      // Leonardo's timestamps are UTC but often lack the "Z", which JS would read as local time.
      const ts = gen.createdAt;
      const created = new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(ts) ? ts : `${ts}Z`);

      if (created > end) continue;           // newer than range, keep paging back
      if (created < start) { done = true; break; } // older than range, stop
      inRange++;
      if (!matchesPrompt(gen.prompt)) continue;
      matched++;

      const images = gen.generated_images ?? [];
      const infoGroups = []; // { key, dir, name } for each info file to write after downloading
      const infoBase = (name) => path.parse(name).name.replace(/[-_]\d+$/, "");
      const modelName = modelNames[gen.modelId];
      let firstName = null;
      let anyLoose = false; // something from this generation is saved outside a group folder
      const oldFolders = []; // with --flat: images whose files an earlier run grouped in a folder

      // Work out what to download: each original image and/or its upscales.
      // An image with upscales gets its own folder holding the original, the upscales and an info file.
      // Videos are saved as just the MP4: their JPG is the reference image, already saved from its own generation.
      const downloads = [];
      for (let i = 0; i < images.length; i++) {
        const img = images[i];
        if (!img.url) continue;
        const name = originalName(img.url, `${gen.id}_${i}`);
        firstName ??= name;

        const upscales = [];
        if (WANT.upscales) {
          const labelsUsed = {};
          for (const v of img.generated_image_variation_generics ?? []) {
            variationTypes[v.transformType] = (variationTypes[v.transformType] ?? 0) + 1;
            if (!isUpscale(v)) continue;
            // Same upscaler used more than once on this image: number them _2, _3, ...
            let label = upscalerLabel(v.url);
            labelsUsed[label] = (labelsUsed[label] ?? 0) + 1;
            if (labelsUsed[label] > 1) label += `_${labelsUsed[label]}`;
            const ext = path.extname(new URL(v.url).pathname) || path.extname(name);
            upscales.push({ id: v.id, url: v.url, name: `${path.parse(name).name}_${label}${ext}`, type: "upscale", upscaler: label });
          }
        }

        const videoUrl = videoUrlOf(img);
        const originals = [];
        const isVideo = videoUrl || gen.outputType === "VIDEO";
        if (WANT.originals && !isVideo) originals.push({ id: img.id, url: img.url, name, type: "original" });
        if (WANT.videos && videoUrl) originals.push({ id: `video:${img.id}`, url: videoUrl, name: `${path.parse(name).name}.mp4`, type: "video" });

        const imageKey = img.id ?? `${gen.id}_${i}`;
        // With --flat, upscales are saved loose too, next to their original.
        if (FLAT || upscales.length === 0) {
          if (FLAT && manifest[`folder:${imageKey}`]) oldFolders.push(imageKey);
          const loose = [...originals, ...upscales];
          if (loose.length === 0) continue;
          for (const o of loose) downloads.push({ ...o, dir: "", group: "loose" });
          anyLoose = true;
          continue;
        }

        const dir = await groupFolder(imageKey, name, gen.id);
        const group = `infojson:${imageKey}`;
        infoGroups.push({ key: group, dir, name });
        for (const o of originals) downloads.push({ ...o, dir, group });
        for (const u of upscales) downloads.push({ ...u, dir, group });
      }

      // Nothing of the requested kinds in this generation (and so no info file for it).
      if (downloads.length === 0) continue;

      for (const d of downloads) {
        const { id, url, name, dir } = d;
        // Already downloaded on an earlier run (even if the file was renamed to avoid a clash).
        // A file that has since been deleted from disk is downloaded again.
        if (id && manifest[id] && (await exists(path.join(outArg, manifest[id])))) {
          d.saved = manifest[id];
          skipped++;
          // An image saved loose that has since been upscaled: move it into its new group folder.
          if (path.dirname(d.saved) !== (dir || ".") && (await exists(path.join(outArg, d.saved)))) {
            const target = await uniquePath(dir, path.basename(d.saved), gen.id);
            if (DRY) { planned.add(target); movedOut.add(path.join(outArg, d.saved)); }
            else await fs.rename(path.join(outArg, d.saved), target);
            d.saved = manifest[id] = path.relative(outArg, target);
            await saveManifest();
            moved++;
            console.log(`${DRY ? "Would move" : "Moved"} ${target}`);
          }
          continue;
        }

        // A dry run doesn't fetch the file, so the name keeps the extension from Leonardo's URL.
        if (DRY) {
          const file = await uniquePath(dir, name, gen.id);
          planned.add(file);
          d.saved = path.relative(outArg, file);
          if (id) manifest[id] = d.saved;
          saved++;
          console.log(`Would save ${file}`);
          continue;
        }

        const res = await fetchWithRetry(url);
        if (!res.ok) { console.warn(`Failed: ${url} (${res.status})`); continue; }
        const buf = Buffer.from(await res.arrayBuffer());
        const { name: base, ext } = path.parse(name);
        const file = await uniquePath(dir, base + realExtension(buf, ext), gen.id);
        await fs.writeFile(file, buf);
        await setFileTimes(file, created);
        d.saved = path.relative(outArg, file);
        if (id) {
          manifest[id] = d.saved;
          await saveManifest();
        }
        saved++;
        console.log(`Saved ${file}`);
      }

      // With --flat, remove the folders earlier runs made for these images once their files have
      // moved out. A folder still holding anything else (e.g. kinds not downloaded this run) stays.
      for (const imageKey of oldFolders) {
        const folder = path.join(outArg, manifest[`folder:${imageKey}`]);
        const info = manifest[`infojson:${imageKey}`];
        let left;
        try { left = await fs.readdir(folder); } catch { left = []; }
        left = left.filter((f) => f !== ".DS_Store" && !movedOut.has(path.join(folder, f))
          && !(info && f === path.basename(info)));
        if (left.length) continue;
        if (!DRY) await fs.rm(folder, { recursive: true, force: true });
        delete manifest[`folder:${imageKey}`];
        delete manifest[`infojson:${imageKey}`];
        await saveManifest();
        foldersRemoved++;
        console.log(`${DRY ? "Would remove" : "Removed"} empty folder ${folder}`);
      }

      // Write the info files, listing the files each one covers under their saved names.
      // Images that aren't in a group folder share one info file per generation.
      if (anyLoose && firstName) {
        infoGroups.push({ key: `infojson:${gen.id}`, dir: "", name: firstName, loose: true });
      } else if (manifest[`infojson:${gen.id}`]) {
        // Every loose image of this generation has moved into a group folder: drop the old info file.
        if (!DRY) await fs.rm(path.join(outArg, manifest[`infojson:${gen.id}`]), { force: true });
        delete manifest[`infojson:${gen.id}`];
        await saveManifest();
      }
      for (const g of infoGroups) {
        const files = downloads
          .filter((d) => d.saved && (g.loose ? d.group === "loose" : d.group === g.key))
          .map(({ saved, type, upscaler }) => ({ file: path.basename(saved), type, ...(upscaler && { upscaler }) }));
        const info = buildInfo(gen, created, modelName, g.name, files);
        await writeInfo(g.dir, g.key, infoBase(g.name), info, gen.id, created);
      }
    }

    offset += PAGE_SIZE;
    await sleep(300); // be gentle with the API
  }

  const movedWhy = FLAT
    ? "out of subfolders into the main folder"
    : "into group folders because they now have upscales";
  if (DRY) {
    console.log(`\nDry run done. Would save ${saved} new file(s), skip ${skipped} already downloaded.`);
    console.log(`Info files: would write ${infoCreated} new, update ${infoUpdated} with new files, leave the rest unchanged.`);
    if (moved) console.log(`Would move ${moved} file(s) ${movedWhy}.`);
    if (foldersRemoved) console.log(`Would remove ${foldersRemoved} emptied subfolder(s).`);
  } else {
    console.log(`\nDone. Saved ${saved} new file(s), skipped ${skipped} already downloaded.`);
    console.log(`Info files: ${infoCreated} new, ${infoUpdated} updated with new files, the rest unchanged.`);
    if (moved) console.log(`Moved ${moved} file(s) ${movedWhy}.`);
    if (foldersRemoved) console.log(`Removed ${foldersRemoved} emptied subfolder(s).`);
  }
  if (FILTER) console.log(`Prompt filter: ${matched} of ${inRange} generation(s) in the date range matched.`);
  if (WANT.upscales) {
    const seen = Object.entries(variationTypes).map(([t, n]) => `${t} (${n})`).join(", ");
    console.log(`Variation types found in this date range: ${seen || "none"}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
