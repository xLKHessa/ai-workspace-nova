# NOVA 0.5

Lossless compression written from scratch, with one format: `.nova`. No server and no API routes.

## Build the web app
    npm install
    npm run build        # -> dist/index.html (one self-contained file)

## Build the Windows .exe
    npm install -D electron electron-builder
    npm run build
    npx electron-builder --win

The installer and portable .exe appear in `release/`. To try it without packaging: `npx electron electron/main.cjs`.

## Command line
    npx tsx scripts/nova.ts c [-l fast|balanced|max] [-o out.nova] PATH...
    npx tsx scripts/nova.ts x out.nova [-d DIR]
    npx tsx scripts/selftest.ts
    npx tsx scripts/bench.ts FILE...

The command line keeps `.zip` files byte-exact. Extraction is an option in the app.

## New in 0.5
| Engine | File | What it does |
|---|---|---|
| NOVA-CM5 | `cm5.ts`, `primers.ts` | context mixing for text and binary |
| NOVA-SEG | `seg.ts` | embedded JPEG, MP3 headers, MP4 tables, random regions |
| NOVA-GIF | `gif.ts` | bit-exact GIF recompression |
| ZIP extract | `unzip.ts` | compress members instead of the .zip |

## Measured (Max level, one sandbox machine, small test set)
| Input | Size | brotli -11 | 0.4 max | 0.5 CM5 |
|---|---:|---:|---:|---:|
| TSX source | 16,376 | 4,665 | 4,549 | about 3,850 |
| package-lock JSON (part) | 200,000 | 38,395 | 35,317 | about 32,800 |
| JavaScript (part of React) | 300,000 | 46,428 | 37,355 | about 33,000 |
| Short README | 2,424 | 1,045 | 1,118 | about 960 |

A real GIF shrank 22% and a PDF holding one JPEG 41% (both test files were generated). MP3 (8.5%) and MP4 (11.9%)
results come from synthetic files; real music and video will usually gain far less.

## Limits
* 0.5 trades speed for size. On 1.5 MB of JavaScript, including verification:

  | | Balanced | Maximum |
  |---|---:|---:|
  | 0.4 | 158,422 B in 8 s | 143,862 B in 16 s |
  | 0.5 | 136,534 B in 22 s | 125,460 B in 46 s |

  Decompression of CM5 data takes about as long as compression.
* `.nova` files made by 0.5 need 0.5. Files from 0.1-0.4 still open.
* Extracted `.zip` files restore as their contents (empty folders and ZIP timestamps are not kept).
* `src/lib/nova/primers.ts` is part of the file format. Never edit an existing primer.
