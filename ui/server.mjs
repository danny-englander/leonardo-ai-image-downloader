// A local web page for the download and embed scripts.
//
// Usage:
//   npm run ui            (or: node ui/server.mjs [--port 4580] [--no-open])
//
// It listens on 127.0.0.1 only and opens the page in your browser. The page runs
// leonardo-download.mjs, leonardo-embed-metadata.mjs and leonardo-delete.mjs unchanged, as child
// processes, and streams their output live. LEONARDO_API_KEY is read from .env (or the environment) here on
// the server and handed to the download script; it is never sent to the page.
//
// Because it writes files and runs commands, every request must carry a matching Host header
// (blocks DNS rebinding), a same-origin Origin header when it has one (blocks cross-site
// requests), and every /api request needs the token that is put in the page at launch.
//
// Deleting takes two requests: a preview, then a confirm that names that preview. The confirmed
// run is limited (--only) to the generations the preview listed, and is refused if any setting
// has changed since, so it never deletes more than the page showed.
// Requires Node 24. No npm packages needed.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseEnv } from "node:util";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { takePromptOptions } from "../lib/prompt-filter.mjs";

const UI = import.meta.dirname;
const ROOT = path.join(UI, "..");
export const DOWNLOAD = path.join(ROOT, "leonardo-download.mjs");
export const EMBED = path.join(ROOT, "leonardo-embed-metadata.mjs");
export const DELETE = path.join(ROOT, "leonardo-delete.mjs");

const STATIC = {
  "/favicon.svg": ["favicon.svg", "image/svg+xml"],
  "/kit/theme.css": ["kit/theme.css", "text/css; charset=utf-8"],
  "/fonts/OverusedGrotesk-VF.woff2": ["fonts/OverusedGrotesk-VF.woff2", "font/woff2"],
  "/fonts/SourceCodePro-VF.woff2": ["fonts/SourceCodePro-VF.woff2", "font/woff2"],
};
const MAX_RECENT = 8;
const MAX_LINES = 5000; // output kept for a page that connects mid-job
const LOG_RE = /^~leonardo-embed-log_.*\.txt$/;
// Lines from the scripts that make up the summary at the end of a run.
const SUMMARY_RE = /^(Done\.|Dry run done\.|Preview done\.|Nothing new to tag|Info files:|Moved \d|Would move \d|Removed \d|Would remove \d|Skipping \d|Variation types|Skipped embed|Prompt filter:|Delete log:|\d+ generation\(s\) could not be deleted)/;
// A generation a delete preview lists, e.g. "Would delete gen-123 (2026-09-20, 4 file(s): a pool)".
const WOULD_DELETE_RE = /^Would delete (\S+) \(/;

// ---------- Input validation ----------

export function isDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d) && d.toISOString().slice(0, 10) === s; // rejects 2026-02-30
}

// An absolute folder path, normalized. Returns null if it isn't one.
export function cleanFolder(s) {
  if (typeof s !== "string") return null;
  const p = s.trim();
  if (!p || p.length > 1024 || p.includes("\0") || !path.isAbsolute(p)) return null;
  const n = path.normalize(p);
  return n.length > 1 ? n.replace(/\/+$/, "") : n;
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// The prompt filter boxes: comma-separated words or phrases, as --prompt and --except arguments.
// Returns { args } or { error }.
export function promptArgs(body) {
  const args = [];
  for (const [field, flag, name] of [["prompt", "--prompt", "Prompt contains"], ["except", "--except", "Except"]]) {
    const value = body[field] ?? "";
    if (typeof value !== "string" || value.length > 500) return { error: `${name} must be text of up to 500 characters.` };
    for (const term of value.split(",").map((t) => t.trim()).filter(Boolean)) args.push(`${flag}=${term}`);
  }
  const { error } = takePromptOptions(args);
  return error ? { error: error.replace(/^--prompt/, "Prompt contains:").replace(/^--except/, "Except:") } : { args };
}

// Check a run request from the page. Returns { error } or { job } with the steps to run.
export function validateRun(body) {
  if (!body || typeof body !== "object") return { error: "Expected a JSON object." };
  const mode = body.mode ?? "download";
  if (!["download", "embed", "delete"].includes(mode)) return { error: "Mode must be download, embed or delete." };
  const folder = cleanFolder(body.folder);
  if (!folder) return { error: "Folder must be an absolute path, e.g. /Volumes/Drive/Leonardo/2026-10." };

  const dry = body.dryRun === true ? ["--dry-run"] : [];
  const embedArgs = [folder];
  if (body.force === true) embedArgs.push("--force");
  if (body.includeSigned === true) embedArgs.push("--include-signed");
  embedArgs.push(...dry);

  if (mode === "embed") {
    if (!isDir(folder)) return { error: `Folder not found: ${folder}` };
    return { job: { mode, folder, dryRun: dry.length > 0, steps: [{ name: "embed", script: EMBED, args: embedArgs }] } };
  }

  if (!isDate(body.start) || !isDate(body.end)) return { error: "Dates must be real dates in YYYY-MM-DD format." };
  if (body.start > body.end) return { error: "The start date must be on or before the end date." };
  const filter = promptArgs(body);
  if (filter.error) return { error: filter.error };

  if (mode === "delete") {
    if (!isDir(folder)) return { error: `Folder not found: ${folder}` };
    if (!fs.existsSync(path.join(folder, ".leonardo-downloaded.json"))) {
      return { error: "That folder has no download record (.leonardo-downloaded.json). Choose the folder you downloaded these dates into." };
    }
    const args = [body.start, body.end, folder, ...filter.args];
    // `key` identifies the settings, so a confirm can check they match its preview.
    return { job: { mode, folder, dryRun: false, confirm: false, key: JSON.stringify(args), steps: [{ name: "delete", script: DELETE, args }] } };
  }

  if (!isDir(folder) && !isDir(path.dirname(folder))) {
    return { error: `Neither the folder nor its parent exists: ${folder}` };
  }
  const kinds = body.kinds ?? {};
  const flags = [["originals", "--originals"], ["upscales", "--upscaled"], ["videos", "--videos"]];
  const chosen = flags.filter(([k]) => kinds[k] !== false);
  if (!chosen.length) return { error: "Choose at least one kind of file to download." };
  // All three on means no flags, the same as the command line's default.
  const kindArgs = chosen.length === flags.length ? [] : chosen.map(([, f]) => f);

  const flat = body.flat === true ? ["--flat"] : [];
  const steps = [{ name: "download", script: DOWNLOAD, args: [body.start, body.end, folder, ...kindArgs, ...flat, ...filter.args, ...dry] }];
  if (body.embed === true) {
    // A dry run downloads nothing, so an embed dry run after it would only list missing files.
    steps.push(dry.length
      ? { name: "embed", note: "Skipped embed in a dry run: the files it would tag aren't downloaded yet." }
      : { name: "embed", script: EMBED, args: embedArgs });
  }
  return { job: { mode, folder, dryRun: dry.length > 0, steps } };
}

// ---------- The newest embed log in a folder ----------

export function newestLog(folder) {
  let names;
  try { names = fs.readdirSync(folder).filter((f) => LOG_RE.test(f)); } catch { return null; }
  if (!names.length) return null;
  const withTime = names.map((f) => ({ f, t: fs.statSync(path.join(folder, f)).mtimeMs }));
  withTime.sort((a, b) => b.t - a.t || b.f.localeCompare(a.f));
  return path.join(folder, withTime[0].f);
}

// ---------- Server ----------

// Options (the tests use these): port, token, recentFile, envFile, nodeArgs (extra node
// arguments for the scripts, e.g. a mock API), env (extra environment for the scripts),
// chooseFolder and openFolder (replace the macOS calls).
export function createUiServer(options = {}) {
  const token = options.token ?? crypto.randomBytes(24).toString("hex");
  const recentFile = options.recentFile ?? path.join(ROOT, ".leonardo-ui.json");
  const envFile = options.envFile ?? path.join(ROOT, ".env");
  const nodeArgs = options.nodeArgs ?? [];
  const chooseFolder = options.chooseFolder ?? osascriptChooseFolder;
  const openFolder = options.openFolder ?? ((p) => execFile("open", [p]));
  // Read once, so the page always matches this server's code. Reading it per request let a
  // server started before an update show new controls (like Dry run) that it would ignore.
  const page = fs.readFileSync(path.join(UI, "index.html"), "utf8").replace("__TOKEN__", token);

  let job = null; // { id, mode, folder, steps, lines, child, stopped, done }
  const clients = new Set();
  let port = 0;

  const origins = () => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  const hosts = () => [`127.0.0.1:${port}`, `localhost:${port}`];

  const readRecent = () => {
    try {
      const list = JSON.parse(fs.readFileSync(recentFile, "utf8")).recent;
      return Array.isArray(list) ? list.filter((p) => typeof p === "string") : [];
    } catch { return []; }
  };
  const addRecent = (folder) => {
    const recent = [folder, ...readRecent().filter((p) => p !== folder)].slice(0, MAX_RECENT);
    try { fs.writeFileSync(recentFile, JSON.stringify({ recent }, null, 2) + "\n"); } catch {}
  };

  // The API key and anything else from .env, read fresh for each job so an edit needs no restart.
  const scriptEnv = () => {
    let fromFile = {};
    try { fromFile = parseEnv(fs.readFileSync(envFile, "utf8")); } catch {}
    return { ...process.env, ...fromFile, ...options.env };
  };

  const send = (event, data) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(msg);
  };
  const emitLine = (stream, text) => {
    const line = { stream, text, step: job.step };
    job.lines.push(line);
    if (job.lines.length > MAX_LINES) job.lines.shift();
    send("line", line);
  };

  const jobState = () => job && {
    id: job.id, mode: job.mode, folder: job.folder, dryRun: job.dryRun, confirm: job.confirm ?? false,
    running: !job.done, result: job.result ?? null,
  };

  async function runJob(j) {
    let code = 0;
    for (const [i, step] of j.steps.entries()) {
      if (j.stopped) break;
      if (step.name === "embed" && i > 0 && code !== 0) {
        j.step = step.name;
        emitLine("info", "Skipped embed because the download did not finish cleanly.");
        break;
      }
      j.step = step.name;
      if (step.note) { emitLine("info", step.note); continue; }
      const shown = ["node", path.basename(step.script), ...step.args].join(" ");
      emitLine("info", `$ ${shown}`);
      send("step", { name: step.name });
      code = await new Promise((resolve) => {
        // An args array and no shell, so nothing in a path or date is ever interpreted.
        const child = spawn(process.execPath, [...nodeArgs, step.script, ...step.args],
          { cwd: ROOT, env: scriptEnv(), stdio: ["ignore", "pipe", "pipe"] });
        j.child = child;
        for (const stream of ["stdout", "stderr"]) {
          let rest = "";
          child[stream].setEncoding("utf8");
          child[stream].on("data", (chunk) => {
            const parts = (rest + chunk).split(/\r?\n|\r/);
            rest = parts.pop();
            for (const text of parts) emitLine(stream, text);
          });
          child[stream].on("end", () => { if (rest) emitLine(stream, rest); });
        }
        child.on("error", (err) => { emitLine("stderr", String(err)); resolve(1); });
        child.on("close", (c, signal) => resolve(signal ? 1 : c));
      });
      j.child = null;
    }
    // e.g. [{ step: "download", text: "Done. Saved 4 new file(s), ..." }, { step: "embed", ... }]
    const summary = j.lines
      .filter((l) => (l.stream !== "info" || /^Skipped embed/.test(l.text)) && SUMMARY_RE.test(l.text.trim()))
      .map((l) => ({ step: l.step, text: l.text.trim() }));
    j.result = { code, stopped: j.stopped, summary, hasLog: j.mode !== "delete" && Boolean(newestLog(j.folder)) };
    // A finished delete preview: remember what it listed, for the confirm to delete exactly that.
    if (j.mode === "delete" && !j.confirm) {
      const ids = j.lines.filter((l) => l.stream === "stdout").map((l) => WOULD_DELETE_RE.exec(l.text)?.[1]).filter(Boolean);
      if (code === 0 && !j.stopped) j.previewIds = ids;
      j.result.deleteCount = j.previewIds?.length ?? 0;
    }
    j.done = true;
    emitLine("info", j.stopped ? "Stopped." : code === 0 ? "Finished." : `Finished with exit code ${code}.`);
    send("done", jobState());
  }

  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 16 * 1024) { reject(new Error("Body too large")); req.destroy(); } else chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
      catch { reject(new Error("Body is not valid JSON")); }
    });
    req.on("error", reject);
  });

  const tokenOk = (given) => {
    if (typeof given !== "string") return false;
    const a = Buffer.from(given), b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");

    // DNS rebinding: a hostile site that points its own name at 127.0.0.1 sends its name here.
    if (!hosts().includes(req.headers.host)) return json(res, 403, { error: "Bad Host header." });
    // Cross-site requests: browsers send Origin on POSTs and on cross-origin GETs.
    const origin = req.headers.origin;
    if (origin !== undefined && !origins().includes(origin)) return json(res, 403, { error: "Bad Origin header." });
    if (req.headers["sec-fetch-site"] === "cross-site") return json(res, 403, { error: "Cross-site request." });

    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      });
      return res.end(page);
    }
    if (req.method === "GET" && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      res.writeHead(200, { "content-type": type, "cache-control": "no-cache" });
      return res.end(fs.readFileSync(path.join(UI, file)));
    }
    if (!url.pathname.startsWith("/api/")) return json(res, 404, { error: "Not found." });

    // Every API call needs the launch token: in a header, or in the query for EventSource.
    if (!tokenOk(req.headers["x-token"] ?? url.searchParams.get("token"))) {
      return json(res, 403, { error: "Missing or wrong token. Reload the page." });
    }
    const route = `${req.method} ${url.pathname}`;

    if (route === "GET /api/state") return json(res, 200, { recent: readRecent(), job: jobState() });

    if (route === "GET /api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`event: hello\ndata: ${JSON.stringify({ job: jobState(), lines: job?.lines ?? [] })}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (route === "GET /api/log") {
      const folder = cleanFolder(url.searchParams.get("folder"));
      if (!folder) return json(res, 400, { error: "Folder must be an absolute path." });
      const file = newestLog(folder);
      if (!file) return json(res, 404, { error: "No embed log in this folder yet." });
      return json(res, 200, { file, text: fs.readFileSync(file, "utf8") });
    }

    if (req.method !== "POST") return json(res, 404, { error: "Not found." });
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) {
      return json(res, 415, { error: "Send JSON." });
    }
    let body;
    try { body = await readBody(req); } catch (err) { return json(res, 400, { error: err.message }); }

    if (route === "POST /api/run") {
      if (job && !job.done) return json(res, 409, { error: "A job is already running." });
      const { error, job: spec } = validateRun(body);
      if (error) return json(res, 400, { error });
      if (spec.mode === "delete" && body.confirm === true) {
        // Only straight after its preview, with the same settings, and only what it listed.
        const preview = job;
        if (!preview || preview.id !== body.previewId || preview.mode !== "delete" || preview.confirm || !preview.previewIds) {
          return json(res, 409, { error: "Preview the deletion first, then confirm it." });
        }
        if (preview.key !== spec.key) return json(res, 409, { error: "The settings changed since the preview. Preview again." });
        if (!preview.previewIds.length) return json(res, 409, { error: "The preview found nothing to delete." });
        spec.confirm = true;
        spec.steps[0].args.push(`--only=${preview.previewIds.join(",")}`, "--confirm");
      }
      job = { id: crypto.randomUUID(), ...spec, lines: [], child: null, stopped: false, done: false };
      addRecent(spec.folder);
      send("start", jobState());
      runJob(job);
      return json(res, 202, { job: jobState(), recent: readRecent() });
    }

    if (route === "POST /api/stop") {
      if (!job || job.done) return json(res, 409, { error: "Nothing is running." });
      job.stopped = true;
      job.child?.kill("SIGTERM");
      return json(res, 200, { ok: true });
    }

    if (route === "POST /api/choose-folder") {
      const picked = await chooseFolder();
      return json(res, 200, picked ? { folder: cleanFolder(picked) } : { cancelled: true });
    }

    if (route === "POST /api/open") {
      const folder = cleanFolder(body.folder);
      if (!folder || !isDir(folder)) return json(res, 400, { error: "Folder not found." });
      openFolder(folder);
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: "Not found." });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) json(res, 500, { error: String(err.message ?? err) });
      else res.end();
    });
  });
  server.on("listening", () => { port = server.address().port; });
  server.on("close", () => { for (const res of clients) res.end(); job?.child?.kill("SIGTERM"); });

  return {
    server,
    token,
    get port() { return port; },
    get job() { return job; },
    listen: (p = options.port ?? 0) => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(p, "127.0.0.1", () => { server.off("error", reject); resolve(server.address().port); });
    }),
    close: () => new Promise((resolve) => { for (const res of clients) res.end(); server.close(() => resolve()); }),
  };
}

// macOS folder picker. Resolves to a POSIX path, or null if cancelled.
function osascriptChooseFolder() {
  return new Promise((resolve) => {
    execFile("osascript", ["-e", "POSIX path of (choose folder)"], (err, stdout) => {
      resolve(err ? null : stdout.trim() || null);
    });
  });
}

// ---------- Run from the command line ----------

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const portArg = argv.indexOf("--port");
  const wanted = portArg >= 0 ? Number(argv[portArg + 1]) : 4580;
  const ui = createUiServer();
  let port;
  try { port = await ui.listen(wanted); }
  catch (err) {
    if (err.code !== "EADDRINUSE") throw err;
    port = await ui.listen(0); // that port is taken: use any free one
  }
  const url = `http://127.0.0.1:${port}/`;
  console.log(`Leonardo UI running at ${url}  (Ctrl+C to stop)`);
  if (!argv.includes("--no-open")) execFile("open", [url]);
}
