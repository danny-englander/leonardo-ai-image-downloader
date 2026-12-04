import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createUiServer, validateRun, isDate, cleanFolder, DOWNLOAD, EMBED, DELETE } from "../ui/server.mjs";
import { MOCK, MODELS, tempDir, generation, image, upscale, listFiles, hasExifTool } from "./helpers.mjs";

const scenario = {
  models: MODELS,
  generations: [
    generation("gen-pool-1111", "2026-09-20T10:00:00", "a pool at night", [
      image("img-1", "flux_a_pool-0.jpg", [upscale("up-1", "aurora-upscaler-creative")]),
    ]),
  ],
};

describe("input validation", () => {
  test("accepts only real YYYY-MM-DD dates", () => {
    assert.ok(isDate("2026-02-28"));
    for (const bad of ["2026-02-30", "2026-13-01", "26-01-01", "2026-1-01", "2026-01-01T00:00", "", null, 20260101]) {
      assert.equal(isDate(bad), false, String(bad));
    }
  });

  test("accepts only absolute folder paths", () => {
    assert.equal(cleanFolder("/Volumes/Drive/2026-10/"), "/Volumes/Drive/2026-10");
    assert.equal(cleanFolder("  /a/b/../c "), "/a/c");
    for (const bad of ["relative/path", "./x", "~/Pictures", "", "/a\0b", null, ["/a"]]) {
      assert.equal(cleanFolder(bad), null, String(bad));
    }
  });

  test("builds the download command, with no kind flags when all are on", () => {
    const folder = tempDir();
    const { job } = validateRun({ start: "2026-09-01", end: "2026-09-30", folder });
    assert.deepEqual(job.steps, [{ name: "download", script: DOWNLOAD, args: ["2026-09-01", "2026-09-30", folder] }]);
  });

  test("passes only the chosen kinds, and adds an embed step with its options", () => {
    const folder = tempDir();
    const { job } = validateRun({
      start: "2026-09-01", end: "2026-09-15", folder,
      kinds: { originals: false, upscales: true, videos: true },
      embed: true, force: true, includeSigned: true,
    });
    assert.deepEqual(job.steps[0].args, ["2026-09-01", "2026-09-15", folder, "--upscaled", "--videos"]);
    assert.deepEqual(job.steps[1], { name: "embed", script: EMBED, args: [folder, "--force", "--include-signed"] });
  });

  test("passes --flat to the download script only", () => {
    const folder = tempDir();
    const { job } = validateRun({ start: "2026-09-01", end: "2026-09-30", folder, flat: true, embed: true });
    assert.deepEqual(job.steps[0].args, ["2026-09-01", "2026-09-30", folder, "--flat"]);
    assert.deepEqual(job.steps[1].args, [folder]);
  });

  test("a dry run passes --dry-run to both scripts, and skips embed after a download", () => {
    const folder = tempDir();
    const { job } = validateRun({ start: "2026-09-01", end: "2026-09-30", folder, embed: true, force: true, dryRun: true });
    assert.equal(job.dryRun, true);
    assert.deepEqual(job.steps[0].args, ["2026-09-01", "2026-09-30", folder, "--dry-run"]);
    assert.equal(job.steps[1].script, undefined);
    assert.match(job.steps[1].note, /Skipped embed in a dry run/);

    const embedOnly = validateRun({ mode: "embed", folder, force: true, dryRun: true }).job;
    assert.deepEqual(embedOnly.steps, [{ name: "embed", script: EMBED, args: [folder, "--force", "--dry-run"] }]);
  });

  test("embed-only mode runs just the embed script", () => {
    const folder = tempDir();
    const { job } = validateRun({ mode: "embed", folder, start: "nonsense" });
    assert.deepEqual(job.steps, [{ name: "embed", script: EMBED, args: [folder] }]);
  });

  test("rejects bad requests with a message", () => {
    const folder = tempDir();
    const cases = [
      [{ start: "2026-09-30", end: "2026-09-01", folder }, /on or before/],
      [{ start: "2026-09-01", end: "2026-09-31", folder }, /real dates/],
      [{ start: "2026-09-01", end: "2026-09-30", folder: "photos" }, /absolute path/],
      [{ start: "2026-09-01", end: "2026-09-30", folder: "/no/such/place/here" }, /Neither the folder nor its parent/],
      [{ start: "2026-09-01", end: "2026-09-30", folder, kinds: { originals: false, upscales: false, videos: false } }, /at least one/],
      [{ mode: "embed", folder: path.join(folder, "missing") }, /Folder not found/],
      [{ mode: "rm -rf", folder }, /Mode must be/],
      [null, /JSON object/],
    ];
    for (const [body, message] of cases) assert.match(validateRun(body).error, message, JSON.stringify(body));
  });

  test("passes the prompt boxes to the download as --prompt and --except, one per comma-separated term", () => {
    const folder = tempDir();
    const { job } = validateRun({ start: "2026-09-01", end: "2026-09-30", folder, prompt: " lighthouse*, red barn ,", except: "storm" });
    assert.deepEqual(job.steps[0].args, ["2026-09-01", "2026-09-30", folder, "--prompt=lighthouse*", "--prompt=red barn", "--except=storm"]);
    assert.match(validateRun({ start: "2026-09-01", end: "2026-09-30", folder, prompt: "*" }).error, /^Prompt contains: .*no letters/);
    assert.match(validateRun({ start: "2026-09-01", end: "2026-09-30", folder, except: ["x"] }).error, /Except must be text/);
  });

  test("delete mode needs a folder with a download record, and never confirms by itself", () => {
    const folder = tempDir();
    const body = { mode: "delete", start: "2026-09-01", end: "2026-09-30", folder, prompt: "pool", dryRun: true, confirm: true };
    assert.match(validateRun(body).error, /no download record/);
    fs.writeFileSync(path.join(folder, ".leonardo-downloaded.json"), "{}");
    const { job } = validateRun(body);
    assert.equal(job.confirm, false);
    assert.deepEqual(job.steps, [{ name: "delete", script: DELETE, args: ["2026-09-01", "2026-09-30", folder, "--prompt=pool"] }]);
    assert.match(validateRun({ ...body, folder: path.join(folder, "missing") }).error, /Folder not found/);
  });

  test("allows a new folder inside an existing one", () => {
    const folder = path.join(tempDir(), "2026-10");
    assert.ok(validateRun({ start: "2026-10-01", end: "2026-10-31", folder }).job);
  });
});

describe("server", () => {
  let ui, base, recentFile, deletedFile;
  const opened = [];

  before(async () => {
    const dir = tempDir();
    const scenarioFile = path.join(dir, "scenario.json");
    fs.writeFileSync(scenarioFile, JSON.stringify(scenario));
    recentFile = path.join(dir, "recent.json");
    deletedFile = path.join(dir, "deleted.txt");
    ui = createUiServer({
      token: "t".repeat(48),
      recentFile,
      envFile: path.join(dir, "no.env"),
      nodeArgs: ["--import", MOCK],
      env: { MOCK_SCENARIO: scenarioFile, MOCK_DELETED: deletedFile, LEONARDO_API_KEY: "test-api-key", TZ: "UTC" },
      chooseFolder: async () => "/Volumes/Picked/",
      openFolder: (p) => opened.push(p),
    });
    const port = await ui.listen(0);
    base = `http://127.0.0.1:${port}`;
  });
  after(() => ui.close());

  const call = (method, p, { body, token = ui.token, headers = {} } = {}) => fetch(base + p, {
    method,
    headers: {
      ...(token ? { "x-token": token } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  // Connect to the event stream. Resolves once connected, with the first ("hello") event and
  // untilDone(), which reads on until the job's "done" event and returns every event.
  async function connect() {
    const res = await fetch(`${base}/api/events?token=${ui.token}`);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    const seen = [];
    let buf = "";
    const readUntil = async (stop) => {
      while (true) {
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const e = { event: block.match(/^event: (.*)$/m)[1], data: JSON.parse(block.match(/^data: (.*)$/m)[1]) };
          seen.push(e);
          if (stop(e)) return;
        }
        const { value, done } = await reader.read();
        if (done) return;
        buf += value;
      }
    };
    await readUntil((e) => e.event === "hello");
    return {
      hello: seen[0].data,
      untilDone: async () => { await readUntil((e) => e.event === "done"); await reader.cancel(); return seen; },
      close: () => reader.cancel(),
    };
  }

  test("serves the page with the token in it, and never the API key", async () => {
    const res = await fetch(base + "/");
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes(ui.token));
    assert.ok(!html.includes("test-api-key"));
    assert.equal(res.headers.get("x-frame-options"), "DENY");
  });

  test("rejects a foreign Host header (DNS rebinding)", async () => {
    // fetch won't let us set Host, so use node:http directly.
    const http = await import("node:http");
    const status = await new Promise((resolve) => {
      http.get(base + "/", { headers: { host: `evil.example:${ui.port}` } }, (res) => { res.resume(); resolve(res.statusCode); });
    });
    assert.equal(status, 403);
  });

  test("rejects a cross-site Origin", async () => {
    const res = await call("POST", "/api/run", { body: {}, headers: { origin: "https://evil.example" } });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /Origin/);
    const sameSite = await call("GET", "/api/state", { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(sameSite.status, 403);
  });

  test("rejects API calls without the right token", async () => {
    for (const token of [null, "wrong", "t".repeat(47)]) {
      const res = await call("POST", "/api/run", { token, body: { mode: "embed", folder: tempDir() } });
      assert.equal(res.status, 403, String(token));
    }
    const sse = await fetch(`${base}/api/events?token=nope`);
    assert.equal(sse.status, 403);
    assert.equal(ui.job, null, "nothing started");
  });

  test("requires JSON for POSTs", async () => {
    const res = await fetch(base + "/api/run", { method: "POST", headers: { "x-token": ui.token, "content-type": "text/plain" }, body: "{}" });
    assert.equal(res.status, 415);
  });

  test("returns validation errors as 400", async () => {
    const res = await call("POST", "/api/run", { body: { start: "2026-09-01", end: "2026-09-31", folder: tempDir() } });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /real dates/);
  });

  test("runs a download against the mock API and streams its output", async () => {
    const folder = path.join(tempDir(), "2026-09");
    const stream = await connect();
    const res = await call("POST", "/api/run", { body: { start: "2026-09-01", end: "2026-09-30", folder } });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.recent[0], folder);

    const seen = await stream.untilDone();
    const lines = seen.filter((e) => e.event === "line").map((e) => e.data.text);
    assert.ok(lines.some((l) => /Saved .*flux_a_pool-0\.jpg/.test(l)), lines.join("\n"));
    const done = seen.find((e) => e.event === "done").data;
    assert.equal(done.result.code, 0);
    assert.ok(done.result.summary.some((s) => s.step === "download" && /^Done\. Saved 2 new file\(s\)/.test(s.text)),
      JSON.stringify(done.result.summary));
    assert.deepEqual(listFiles(folder), [
      "flux_a_pool-0/flux_a_pool-0.jpg",
      "flux_a_pool-0/flux_a_pool-0_aurora-upscaler-creative.jpg",
      "flux_a_pool-0/flux_a_pool_info.json",
    ]);
    // A page that connects afterwards gets the whole output.
    const later = await connect();
    later.close();
    assert.equal(later.hello.job.running, false);
    assert.ok(later.hello.lines.length >= lines.length);
  });

  test("download then embed, and the newest log can be read", { skip: hasExifTool() ? false : "ExifTool is not installed" }, async () => {
    const folder = tempDir();
    const stream = await connect();
    await call("POST", "/api/run", { body: { start: "2026-09-01", end: "2026-09-30", folder, embed: true } });
    const done = (await stream.untilDone()).find((e) => e.event === "done").data;
    assert.equal(done.result.code, 0);
    assert.ok(done.result.summary.some((s) => s.step === "embed" && /Updated 2 file\(s\), 0 error\(s\)/.test(s.text)),
      JSON.stringify(done.result.summary));
    assert.equal(done.result.hasLog, true);

    const log = await call("GET", `/api/log?folder=${encodeURIComponent(folder)}`);
    assert.equal(log.status, 200);
    const { file, text } = await log.json();
    assert.match(path.basename(file), /^~leonardo-embed-log_/);
    assert.match(text, /Tagged \(2\)/);
  });

  test("remembers recent folders, newest first, without duplicates", async () => {
    const res = await call("GET", "/api/state");
    const { recent } = await res.json();
    assert.ok(recent.length >= 2);
    assert.equal(new Set(recent).size, recent.length);
    assert.deepEqual(JSON.parse(fs.readFileSync(recentFile, "utf8")).recent, recent);
  });

  test("chooses a folder and opens one", async () => {
    const chosen = await (await call("POST", "/api/choose-folder", { body: {} })).json();
    assert.deepEqual(chosen, { folder: "/Volumes/Picked" });

    const folder = tempDir();
    assert.equal((await call("POST", "/api/open", { body: { folder } })).status, 200);
    assert.deepEqual(opened, [folder]);
    assert.equal((await call("POST", "/api/open", { body: { folder: "relative" } })).status, 400);
  });

  test("reports a folder with no log", async () => {
    const res = await call("GET", `/api/log?folder=${encodeURIComponent(tempDir())}`);
    assert.equal(res.status, 404);
  });

  // Runs last in this group: it deletes the only generation from the mock API.
  test("previews a delete, then deletes only what the preview listed once confirmed", async () => {
    const deleted = () => { try { return fs.readFileSync(deletedFile, "utf8").split("\n").filter(Boolean); } catch { return []; } };
    const folder = tempDir();
    const runAndWait = async (body) => {
      const stream = await connect();
      const res = await call("POST", "/api/run", { body });
      assert.equal(res.status, 202, JSON.stringify(await res.clone().json()));
      return (await stream.untilDone()).find((e) => e.event === "done").data;
    };
    await runAndWait({ start: "2026-09-01", end: "2026-09-30", folder });

    const settings = { mode: "delete", start: "2026-09-01", end: "2026-09-30", folder, prompt: "pool" };
    const confirm = await call("POST", "/api/run", { body: { ...settings, confirm: true, previewId: ui.job.id } });
    assert.equal(confirm.status, 409, "a download is not a preview");

    const preview = await runAndWait(settings);
    assert.equal(preview.confirm, false);
    assert.equal(preview.result.deleteCount, 1);
    assert.ok(preview.result.summary.some((s) => s.step === "delete" && /^Preview done\. Would delete 1 generation/.test(s.text)),
      JSON.stringify(preview.result.summary));
    assert.deepEqual(deleted(), []);

    const changed = await call("POST", "/api/run", { body: { ...settings, prompt: "night", confirm: true, previewId: preview.id } });
    assert.equal(changed.status, 409);
    assert.match((await changed.json()).error, /settings changed/);
    const wrongId = await call("POST", "/api/run", { body: { ...settings, confirm: true, previewId: "nope" } });
    assert.equal(wrongId.status, 409);
    assert.deepEqual(deleted(), []);

    const done = await runAndWait({ ...settings, confirm: true, previewId: preview.id });
    assert.equal(done.confirm, true);
    assert.equal(done.result.code, 0);
    assert.ok(ui.job.steps[0].args.includes("--only=gen-pool-1111"));
    assert.ok(done.result.summary.some((s) => /^Done\. Deleted 1 generation\(s\) from Leonardo\./.test(s.text)));
    assert.deepEqual(deleted(), ["gen-pool-1111"]);

    // The preview is used up: confirming again is refused.
    const again = await call("POST", "/api/run", { body: { ...settings, confirm: true, previewId: preview.id } });
    assert.equal(again.status, 409);
  });
});

describe("a job that takes a while", () => {
  let ui, base;

  before(async () => {
    // Preloading a module that waits keeps each script from starting for a minute.
    const dir = tempDir();
    const slow = path.join(dir, "slow.mjs");
    fs.writeFileSync(slow, "await new Promise((r) => setTimeout(r, 60_000));\n");
    ui = createUiServer({ token: "s".repeat(48), recentFile: path.join(dir, "recent.json"),
      envFile: path.join(dir, "no.env"), nodeArgs: ["--import", slow], env: { LEONARDO_API_KEY: "test-api-key" } });
    base = `http://127.0.0.1:${await ui.listen(0)}`;
  });
  after(() => ui.close());

  const post = (p, body) => fetch(base + p, {
    method: "POST", headers: { "x-token": ui.token, "content-type": "application/json" }, body: JSON.stringify(body),
  });

  test("allows one job at a time, and Stop ends it without running the next step", async () => {
    const folder = tempDir();
    const body = { start: "2026-09-01", end: "2026-09-30", folder, embed: true };
    assert.equal((await post("/api/run", body)).status, 202);
    const second = await post("/api/run", body);
    assert.equal(second.status, 409);
    assert.match((await second.json()).error, /already running/);

    assert.equal((await post("/api/stop", {})).status, 200);
    while (!ui.job.done) await new Promise((r) => setTimeout(r, 20));
    assert.equal(ui.job.result.stopped, true);
    assert.ok(!ui.job.lines.some((l) => /leonardo-embed-metadata/.test(l.text)), "embed never started");
    assert.equal((await post("/api/stop", {})).status, 409);
  });
});
