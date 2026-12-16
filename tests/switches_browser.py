"""ATL-46: the admin "Kill switches" tab on the built page. Synthetic switch state only; the API is a route fake, nothing leaves the browser.
Covers: the list with source and locked state, the confirm step (nothing is sent before Confirm), the PUT body and CSRF header, the egress checkboxes,
the blocked-account editor (bad entry, self-block refusal), a store outage, and a non-admin who never sees the tab.
  python3 tests/switches_browser.py
"""
import json
import os
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parents[1]
H = (ROOT / 'ATLAS_Project_Intelligence.html').read_text()
ERR = []
PUTS = []
KNOWN = ['crm', 'dna', 'elevenlabs', 'hindsight', 'teams', 'typesafe']
STOPS = {
    'read_only': 'Stops every save and every change for everyone, and every new interview. Reading keeps working.',
    'ai_off': 'Stops every model call and every AI provider request.',
    'external_off': 'Stops external confirmers and the confirmation pages.',
    'inbound_off': 'Stops the integrations that call ATLAS with a shared secret.',
    'egress_off': 'Stops the named outbound connections. Nothing is sent to them.',
    'blocked_subs': 'Locks the listed accounts out of ATLAS entirely.',
}
NAMES = {'read_only': 'ATLAS_READ_ONLY', 'ai_off': 'ATLAS_AI_OFF', 'external_off': 'ATLAS_EXTERNAL_OFF', 'inbound_off': 'ATLAS_INBOUND_OFF', 'egress_off': 'ATLAS_EGRESS_OFF', 'blocked_subs': 'ATLAS_BLOCKED_SUBS'}
ENVSTATE = {'ai_off': True, 'egress_off': ['teams']}
STORED = {'read_only': False, 'ai_off': False, 'external_off': False, 'inbound_off': False, 'egress_off': [], 'blocked_subs': []}
MODE = {'get': 'ok', 'put': 'ok'}
def view():
    sw = []
    for key in NAMES:
        if key in ('egress_off', 'blocked_subs'):
            env = ENVSTATE.get(key, []); st = STORED[key]; eff = sorted(set(env + st))
            sw.append({'key': key, 'name': NAMES[key], 'kind': 'list', 'env': env, 'stored': st, 'effective': eff, 'source': 'both' if env and st else 'env' if env else 'stored' if st else 'off', 'locked': False, 'stops': STOPS[key], **({'known': KNOWN} if key == 'egress_off' else {})})
        else:
            env = ENVSTATE.get(key, False); st = STORED[key]
            sw.append({'key': key, 'name': NAMES[key], 'kind': 'flag', 'env': env, 'stored': st, 'effective': env or st, 'source': 'both' if env and st else 'env' if env else 'stored' if st else 'off', 'locked': env, 'stops': STOPS[key]})
    return {'switches': sw, 'updatedAt': None, 'ttlSeconds': 15}
def boot(role):
    return {'protocol': 'atlas-personaplex-pcm-v1', 'provider': 'workers', 'providerLabel': 'ATLAS voice', 'csrf': 'synthetic-csrf',
            'identity': {'name': 'synthetic@example.com', 'mode': 'access', 'subjectKey': 'synthetic'},
            'library': True, 'libraryRole': 'admin' if role == 'admin-other' else role, **({'switchAdmin': True} if role == 'admin' else {}), 'voices': ['atlas'], 'defaultVoice': 'atlas', 'captureRequired': True,
            'codecAvailable': True, 'busy': False, 'capacity': 1, 'maxSeconds': 900, 'speakingSeconds': 600,
            'memory': False, 'transcription': True, 'playbackAck': True}
def route_for(role):
    def route(r):
        u = r.request.url.split('?', 1)[0].rstrip('/')
        if u == 'https://atlas.test': return r.fulfill(body=H, content_type='text/html')
        if u == 'https://atlas.test/api/bootstrap': return r.fulfill(json=boot(role))
        if u == 'https://atlas.test/api/library/admin/metrics': return r.fulfill(json={'events': 0, 'errors': 0, 'tokens': {'actualIn': 0, 'missing': 0, 'unknown': 0}, 'latencyMs': {'average': None}, 'workflow': {'published': 0, 'awaiting_manager': 0, 'awaiting_presales': 0, 'admin_test': 0}, 'series': [], 'estimatedCost': None, 'note': 'Synthetic.'})
        if u == 'https://atlas.test/api/admin/switches':
            if r.request.method == 'GET':
                if MODE['get'] == 'down': return r.fulfill(status=503, json={'error': 'The switch store could not be reached. Nothing was changed. Try again shortly.', 'code': 'SWITCH_STORE'})
                return r.fulfill(json=view())
            body = json.loads(r.request.post_data or '{}')
            PUTS.append({'body': body, 'csrf': r.request.headers.get('x-atlas-csrf')})
            if MODE['put'] == 'self': return r.fulfill(status=400, json={'error': 'You cannot block your own account. Nothing was changed.', 'code': 'SELF_BLOCK'})
            for k, v in body.items(): STORED[k] = v
            return r.fulfill(json=view())
        r.fulfill(status=404, body='')
    return route
def check(n, v): print(('PASS ' if v else 'FAIL ') + n); assert v, n
def card(p, key): return p.locator('#switchList [data-switch="%s"]' % key)

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or None)
    ctx = b.new_context(viewport={'width': 1366, 'height': 1000})
    p = ctx.new_page(); p.on('pageerror', lambda e: ERR.append(str(e)))
    p.route('**/*', route_for('admin')); p.goto('https://atlas.test/')
    p.locator('#adminNav').wait_for(state='visible'); p.locator('#adminNav').click()
    p.locator('#adminTab-switches').wait_for()
    check('the admin view has a Kill switches tab', p.locator('#adminTab-switches').inner_text() == 'Kill switches')
    p.locator('#adminTab-switches').click()
    p.locator('#switchList').wait_for()
    check('every switch is listed with its effective state',
          p.locator('#switchList .switch-card').count() == 6
          and card(p, 'read_only').get_attribute('data-effective') == 'off' and card(p, 'ai_off').get_attribute('data-effective') == 'on'
          and card(p, 'egress_off').get_attribute('data-effective') == 'on' and card(p, 'blocked_subs').get_attribute('data-effective') == 'off')
    check('a switch the deployment forces on is locked, says so, and cannot be toggled',
          card(p, 'ai_off').locator('.switch-toggle').is_disabled() and card(p, 'ai_off').locator('.switch-toggle').inner_text() == 'Set by deployment'
          and 'Set by the deployment.' in card(p, 'ai_off').inner_text() and 'Locked: the deployment forces this on.' in card(p, 'ai_off').inner_text()
          and 'ATLAS_AI_OFF' in card(p, 'ai_off').inner_text())
    check('each switch says what it stops', all(STOPS[k] in card(p, k).inner_text() for k in STOPS))
    # the confirm step
    card(p, 'read_only').locator('.switch-toggle').click()
    check('Turn on opens a confirm step that says what stops, and sends nothing yet',
          card(p, 'read_only').locator('.switch-confirm').count() == 1 and 'This will stop: ' + STOPS['read_only'] in card(p, 'read_only').locator('.switch-confirm').inner_text()
          and 'within 15 seconds' in card(p, 'read_only').locator('.switch-confirm').inner_text() and len(PUTS) == 0)
    card(p, 'read_only').locator('.switch-no').click()
    check('Cancel closes it and still sends nothing', card(p, 'read_only').locator('.switch-confirm').count() == 0 and len(PUTS) == 0
          and card(p, 'read_only').locator('.switch-toggle').is_enabled())
    card(p, 'read_only').locator('.switch-toggle').click(); card(p, 'read_only').locator('.switch-yes').click()
    p.locator('#switchList [data-switch="read_only"][data-effective="on"]').wait_for()
    check('Confirm sends one PUT with the CSRF header and only that switch, then paints it on from storage',
          len(PUTS) == 1 and PUTS[0]['body'] == {'read_only': True, 'updatedAt': None} and PUTS[0]['csrf'] == 'synthetic-csrf'
          and card(p, 'read_only').get_attribute('data-source') == 'stored' and card(p, 'read_only').locator('.switch-toggle').inner_text() == 'Turn off'
          and 'It takes effect for everyone within 15 seconds.' in p.locator('#switchStatus').inner_text())
    # outbound list
    check('an outbound target the deployment already stops is listed as set by the deployment and is not a checkbox',
          'teams' in card(p, 'egress_off').locator('li[data-locked]').inner_text() and card(p, 'egress_off').locator('input[data-name="teams"]').count() == 0
          and card(p, 'egress_off').locator('input[type=checkbox]').count() == len(KNOWN) - 1 and card(p, 'egress_off').locator('.switch-save').is_disabled())
    card(p, 'egress_off').locator('input[data-name="hindsight"]').check()
    check('ticking a target enables Save', card(p, 'egress_off').locator('.switch-save').is_enabled() and len(PUTS) == 1)
    card(p, 'egress_off').locator('.switch-save').click()
    check('Save asks for confirmation naming what is added', 'Add 1 to Outbound connections off: hindsight.' in card(p, 'egress_off').locator('.switch-confirm').inner_text() and len(PUTS) == 1)
    card(p, 'egress_off').locator('.switch-yes').click()
    p.locator('#switchList [data-switch="egress_off"] input[data-name="hindsight"]:checked').wait_for()
    check('the saved list is sent whole and shown back', PUTS[-1]['body'] == {'egress_off': ['hindsight'], 'updatedAt': None} and card(p, 'egress_off').get_attribute('data-source') == 'both')
    # blocked accounts
    add = card(p, 'blocked_subs').locator('.switch-add'); add.fill('not-hex'); card(p, 'blocked_subs').locator('.switch-add-btn').click()
    check('a bad subject key is refused in the page before anything is sent', 'hexadecimal' in p.locator('#switchStatus').inner_text() and len(PUTS) == 2)
    add.fill('ABCDEF0123456789'); card(p, 'blocked_subs').locator('.switch-add-btn').click()
    check('a good key is added to the draft (lower case) but not sent', 'abcdef0123456789' in card(p, 'blocked_subs').inner_text() and len(PUTS) == 2 and card(p, 'blocked_subs').locator('.switch-save').is_enabled())
    MODE['put'] = 'self'
    card(p, 'blocked_subs').locator('.switch-save').click(); card(p, 'blocked_subs').locator('.switch-yes').click()
    p.locator('#switchList [data-switch="blocked_subs"] .pill.warn[role=alert]').wait_for()
    check('the server refusing a self-block shows its sentence on that card, and the stored state is unchanged',
          'You cannot block your own account.' in card(p, 'blocked_subs').locator('[role=alert]').inner_text() and STORED['blocked_subs'] == [])
    MODE['put'] = 'ok'
    # store outage on load
    MODE['get'] = 'down'
    p.locator('#switchOut').evaluate('n => n.replaceChildren()')
    p.locator('#adminTab-ops').click(); p.locator('#adminTab-switches').click()
    p.locator('#switchOut .pill.warn[role=alert]').wait_for()
    check('a store outage on load shows the server sentence and no switch cards', 'could not be reached' in p.locator('#switchOut').inner_text())
    MODE['get'] = 'ok'
    # a non-admin never gets the tab
    other = b.new_context(viewport={'width': 1366, 'height': 1000}); d = other.new_page(); d.on('pageerror', lambda e: ERR.append('user: ' + str(e)))
    d.route('**/*', route_for('user')); d.goto('https://atlas.test/')
    d.locator('#adminNav').wait_for(state='attached')
    check('a consultant does not see the Admin control, so not the tab either', d.locator('#adminNav').is_hidden() and d.locator('#adminTab-switches').count() == 0)
    # an admin of another tenant sees the Admin control but not the tab (bootstrap carries no switchAdmin for them)
    third = b.new_context(viewport={'width': 1366, 'height': 1000}); e = third.new_page(); e.on('pageerror', lambda x: ERR.append('other admin: ' + str(x)))
    e.route('**/*', route_for('admin-other')); e.goto('https://atlas.test/')
    e.locator('#adminNav').wait_for(state='visible'); e.locator('#adminNav').click(); e.locator('#adminTab-ops').wait_for()
    check('an admin of another tenant has no Kill switches tab', e.locator('#adminTab-switches').count() == 0 and e.locator('#adminTab-ai').count() == 1)
    check('no page errors', not ERR)
    if ERR: print(ERR)
    b.close()
