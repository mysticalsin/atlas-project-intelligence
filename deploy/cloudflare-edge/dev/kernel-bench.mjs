// ATL-82 kernel benchmark, Node engine (V8 as shipped in Node; NOT the Workers runtime: see kernel-bench-workerd.mjs, which is
// the one adoption decisions use). Dev tool: never deployed, no network.
//   node dev/kernel-bench.mjs            # markdown table
//   node dev/kernel-bench.mjs --json     # JSON
//   node dev/kernel-bench.mjs --quick    # fewer repeats
import { runBench, table } from './kernel-bench-core.mjs';
const argv = process.argv.slice(2), rows = runBench({ quick: argv.includes('--quick') });
console.log(argv.includes('--json') ? JSON.stringify(rows, null, 1) : table(rows, `Node ${process.version}`));
