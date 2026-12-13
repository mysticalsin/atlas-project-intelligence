// Behaviour test for deploy/cloudflare-edge/entra/enable_entra.sh. A stub curl on PATH records
// its argv and copies the --config and --data-binary files at call time. Dummy values only.
// Nothing here calls Azure, Entra or Cloudflare.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(root, 'deploy/cloudflare-edge/entra/enable_entra.sh');
const TOKEN = 'cf-test-token';
const SECRET = 'entra~test+secret/=';

const STUB = `#!/bin/bash
n=$(ls "$STUB_DIR" | grep -c '^argv' || true)
printf '%s\\n' "$@" > "$STUB_DIR/argv$n"
cfg=; out=; data=; method=GET
while [ $# -gt 0 ]; do
  case "$1" in
    --config) cfg=$2; shift;;
    --output) out=$2; shift;;
    --data-binary) data=\${2#@}; shift;;
    --request) method=$2; shift;;
  esac
  shift
done
[ -n "$cfg" ] && cp "$cfg" "$STUB_DIR/config$n"
[ -n "$data" ] && cp "$data" "$STUB_DIR/data$n"
echo "$method" > "$STUB_DIR/method$n"
if [ "$method" = POST ]; then echo '{"success":true,"result":{"id":"idp-123"}}' > "$out"; else echo '{"success":true}' > "$out"; fi
`;

function run(env = {}) {
  const work = mkdtempSync(join(tmpdir(), 'entra-argv-'));
  const bin = join(work, 'bin');
  const stubDir = join(work, 'stub');
  const tmp = join(work, 'tmp');
  for (const dir of [bin, stubDir, tmp]) mkdirSync(dir);
  writeFileSync(join(bin, 'curl'), STUB);
  chmodSync(join(bin, 'curl'), 0o755);
  const res = spawnSync('bash', [SCRIPT, '--i-have-it-approval'], {
    encoding: 'utf8',
    env: {
      PATH: bin + ':' + process.env.PATH, TMPDIR: tmp, STUB_DIR: stubDir,
      CLOUDFLARE_API_TOKEN: TOKEN, CF_ACCOUNT_ID: 'acct1', ACCESS_APP_ID: 'app1',
      ENTRA_TENANT_ID: 'tenant1', ENTRA_CLIENT_ID: 'client1', ENTRA_CLIENT_SECRET: SECRET, ...env,
    },
  });
  const files = Object.fromEntries(readdirSync(stubDir).map(name => [name, readFileSync(join(stubDir, name), 'utf8')]));
  const leftovers = readdirSync(tmp);
  rmSync(work, { recursive: true, force: true });
  return { res, files, leftovers };
}

test('the API token and client secret never reach curl argv, stdout or stderr', () => {
  const { res, files } = run();
  assert.equal(res.status, 0, res.stderr);
  for (const [name, text] of Object.entries(files)) {
    if (!name.startsWith('argv')) continue;
    assert.equal(text.includes(TOKEN), false, name + ' carries the token');
    assert.equal(text.includes(SECRET), false, name + ' carries the client secret');
  }
  assert.equal((res.stdout + res.stderr).includes(TOKEN), false);
  assert.equal((res.stdout + res.stderr).includes(SECRET), false);
});

test('the secrets reach curl through a config file and a data file, and the PATCH uses the new id', () => {
  const { files, leftovers } = run();
  assert.match(files.config0, /^header = "Authorization: Bearer cf-test-token"$/m);
  assert.equal(JSON.parse(files.data0).config.client_secret, SECRET);
  assert.equal(files.method0.trim(), 'POST');
  assert.equal(files.method1.trim(), 'PATCH');
  assert.deepEqual(JSON.parse(files.data1), { allowed_idps: ['idp-123'], auto_redirect_to_identity: true });
  assert.deepEqual(leftovers, [], 'the private temp directory is removed');
});

test('a quote or backslash in a secret is escaped in the curl config, not written raw', () => {
  const { res, files } = run({ CLOUDFLARE_API_TOKEN: 'ab"c\\d' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(files.config0, /^header = "Authorization: Bearer ab\\"c\\\\d"$/m);
});

test('a secret with a newline or space is refused before curl runs', () => {
  for (const bad of ['tok\nen', 'tok en', 'toké']) {
    const { res, files, leftovers } = run({ ENTRA_CLIENT_SECRET: bad });
    assert.equal(res.status, 2, JSON.stringify(bad));
    assert.deepEqual(Object.keys(files), [], 'curl must not run for ' + JSON.stringify(bad));
    assert.deepEqual(leftovers, []);
  }
});
