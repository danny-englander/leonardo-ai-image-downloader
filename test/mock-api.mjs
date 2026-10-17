// A fake Leonardo.ai API for tests. Loaded with `node --import ./test/mock-api.mjs`, it replaces
// fetch so the scripts run without a network connection or a real API key.
//
// MOCK_SCENARIO points to a JSON file: { "generations": [...], "models": [{ "id", "name" }] }.
// File downloads return tiny fixture images; add ?serve=png to a .jpg URL to get PNG data
// (as Leonardo sometimes does), and .mp4 URLs return a stub video.

import fs from "node:fs";

const scenario = JSON.parse(fs.readFileSync(process.env.MOCK_SCENARIO, "utf8"));
const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const bytes = {
  jpg: fixture("pixel.jpg"),
  png: fixture("pixel.png"),
  mp4: Buffer.from("\0\0\0\x18ftypisom\0\0\0\0isommp41", "latin1"),
};

const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith("/me")) return json({ user_details: [{ user: { id: "user-1" } }] });
  if (url.pathname.endsWith("/platformModels")) return json({ custom_models: scenario.models ?? [] });
  if (url.pathname.includes("/generations/user/")) {
    const offset = Number(url.searchParams.get("offset") ?? 0);
    return json({ generations: offset === 0 ? scenario.generations : [] });
  }
  const kind = url.searchParams.get("serve") ?? url.pathname.split(".").pop();
  return new Response(bytes[kind] ?? bytes.jpg);
};
