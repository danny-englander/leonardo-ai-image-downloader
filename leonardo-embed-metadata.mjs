// Embed the metadata from leonardo-download.mjs's *_info.json files into the images and videos
// themselves (EXIF, IPTC and XMP), so it travels with the file into Lightroom, Bridge, Finder, etc.
//
// Usage:
//   node leonardo-embed-metadata.mjs ./leonardo-september
//
// Requires ExifTool (brew install exiftool). Re-running only touches files that haven't been
// tagged yet (e.g. new downloads). Add --force to re-tag everything; values are replaced, not duplicated.
// Writes JPG, PNG, WebP and MP4. MP3s are skipped (ExifTool can't write audio tags).
// Each run writes ~leonardo-embed-log_<date>_<time>.txt in the folder, listing what happened to each file.
// Add --dry-run to list the files that would be tagged without changing them or writing a log.
//
// Files with signed Content Credentials (C2PA) are skipped, because changing them would make
// the credentials show as tampered. Add --include-signed to embed into those too.

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const INCLUDE_SIGNED = args.includes("--include-signed");
const FORCE = args.includes("--force");
const DRY = args.includes("--dry-run");
const folder = args.find((a) => !a.startsWith("--"));
if (!folder) {
  console.error("Usage: node leonardo-embed-metadata.mjs FOLDER [--include-signed] [--force] [--dry-run]");
  process.exit(1);
}
try {
  if (!(await fs.stat(folder)).isDirectory()) throw new Error();
} catch {
  console.error(`Folder not found: ${folder}`);
  console.error("Download into it first with leonardo-download.mjs, then run this script on it.");
  process.exit(1);
}
if (spawnSync("exiftool", ["-ver"]).status !== 0) {
  console.error("ExifTool not found. Install it with: brew install exiftool");
  process.exit(1);
}

const WRITABLE = new Set([".jpg", ".jpeg", ".png", ".webp", ".mp4"]);
const AI_SOURCE = "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia";

async function findInfoFiles(dir) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await findInfoFiles(p)));
    else if (/_info(_[^/]*)?\.json$/.test(entry.name)) out.push(p);
  }
  return out;
}

// "2026:09:24 10:38:14" and "-07:00" in this computer's time zone.
function exifDate(iso) {
  const d = new Date(iso);
  const pad = (n) => String(Math.abs(n)).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  return {
    local: `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    offset: `${off >= 0 ? "+" : "-"}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`,
  };
}

// ExifTool reads one argument per line; -ec lets values carry newlines as \n.
const esc = (v) => String(v).replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n");

function argsFor(file, info, entry) {
  const ext = path.extname(file).toLowerCase();
  const isVideo = ext === ".mp4";
  const { local, offset } = exifDate(info.createdUtc);
  const tool = entry.type === "upscale"
    ? `Leonardo.ai ${info.model}, upscaled with ${entry.upscaler}`
    : `Leonardo.ai ${info.model}`;
  const keywords = ["Leonardo.ai", "AI generated", info.model, entry.upscaler].filter(Boolean);
  const json = JSON.stringify({ ...info, file: entry.file, fileType: entry.type });
  const set = (tag, value) => (value == null || value === "" ? [] : [`-${tag}=${esc(value)}`]);

  const args = [
    // XMP: read by Lightroom, Bridge, Photoshop and most photo apps, for images and videos.
    ...set("XMP-dc:Description", info.prompt),
    ...set("XMP-dc:Source", `Leonardo.ai generation ${info.generationId}`),
    ...keywords.flatMap((k) => set("XMP-dc:Subject", k)),
    ...set("XMP-xmp:CreatorTool", tool),
    ...set("XMP-xmp:CreateDate", local + offset),
    ...set("XMP-photoshop:DateCreated", local + offset),
    ...set("XMP-iptcExt:DigitalSourceType", AI_SOURCE),
    ...set("XMP-iptcExt:AISystemUsed", `Leonardo.ai ${info.model}`),
    ...set("XMP-iptcExt:AISystemVersionUsed", info.modelVersion),
    ...set("XMP-iptcExt:AIPromptInformation", info.prompt),
  ];

  if (isVideo) {
    // QuickTime tags: shown by Finder, QuickTime Player and Photos.
    args.push(
      ...set("Keys:Description", info.prompt),
      ...set("ItemList:Description", info.prompt),
      ...set("ItemList:Comment", json),
      ...set("Keys:Software", tool),
      ...set("Keys:CreationDate", local + offset),
    );
  } else {
    // EXIF: read almost everywhere, including Finder's Get Info and Preview.
    args.push(
      ...set("EXIF:ImageDescription", info.prompt),
      ...set("EXIF:Software", tool),
      ...set("EXIF:DateTimeOriginal", local),
      ...set("EXIF:CreateDate", local),
      ...set("EXIF:OffsetTimeOriginal", offset),
      ...set("EXIF:UserComment", json), // the full info JSON, for scripts and tools
    );
    if (ext === ".png") {
      // PNG text chunks: some PNGs won't take EXIF, and many apps read these instead.
      args.push(
        ...set("PNG:Description", info.prompt),
        ...set("PNG:Software", tool),
        ...set("PNG:CreationTime", local + offset),
        ...set("PNG:Comment", json),
      );
    }
    if (ext === ".jpg" || ext === ".jpeg") {
      // IPTC (older standard, JPG only): caption is capped at 2000 characters.
      args.push(
        ...set("IPTC:Caption-Abstract", info.prompt.slice(0, 2000)),
        ...keywords.flatMap((k) => set("IPTC:Keywords", k.slice(0, 64))),
        ...set("IPTC:OriginatingProgram", "Leonardo.ai"),
        "-IPTC:CodedCharacterSet=UTF8",
      );
    }
  }
  return args;
}

// ExifTool runs every file in one process, so each file's command prints a numbered marker on
// stdout and stderr when it finishes. Splitting the output at the markers gives each file's result.
const marker = (i) => `@@leonardo-embed-done ${i}`;
function splitByFile(text) {
  const out = [];
  let lines = [];
  for (const line of (text ?? "").split("\n")) {
    const m = line.match(/^@@leonardo-embed-done (\d+)$/);
    if (m) { out[m[1]] = lines; lines = []; } else if (line.trim()) lines.push(line.trim());
  }
  return out;
}

// One ExifTool pass over the files to find which carry C2PA Content Credentials (stored in
// JUMBF boxes) and which this script has already tagged (CreatorTool starts with "Leonardo.ai").
// Paths are reported as given ($Directory/$FileName), not symlink-resolved, so they match ours.
async function scanFiles(files, tmpDir) {
  const listFile = path.join(tmpDir, "check.txt");
  await fs.writeFile(listFile, files.join("\n") + "\n");
  const r = spawnSync("exiftool",
    ["-q", "-q", "-m", "-api", "MissingTagValue=", "-p", "$Directory/$FileName\t$JUMBF:JUMDLabel\t$XMP-xmp:CreatorTool", "-@", listFile],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const signed = new Set();
  const tagged = new Set();
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    const [file, c2pa, tool] = line.split("\t");
    if (c2pa) signed.add(path.resolve(file));
    if (tool?.startsWith("Leonardo.ai")) tagged.add(path.resolve(file));
  }
  return { signed, tagged };
}

// Each run writes its own log in the folder, named with when it ran: a summary, and every file
// grouped by what happened to it. Already-tagged files are only counted, as re-runs have many.
const started = new Date();
const stamp = [started.getFullYear(), started.getMonth() + 1, started.getDate()].map((n) => String(n).padStart(2, "0")).join("-")
  + "_" + [started.getHours(), started.getMinutes(), started.getSeconds()].map((n) => String(n).padStart(2, "0")).join("-");
// The ~ puts the logs at the top of the folder in Finder.
let logFile = path.join(folder, `~leonardo-embed-log_${stamp}.txt`);
async function writeLog(r) {
  const groups = [
    ["Tagged", r.updated],
    ["Errors", r.failed],
    ["Unchanged", r.unchanged],
    ["Already tagged", r.alreadyTagged],
    ["Skipped (C2PA)", r.signed],
    ["Not writable", r.notWritable],
    ["Missing", r.missing],
    ["No file list", r.noFileList],
  ];
  const options = [FORCE && "--force", INCLUDE_SIGNED && "--include-signed"].filter(Boolean).join(" ");
  const out = [
    `Run      ${started.toLocaleString("en-US", { dateStyle: "full", timeStyle: "short" })}`,
    `Folder   ${path.resolve(folder)}`,
    `Options  ${options || "none"}`,
    "",
    "Summary",
    ...groups.map(([label, items]) => `  ${label.padEnd(16)}${String(items.length).padStart(6)}`),
  ];
  for (const [label, items] of groups) {
    if (items.length === 0 || items === r.alreadyTagged) continue;
    out.push("", `${label} (${items.length})`);
    for (const { file, notes = [] } of items) {
      out.push(`  ${path.relative(folder, file)}`, ...notes.map((n) => `      ${n}`));
    }
  }
  // Two runs in the same second: number the later one _2, _3, ...
  for (let n = 2; ; n++) {
    try {
      await fs.writeFile(logFile, out.join("\n") + "\n", { flag: "wx" });
      return;
    } catch (err) {
      if (err.code !== "EEXIST") return console.warn(`Couldn't write the log file: ${err.message}`);
      logFile = path.join(folder, `~leonardo-embed-log_${stamp}_${n}.txt`);
    }
  }
}

const infoFiles = await findInfoFiles(folder);
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "leonardo-exif-"));
const candidates = [];
const lines = [];
const queue = [];
const results = { updated: [], failed: [], unchanged: [], alreadyTagged: [], signed: [], notWritable: [], missing: [], noFileList: [] };

for (const infoFile of infoFiles) {
  const info = JSON.parse(await fs.readFile(infoFile, "utf8"));
  if (!info.files) {
    console.warn(`No file list in ${infoFile}: re-run leonardo-download.mjs on this folder first.`);
    results.noFileList.push({ file: infoFile });
    continue;
  }
  for (const entry of info.files) {
    const file = path.join(path.dirname(infoFile), entry.file);
    if (!WRITABLE.has(path.extname(file).toLowerCase())) { results.notWritable.push({ file }); continue; }
    try { await fs.access(file); } catch { console.warn(`Missing: ${file}`); results.missing.push({ file }); continue; }
    candidates.push({ file, info, entry });
  }
}

const { signed, tagged } = await scanFiles(candidates.map((c) => c.file), tmpDir);
for (const { file, info, entry } of candidates) {
  if (!INCLUDE_SIGNED && signed.has(path.resolve(file))) { results.signed.push({ file }); continue; }
  if (!FORCE && tagged.has(path.resolve(file))) { results.alreadyTagged.push({ file }); continue; }
  const done = marker(queue.length);
  lines.push(...argsFor(file, info, entry), "-echo3", done, "-echo4", done, file, "-execute");
  queue.push(file);
}
const counts = () => `${results.alreadyTagged.length} already tagged, ${results.signed.length} skipped (C2PA)`;
if (results.signed.length) console.log(`Skipping ${results.signed.length} file(s) with Content Credentials (C2PA).`);
if (results.alreadyTagged.length) console.log(`Skipping ${results.alreadyTagged.length} file(s) already tagged (use --force to re-tag).`);

if (DRY) {
  await fs.rm(tmpDir, { recursive: true, force: true });
  for (const file of queue) console.log(`Would tag ${file}`);
  console.log(`Dry run done. Would tag ${queue.length} file(s), ${counts()}, ${results.missing.length} missing, ${results.notWritable.length} not writable. No log written.`);
  process.exit(0);
}

if (queue.length === 0) {
  await fs.rm(tmpDir, { recursive: true, force: true });
  await writeLog(results);
  console.log(`Nothing new to tag. ${counts()}, ${results.notWritable.length} not writable.`);
  console.log(`Log: ${logFile}`);
  process.exit(0);
}

// One ExifTool process for everything: much faster than one per file.
const argFile = path.join(tmpDir, "args.txt");
await fs.writeFile(argFile, lines.join("\n") + "\n");
console.log(`Embedding metadata in ${queue.length} file(s)...`);
const result = spawnSync(
  "exiftool",
  // -P keeps file dates, -m tolerates minor issues, -ec allows \n in values, UTF-8 for IPTC.
  ["-@", argFile, "-common_args", "-overwrite_original", "-P", "-m", "-ec",
    "-charset", "iptc=UTF8", "-api", "QuickTimeUTC"],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);
await fs.rm(tmpDir, { recursive: true, force: true });

const stdout = splitByFile(result.stdout);
const stderr = splitByFile(result.stderr);
queue.forEach((file, i) => {
  // ExifTool ends its messages with " - <file>", which the log already shows.
  const errors = (stderr[i] ?? []).filter((l) => /^Error/.test(l)).map((l) => l.replace(` - ${file}`, ""));
  if (!stdout[i]) results.failed.push({ file, notes: ["ExifTool stopped before reaching this file"] });
  else if (stdout[i].some((l) => /^1 image files? updated/.test(l))) results.updated.push({ file });
  else if (errors.length) results.failed.push({ file, notes: errors });
  else results.unchanged.push({ file });
});

for (const { file, notes } of results.failed) console.error(`${notes.join("; ")} - ${file}`);
await writeLog(results);
console.log(`Done. Updated ${results.updated.length} file(s), ${results.failed.length} error(s), ${counts()}, ${results.notWritable.length} skipped (not writable, e.g. MP3).`);
console.log(`Log: ${logFile}`);
process.exit(results.failed.length ? 1 : 0);
