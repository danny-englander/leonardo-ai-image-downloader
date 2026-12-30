# Leonardo.ai downloader

[![CI](https://github.com/danny-englander/leonardo-ai-image-downloader/actions/workflows/ci.yml/badge.svg)](https://github.com/danny-englander/leonardo-ai-image-downloader/actions/workflows/ci.yml)

Three small Node scripts for backing up your [Leonardo.ai](https://leonardo.ai) generations:

- **`leonardo-download.mjs`** downloads your images, upscales and videos for a date range, keeping Leonardo's filenames, grouping each image with its upscales, and saving a JSON info file with the prompt, model, size, seed and date.
- **`leonardo-delete.mjs`** deletes generations from your Leonardo account once they're safely downloaded, to clear out space. It only deletes what's fully backed up in a folder, and only previews unless you add `--confirm` (see [Deleting from Leonardo](#deleting-from-leonardo)).
- **`leonardo-embed-metadata.mjs`** copies that information into the files themselves (EXIF, IPTC and XMP), so it shows up in Lightroom, Bridge, Photoshop and other apps. Files signed with C2PA Content Credentials are skipped by default, so their credentials stay valid (see [Content Credentials](#content-credentials-c2pa)).

## Requirements

- [Node.js](https://nodejs.org) 24, as set in `.nvmrc`. No npm packages needed.
- [ExifTool](https://exiftool.org), only for the embed script: `brew install exiftool`
- A Leonardo.ai API key (User Settings → API Access). See [Getting started with the Leonardo.ai API](https://docs.leonardo.ai/docs/getting-started).

## Setup

If you use [nvm](https://github.com/nvm-sh/nvm), switch to the project's Node version:

```bash
nvm use
```

Copy the example environment file and paste your key into it:

```bash
cp .env.example .env
```

```
LEONARDO_API_KEY=your-key-here
```

`.env` is ignored by git, so your key stays out of the repository.

## Usage

Download a month, then embed the metadata:

```bash
node --env-file=.env leonardo-download.mjs 2026-10-01 2026-10-31 ./leonardo-october
```

```bash
node leonardo-embed-metadata.mjs ./leonardo-october
```

Dates are `YYYY-MM-DD`, inclusive, in your local time zone. The folder is created if needed. Without a folder, files go to `./leonardo-images`.

### Saving somewhere else

The folder can be any path, such as an external drive:

```bash
node --env-file=.env leonardo-download.mjs 2026-10-01 2026-10-31 /Volumes/MyDrive/Leonardo/2026-10
```

```bash
node leonardo-embed-metadata.mjs /Volumes/MyDrive/Leonardo/2026-10
```

- Give only one folder. It must come right after the two dates, and options like `--originals` go after it.
- Put the path in quotes if it contains spaces: `"/Volumes/My Drive/Leonardo"`.
- Make sure the drive is mounted first.
- Keep using the same folder for later runs of the same dates, so its `.leonardo-downloaded.json` can skip what's already there.

### Choosing what to download

By default everything is downloaded. To download only some kinds of file, name them (they can be combined):

| Option | Downloads |
|---|---|
| `--originals` | Original images (and music) |
| `--upscaled` | Upscales |
| `--videos` | Video MP4s |

For example, upscales and videos but not the original images:

```bash
node --env-file=.env leonardo-download.mjs 2026-10-01 2026-10-31 ./leonardo-october-upscales --upscaled --videos
```

### Choosing by prompt

To download only generations whose prompt contains a word or phrase, add `--prompt`. Add `--except` to leave some of those out:

```bash
node --env-file=.env leonardo-download.mjs 2026-01-01 2026-10-31 ./leonardo-lighthouses --prompt "lighthouse*" --except storm
```

- Matching ignores case and works on whole words, so `cat` finds "Cat" but not "catalog".
- `*` matches any letters, so `lighthouse*` also finds "lighthouses". Put it in quotes so the shell leaves it alone.
- A phrase in quotes matches those words in that order: `--prompt "red barn"`.
- Give `--prompt` more than once to match any of several words: `--prompt cat --prompt dog`. The same goes for `--except`.
- Only the prompt you typed is searched, not what's in the picture. A generation with no prompt (some videos, for example) never matches `--prompt`.
- Upscales and videos follow their generation: if its prompt matches, they're included.

At the end, the script says how many generations in the date range matched.

### One folder, no subfolders

Each image with upscales normally gets its own subfolder. Add `--flat` to save everything straight into the folder instead, which Lightroom imports much more easily. Each generation then has one info file covering its originals and upscales.

```bash
node --env-file=.env leonardo-download.mjs 2026-10-01 2026-10-31 ./leonardo-october --flat
```

Running `--flat` on a folder that already has subfolders moves their files up into the main folder and removes the emptied subfolders. Running without it again sorts upscaled images back into subfolders. Either way, files that move need re-importing in Lightroom. Try it with `--dry-run` first to see what would move.

### Running again

Re-running either script only handles what's new, so you can run a month again at the end of the month:

- Files already downloaded are skipped, and existing files are never overwritten. A file you've deleted from the folder is downloaded again.
- Info files are only rewritten when new files (such as a new upscale) are added to them.
- An image downloaded before it was upscaled is moved into its new folder alongside the upscale (unless you use `--flat`).
- The embed script only writes to files it hasn't tagged yet. Add `--force` to re-tag everything.

Each output folder has a hidden `.leonardo-downloaded.json` that records what's been downloaded. Keep it: without it, the next run downloads everything again.

### Dry run

Add `--dry-run` to either script to see what it would do without changing anything. The download script lists the files it would save and move, and the embed script lists the files it would tag. Neither writes files, folders, the manifest or a log:

```bash
node --env-file=.env leonardo-download.mjs 2026-10-01 2026-10-31 ./leonardo-october --dry-run
```

```bash
node leonardo-embed-metadata.mjs ./leonardo-october --dry-run
```

A dry run doesn't fetch the images, so a file Leonardo names `.jpg` but serves as PNG is listed as `.jpg` and saved as `.png` by a real run.

### Web page

To use both scripts from a page in your browser instead of the command line:

```bash
npm run ui
```

This starts a small local server and opens the page. Pick the dates (or This month, Last month, 1st–15th, 16th–end), optionally words the prompt must contain (Prompt contains, Except: separate several with commas), choose a folder (Choose… opens the macOS folder picker, and recent folders are remembered), pick what to download, whether to keep it all in one folder (on by default, for Lightroom), and whether to embed the metadata afterwards, then Start. The scripts' output streams in live, with a copy button beside it; at the end you get a summary, Open in Finder and View log. Switch the mode to Embed metadata only to tag a folder you've already downloaded. Turn on Dry run to preview a run without changing anything; in download mode it skips the embed step, since nothing would be downloaded to tag. Delete from Leonardo is the third mode: see [Deleting from Leonardo](#deleting-from-leonardo).

- It runs the same two scripts, so everything above still applies, and the command line keeps working.
- Your API key is read from `.env` on the server and is never sent to the page. Edits to `.env` apply to the next run.
- The server only listens on 127.0.0.1, and only accepts requests from its own page (each launch has its own token). Stop it with Ctrl+C.
- It uses port 4580, or any free port if that's taken; `node ui/server.mjs --port 5000 --no-open` changes both.
- Recent folders are kept in `.leonardo-ui.json` here, which git ignores.

The page uses the Swiss Minimal kit (`ui/kit/theme.css`, from release v2026.10.20.3) with the Overused Grotesk and Source Code Pro fonts (`ui/fonts/`, SIL OFL 1.1).

## Deleting from Leonardo

Once a date range is downloaded, you can delete it from your Leonardo account. Give the same folder you downloaded into:

```bash
node --env-file=.env leonardo-delete.mjs 2026-09-01 2026-09-30 ./leonardo-september
```

That only previews: it lists each generation as `Would delete` or `Kept` (with the reason), and changes nothing. When the list looks right, run it again with `--confirm` to delete them:

```bash
node --env-file=.env leonardo-delete.mjs 2026-09-01 2026-09-30 ./leonardo-september --confirm
```

**Deleting can't be undone.** To keep it safe:

- **Only what's backed up is deleted.** A generation is deleted only if every file the download script saves for it (each image or video, and every upscale) is in the folder's `.leonardo-downloaded.json` and still on disk. If you downloaded with `--upscaled` only, or deleted a file from the folder, that generation is kept.
- **Whole generations go.** Leonardo deletes a generation with all its images and upscales together; there's no deleting one image out of four.
- **Your downloads stay.** Nothing in the folder is changed. Each confirmed run adds a log, e.g. `~leonardo-delete-log_2026-11-19T10-15-02-000Z.txt`, listing what it deleted with dates and prompts.

`--prompt` and `--except` work here too, to delete only some generations, for example everything about lighthouses except the stormy ones:

```bash
node --env-file=.env leonardo-delete.mjs 2026-01-01 2026-10-31 ./leonardo-2026 --prompt "lighthouse*" --except storm
```

Run it without `--confirm` first and read the prompts in the preview: a loose word can match more than you meant.

On the web page, choose Delete from Leonardo, then Preview deletions. If the preview finds anything, a Delete button appears under the summary, showing how many generations it will delete, and asks once more before it starts. It deletes only what the preview listed; if you change any setting after the preview, it asks you to preview again.

## What you get

```
leonardo-october/
  gpt-image-2_A_dahlia-0/                        ← an image with upscales gets its own folder
    gpt-image-2_A_dahlia-0.jpg                     original
    gpt-image-2_A_dahlia-0_aurora-upscaler-creative.jpg
    gpt-image-2_A_dahlia-0_aurora-upscaler-precise.jpg
    gpt-image-2_A_dahlia_info.json
  nano-banana-2_A_cat-0.jpg                      ← images without upscales stay at the top level
  nano-banana-2_A_cat_info.json
  hailuo-2_3_Clouds_moving-0.mp4                 ← video
  hailuo-2_3_Clouds_moving_info.json
```

With `--flat`, the dahlia's original, upscales and info file sit at the top level next to the rest.

- Filenames are the ones Leonardo gave each file. Upscales add the upscaler's name; the same upscaler used twice adds `_2`, `_3`, and so on.
- If two files would share a name (for example, the same prompt run twice), the first 8 characters of the generation ID are added to the later one.
- Files Leonardo serves with the wrong extension (PNG or WebP data named `.jpg`) are saved with the correct one.
- File dates are set to when each image was generated, so sorting by date in Finder works.
- Videos are saved without the reference image they were made from, since that image is already saved from its own generation.

### Info files

Each `_info.json` holds:

```json
{
  "prompt": "A mosaic of a dolphin leaping above the waves…",
  "model": "krea-2",
  "modelVersion": "MODEL_MATRIX",
  "modelId": "923d928b-…",
  "created": "September 24, 2026 at 10:38 AM",
  "createdUtc": "2026-09-24T17:38:14.175Z",
  "width": 912,
  "height": 1144,
  "seed": 3128445851,
  "outputType": "IMAGE",
  "settings": {},
  "upscales": [{ "upscaler": "aurora-upscaler-creative", "file": "…_aurora-upscaler-creative.jpg" }],
  "files": [
    { "file": "…-0.jpg", "type": "original" },
    { "file": "…-0_aurora-upscaler-creative.jpg", "type": "upscale", "upscaler": "aurora-upscaler-creative" }
  ],
  "generationId": "1f1b83eb-…"
}
```

`settings` lists any other settings Leonardo returns for the generation, such as negative prompt, guidance scale, preset style or video model. Many newer models don't report these, so it's often empty. Model names come from Leonardo's model list where available, otherwise from the filename (or the video model for videos).

## Embedded metadata

The embed script writes JPG, PNG, WebP and MP4 files:

| Field | Contents |
|---|---|
| Description / caption (XMP, EXIF, IPTC, QuickTime, PNG) | The prompt |
| Keywords | Leonardo.ai, AI generated, the model, and the upscaler for upscales |
| Date taken | When it was generated |
| Software / creator tool | e.g. `Leonardo.ai krea-2, upscaled with aurora-upscaler-creative` |
| IPTC AI fields | Marked as AI-generated, with the AI system and prompt |
| User comment (EXIF; QuickTime Comment for videos) | The full info JSON, plus `file` and `fileType` (`original` or `upscale`) for that file |

The user comment keeps everything from the info file with the image, even if the two get separated. Lightroom Classic shows it as User Comment in the Metadata panel.

MP3s are skipped, as ExifTool can't write audio tags.

### Log file

Each run writes its own log in the folder, named with when it ran, e.g. `~leonardo-embed-log_2026-10-18_14-15-02.txt` (the `~` puts the logs at the top of the folder in Finder). It has the options used, a summary of counts, then the files that were tagged, failed (with ExifTool's error), skipped for Content Credentials, not writable or missing. Already-tagged files are only counted. The script prints the log's path when it finishes.

```
Run      Sunday, October 18, 2026 at 2:15 PM
Folder   /Volumes/MyDrive/Leonardo/2026-10
Options  none

Summary
  Tagged               2
  Errors               1
  Unchanged            0
  Already tagged      40
  Skipped (C2PA)       0
  Not writable         1
  Missing              0
  No file list         0

Tagged (2)
  flux_a_pool-0/flux_a_pool-0.jpg
  flux_a_pool-0/flux_a_pool-0_aurora-upscaler-creative.jpg

Errors (1)
  flux_a_pool-1.png
      Error: Not a valid PNG (looks more like a TXT)

Not writable (1)
  elevenlabs_song-0.mp3
```

### Content Credentials (C2PA)

Many models sign their output with [Content Credentials](https://contentcredentials.org), a tamper-evident record of how the file was made. Changing the file, including adding metadata, makes those credentials show as modified. So by default the embed script **skips signed files** and leaves them byte-for-byte untouched; their information is still in the info JSON. To embed into them anyway:

```bash
node leonardo-embed-metadata.mjs ./leonardo-october --include-signed
```

## Tests

The tests run the scripts and the web page's server against a fake Leonardo API, so they need no API key or network access. The embed tests need ExifTool and are skipped without it.

```bash
npm test
```

They also run on GitHub Actions for every push and pull request.

## Releasing

From a clean `main` branch, run one of:

```bash
npm run release -- patch
```

Use `minor` or `major` instead of `patch` for bigger changes. This runs the tests, bumps the version in `package.json`, commits it, tags it (e.g. `v1.0.2`), and pushes the commit and tag. The tag starts the Release workflow on GitHub Actions, which runs the tests again and publishes a GitHub release with notes generated from the commits since the last tag.

## Troubleshooting

| Message | Fix |
|---|---|
| `401 Unauthorized` | The API key is wrong, revoked or incomplete. Check `.env`, or create a new key. |
| `LEONARDO_API_KEY is still the placeholder` | Paste your real key into `.env`. |
| `node: .env: not found` | Create `.env` from `.env.example` (see Setup), and run from this folder. |
| `Folder not found` (embed script) | Run the download script into that folder first. |
| `No .leonardo-downloaded.json` (delete script) | Give the folder you downloaded those dates into, so the script can check they're backed up. |
| `Failed to delete … 404` | The generation was already deleted, or isn't yours. It's left as it is. |
| `ExifTool not found` | `brew install exiftool` |

## Reference

- [Leonardo.ai API documentation](https://docs.leonardo.ai/docs/getting-started)
- [ExifTool documentation](https://exiftool.org)
- [Content Credentials (C2PA)](https://contentcredentials.org)

## License

MIT, see [LICENSE](LICENSE). The Swiss Minimal kit file in `ui/kit/` is MIT too. The fonts in `ui/fonts/` are under the SIL Open Font License 1.1, each with its license file beside it.
