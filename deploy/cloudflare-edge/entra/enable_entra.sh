#!/usr/bin/env bash
# Adds Microsoft Entra ID to Cloudflare Access and switches the ATLAS app to it. BUILT, NOT RUN.
# Requires explicit approval flag and IT-provided values; see entra/README.md.
# The API token and client secret never appear on a command line. Python writes them from the
# environment into 0600 files in a private temp directory, and curl reads --config and
# --data-binary @file. The trap removes only that local directory. It does not delete a remote
# identity provider; restoring the previous Access login is an IT action in the dashboard.
set -euo pipefail
[ "${1:-}" = "--i-have-it-approval" ] || { echo "Refusing: pass --i-have-it-approval once Mantu IT has approved (see entra/README.md)." >&2; exit 2; }
# Expanding ${!v} would print a secret under set -x, so tracing is paused around it.
xtrace=0
case $- in *x*) xtrace=1 ;; esac
set +x
for v in CLOUDFLARE_API_TOKEN CF_ACCOUNT_ID ACCESS_APP_ID ENTRA_TENANT_ID ENTRA_CLIENT_ID ENTRA_CLIENT_SECRET; do
  [ -n "${!v+x}" ] && [ -n "${!v}" ] || { echo "Missing $v" >&2; exit 2; }
done
if [ "$xtrace" = 1 ]; then set -x; fi
API="https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/access"
umask 077
dir=$(mktemp -d "${TMPDIR:-/tmp}/atlas-entra.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT INT TERM HUP
# Claim order matters: Access trims custom claims from the END of this list above ~1 KB, so the identity claims come
# first and the name claims (WOW_ZERO_CONFIG §5.5, on-screen use only) last. Never add "groups".
python3 - "$dir" <<'PY'
import json, os, sys
directory = sys.argv[1]
token = os.environ["CLOUDFLARE_API_TOKEN"]
secret = os.environ["ENTRA_CLIENT_SECRET"]
# Printable ASCII with no space. Quote and backslash are escaped below for the curl config.
# No other character is special: the values are written by Python and never expanded by a shell.
if not all(33 <= ord(c) <= 126 for c in token + secret):
    sys.stderr.write("Refusing: the API token or client secret has a character this script will not write.\n")
    raise SystemExit(2)

def write_private(name, text):
    fd = os.open(os.path.join(directory, name), os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text)

quoted = token.replace("\\", "\\\\").replace('"', '\\"')
write_private("curl.cfg", 'header = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' % quoted)
write_private("idp.json", json.dumps({
    "name": "Mantu Microsoft Entra ID",
    "type": "azureAD",
    "config": {
        "client_id": os.environ["ENTRA_CLIENT_ID"],
        "client_secret": secret,
        "directory_id": os.environ["ENTRA_TENANT_ID"],
        "support_groups": False,
        "claims": ["tid", "oid", "roles", "preferred_username", "name", "given_name", "family_name"],
    },
}))
PY
call() { # call <name> <method> <url> <data file>; the response body goes to a file, never to the terminal
  curl -q --fail --proto '=https' --silent --show-error --config "$dir/curl.cfg" \
    --output "$dir/$1.body" --stderr "$dir/$1.err" --url "$3" --request "$2" --data-binary @"$4" \
    || { echo "Cloudflare refused the identity provider request." >&2; exit 1; }
}
call post POST "$API/identity_providers" "$dir/idp.json"
IDP_ID=$(python3 - "$dir/post.body" <<'PY'
import json, sys
try:
    report = json.load(open(sys.argv[1], encoding="utf-8"))
    ident = report["result"]["id"]
    ok = report.get("success") is True and isinstance(ident, str) and ident.isascii() and 1 <= len(ident) <= 128 and ident.replace("-", "").replace("_", "").isalnum()
except Exception:
    ok = False
if not ok:
    sys.stderr.write("Cloudflare refused the identity provider request.\n")
    raise SystemExit(1)
sys.stdout.write(ident)
PY
)
echo "Entra connector created: $IDP_ID"
python3 - "$dir/patch.json" "$IDP_ID" <<'PY'
import json, sys
json.dump({"allowed_idps": [sys.argv[2]], "auto_redirect_to_identity": True}, open(sys.argv[1], "w", encoding="utf-8"))
PY
call patch PATCH "$API/apps/$ACCESS_APP_ID" "$dir/patch.json"
python3 - "$dir/patch.body" <<'PY'
import json, sys
try:
    ok = json.load(open(sys.argv[1], encoding="utf-8")).get("success") is True
except Exception:
    ok = False
if not ok:
    sys.stderr.write("Cloudflare refused the identity provider request.\n")
    raise SystemExit(1)
print("ATLAS Access app now uses Entra ID.")
PY
echo "Next: deploy with --var IDENTITY_SOURCE:entra --var ENTRA_TENANTS:$ENTRA_TENANT_ID --var ENTRA_REQUIRED_ROLE:ATLAS.Interview"
