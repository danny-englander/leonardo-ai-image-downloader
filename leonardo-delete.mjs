// Delete your Leonardo.ai generations within a date range, but only ones already backed up.
//
// Usage:
//   LEONARDO_API_KEY=your_key node leonardo-delete.mjs 2026-09-01 2026-09-30 ./leonardo-september
//   LEONARDO_API_KEY=your_key node leonardo-delete.mjs 2026-09-01 2026-09-30 ./leonardo-september --confirm
//
// Without --confirm this is a preview: it lists what it would delete and changes nothing.
// With --confirm it deletes those generations from Leonardo. That can't be undone.
//
// The folder is one the download script saved into. A generation is deleted only if every file
// the download script saves for it (each image or video and every upscale) is recorded in the
// folder's .leonardo-downloaded.json and still on disk. Anything else is kept and listed as kept.
// Leonardo deletes whole generations: all their images and upscales go together.
//
// Add --prompt to delete only generations whose prompt contains a word or phrase, and --except
// to keep some of those, e.g. --prompt lighthouse --except storm. Matching ignores case and
// works on whole words; * matches any letters. See lib/prompt-filter.mjs.
//
// --only=ID,ID,... limits the run to those generation IDs (the web page uses it so a confirmed
// delete removes exactly what its preview listed). --dry-run is the same as leaving out --confirm.
//
// Each confirmed run writes ~leonardo-delete-log_<date>.txt in the folder, listing what it deleted.
// Requires Node 24 (see .nvmrc). No npm packages needed.

import fs from "node:fs/promises";
import path from "node:path";
import { generationFileIds } from "./lib/generation-files.mjs";
import { takePromptOptions, promptMatcher, describeFilter } from "./lib/prompt-filter.mjs";

const API = "https://cloud.leonardo.ai/api/rest/v1";
const KEY = process.env.LEONARDO_API_KEY;
const promptOptions = takePromptOptions(process.argv.slice(2));
if (promptOptions.error) {
  console.error(promptOptions.error);
  process.exit(1);
}
const { prompts, excepts, rest: args } = promptOptions;
const matchesPrompt = promptMatcher(prompts, excepts);
const FILTER = describeFilter(prompts, excepts);
const CONFIRM = args.includes("--confirm") && !args.includes("--dry-run");
const onlyArg = args.find((a) => a.startsWith("--only="));
const ONLY = onlyArg ? new Set(onlyArg.slice("--only=".length).split(",").filter(Boolean)) : null;
const [startArg, endArg, folderArg] = args.filter((a) => !a.startsWith("--"));

if (!KEY || !startArg || !endArg || !folderArg) {
  console.error("Usage: LEONARDO_API_KEY=key node leonardo-delete.mjs START END FOLDER [--prompt WORD] [--except WORD] [--confirm]");
  console.error("FOLDER is the folder the download script saved these dates into.");
  console.error("Example: LEONARDO_API_KEY=abc123 node leonardo-delete.mjs 2026-09-01 2026-09-30 ./leonardo-september");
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
if (ONLY && ONLY.size === 0) {
  console.error("--only needs at least one generation ID.");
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

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

// "2026-09-20, 4 files: a pool at night", with the prompt shortened to one line.
function describe({ created, files, prompt }) {
  const text = (prompt ?? "").replace(/\s+/g, " ").trim();
  const short = text.length > 80 ? `${text.slice(0, 79)}…` : text || "(no prompt)";
  return `${created.toLocaleDateString("en-CA")}, ${files} file(s): ${short}`;
}

async function main() {
  const manifestFile = path.join(folderArg, ".leonardo-downloaded.json");
  if (!(await exists(manifestFile))) {
    throw new Error(`No .leonardo-downloaded.json in ${folderArg}, so nothing there is known to be backed up.\nGive the folder the download script saved these dates into.`);
  }
  const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8"));

  const me = await getJson(`${API}/me`);
  const userId = me.user_details?.[0]?.user?.id;
  if (!userId) throw new Error("Could not find your user ID in the /me response.");

  console.log(CONFIRM
    ? "Deleting from Leonardo. This can't be undone.\n"
    : "Preview: nothing will be deleted. Add --confirm to delete the generations listed as \"Would delete\".\n");
  if (FILTER) console.log(`Only generations whose ${FILTER}.\n`);

  // List everything first: deleting while paging would shift the pages under us.
  const toDelete = [];
  let kept = 0;
  let offset = 0;
  let done = false;
  const seen = new Set();
  while (!done) {
    const data = await getJson(`${API}/generations/user/${userId}?offset=${offset}&limit=${PAGE_SIZE}`);
    const gens = data.generations ?? [];
    if (gens.length === 0) break;

    for (const gen of gens) {
      // Leonardo's timestamps are UTC but often lack the "Z", which JS would read as local time.
      const ts = gen.createdAt;
      const created = new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(ts) ? ts : `${ts}Z`);
      if (created > end) continue;
      if (created < start) { done = true; break; }
      if (ONLY && !ONLY.has(gen.id)) continue;
      if (!matchesPrompt(gen.prompt)) continue;
      seen.add(gen.id);

      const ids = generationFileIds(gen);
      const entry = { id: gen.id, created, files: ids.length, prompt: gen.prompt };
      if (ids.length === 0) {
        kept++;
        console.log(`Kept ${gen.id} (nothing in it to back up) (${describe(entry)})`);
        continue;
      }
      const missing = [];
      for (const id of ids) {
        if (!manifest[id] || !(await exists(path.join(folderArg, manifest[id])))) missing.push(id);
      }
      if (missing.length) {
        kept++;
        console.log(`Kept ${gen.id} (not backed up: ${missing.length} of ${ids.length} file(s) missing from the folder) (${describe(entry)})`);
        continue;
      }
      toDelete.push(entry);
      if (!CONFIRM) console.log(`Would delete ${gen.id} (${describe(entry)})`);
    }

    offset += PAGE_SIZE;
    await sleep(300); // be gentle with the API
  }

  // IDs the page's preview listed that are no longer there or no longer match: left alone.
  for (const id of ONLY ?? []) {
    if (!seen.has(id)) { kept++; console.log(`Kept ${id} (no longer found in this date range and filter)`); }
  }

  const keptNote = kept ? ` Kept ${kept} (the "Kept" lines above say why).` : "";
  if (!CONFIRM) {
    const files = toDelete.reduce((n, e) => n + e.files, 0);
    console.log(`\nPreview done. Would delete ${toDelete.length} generation(s) (${files} file(s), all backed up in ${folderArg}).${keptNote}`);
    return;
  }

  if (toDelete.length === 0) {
    console.log(`\nDone. Nothing to delete.${keptNote}`);
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logFile = path.join(folderArg, `~leonardo-delete-log_${stamp}.txt`);
  await fs.writeFile(logFile, `Deleted from Leonardo.ai, backed up in ${path.resolve(folderArg)}\n\n`);

  let deleted = 0;
  let failed = 0;
  for (const entry of toDelete) {
    const res = await fetchWithRetry(`${API}/generations/${encodeURIComponent(entry.id)}`, { method: "DELETE", headers });
    if (!res.ok) {
      failed++;
      console.error(`Failed to delete ${entry.id}: ${res.status} ${res.statusText}`);
    } else {
      deleted++;
      console.log(`Deleted ${entry.id} (${describe(entry)})`);
      await fs.appendFile(logFile, `${entry.id}  ${describe(entry)}\n`);
    }
    await sleep(300);
  }

  console.log(`\nDone. Deleted ${deleted} generation(s) from Leonardo.${keptNote}`);
  console.log(`Delete log: ${logFile}`);
  if (failed) {
    console.error(`${failed} generation(s) could not be deleted. They're still on Leonardo.`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
