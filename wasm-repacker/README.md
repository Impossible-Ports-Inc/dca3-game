# wasm-repacker

Static web pages that do what `make cdi-prebuilt` does in `../liberty` and
`../miami`, in the browser: drop the PC game folder (and optionally a mod folder), get a
Dreamcast `.cdi` back. Nothing is uploaded; all work happens in Web Workers.

## Build

Needs emscripten (`emcc`/`em++` in `PATH`), node, git and make, plus a prebuilt
game executable per game in `build/` (`build/dca-liberty.elf`, `build/dca-miami.elf`).

    make                    # every game -> public/<game>/{wasm,data}/
    make game GAME=miami    # just one
    make dist               # copy the finished site to built-page/
    make serve              # http://localhost:8000/

`public/` is then a self-contained static site (no special headers needed).

## How it stays in sync with the native build

* The tools are the same sources the Makefile builds (`../src/tools/*`,
  texconv with its librw/pvrtex dependencies), compiled with emscripten.
  texconv's object list, include paths and defines are read from
  `../liberty/Makefile`.
* The file lists (`texlist.mk`, `modlist.mk`, `gta3files.mk`, ...), the
  `TXD_OPTS_*` texture options, encoder/downsample settings, `FOR_DISC`
  options and the disc metadata are extracted from the Makefile by
  `scripts/gen.mjs` (it asks `make` for the expanded variables) into
  `public/liberty/data/manifest.json`.
* Only the pattern rules of the "Repacking" section are re-expressed, in
  `public/js/repack.js`.
* The disc image is made by [mkdcdisc](https://gitlab.com/simulant/mkdcdisc),
  fetched at a pinned revision (`MKDCDISC_REV`) and compiled unmodified.
  `src/mkdcdisc_shim.c` runs libisofs' writer thread as a fiber (Asyncify),
  so no SharedArrayBuffer/COOP/COEP is needed. Note that it is invoked with `-D`
  (directory contents): current mkdcdisc versions keep the directory name with
  `-d`, even with a trailing slash.
* `src/texconv_system.c` replaces `system("../vendor/pvrtex/pvrtex ...")` with
  a call into pvrtex, which is linked into `texconv.wasm`.

## Layout

    Makefile, scripts/gen.mjs     build
    src/                          the two link-time shims
    public/js/tool-runner.js      runs one tool once (fresh instance, files in, files out)
    public/js/pool.js             worker pool / job queue
    public/js/repack.js           the repack recipe
    public/js/app.js              page logic (drop zones, progress)
    public/liberty/index.html     the page
    test/                         see below

## Disc options

Audio quality is the Makefile's `FOR_DISC` (0 stereo, 2 mono, 1 mono at a
quarter of the sample rate); each is offered without data track padding (ODE /
emulator, the Makefile's `-N`) and with it (CD-R).

There is also a DreamShell `.iso` for each audio quality, the equivalent of
`make dsiso`: the same files as a plain ISO at LBA 0, with an unscrambled
`1ST_READ.BIN`. mkdcdisc has no `.iso` output format, so it is run with
`-L data-data --dump-iso` and the `.cdi` it also produces is discarded; the
unscrambled binary is made in the page (`elfToBin` in `repack.js`) and passed
with `-B` so that mkdcdisc stores it as is.

## Executable

The prebuilt elf is bundled gzipped (`data/<name>.elf.gz`) and inflated in the
page with `DecompressionStream` to make `1ST_READ.BIN`. Like the Makefiles do,
the gzipped elf is also put on the disc as `<name>.elf.gz`, for matching
symbols.

## Discs of 2 GB and more

mkdcdisc holds the data track in a `std::vector`, which cannot reach 2 GB in
32-bit wasm. `mkdcdisc64` is the same program built with `-sMEMORY64`; the
page uses it when the repacked files add up to about 2 GB or more (large mods,
Miami). That needs a browser with WebAssembly Memory64 (Chrome/Edge 133+,
Firefox 134+). Without it the page shows a warning and still tries the 32-bit
build, which only succeeds if the image ends up just under 2 GB.

## Mods

The second drop zone takes a folder laid out like `GTA_MOD_DIR`:
`img/`, `cuts/`, `sfx/` and `loose/`, with the same precedence as the Makefile.

## Testing

    make -C ../liberty repack-dc GTA_DIR=<game>        # native reference
    node test/tools-node.mjs <game>                     # single tools vs. native output
    PLAYWRIGHT_DIR=<node_modules with playwright-core> CHROME=<chromium binary> \
      GAME=liberty test/run-e2e.sh <game> out.cdi [0n|1n|2n|0p|1p|2p] [mod dir]   # whole page, headless
    python3 test/verify-cdi.py out.cdi ../liberty/repack-data/liberty

Expected differences from a native Linux repack: `.ifp` animations and
mp3-sourced streams differ in a few low bits (libm / float code generation),
and some models (dozens in liberty, hundreds in miami) have equivalent but
differently built triangle strips: `std::sort` in
`vendor/TriStripper/src/connectivity_graph.cpp` leaves the order of equal
edges to the standard library, and libstdc++ and libc++ differ. With
`std::stable_sort` there, native and wasm models are byte-identical.
Everything else is byte-identical.
