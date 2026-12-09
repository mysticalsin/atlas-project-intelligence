// ATL-82: loads the Rust kernels (src/atlas_kernels.wasm) once per isolate. One loader for the Worker and for Node tests.
//   Worker: wrangler bundles a .wasm import as a precompiled WebAssembly.Module (CompiledWasm rule; Workers forbid compiling
//           bytes at run time, but instantiating a bundled module is allowed). UNVERIFIED against a deployed Worker: see
//           handoff/decisions/ATL-82-rust-kernels.md.
//   Node:   reads the file next to this module and compiles it.
// `exports` is null when anything fails, and every caller keeps its JavaScript path for that case.
async function compiled() {
  if (globalThis.navigator?.userAgent === 'Cloudflare-Workers') return (await import('./atlas_kernels.wasm')).default;
  const { readFileSync } = await import('node:fs');
  return new WebAssembly.Module(readFileSync(new URL('./atlas_kernels.wasm', import.meta.url)));
}
let instance = null;
try { instance = new WebAssembly.Instance(await compiled(), {}); } catch { instance = null; }
export const exports = instance ? instance.exports : null;
