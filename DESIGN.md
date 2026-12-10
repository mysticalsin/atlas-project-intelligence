# DESIGN.md

UI design notes, written before a UI is built. Keep the selected dark Mantu interface, the original `assets/Mantu.svg` and the speech-reactive orb (see `CLAUDE.md`). Decision record for this section: `handoff/decisions/ATL-60-interaction-studio.md`.

## Admin → Interaction Studio (ATL-69, ATL-70)

### Place

- It lives inside the existing `#admin` view (`renderAdmin` in `src/journey-ui.js`).
- Three tabs sit under the "ADMIN ONLY" header:
  - **Operations**: the current metrics.
  - **Interaction Studio**.
  - **Voice health**.
- `#admin/studio` is a deep link.
- Build it with the existing primitives: `h()`, `.panel`, `.btn`, `.banner` and `.metric-grid`. No new framework, and no change to the orb.

### Layout (desktop; it stacks on mobile)

```
[ Active: v7 "Warmer opening" · published 9 Dec by Tony · Roll back ▾ ]   [ Create draft from v7 ]
┌ Draft d-3f2a (from v7) ─ unsaved ● ──────────────────────────────┬ Preview ───────────────────┐
│ Persona & tone        [textarea · 1,500 · counter]               │ Assembled prompt (read-only)│
│ Probing style         [textarea]                                 │  editable parts highlighted │
│ Interview phases      [textarea · {interview_minutes}]           │  LOCKED blocks greyed with  │
│ Opening invitation    [textarea]   Greeting EN/FR/ES… [inputs]   │  a lock icon + one-line why │
│ Acknowledgements      [on/off] [chips per language]              │                             │
│ Question bank         12 rows: label · primary · +alt (≤3)       │ Simulate a turn             │
│ Pacing                sliders with bounds shown, v0 marker        │  [turns…] [Run] → reply +   │
│ Voice                 EN [select] ▶ Audition   ES [select] ▶     │  ✓/✗ checks                 │
│ Talker model          [select; sandbox-only greyed] temp · tokens │                             │
│ Language              (•) follow consultant  ( ) stay            │                             │
│ Turn engine           (•) classic  ( ) Flux, English (sandbox)   │                             │
├───────────────────────────────────────────────────────────────────┴─────────────────────────────┤
│ [Save] [Validate] [Run evaluation · 8 scenarios] [Try live ▶ (consultant experience ☑)] [Publish…]│
│ Gate: ✓ valid · ✓ eval 8/8 for this draft · ✗ 1 of 3 sandbox runs (audio changes)               │
└─────────────────────────────────────────────────────────────────────────────────────────────────┘
History: v7 · v6 · v5 … author, date, note, eval summary, [View] [Roll back to this]
```

### Behaviour

- **Locked guardrails.** Always shown as read-only text, so the admin sees exactly what always applies. They are never inputs.
- **Errors, warnings and counters.**
  - Errors appear inline on the field.
  - Warnings are amber and never block.
  - Size counters turn amber at 90% of the limit and red over it.
- **Publish.** Uses the existing confirm dialog (`app().confirm`). It shows a diff summary against the active version and requires a note.
  - The Publish button stays disabled until the gate is green: valid, the evaluation passed for this exact draft, and, for audio-path changes, 3 sandbox runs.
- **Rollback.** Uses the same confirm dialog and requires a reason. It states: "takes effect on the next interview; interviews in progress keep their version".
- **Try live.** The button is present but **disabled** and reads **"Sandbox session not available yet (ATL-68)"** until the server advertises `bootstrap.studioSandbox === true` (default false). Until then nothing is stored and no banner is drawn, because no code consumes the draft id and the interview would run on the active config and be saved normally. A stale key is cleared on sight.
  - When the flag is on (ATL-68), it stores the draft id in `sessionStorage` (`atlas.studio.testDraft`, plus `atlas.studio.testConsultant` = `1` or `0`) and switches to the voice view.
  - A persistent banner then reads **"STUDIO TEST · draft d-3f2a · not saved to any project"**. The banner code is kept behind the same flag.
  - Studio test notes show the transcript and checks only, with no save or add action.
- **Audition.** Plays server PCM only after a click, labelled "Sample, synthetic text". Nothing autoplays.
- **Disabled state.** The Studio is disabled, with a banner explaining why, when `bootstrap.aiOff` or `readOnly` is set.
- **Non-admins** see the existing denial text. The API refuses them anyway.
- **Accessibility.**
  - Tabs use `role=tablist` with arrow-key navigation.
  - Every slider has a numeric input twin.
  - The gate checklist is an `aria-live` region.
  - Focus returns to the triggering button after a dialog closes.
  - Reduced-motion preferences are respected.

### Voice health tab

- **Filters:** date range, and "include sandbox".
- **Table:** one row per config version, with runs, completed %, median and p95 reply gap, stalls by stage, and the top end reasons.
- **Trend:** a sparkline per row, in the existing `bars()` style.
- **Footnote:** "Numbers only; no transcripts."

### State machine

- `src/studio-machine.js` is a pure state machine, like `admin-metrics-machine.js`.
- States: `loading → idle → dirty → saving → saved → validating → validated → evaluating → evaluated → publishable → publishing → published`, plus `error`.
- Editing any field returns the draft to `dirty` and clears the evaluation, because the evaluation is tied to the draft hash.
- It is unit-tested in `tests/studio-machine.test.js`.

## Admin motion (ATL-78)

Scope: the admin tabs, the Studio, Voice health and the shared confirm dialog. The orb, the sculpture and the voice view are not touched. Tokens live in `src/journey.css` as CSS custom properties.

| Token | Value | Use |
|---|---|---|
| `--ease-out` | `cubic-bezier(0.22,1,0.36,1)` | every enter and press |
| `--ease-spring` | `cubic-bezier(0.34,1.45,0.64,1)` | soft release of a pressed button |
| `--dur-enter` | `300ms` | tab panels, dialog, status lines, rows |
| `--dur-press` | `150ms` | button `:active`, scale 0.97 (0.96 for primary) |
| `--dur-shake` | `360ms` | error shake: `translateX` 0, -10, 10, -6, 6, -3, 0 |

- Enter from `scale(0.97)` and opacity 0, never from `scale(0)`. Only transform and opacity animate.
- Tabs slide in from the side they sit on (Operations, Studio, Voice health); no cross-fade.
- Errors shake, turn red and keep their text, so colour is never the only cue. The shake class is removed on `animationend`.
- Collapsible `<details>` animate height only where `interpolate-size` is supported; elsewhere they open instantly.
- History and health rows stagger 26 to 208 ms, first eight only.
- `prefers-reduced-motion: reduce` turns all movement off; the red border and the message stay. There is no theme toggle, so no theme-switching rule.
- Tables and metrics use tabular numerals. Status lines reserve their space so nothing jumps.

## Admin → Integrations, and Bids → Start from an opportunity (ATL-120 to ATL-125)

Decision record: `handoff/decisions/ATL-120-enterprise-integrations.md`. Same primitives as the other admin tabs
(`h()`, `.panel`, `.btn`, `.banner`, `.metric-grid`); no new framework; the orb is untouched.

### Admin → Integrations tab

- A fifth tab after Scale: **Integrations**, deep link `#admin/integrations`, intro line "What ATLAS is connected to, and
  what IT still has to provide. Names only; secrets are never shown."
- Reads `GET /api/admin/integrations` once on first show (admin only). One row per connector, in this order:
  Sign-in (Entra via Access, or direct Entra), Teams, CRM (the selected provider), Microsoft Graph, Provisioning (SCIM),
  API and MCP callers.

```
┌ Sign-in ───────── Entra via Cloudflare Access ──────────── ● On ───────────────────────────────┐
├ Teams ─────────── Bot and tab ──────────────────────────── ○ Needs IT ─ TEAMS_APP_ID, TEAMS_BOT_SECRET ┤
├ CRM ───────────── Dynamics 365 (Dataverse) ─ read ─ write off ─ ● On ─ [Test connection]  last: ok 212 ms ┤
├ Graph ─────────── Manager lookup ───────────────────────── — Off (not selected) ─────────────────┤
└ API and MCP ───── Entra app callers ──────────────────────── ○ Needs IT ─ ATLAS_API_AUDIENCE ─────┘
```

- Status words, never colour alone: **On**, **Off**, **Needs IT** (lists the missing setting NAMES, monospace), **Error**
  (the short code only, e.g. `auth`, `rate_limited`). No values, no URLs with secrets, no response bodies.
- "Test connection" (CRM only in the first build): one button per row, disabled while running, shows `ok · 212 ms` or
  the error code; never retried automatically. Keyboard reachable, `aria-live="polite"` on the result.
- Write-back shows as a plain label "write off" or "write on, approval per note". It is not a toggle here: it is a
  deployment setting (`CRM_WRITE_ENABLED`) so turning it on goes through IT and the deploy gate.
- Mobile: rows stack, the setting names wrap; the test button goes full width.

### Bids → Start from an opportunity

- On the new-bid form, above the customer brief: a secondary button **Start from a CRM opportunity** shown only when the
  CRM row is On and the user is presales, reviewer or admin.
- It opens an inline panel (not a modal): a search box (debounced 300 ms, min 2 characters, max 100), results list of
  `Opportunity name · Account · stage · close date`, at most 10, keyboard navigable (arrow keys, Enter selects).
- Selecting fills the brief's customer problem (from the description), prospect (account name) and dates; every field
  stays editable and a small banner says "Prefilled from Dynamics 365 opportunity <name>. Check before saving." The
  bid stores only the opportunity reference, never the raw record.
- Errors: "CRM is not reachable right now (rate_limited). Type the brief instead." The form always works without the CRM.

### Bids → Write the shortlist back (approval per note)

- Shown only when the bid has an opportunity reference and write-back is on. Button: **Prepare CRM note**.
- It shows the exact note text (published stories only, masked as for an outside reader) in a read-only box, with
  **Approve and send** and **Cancel**. Approve is a separate click by a reviewer or presales user; the result line says
  "Note added to opportunity <name> at 14:05" or the error code. Nothing is sent without that click.

### State machine (CRM test and opportunity search)

`idle → loading → (ok | error) → idle`; a second click while loading is ignored; navigating away aborts the fetch.
