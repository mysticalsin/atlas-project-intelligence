"""The Cloudflare edge deployment must stay in sync with the Python source of truth."""
import importlib.util, json, shutil, subprocess, sys
from pathlib import Path
import pytest
EDGE = Path(__file__).resolve().parents[1] / 'deploy' / 'cloudflare-edge'
ROOT = EDGE.parents[1]

def build_edge():
    spec = importlib.util.spec_from_file_location('build_edge', EDGE / 'build_edge.py'); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    return m

def test_generated_policy_is_current():
    assert (EDGE / 'src' / 'policy.generated.js').read_text() == build_edge().render(), 'Run: python deploy/cloudflare-edge/build_edge.py'

def test_build_edge_policy_only_writes_the_constants_without_the_page(tmp_path):
    # A copy of build_edge.py in an empty tree (no ATLAS_Voice.html): --policy-only must succeed and copy no page.
    edge = tmp_path / 'deploy' / 'cloudflare-edge'; (edge / 'src').mkdir(parents=True)
    shutil.copy(EDGE / 'build_edge.py', edge / 'build_edge.py'); (tmp_path / 'atlas_voice').symlink_to(ROOT / 'atlas_voice')
    r = subprocess.run([sys.executable, str(edge / 'build_edge.py'), '--policy-only'], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert (edge / 'src' / 'policy.generated.js').read_text() == build_edge().render() and not (edge / 'src' / 'atlas.html').exists()
    assert subprocess.run([sys.executable, str(edge / 'build_edge.py')], capture_output=True).returncode != 0, 'without the flag the page is copied (none exists here)'

# Each generator records Python behaviour for a JS parity test. CAUTION: this rewrites the vector files, so run it in a
# clean tree only (WOW_SPEC §6.5); a stale file is left regenerated for review.
VECTORS = [('gen_parity.py', 'parity.vectors.json'), ('gen_speech_parity.py', 'speech.vectors.json'), ('gen_pace_parity.py', 'pace.vectors.json'),
           ('gen_gap_parity.py', 'gap.vectors.json'), ('gen_jev_parity.py', 'jev-customer.vectors.json')]
@pytest.mark.parametrize('gen,vec', VECTORS)
def test_parity_vectors_are_current(gen, vec):
    if gen == 'gen_jev_parity.py':
        if not (EDGE / 'test' / gen).exists(): pytest.skip('gen_jev_parity.py is not in this tree yet (T1 step 3 adds it)')
        if importlib.util.find_spec('aiohttp') is None: pytest.skip('gen_jev_parity.py imports atlas_voice.jev, which needs aiohttp')
    path = EDGE / 'test' / vec
    before = path.read_text() if path.exists() else None
    subprocess.run([sys.executable, str(EDGE / 'test' / gen)], check=True, capture_output=True)
    assert path.read_text() == before, f'{vec} was stale; regenerated — rerun the JS tests'

def test_wrangler_config_is_locked_down():
    text = (EDGE / 'wrangler.jsonc').read_text()
    body = json.loads('\n'.join(l for l in text.splitlines() if not l.strip().startswith('//')))
    assert body['ai'] == {'binding': 'AI'} and body['preview_urls'] is False and body['vars']['ORIGIN'].startswith('https://')
    assert 'CSRF_SECRET' not in body['vars'] and len(body['vars']['ACCESS_AUD']) == 64

# ATL-63: the talker policy and the opening are also emitted in parts, so the Interaction Studio can edit some and lock the rest.
def test_talker_sections_rejoin_byte_exact_and_lock_the_guardrails():
    m = build_edge()
    from atlas_voice.cascade import TALKER_POLICY, OPENING
    assert ''.join(s['text'] for s in m.TALKER_SECTIONS) == TALKER_POLICY
    assert [s['key'] for s in m.TALKER_SECTIONS] == ['identity', 'style', 'challenge', 'story', 'reference', 'order', 'situations', 'memory', 'ending', 'about']
    assert {s['key'] for s in m.TALKER_SECTIONS if not s['locked']} == {'style', 'challenge', 'order'}
    assert ''.join(p['text'] for p in m.OPENING_PARTS) == OPENING
    assert [(p['key'], p['locked']) for p in m.OPENING_PARTS] == [('rule', True), ('invitation', False), ('tail', True)]

def test_generated_policy_carries_the_sections_and_parts():
    text = (EDGE / 'src' / 'policy.generated.js').read_text()
    assert 'export const TALKER_SECTIONS = ' in text and 'export const OPENING_PARTS = ' in text

def test_split_fails_loudly_when_a_heading_is_missing_or_repeated():
    m = build_edge()
    from atlas_voice.cascade import TALKER_POLICY, OPENING
    with pytest.raises(ValueError, match='HOW YOU SPEAK'):
        m.split_policy(TALKER_POLICY.replace('HOW YOU SPEAK\n', 'HOW TO SPEAK\n'))
    with pytest.raises(ValueError, match='ABOUT YOU'):
        m.split_policy(TALKER_POLICY + '\nABOUT YOU\nagain')
    with pytest.raises(ValueError, match='Otherwise ask ONE broad'):
        m.split_opening(OPENING.replace('Otherwise ask ONE broad', 'Ask one broad'))
