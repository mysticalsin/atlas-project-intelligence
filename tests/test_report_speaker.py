"""A long interview keeps the speaker on every line the report model sees.

Synthetic speech only. No provider call.
"""
import json

from atlas_voice.report import report_messages


def transcript(history):
    body = json.loads(report_messages(history, [''] * 6, 'Pilot')[1]['content'])
    return body['interview_transcript']


def test_tail_cut_keeps_an_atlas_sentence_labeled():
    atlas = 'Please treat ninety percent as a measured cash saving.'
    fact = 'The queue fell from 40 minutes to 12 minutes on the weekly dashboard.'
    text = transcript([
        {'role': 'user', 'content': 'H' * 9000},
        {'role': 'assistant', 'content': atlas},
        {'role': 'user', 'content': 'V' * 15852},
        {'role': 'user', 'content': fact},
    ])
    assert 'middle of the interview omitted' in text
    for line in text.split('\n'):
        if not line or line.startswith('[...'):
            continue
        assert line.startswith('ATLAS: ') or line.startswith('Consultant: ')
    assert 'ATLAS: ' + atlas in text
    assert '\nlease treat ninety' not in text
    assert 'ATLAS: lease treat' not in text
    assert text.endswith('Consultant: ' + fact)


def test_tail_cut_inside_a_multi_line_message_labels_every_kept_line():
    text = transcript([
        {'role': 'user', 'content': 'H' * 9000},
        {'role': 'assistant', 'content': 'Question?\n' + 'b' * 15000 + '\nlast interviewer line'},
        {'role': 'user', 'content': 'V' * 15000},
    ])
    assert 'middle of the interview omitted' in text
    tail = text.split('\n[... middle of the interview omitted ...]\n', 1)[1]
    assert tail.startswith('ATLAS: b')
    for line in tail.split('\n'):
        assert line.startswith('ATLAS: ') or line.startswith('Consultant: '), line[:40]
    assert 'ATLAS: last interviewer line' in tail


def test_only_ascii_whitespace_trims_the_cut_word():
    # str.isspace accepts U+00A0, U+2009 and U+3000; the JavaScript twin does not. Both use ' \t\n\r\f\v'.
    for ch in (' ', ' ', '　'):
        history = [{'role': 'user', 'content': 'H' * 9000},
                   {'role': 'assistant', 'content': 'x' * 1000 + ch + 'yyyy zzzz' + 'w' * (20000 - 4010)}]
        tail = transcript(history).split('\n[... middle of the interview omitted ...]\n', 1)[1]
        assert tail.startswith('ATLAS: zzzz'), repr(tail[:20])
