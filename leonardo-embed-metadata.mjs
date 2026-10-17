// Embed the metadata from leonardo-download.mjs's *_info.json files into the images and videos
// themselves (EXIF, IPTC and XMP), so it travels with the file into Lightroom, Bridge, Finder, etc.
//
// Usage:
//   node leonardo-embed-metadata.mjs ./leonardo-september
//
// Requires ExifTool (brew install exiftool). Re-running only touches files that haven't been
// tagged yet (e.g. new downloads). Add --force to re-tag everything; values are replaced, not duplicated.
// Writes JPG, PNG, WebP and MP4. MP3s are skipped (ExifTool can't write audio tags).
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
const folder = args.find((a) => !a.startsWith("--"));
if (!folder) {
  console.error("Usage: node leonardo-embed-metadata.mjs FOLDER [--include-signed] [--force]");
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
  return [...args, file, "-execute"];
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

const infoFiles = await findInfoFiles(folder);
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "leonardo-exif-"));
const candidates = [];
const lines = [];
let queued = 0;
let skipped = 0;
let signedSkipped = 0;
let taggedSkipped = 0;

for (const infoFile of infoFiles) {
  const info = JSON.parse(await fs.readFile(infoFile, "utf8"));
  if (!info.files) {
    console.warn(`No file list in ${infoFile}: re-run leonardo-download.mjs on this folder first.`);
    continue;
  }
  for (const entry of info.files) {
    const file = path.join(path.dirname(infoFile), entry.file);
    if (!WRITABLE.has(path.extname(file).toLowerCase())) { skipped++; continue; }
    try { await fs.access(file); } catch { console.warn(`Missing: ${file}`); continue; }
    candidates.push({ file, info, entry });
  }
}

const { signed, tagged } = await scanFiles(candidates.map((c) => c.file), tmpDir);
for (const { file, info, entry } of candidates) {
  if (!INCLUDE_SIGNED && signed.has(path.resolve(file))) { signedSkipped++; continue; }
  if (!FORCE && tagged.has(path.resolve(file))) { taggedSkipped++; continue; }
  lines.push(...argsFor(file, info, entry));
  queued++;
}
if (signedSkipped) console.log(`Skipping ${signedSkipped} file(s) with Content Credentials (C2PA).`);
if (taggedSkipped) console.log(`Skipping ${taggedSkipped} file(s) already tagged (use --force to re-tag).`);

if (queued === 0) {
  await fs.rm(tmpDir, { recursive: true, force: true });
  console.log(`Nothing new to tag. ${taggedSkipped} already tagged, ${signedSkipped} skipped (C2PA), ${skipped} not writable.`);
  process.exit(0);
}

// One ExifTool process for everything: much faster than one per file.
const argFile = path.join(tmpDir, "args.txt");
await fs.writeFile(argFile, lines.join("\n") + "\n");
console.log(`Embedding metadata in ${queued} file(s)...`);
const result = spawnSync(
  "exiftool",
  // -P keeps file dates, -m tolerates minor issues, -ec allows \n in values, UTF-8 for IPTC.
  ["-@", argFile, "-common_args", "-overwrite_original", "-P", "-m", "-ec",
    "-charset", "iptc=UTF8", "-api", "QuickTimeUTC"],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);
await fs.rm(tmpDir, { recursive: true, force: true });

const updated = (result.stdout.match(/(\d+) image files? updated/g) ?? [])
  .reduce((n, m) => n + Number(m.match(/\d+/)[0]), 0);
const errors = (result.stderr || "").split("\n").filter((l) => /^Error/.test(l));
for (const e of errors) console.error(e);
console.log(`Done. Updated ${updated} file(s), ${errors.length} error(s), ${taggedSkipped} already tagged, ${signedSkipped} skipped (C2PA), ${skipped} skipped (not writable, e.g. MP3).`);
process.exit(errors.length ? 1 : 0);
