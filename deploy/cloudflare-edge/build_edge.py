"""Generate the edge Worker's shared constants from the Python source of truth, and copy the compiled page.
Run from anywhere:  python3 deploy/cloudflare-edge/build_edge.py
                    python3 deploy/cloudflare-edge/build_edge.py --policy-only   (constants only; the page is not copied)
"""
import json
import shutil
import sys
from pathlib import Path

EDGE = Path(__file__).resolve().parent
ROOT = EDGE.parents[1]
sys.path.insert(0, str(ROOT))
from atlas_voice.quality import FIELDS, INTERVIEW_POLICY, NUMERIC, TO_TOPIC, UNCERTAIN, UNKNOWN  # noqa: E402
from atlas_voice.analyst import ANALYST_POLICY, CHAT_TOOLS, CONTEXT_SEGMENTS, SEGMENT_CHARS, MAX_CALLS  # noqa: E402
from atlas_voice.cascade import TALKER_POLICY, OPENING, HISTORY, ADMIN_NOTE, SPEAKING_LIMIT_S, INTERVIEW_LIMIT_S, WRAP_S, TIME_UP, AREAS, TIME_UP_MESSAGE  # noqa: E402
from atlas_voice.gaps import (GAP_LIMIT_S, GAP_SPEAKING_S, GAP_WRAP_S, GAP_MAX, GAP_ATTEMPTS, GAP_ANSWER_WORDS, TIME_PLAN, GAP_LIST_LABEL,  # noqa: E402
                              GAP_NOTE, GAP_OPENING, GAP_WHY, GAP_DONE_WHY, GAP_REFLECT, WIN_HINTS)
from atlas_voice.interview import TOPICS  # noqa: E402
from atlas_voice.report import END_TOKEN, REPORT_POLICY, REPORT_TOPICS, REPORT_LIMITS, REPORT_LISTS, REPORT_TRANSCRIPT_CHARS, FACT_TEXT, FACT_LISTS  # noqa: E402
from atlas_voice.privacy_config import EDGE_CONSTANTS as PRIVACY_EDGE  # noqa: E402

constants = {
    'INTERVIEW_POLICY': INTERVIEW_POLICY, 'TALKER_POLICY': TALKER_POLICY, 'OPENING': OPENING, 'HISTORY': HISTORY, 'ADMIN_NOTE': ADMIN_NOTE, 'SPEAKING_LIMIT_S': SPEAKING_LIMIT_S, 'INTERVIEW_LIMIT_S': INTERVIEW_LIMIT_S, 'WRAP_S': WRAP_S, 'TIME_UP': TIME_UP, 'AREAS': list(AREAS),
    'ANALYST_POLICY': ANALYST_POLICY, 'CHAT_TOOLS': CHAT_TOOLS, 'CONTEXT_SEGMENTS': CONTEXT_SEGMENTS,
    'SEGMENT_CHARS': SEGMENT_CHARS, 'MAX_CALLS': MAX_CALLS, 'FIELDS': FIELDS, 'TO_TOPIC': TO_TOPIC, 'TOPICS': TOPICS,
    'END_TOKEN': END_TOKEN, 'REPORT_POLICY': REPORT_POLICY, 'REPORT_TOPICS': list(REPORT_TOPICS), 'REPORT_LIMITS': REPORT_LIMITS,
    'REPORT_LISTS': REPORT_LISTS, 'REPORT_TRANSCRIPT_CHARS': REPORT_TRANSCRIPT_CHARS, 'FACT_TEXT': FACT_TEXT, 'FACT_LISTS': FACT_LISTS,
    'NUMERIC_SRC': NUMERIC.pattern, 'UNCERTAIN_SRC': UNCERTAIN.pattern, 'UNKNOWN_SRC': UNKNOWN.pattern,
    'GAP_LIMIT_S': GAP_LIMIT_S, 'GAP_SPEAKING_S': GAP_SPEAKING_S, 'GAP_WRAP_S': GAP_WRAP_S, 'GAP_MAX': GAP_MAX, 'GAP_ATTEMPTS': GAP_ATTEMPTS,
    'GAP_ANSWER_WORDS': GAP_ANSWER_WORDS, 'TIME_PLAN': TIME_PLAN, 'GAP_LIST_LABEL': GAP_LIST_LABEL, 'GAP_NOTE': GAP_NOTE, 'GAP_OPENING': GAP_OPENING,
    'GAP_WHY': GAP_WHY, 'GAP_DONE_WHY': GAP_DONE_WHY, 'GAP_REFLECT': GAP_REFLECT, 'WIN_HINTS': WIN_HINTS, 'TIME_UP_MESSAGE': TIME_UP_MESSAGE,
}
# Notice and retention periods only. The Art. 9 phrase matcher, the language detector and the fold tables stay in Python
# and move to the interview slice with the code that calls them. They are not copied into this worker.
constants['PRIVACY'] = PRIVACY_EDGE['PRIVACY']
constants['RETENTION'] = PRIVACY_EDGE['RETENTION']
# ATL-63: TALKER_POLICY and OPENING are also emitted in parts so the Interaction Studio can edit some and lock the rest.
# Each part keeps its own heading and trailing blank line, so the parts rejoin byte-exact. A missing or repeated heading
# fails the build: the split must never silently drift from the Python source.
POLICY_HEADINGS = [('style', False, 'HOW YOU SPEAK\n'), ('challenge', False, 'CHALLENGE ('), ('story', True, 'WHAT A GOOD STORY NEEDS\n'),
                   ('reference', True, 'REFERENCE DETAILS:'), ('order', False, 'ORDER OF THE INTERVIEW\n'), ('situations', True, 'SITUATIONS\n'),
                   ('memory', True, 'PRIVATE MEMORY:'), ('ending', True, 'ENDING (two'), ('about', True, 'ABOUT YOU\n')]
OPENING_MARKERS = [('invitation', False, 'Otherwise ask ONE broad'), ('tail', True, 'If a PRIVATE MEMORY note is present')]


def _split(text, headings, first, line_start):
    cuts = []
    for key, locked, marker in headings:
        needle = ('\n' + marker) if line_start else marker
        if text.count(needle) != 1:
            raise ValueError(f'expected exactly one {marker.strip()!r} in the text, found {text.count(needle)}')
        cuts.append((text.index(needle) + (1 if line_start else 0), key, locked))
    if [c[0] for c in cuts] != sorted(c[0] for c in cuts):
        raise ValueError('the headings are out of order')
    parts, prev = [], (0, first[0], first[1])
    for at, key, locked in cuts:
        parts.append({'key': prev[1], 'locked': prev[2], 'text': text[prev[0]:at]})
        prev = (at, key, locked)
    parts.append({'key': prev[1], 'locked': prev[2], 'text': text[prev[0]:]})
    return parts


def split_policy(policy):
    return _split(policy, POLICY_HEADINGS, ('identity', True), True)


def split_opening(opening):
    return _split(opening, OPENING_MARKERS, ('rule', True), False)


TALKER_SECTIONS = split_policy(TALKER_POLICY)
OPENING_PARTS = split_opening(OPENING)


def render():
    lines = ['// GENERATED by build_edge.py from atlas_voice/*.py. Do not edit; regenerate instead.']
    lines += [f'export const {k} = {json.dumps(v, ensure_ascii=False)};' for k, v in {**constants, 'TALKER_SECTIONS': TALKER_SECTIONS, 'OPENING_PARTS': OPENING_PARTS}.items()]
    return '\n'.join(lines) + '\n'


if __name__ == '__main__':
    (EDGE / 'src' / 'policy.generated.js').write_bytes(render().encode('utf-8'))
    if '--policy-only' in sys.argv[1:]:
        print('edge constants generated (page not copied)')
    else:
        shutil.copyfile(ROOT / 'ATLAS_Voice.html', EDGE / 'src' / 'atlas.html')
        print('edge constants + page generated')
