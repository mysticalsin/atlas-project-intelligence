package main

import (
	"fmt"
	"net"
	"net/url"
	"strings"
)

// Decision is the target guard's verdict. Mirrors CLAUDE.md work rule 5: nothing that is not local is ever loaded without an
// explicit authorization, and no run may ever reach a paid provider or a production host.
type Decision struct {
	Allowed bool
	Local   bool
	Host    string
	Reason  string // set whenever Allowed is false, and also explains an allowed non-local run
}

// Hosts that are never a valid target, flag or not: paid model providers (Workers AI is reached through api.cloudflare.com,
// ElevenLabs, OpenAI, Google).
var paidHosts = []string{"openai.com", "elevenlabs.io", "googleapis.com", "google.com", "api.cloudflare.com", "anthropic.com"}

// A staging or dev host carries one of these as a whole name token (split on "." and "-"), never as part of a longer word and
// never only as the public suffix (a production Worker lives on *.workers.dev).
var stagingTokens = []string{"staging", "dev"}
var productionTokens = []string{"prod", "production", "prd", "live"}

func isLocalHost(h string) bool {
	if h == "localhost" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback() && (h == "127.0.0.1" || h == "::1")
}

// CheckTarget decides whether the load generator may send traffic to raw. authorized is the --i-have-authorization flag.
func CheckTarget(raw string, authorized bool) Decision {
	refuse := func(host, format string, a ...any) Decision {
		return Decision{Host: host, Reason: fmt.Sprintf(format, a...)}
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return refuse("", "the target %q is not a URL with a host", raw)
	}
	switch u.Scheme {
	case "http", "https", "ws", "wss":
	default:
		return refuse("", "the scheme %q is not http, https, ws or wss", u.Scheme)
	}
	if u.User != nil {
		return refuse("", "credentials or userinfo inside the target URL are refused (the dialed host could differ from the one written first)")
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return refuse("", "the target has no host")
	}
	for _, p := range paidHosts {
		if host == p || strings.HasSuffix(host, "."+p) {
			return refuse(host, "%s is a paid provider host. This tool never calls a paid model (Workers AI, ElevenLabs, OpenAI, Google), with or without any flag", host)
		}
	}
	if isLocalHost(host) {
		return Decision{Allowed: true, Local: true, Host: host}
	}
	if !authorized {
		return refuse(host, "%s is not a local target. Local means 127.0.0.1, ::1 or localhost. A non-local run needs --i-have-authorization AND a staging or dev host name (CLAUDE.md work rule 5: no real deployment without explicit authorization)", host)
	}
	if u.Scheme == "http" || u.Scheme == "ws" {
		return refuse(host, "a non-local target must use https or wss, got %s", u.Scheme)
	}
	if net.ParseIP(host) != nil {
		return refuse(host, "a non-local target must be a staging or dev host name, not the IP address %s", host)
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return refuse(host, "%s is not a staging or dev host name", host)
	}
	var tokens []string
	for _, l := range labels[:len(labels)-1] { // the last label is the public suffix (.dev, .com): it never counts
		tokens = append(tokens, strings.Split(l, "-")...)
	}
	has := func(want []string) bool {
		for _, t := range tokens {
			for _, w := range want {
				if t == w {
					return true
				}
			}
		}
		return false
	}
	if has(productionTokens) {
		return refuse(host, "%s looks like a production host (a name token says prod, production or live)", host)
	}
	if !has(stagingTokens) {
		return refuse(host, "%s has no whole-word staging or dev token in its name (the public suffix does not count, so *.workers.dev alone is not enough)", host)
	}
	return Decision{Allowed: true, Host: host, Reason: "non-local staging or dev target accepted because --i-have-authorization was given. Voice sessions are disabled on it: they would run the real Workers AI, a paid model"}
}
