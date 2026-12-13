"""Record Python parse_report / EndMarker results for the JS parity test."""
import json, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[3]; sys.path.insert(0, str(ROOT))
from atlas_voice.report import EndMarker, parse_report, report_messages

GOOD = {'headline': '  Claims   triage rebuilt ', 'summary': 'The consultant led a triage redesign. ' * 40,
        'topics': {'context': 'Tickets bounced between teams.', 'outcome': 'Triage fell from 40 to 12 minutes (stated, dashboard).', 'extra': 'x'},
        'highlights': ['Personal ownership of routing', '', 7, 'Clear before/after'], 'gaps': ['No named source for the 12 minutes'] * 9, 'follow_ups': 'not a list',
        'facts': {'project_id': 'PRJ-2291', 'country': ' France ', 'start': '2024-03', 'duration': '8 months', 'team_size': 6, 'team_roles': ['Data engineer', 3, ''],
                  'technologies': ['Python', 'Azure ML'] * 9, 'deliverables': ['Routing model'], 'service_lines': 'Data', 'industry': 7}}
CASES = {'good': 'Here is the report:\n```json\n' + json.dumps(GOOD) + '\n```', 'no_json': 'Sorry, I cannot.', 'bad_json': '{"headline": "x",',
         'array': '[1,2]', 'missing_summary': json.dumps({'headline': 'Only a headline'}), 'not_string': None}
MARKER = [['Thank you. I will prepare your report now. [', '[E', 'ND]', ']'], ['A [b] c', '[x'], ['Done[[END]]'], ['[[', 'END]] trailing'],
          ['Bye [END]'], ['Bye [[ end ]]'], ['Bye [[End', ']]'], ['Costs [', 'estimated] went down'], ['Tail [e']]
out = {'parse': {k: [v, parse_report(v)] for k, v in CASES.items()}, 'marker': []}
for deltas in MARKER:
    m = EndMarker(); pieces = [m.feed(d) for d in deltas] + [m.flush()]
    out['marker'].append([deltas, pieces, m.seen])
HIST = [{'role': 'assistant', 'content': 'What was going on?'}, {'role': 'user', 'content': 'First answer.'}, {'role': 'user', 'content': ''},
        {'role': 'assistant', 'content': 'How did you know?'}, {'role': 'user', 'content': 'x' * 30000}]
out['messages'] = report_messages(HIST, ['ctx', '', '', 'out'], 'Pilot')
out['history'] = HIST
# A tail cut inside a multi-line message: every kept line names a speaker. Several lengths move the cut across the branches.
def multi(n): return [{'role': 'user', 'content': 'H' * 9000}, {'role': 'assistant', 'content': 'Question?\n' + 'b' * n + '\nlast interviewer line'}, {'role': 'user', 'content': 'V' * 15000}]
out['messages_cases'] = [{'history': h, 'messages': report_messages(h, [''] * 6, 'Pilot')} for h in (multi(n) for n in (14000, 14978, 14990, 15000, 15100))]
# Length is counted in code points on both sides: an astral character is one, not two UTF-16 units.
out['messages_cases'] += [{'history': h, 'messages': report_messages(h, [''] * 6, 'Pilot')} for h in (
    [{'role': 'user', 'content': '\U0001F600' * 13000}, {'role': 'assistant', 'content': 'Next?'}],
    [{'role': 'user', 'content': 'H' * 9000}, {'role': 'assistant', 'content': 'word ' * 3000}, {'role': 'user', 'content': '\U0001F600' * 9000 + ' tail words'}])]
# Only ' \\t\\n\\r\\f\\v' are spaces for the cut: U+00A0, U+2009 and U+3000 are not (str.isspace says they are).
def odd_space(ch, at_cut):
    # The transcript is 4010 characters longer than 16000 + the offset of ch (cut = length - 16000), so a pad of 4010 puts ch at the cut
    # and 4009 puts the cut just after it.
    pad = 4010 if at_cut else 4009
    return [{'role': 'user', 'content': 'H' * 9000}, {'role': 'assistant', 'content': 'x' * 1000 + ch + 'yyyy zzzz' + 'w' * (20000 - pad)}]
out['messages_cases'] += [{'history': h, 'messages': report_messages(h, [''] * 6, 'Pilot')} for h in (
    odd_space(ch, at_cut) for ch in ('\u00a0', '\u2009', '\u3000') for at_cut in (True, False))]
(Path(__file__).parent / 'report.vectors.json').write_text(json.dumps(out, ensure_ascii=False))
print(len(out['parse']), len(out['marker']))
