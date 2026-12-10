# ATL-82 Rust (WebAssembly) kernels for the Worker

Tony approved Rust. Rule used: a kernel replaces JavaScript only where the benchmark, including the JS to WASM copies and run inside workerd (the Workers runtime), shows 2x or more on the operation as production calls it. Otherwise JS stays and the result is recorded.

Scope change (coordinator, 2026-12-09): the JEV scoring and ranking code (`jev.js`, `customer-jev.js`, `reuse.js` rankPool) was excluded. No benchmark, no kernel, no edit.

## What was built

- `rust/atlas-kernels` (cdylib, opt-level 3, LTO, panic=abort, strip, zero dependencies, `Cargo.lock` pinned): `to16k`, `rms`, `downmix` (the wavDecode channel mix), `is_echo`, `sha256_hex_many`, `hmac_hex_many`. Plain `extern "C"` over linear memory (`scratch(len)` buffer), no wasm-bindgen.
- `rust/build.sh` builds `src/atlas_kernels.wasm` (58,892 bytes) and writes `generated/WASM_SHA256.txt`. `rust/build.sh --check` rebuilds from source and fails unless it equals the committed file. Verified: a clean `rm -rf rust/target` rebuild reproduced the hash with rustc 1.100.1. The build remaps source paths, so it should not depend on the checkout location; reproducibility is only claimed for the recorded toolchain version.
- `src/wasm.js` is the one loader. In a Worker it imports the bundled module; in Node it reads the file. Any failure leaves `exports` null and callers keep their JS path. `src/kernels.js` holds the JS adapters; `src/fir.js` holds the filter taps (moved out of `speech.js`, same code) so JS and Rust use identical tap bits.
- `rust/gen-tables.mjs` generates the `[\p{L}\p{N}]` table used by `is_echo` from the reference engine (Rust std has no equivalent).
- `test/kernels.test.js`: differential tests, written before the kernels (they failed on the missing module first). More than 500 seeded random inputs per kernel plus edges (empty, odd lengths, odd byteOffset views, unicode, max sizes, every code point for `is_echo`), pin of the committed wasm hash, and a test that without the wasm file `speech.to16k` falls back to JS. Resampling is bit-exact, not within 1 LSB: the taps come from JS and each output keeps the JS summation order.

## Measured (JS vs WASM including copies, per call, warm)

Decision engine: workerd 2026-12-08 (`node dev/kernel-bench-workerd.mjs --workerd <path>`). Four full runs on a busy laptop; the range is shown. Node v22.22.3 (`node dev/kernel-bench.mjs`) is shown for contrast: its older V8 runs the JS filter slower, so it overstates the win.

| kernel | size | workerd JS/WASM (4 runs) | Node JS/WASM | decision |
|---|---|---|---|---|
| resample 24k to 16k | 20 ms | 1.7x to 2.7x | 4.4x to 4.7x | adopted (see note) |
| resample 24k to 16k | 1 s | 2.3x to 4.7x | 6.6x to 7.5x | adopted |
| resample 24k to 16k | 8 s (turnComplete tail) | 2.4x to 3.1x | 5.9x to 6.6x | adopted |
| downsampler stream (20 ms frames, as called) | 20 ms | 1.6x to 3.0x (most runs 2.0x to 2.3x) | 4.9x to 5.9x | adopted, borderline |
| isEcho | 30 / 80 words, unicode | 0.5x to 1.1x | 0.4x to 0.8x | kept JS: WASM 0.5x to 1.1x |
| rms (per 20 ms frame) | 480 samples | 0.3x to 1.0x | 1.1x | kept JS: WASM about 1x |
| wavDecode channel mix | 1 to 10 s, 24k mono | 1.1x to 1.7x | 1.3x to 1.8x | kept JS: WASM 1.1x to 1.7x |
| wavDecode channel mix | 10 s 48k stereo | 1.3x to 2.7x | 1.4x to 1.5x | kept JS (not the provider shape, unstable) |
| audit verify vs pure JS | 20k / 200k rows | 6.7x to 7.6x | 4.7x to 6.5x | not wired (ticket) |
| audit verify vs node:crypto | 20k / 200k rows | about 2.0x (one run 5.7x) | 0.7x to 0.8x | not wired; see below |

Notes:
- The 20 ms one-shot resample and the streaming downsampler sit near the bar in some runs (1.6x to 1.7x). They are adopted because both call the same `speech.to16k`, whose 1 s and 8 s calls (the `turnComplete` tail) are clearly above 2x. An honest summary: 2x to 3x on the audio sizes that cost real time, borderline on 20 ms frames.
- Absolute saving is small: JS cost is about 0.1% of an 800 ms nominal turn for the frame path, up to about 1% for the 8 s tail (the 800 ms turn is an assumption, not a measurement). The win is CPU headroom for many concurrent interviews, not latency.
- Audit verify: per row, pure JS SHA-256 plus HMAC is about 12 us here (coordinator measured 16.9 us), `node:crypto` about 1.6 to 5 us depending on engine, WASM about 2.2 us. WASM is about 2x faster than `node:crypto` in workerd (needs the `nodejs_compat` flag) but slower than it in Node, so it does not clear the "beats node:crypto by 2x" recommendation with margin. Recommendation: do not choose WASM for audit on speed alone; decide inside the audit redesign ticket, where a keyed batch API (`hmac_hex_many` precomputes the key blocks once) may matter. The kernel and its equivalence tests exist and are not wired.
- Timers: workerd rounds time to 1 ms. The bench makes each round about 150 ms, so the error is small, but run-to-run noise on this machine was visible (see ranges).

## Adopted and wired

Only `speech.to16k` (`src/speech.js`): `kernels.ready ? kernels.to16k(pcm) : to16kJs(pcm)`. It serves `turnComplete` in `app.js`, the Gemini input downsampler in `s2s-engines.js` and `voice-providers.js resample`. The JS fallback stays because wasm availability in production is not proven (below); `to16kJs` is the exported reference for the tests.

## Workers platform checks

- Verified locally: the exact `src/wasm.js` plus `kernels.js` instantiate and give identical output inside workerd 2026-12-08 as an embedded `wasm` module (`navigator.userAgent` is `Cloudflare-Workers`, `ready` true).
- Verified locally: `wrangler deploy --dry-run` (current wrangler, existing `rules`) bundles the dynamic `import('./atlas_kernels.wasm')` into a separate hashed wasm module beside `worker.js`. wrangler.jsonc was not changed.
- UNVERIFIED: an actual deploy to Cloudflare, and the production Workers isolate's wasm tier-up behavior (the numbers above are workerd, not production).
- Durable Object isolates share one module-level instance; every call sequence (scratch, copy in, call, copy out) is synchronous, so requests cannot interleave in the scratch buffer.

## Not done / deviations

- `isEcho`, `rms`, `downmix`, `sha256_hex_many`, `hmac_hex_many` remain in the wasm although unwired (58.9 KB total). If they stay unused, drop them from the build to shrink the module; the tests and bench keep the proof.
- Nothing under `build.py` or the HTML aliases was touched.
