// Start the web page's server against the fake Leonardo API, to try the page without an API key:
//   node test/ui-mock-server.mjs [port]
// It doesn't open a browser; visit the address it prints. Recent folders go to a temp file.

import fs from "node:fs";
import path from "node:path";
import { createUiServer } from "../ui/server.mjs";
import { MOCK, MODELS, tempDir, generation, image, upscale } from "./helpers.mjs";

const dir = tempDir();
const scenario = path.join(dir, "scenario.json");
fs.writeFileSync(scenario, JSON.stringify({
  models: MODELS,
  generations: [
    generation("gen-pool-1111", "2026-10-02T10:00:00", "a pool at night", [
      image("img-1", "flux_a_pool-0.jpg", [upscale("up-1", "aurora-upscaler-creative")]),
      image("img-2", "flux_a_pool-1.jpg?serve=png"),
    ]),
    generation("gen-cat-2222", "2026-10-12T15:30:00", "a cat in a hat", [image("img-3", "flux_a_cat-0.jpg")]),
  ],
}));

const ui = createUiServer({
  recentFile: path.join(dir, "recent.json"),
  envFile: path.join(dir, "no.env"),
  nodeArgs: ["--import", MOCK],
  env: { MOCK_SCENARIO: scenario, MOCK_DELETED: path.join(dir, "deleted.txt"), LEONARDO_API_KEY: "test-api-key" },
});
const port = await ui.listen(Number(process.argv[2] ?? 0));
console.log(`Leonardo UI (mock API) running at http://127.0.0.1:${port}/`);
