// Download your Leonardo.ai images within a date range.
//
// Usage:
//   LEONARDO_API_KEY=your_key node leonardo-download.mjs 2026-09-01 2026-09-30 ./leonardo-images
//
// Dates are inclusive (the end date includes that whole day).
// Requires Node 18+ (built-in fetch). No npm packages needed.

import fs from "node:fs/promises";
import path from "node:path";

const API = "https://cloud.leonardo.ai/api/rest/v1";
const KEY = process.env.LEONARDO_API_KEY;
const [startArg, endArg, outArg = "./leonardo-images"] = process.argv.slice(2);

if (!KEY || !startArg || !endArg) {
  console.error("Usage: LEONARDO_API_KEY=key node leonardo-download.mjs START END [OUTDIR]");
  console.error("Example: LEONARDO_API_KEY=abc123 node leonardo-download.mjs 2026-09-01 2026-09-30");
  process.exit(1);
}

const start = new Date(`${startArg}T00:00:00`);
const end = new Date(`${endArg}T23:59:59.999`);
const PAGE_SIZE = 50;

const headers = { accept: "application/json", authorization: `Bearer ${KEY}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}\n${await res.text()}`);
  return res.json();
}

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

async function main() {
  const me = await getJson(`${API}/me`);
  const userId = me.user_details?.[0]?.user?.id;
  if (!userId) throw new Error("Could not find your user ID in the /me response.");

  await fs.mkdir(outArg, { recursive: true });

  let offset = 0;
  let saved = 0;
  let skipped = 0;
  let done = false;

  while (!done) {
    const data = await getJson(`${API}/generations/user/${userId}?offset=${offset}&limit=${PAGE_SIZE}`);
    const gens = data.generations ?? [];
    if (gens.length === 0) break;

    for (const gen of gens) {
      const created = new Date(gen.createdAt);

      if (created > end) continue;           // newer than range, keep paging back
      if (created < start) { done = true; break; } // older than range, stop

      const day = gen.createdAt.slice(0, 10);
      const images = gen.generated_images ?? [];

      for (let i = 0; i < images.length; i++) {
        const url = images[i].url;
        if (!url) continue;
        const ext = path.extname(new URL(url).pathname) || ".jpg";
        const file = path.join(outArg, `${day}_${gen.id}_${i + 1}${ext}`);

        if (await exists(file)) { skipped++; continue; }

        const res = await fetch(url);
        if (!res.ok) { console.warn(`Failed: ${url} (${res.status})`); continue; }
        await fs.writeFile(file, Buffer.from(await res.arrayBuffer()));
        saved++;
        console.log(`Saved ${file}`);
      }

      // Save the prompt alongside the images so you know what made them.
      const promptFile = path.join(outArg, `${day}_${gen.id}_prompt.txt`);
      if (!(await exists(promptFile)) && gen.prompt) {
        await fs.writeFile(promptFile, gen.prompt);
      }
    }

    offset += PAGE_SIZE;
    await sleep(300); // be gentle with the API
  }

  console.log(`\nDone. Saved ${saved} image(s), skipped ${skipped} already downloaded.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
