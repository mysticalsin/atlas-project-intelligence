"""Record Python InterviewLedger behaviour for parity with the JavaScript port (test/parity.test.js)."""
import json, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[3]; sys.path.insert(0, str(ROOT))
from atlas_voice.quality import InterviewLedger

R = lambda cid, *details: ['call', cid, 'record_details', {'details': list(details)}]
D = lambda field, item, quote, **kw: {'field': field, 'item_id': item, 'quote': quote, **kw}
SCENARIOS = {
 'vague_percent_then_unknown': ('Delivery', [
   ['t', 'u1', 'Tickets bounced between three teams and urgent cases waited days.'],
   R('c1', D('problem', 'u1', 'Tickets bounced between three teams')), ['plan'],
   ['t', 'u2', 'We cut triage time by about 40% after the rollout.'],
   R('c2', D('outcome', 'u2', 'We cut triage time by about 40%')), ['plan'], ['plan'],
   ['t', 'u3', "Honestly I don't know the baseline, it was never measured."],
   R('c3', D('measurement', 'u3', "I don't know the baseline, it was never measured.")), ['plan'], ['inspect'], ['notes']]),
 'measurement_basis_and_correction': ('Pilot', [
   ['t', 'u1', 'Median triage time before was 42 minutes and after the pilot 26 minutes, March 2026, Lisbon queue.'],
   ['t', 'u2', 'Triage time dropped 38% overall.'], ['t', 'u3', 'Sorry, correction: it dropped 35%, not 38%.'],
   R('c1', D('outcome', 'u2', 'Triage time dropped 38% overall.')),
   R('c2', D('measurement', 'u1', 'Median triage time before was 42 minutes and after the pilot 26 minutes')), ['plan'],
   R('c3', D('outcome', 'u3', 'it dropped 35%, not 38%', supersedes='D-001')), ['inspect'],
   R('c4', D('measurement', 'u1', 'March 2026, Lisbon queue.')), ['plan'], ['notes']]),
 'invalid_and_duplicates': ('Delivery', [
   ['t', 'u1', 'I personally rebuilt the routing rules; Priya owned the dashboard.'],
   R('bad1', D('outcome', 'u1', 'saved two million euros')), R('bad2', D('nonsense', 'u1', 'I personally rebuilt')),
   R('bad3', D('contribution', 'u9', 'I personally rebuilt')), R('bad4', D('contribution', 'u1', 'abc')),
   ['call', 'bad5', 'record_details', {'details': []}], ['call', 'bad6', 'publish_story', {}],
   R('ok1', D('contribution', 'u1', 'I personally rebuilt the routing rules')),
   R('ok1', D('contribution', 'u1', 'I personally rebuilt the routing rules')),
   R('ok1', D('contribution', 'u1', 'Priya owned the dashboard')),
   R('ok2', D('contribution', 'u1', 'I personally rebuilt the routing rules')),
   R('ok3', D('contribution', 'u1', 'Priya owned the dashboard', uncertain=True)),
   R('bad7', D('contribution', 'u1', 'Priya owned the dashboard', uncertain='yes')),
   R('bad8', D('outcome', 'u1', 'Priya owned the dashboard', supersedes='D-001')),
   ['call', 'i1', 'inspect_gaps', {}], ['call', 'i2', 'inspect_gaps', {'x': 1}], ['t', 'u1', 'changed text'], ['t', '', 'x'], ['notes']]),
 'assessment_stage_and_deferral': ('Assessment', [
   ['t', 'u1', 'The client wanted to know whether automation was even feasible.'],
   R('c1', D('problem', 'u1', 'whether automation was even feasible')),
   R('c2', D('contribution', 'u1', 'The client wanted to know')), ['plan'],
   ['t', 'u2', 'We probably saved 10 hours a week.'], R('c3', D('outcome', 'u2', 'We probably saved 10 hours a week.')),
   ['plan'], ['t', 'u3', 'Not sure.'], ['plan'], ['t', 'u4', 'Still not sure.'], ['plan'], ['t', 'u5', 'No idea.'], ['plan'], ['inspect']]),
 'cue_substrings_are_not_a_basis': ('Delivery', [
   ['t', 'u1', 'Throughput went up 40% across the board.'], R('c1', D('outcome', 'u1', 'Throughput went up 40% across the board.')),
   ['t', 'u2', 'Before it felt slow and after 2 or 3 months it seemed accurate to the steam crew, a real opportunity.'],
   R('c2', D('measurement', 'u2', 'Before it felt slow and after 2 or 3 months it seemed accurate to the steam crew, a real opportunity.')), ['plan'], ['inspect'],
   ['t', 'u3', 'Median cycle time before was 9 days and after the pilot 5 days, 2026, for the claims team.'],
   R('c3', D('measurement', 'u3', 'Median cycle time before was 9 days and after the pilot 5 days, 2026, for the claims team.')), ['inspect']]),
 # Cues are whole words (plural s allowed) bounded by Latin letters, accented or not, in both languages: "meanwhile" is not a mean,
 # "secondary" not a second, "teammates" not a team, "réunit" not a unit; "9days" still has a unit; only ASCII digits count.
 'cues_are_whole_latin_words': ('Delivery', [
   ['t', 'u1', 'Throughput went up 40% across the board.'], R('c1', D('outcome', 'u1', 'Throughput went up 40% across the board.')),
   ['t', 'u2', 'Before it felt slow; meanwhile after 2 or 3 months of secondary chats, the teammates liked it.'],
   R('c2', D('measurement', 'u2', 'Before it felt slow; meanwhile after 2 or 3 months of secondary chats, the teammates liked it.')), ['inspect'],
   ['t', 'u3', 'Median time before was 9 and after the pilot 5, in 2026 for the claims team; the team réunit weekly'],
   R('c3', D('measurement', 'u3', 'Median time before was 9 and after the pilot 5, in 2026 for the claims team; the team réunit weekly', supersedes='D-002')), ['inspect'],
   ['t', 'u4', 'Median time before was ٩ days and afterwards ٥ days in 2026 for the claims team.'],
   R('c4', D('measurement', 'u4', 'Median time before was ٩ days and afterwards ٥ days in 2026 for the claims team.', supersedes='D-003')), ['inspect'],
   ['t', 'u5', 'Median cycle time before was 9days and afterwards 5days in 2026 for the claims teams.'],
   R('c5', D('measurement', 'u5', 'Median cycle time before was 9days and afterwards 5days in 2026 for the claims teams.', supersedes='D-004')), ['inspect']]),
 # The cue letter class is the same code points in both languages: no case folding (JavaScript's i flag folded "\u0259" and "\u0253"
 # into it, Python's re.A did not), and IPA letters, Vietnamese letters and combining accents join a word. Upper case still counts.
 'cues_latin_letters_without_case_folding': ('Delivery', [
   ['t', 'u1', 'Throughput went up 40% across the board.'], R('c1', D('outcome', 'u1', 'Throughput went up 40% across the board.')),
   ['t', 'u2', 'Median time before was 9 and after the pilot 5, in 2026 for the claims team; re\u0301unit, \u0253unit, \u0259unit, unit\u0259, unit\u1ea1.'],
   R('c2', D('measurement', 'u2', 'Median time before was 9 and after the pilot 5, in 2026 for the claims team; re\u0301unit, \u0253unit, \u0259unit, unit\u0259, unit\u1ea1.')), ['inspect'],
   ['t', 'u3', 'MEDIAN TIME BEFORE WAS 9 MINUTES AND AFTER THE PILOT 5 MINUTES, IN 2026 FOR THE CLAIMS TEAMS.'],
   R('c3', D('measurement', 'u3', 'MEDIAN TIME BEFORE WAS 9 MINUTES AND AFTER THE PILOT 5 MINUTES, IN 2026 FOR THE CLAIMS TEAMS.', supersedes='D-002')), ['inspect']]),
 # A quote must be its own span by code point: an astral letter next to it is part of the word in both languages (Python isalnum
 # tests the code point, JavaScript tested one UTF-16 unit).
 'astral_neighbour_is_a_word_character': ('Delivery', [
   ['t', 'u1', '\U00020000' + '10000 tickets were closed.'],
   R('c1', D('outcome', 'u1', '10000')),
   ['t', 'u2', '10000\U00020000 tickets were closed.'],
   R('c2', D('outcome', 'u2', '10000')),
   ['t', 'u3', 'About \U0001F600 10000 tickets were closed.'],
   R('c3', D('outcome', 'u3', '10000'))]),
 # A combining accent (category M) is part of the word: "units" next to a decomposed e-acute is not its own span.
 'combining_mark_is_a_word_character': ('Delivery', [
   ['t', 'u1', 'Median time was 9; re\u0301units weekly'],
   R('c1', D('outcome', 'u1', 'units')),
   ['t', 'u2', 'Median time was 9; units\u0301 weekly'],
   R('c2', D('outcome', 'u2', 'units')),
   ['t', 'u3', 'Median time was 9; units weekly'],
   R('c3', D('outcome', 'u3', 'units'))]),
}

def run(stage, ops):
    l = InterviewLedger(stage=stage); out = []
    snap = lambda v: json.loads(json.dumps(v))  # snapshot now: later corrections mutate shared detail objects
    for op in ops:
        try:
            if op[0] == 't': l.add_transcript(op[1], op[2]); out.append({'ok': None})
            elif op[0] == 'call': out.append(snap({'ok': l.call(op[1], op[2], op[3])}))
            elif op[0] == 'plan': out.append(snap({'ok': l.plan_probe()}))
            elif op[0] == 'inspect': out.append(snap({'ok': l.inspect()}))
            elif op[0] == 'notes': out.append(snap({'ok': l.notes()}))
        except (ValueError, TypeError) as e: out.append({'error': str(e)})
    return json.loads(json.dumps(out))

vectors = {k: {'stage': s, 'ops': ops, 'expected': run(s, ops)} for k, (s, ops) in SCENARIOS.items()}
(Path(__file__).parent / 'parity.vectors.json').write_text(json.dumps(vectors, indent=1, ensure_ascii=False))
print('vectors:', {k: len(v['ops']) for k, v in vectors.items()})
