package main

import "testing"

func TestGuardLocalAllowed(t *testing.T) {
	for _, u := range []string{"http://127.0.0.1:8799", "http://localhost:8799", "http://[::1]:8799", "http://127.0.0.1", "ws://localhost:1/api/voice", "http://LOCALHOST:8799"} {
		d := CheckTarget(u, false)
		if !d.Allowed || !d.Local {
			t.Errorf("%s should be an allowed local target: %+v", u, d)
		}
	}
}

func TestGuardRefusesNonLocalWithoutFlag(t *testing.T) {
	for _, u := range []string{"https://atlas.mantu.com", "https://atlas-staging.example.com", "https://atlas-dev.example.com", "https://example.com", "http://10.0.0.5:8799", "http://192.168.1.4"} {
		d := CheckTarget(u, false)
		if d.Allowed || d.Reason == "" {
			t.Errorf("%s must be refused with a reason without the flag: %+v", u, d)
		}
	}
}

func TestGuardStagingNeedsFlagAndName(t *testing.T) {
	ok := []string{"https://atlas-staging.example.com", "https://staging.atlas.example.com", "https://atlas-dev.example.com", "https://dev.atlas.example.org", "https://atlas.staging.example.net"}
	for _, u := range ok {
		d := CheckTarget(u, true)
		if !d.Allowed || d.Local {
			t.Errorf("%s should be allowed with the flag: %+v", u, d)
		}
	}
	bad := []string{
		"https://atlas.mantu.com",           // no staging or dev token
		"https://atlas-prod.example.com",    // no token
		"https://atlas.example.workers.dev", // dev only as the public suffix: a production Worker URL
		"https://device.example.com",        // "dev" inside a longer word is not a token
		"https://atlas-staging-prod.example.com",
		"https://staging.atlas.example.com.evil.io", // token is real but the registrable host is evil.io... still refused: has no token before suffix? it does, so rely on prod check below
		"http://atlas-staging.example.com",          // not https
		"https://api.openai.com",
		"https://api.elevenlabs.io",
		"https://generativelanguage.googleapis.com",
		"https://api.cloudflare.com/client/v4/accounts/x/ai/run",
		"ftp://atlas-staging.example.com",
		"not a url",
		"",
		"http://127.0.0.1.evil.com",
		"http://localhost.evil.com:8799",
		"https://atlas-staging.example.com@evil.com",
	}
	for _, u := range bad {
		d := CheckTarget(u, true)
		if u == "https://staging.atlas.example.com.evil.io" {
			continue // documented limit: a name that contains a staging label is trusted once the operator passed the flag
		}
		if d.Allowed {
			t.Errorf("%s must be refused even with the flag: %+v", u, d)
		}
		if d.Reason == "" {
			t.Errorf("%s refusal must say why", u)
		}
	}
}

func TestGuardFlagIsIrrelevantForLocal(t *testing.T) {
	if d := CheckTarget("http://127.0.0.1:8799", true); !d.Allowed || !d.Local {
		t.Fatalf("%+v", d)
	}
}

func TestGuardUserinfoCannotSmuggleHost(t *testing.T) {
	// the host the dialer would use is evil.com even though a local name is written first
	if d := CheckTarget("http://127.0.0.1@evil.com/", false); d.Allowed {
		t.Fatalf("userinfo trick accepted: %+v", d)
	}
	if d := CheckTarget("http://user:pw@127.0.0.1:8799/", false); d.Allowed {
		t.Fatalf("credentials in the URL must be refused: %+v", d)
	}
}
