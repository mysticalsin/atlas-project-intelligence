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
[ Active: v7 "Warmer opening" · published 9 Dec by Tony · Roll back ▾ ]   [ New draft from v7 ]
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
