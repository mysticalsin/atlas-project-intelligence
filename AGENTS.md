# AGENTS.md

Instructions for AI coding agents (Codex, Cursor, Antigravity, Xcode assistant) working in this repository. Claude Code reads `CLAUDE.md`; its product and safety rules bind every agent here too.

## Relay Baton: shift handoff (MANDATORY)

This project uses `_relay/HANDOFF.md` as shared memory between AI tools (Claude Code, Codex, Cursor, Antigravity, Xcode). Treat every session as a shift:

1. **Shift start:** Read `_relay/HANDOFF.md` BEFORE anything else, then `_relay/PLAN.md`. They are the freshest ground truth. Honor the "Decisions made" section: do not relitigate settled decisions. Tell the user in one line what you're resuming.
2. **During:** Update `HANDOFF.md` at milestones and the moment you hit a blocker.
3. **Shift end:** Archive the current baton to `_relay/archive/<YYYY-MM-DD-HHMM>-<your-tool-name>.md`, then rewrite `HANDOFF.md` as a fresh snapshot: frontmatter (project, shift n+1, agent, updated, status, branch, head) and sections: **Current state** (verifiable facts), **Done this shift**, **Tests actually run**, **Executed side effects**, **Blockers** (exact errors), **Next steps** (ordered, executable without conversation context), **Decisions made (don't relitigate)**, **Watch out**.

Rules: facts over narrative; name files, commands and errors; never delete `archive/`; no secrets in `_relay/`; commit `_relay/` to git. Do not merge PRs, deploy, call paid providers or set secrets: Tony does that.
