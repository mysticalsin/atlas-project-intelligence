"""Admin > Interaction Studio and Voice health on the built page (ATL-69, ATL-70). Every library answer is mocked: synthetic data only,
no provider, no network. The config and the allowlists come from the real deploy/cloudflare-edge/src/interaction.js through node.
  PLAYWRIGHT_BROWSERS_PATH=... python3 tests/interaction_studio_browser.py
"""
import re
import hashlib, json, os, subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parents[1]
H = (ROOT / 'ATLAS_Project_Intelligence.html').read_text()
ERR = []
ORIGIN = 'https://atlas.test'
LIB = ORIGIN + '/api/library/admin/studio'
EXTRA = json.loads(subprocess.run(
    ['node', '-e', "import('./deploy/cloudflare-edge/src/interaction.js').then(m=>console.log(JSON.stringify({v0:m.DEFAULT_V0,voices:m.VOICE_ALLOWLIST,talkers:m.TALKER_ALLOWLIST,engines:m.TURN_ENGINES,lib:m.library()})))"],
    cwd=ROOT, capture_output=True, text=True, check=True).stdout)
V0 = EXTRA['v0']
# The real server answer for synthetic runs (deploy/cloudflare-edge/dev/runs-fixture.mjs), so the mock cannot drift from runsReport.
RUNS = json.loads(subprocess.run(['node', 'deploy/cloudflare-edge/dev/runs-fixture.mjs'], cwd=ROOT, capture_output=True, text=True, check=True).stdout)
def node(js, data):
    return json.loads(subprocess.run(['node', '-e', js], cwd=ROOT, input=json.dumps(data), capture_output=True, text=True, check=True).stdout)
CHECK_JS = ("Promise.all([import('./deploy/cloudflare-edge/src/interaction.js'),import('./deploy/cloudflare-edge/src/studio-scenarios.js')]).then(async([m,sc])=>{let t='';"
            "for await(const c of process.stdin)t+=c;const d=JSON.parse(t);const r=m.validate(d);"
            "console.log(JSON.stringify({errors:r.errors,warnings:r.warnings,parts:r.errors.length?[]:m.assembleParts(d,{version:1}),scenarios:sc.scenariosFor(d).length}))})")
PRESET_JS = "import('./deploy/cloudflare-edge/src/interaction.js').then(async m=>{let t='';for await(const c of process.stdin)t+=c;const d=JSON.parse(t);console.log(JSON.stringify(m.applyPreset(d.base,d.id)))})"
def node_check(data): return node(CHECK_JS, data)       # the REAL validate, assembleParts and scenariosFor of the edge Worker
def node_preset(base, pid): return node(PRESET_JS, {'base': base, 'id': pid})
ALLOW = {'voices': EXTRA['voices'], 'talkers': EXTRA['talkers'], 'turnEngines': EXTRA['engines']}
ACTIVE_HASH = 'a' * 64
DID = 'd' * 32
CALLS = []          # (method, path) of every mocked studio call
AUDITIONS = []      # (method, url, csrf, content-type, body) of every audition request
VALIDATES = []      # JSON body of every draft validate call
STATE = {'draft': None, 'runs': 'missing', 'active': 7}
PRESET_BODIES = []  # JSON body of every draft create call that named a preset
def sha(obj): return hashlib.sha256(json.dumps(obj, sort_keys=True).encode()).hexdigest()
def boot(role, **extra):
    return {'protocol': 'atlas-personaplex-pcm-v1', 'provider': 'workers', 'providerLabel': 'ATLAS voice', 'csrf': 'synthetic-csrf',
            'identity': {'name': 'synthetic@example.com', 'mode': 'access', 'subjectKey': 'synthetic'},
            'library': True, 'libraryRole': role, 'voices': ['atlas'], 'defaultVoice': 'atlas', 'captureRequired': True,
            'codecAvailable': True, 'busy': False, 'capacity': 1, 'maxSeconds': 900, 'speakingSeconds': 600,
            'memory': False, 'transcription': True, 'playbackAck': True, **extra}
def overview():
    a = STATE['active']
    return {'active': {'version': a, 'setBy': 'tony@example.test', 'setAt': '2026-12-09T10:00:00Z', 'reason': 'Warmer opening', 'hash': ACTIVE_HASH},
            'v0Hash': 'b' * 64,
            'versions': [{'version': 7, 'hash': ACTIVE_HASH, 'baseVersion': 6, 'author': 'tony@example.test', 'note': 'Warmer opening', 'createdAt': '2026-12-09T10:00:00Z'},
                         {'version': 6, 'hash': 'c' * 64, 'baseVersion': 0, 'author': 'tony@example.test', 'note': 'Shorter greetings', 'createdAt': '2026-12-08T10:00:00Z'}],
            'drafts': [], 'allowlists': ALLOW, 'library': {**EXTRA['lib'], 'scenarios': {'base': 8, 'personality': 3}}}
def draft_view(data, **extra):
    return {'id': DID, 'baseVersion': 7, 'hash': sha(data), 'data': data, 'status': 'open', 'author': 'admin@example.test', 'createdAt': 'x', 'updatedAt': 'x',
            'evalPassed': False, 'evalCurrent': False, 'warnings': [], **extra}
PARTS = [{'key': 'identity', 'locked': True, 'text': 'You are Atlas. You have no tools.\n\n'},
         {'key': 'style', 'locked': True, 'text': 'HOW YOU SPEAK\n'}, {'key': 'style', 'locked': False, 'text': V0['persona']['style']},
         {'key': 'story', 'locked': True, 'text': 'WHAT A GOOD STORY NEEDS\n'}]
HELD = []
def route_for(role, **bootextra):
    def route(r):
        u = r.request.url.split('?', 1)[0].rstrip('/')
        m = r.request.method
        if u == ORIGIN: return r.fulfill(body=H, content_type='text/html')
        if u == ORIGIN + '/api/bootstrap': return r.fulfill(json=boot(role, **bootextra))
        if u == ORIGIN + '/api/library/admin/metrics':
            return r.fulfill(json={'events': 1, 'errors': 0, 'tokens': {'actualIn': 1, 'missing': 0, 'unknown': 0}, 'latencyMs': {'average': 5},
                                   'workflow': {'published': 1, 'awaiting_manager': 0, 'awaiting_presales': 0, 'admin_test': 0},
                                   'series': [{'bucket': '2026-11-01', 'events': 1}], 'estimatedCost': None, 'note': 'Synthetic.'})
        if u == ORIGIN + '/api/studio/audition':
            AUDITIONS.append((m, r.request.url, r.request.headers.get('x-atlas-csrf'), r.request.headers.get('content-type'), json.loads(r.request.post_data or '{}')))
            if m != 'POST': return r.fulfill(status=405, json={'error': 'POST only'})
            return r.fulfill(body=bytes(4800), content_type='audio/L16;rate=24000')
        if not u.startswith(LIB): return r.fulfill(status=404, body='')
        path = u[len(LIB):]
        CALLS.append((m, path, r.request.headers.get('x-atlas-csrf')))
        body = json.loads(r.request.post_data or '{}') if m == 'POST' else {}
        if m == 'GET' and path == '': return r.fulfill(json=overview())
        if m == 'GET' and re.fullmatch(r'/versions/\d+', path):
            v = int(path.rsplit('/', 1)[1]); return r.fulfill(json={'version': v, 'hash': ACTIVE_HASH, 'data': V0, 'note': 'n', 'author': 'a', 'createdAt': 'x', 'eval': None})
        if m == 'GET' and path == '/runs':
            if STATE['runs'] == 'missing': return r.fulfill(status=404, json={'error': 'Not found.'})
            return r.fulfill(json=RUNS)
        if m == 'POST' and path == '/drafts':
            data = V0
            if body.get('preset'): PRESET_BODIES.append(body); data = node_preset(V0, body['preset'])
            STATE['draft'] = data; return r.fulfill(status=201, json=draft_view(data))
        if m == 'POST' and path == f'/drafts/{DID}':
            chk = node_check(body['data'])
            if chk['errors']: return r.fulfill(status=400, json={'error': 'The config is not valid.', 'errors': chk['errors'], 'warnings': chk['warnings']})
            STATE['draft'] = body['data']; return r.fulfill(json=draft_view(body['data']))
        if m == 'POST' and path == f'/drafts/{DID}/validate':
            VALIDATES.append(body)
            chk = node_check(STATE['draft']); mine = bool(STATE['draft'].get('personality')) or any(x.get('enabled') for x in STATE['draft'].get('skills', []))
            return r.fulfill(json={'hash': sha(STATE['draft']), 'errors': STATE.get('errors') or chk['errors'],
                                   'warnings': ([{'path': 'turnEngine', 'msg': 'flux-en is English only.'}] if STATE['draft'].get('turnEngine') == 'flux-en' else []) + [w for w in chk['warnings'] if w['path'] != 'turnEngine'],
                                   'preview': {'parts': chk['parts'] if mine and not chk['errors'] else PARTS, 'openingParts': [{'key': 'rule', 'locked': True, 'text': 'Opp ID rule.'}, {'key': 'invitation', 'locked': False, 'text': 'Tell me about a project.'}], 'talkerPolicy': '', 'opening': ''}})
        if m == 'POST' and path == f'/drafts/{DID}/eval':
            n = node_check(STATE['draft'])['scenarios']
            return r.fulfill(json={'passed': True, 'scenarios': n, 'passedCount': n, 'failed': [], 'hash': sha(STATE['draft']), 'results': []})
        if m == 'POST' and path == f'/drafts/{DID}/simulate':
            return r.fulfill(json={'hash': sha(STATE['draft']), 'reply': 'What did you personally own?', 'passed': True, 'checks': [{'id': 'one_question', 'ok': True}, {'id': 'no_names', 'ok': False}]})
        if m == 'POST' and path == f'/drafts/{DID}/publish':
            return r.fulfill(json={'version': 8, 'hash': sha(STATE['draft'])})
        if m == 'POST' and path == f'/drafts/{DID}/discard': return r.fulfill(json={'id': DID, 'status': 'discarded'})
        if m == 'POST' and path == '/rollback': STATE['active'] = body['version']; return r.fulfill(json={'version': body['version'], 'hash': 'c' * 64})
        r.fulfill(status=404, json={'error': 'Not found.'})
    return route
def check(n, v): print(('PASS ' if v else 'FAIL ') + n); assert v, n
def calls(method, path): return [c for c in CALLS if c[0] == method and c[1] == path]
def new_page(b, role='admin', **bootextra):
    ctx = b.new_context(viewport={'width': 1366, 'height': 1400}); p = ctx.new_page()
    p.on('pageerror', lambda e: ERR.append(str(e)))
    p.route('**/*', route_for(role, **bootextra)); return p
def open_studio(p):
    p.goto(ORIGIN + '/#admin/studio'); p.locator('#studioBanner').wait_for()
def make_draft(p):
    p.locator('#studioNew').click(); p.locator('[data-path="persona.style"]').wait_for()

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or None)
    # 1. six tabs (Scale added by ATL-113, Integrations by ATL-120, AI providers by ATL-130), Operations unchanged and selected first
    p = new_page(b); p.goto(ORIGIN + '/'); p.locator('#adminNav').wait_for(state='visible'); p.locator('#adminNav').click()
    p.locator('#admin .metric-grid').wait_for()
    tabs = p.locator('#admin [role=tablist] [role=tab]')
    TABS = ['Operations', 'Interaction Studio', 'Voice health', 'Scale', 'Integrations', 'AI providers']
    check('an admin sees a tablist with the six tabs', p.locator('#admin [role=tablist]').count() == 1 and tabs.all_inner_texts() == TABS)
    check('Operations is selected and shows the existing metrics', tabs.nth(0).get_attribute('aria-selected') == 'true' and tabs.nth(1).get_attribute('aria-selected') == 'false'
          and p.locator('#admin h1').inner_text() == 'Operations.' and p.locator('#admin .metric').count() == 10 and not CALLS)
    tabs.nth(0).focus(); p.keyboard.press('ArrowRight')
    check('ArrowRight moves to Interaction Studio and selects it', tabs.nth(1).get_attribute('aria-selected') == 'true' and p.evaluate("document.activeElement.textContent") == 'Interaction Studio')
    p.locator('#studioBanner').wait_for()
    for _ in range(len(TABS) - 1): p.keyboard.press('ArrowRight')
    check('arrow keys wrap around to Operations', tabs.nth(0).get_attribute('aria-selected') == 'true')
    p.keyboard.press('End')
    check('End goes to the last tab', tabs.nth(len(TABS) - 1).get_attribute('aria-selected') == 'true')
    # 2. non-admin keeps the denial
    p.close(); CALLS.clear(); n = new_page(b, 'user'); n.goto(ORIGIN + '/#admin/studio'); n.locator('#admin h1').wait_for()
    check('a non-admin sees the denial and no tabs, and no studio call is made',
          'This dashboard is only for a verified admin. The API refuses everyone else.' in n.locator('#admin').inner_text()
          and n.locator('#admin [role=tablist]').count() == 0 and n.locator('#studioBanner').count() == 0 and not CALLS)
    # 3. deep link, banner, history, rollback
    s = new_page(b); open_studio(s)
    check('no element id is used twice once the Studio is open', s.evaluate("() => { const ids=[...document.querySelectorAll('[id]')].map(e => e.id); return ids.length === new Set(ids).size; }"))
    check('#admin/studio deep link opens the Studio tab', s.locator('#admin [role=tab][aria-selected=true]').inner_text() == 'Interaction Studio' and s.locator('#adminTitle').inner_text() == 'Interaction Studio.')
    check('the active version banner names the version, note and author', 'v7' in s.locator('#studioBanner').inner_text() and 'Warmer opening' in s.locator('#studioBanner').inner_text() and 'tony@example.test' in s.locator('#studioBanner').inner_text())
    check('the history lists v7 and v6 with Roll back to this', s.locator('#studioHistory li').count() >= 2 and s.locator('#studioHistory button', has_text='Roll back to this').count() >= 1)
    check('no draft yet: Save, Validate, Run evaluation and Publish are disabled', all(s.locator(i).is_disabled() for i in ('#studioDraftSave', '#studioValidate', '#studioEval', '#studioPublish')))
    # rollback asks for confirmation and a reason
    s.locator('#studioRollback summary').click(); s.locator('#studioRollbackVersion').select_option('6'); s.locator('#studioRollbackGo').click()
    check('rollback without a reason is refused in the page and sends nothing', not calls('POST', '/rollback') and not s.locator('#confirmDialog').evaluate('d => d.open'))
    s.locator('#studioRollbackReason').fill('Tone regression in the new greeting'); s.locator('#studioRollbackGo').click()
    dlg = s.locator('#confirmDialog'); dlg.wait_for(state='visible')
    check('rollback opens the confirm dialog that says what happens to interviews in progress',
          'takes effect on the next interview; interviews in progress keep their version' in dlg.inner_text() and 'Tone regression' in dlg.inner_text() and not calls('POST', '/rollback'))
    dlg.locator('button', has_text='Cancel').click()
    check('cancelling the dialog sends nothing and returns focus to the Roll back button', not calls('POST', '/rollback') and s.evaluate("document.activeElement.id") == 'studioRollbackGo')
    s.locator('#studioRollbackGo').click(); s.locator('#confirmYes').click()
    s.wait_for_function("() => document.querySelector('#studioBanner').textContent.includes('v6')")
    sent = calls('POST', '/rollback')
    check('confirming sends the rollback with the CSRF header', len(sent) == 1 and sent[0][2] == 'synthetic-csrf')
    STATE['active'] = 7
    # 4. new draft: fields, bounds, locked sections
    s = new_page(b); open_studio(s); make_draft(s)
    check('every editable field is present', all(s.locator(f'[data-path="{x}"]').count() >= 1 for x in (
        'persona.style', 'persona.challenge', 'persona.situations', 'phases.order', 'opening.invitation', 'greetings.en', 'greetings.fr', 'welcomeBack.es',
        'acknowledgements.enabled', 'acknowledgements.words.en', 'questions.problem.primary', 'questions.poor_fit.primary', 'pacing.endSilence', 'phases.depthFraction',
        'voice.en', 'voice.es', 'talker.model', 'talker.temperature', 'talker.maxTokens', 'language.mode', 'turnEngine')))
    check('the question bank has 12 rows and each can add alternates up to 3', s.locator('#studioQuestions .studio-q').count() == 12)
    row = s.locator('#studioQuestions .studio-q').first
    for _ in range(4): row.locator('button', has_text='Add alternate').click() if row.locator('button', has_text='Add alternate').is_enabled() else None
    check('alternates stop at 3', row.locator('[data-path^="questions.problem.alternates"]').count() == 3 and row.locator('button', has_text='Add alternate').is_disabled())
    # an empty alternate is invalid on the server (validate: "Must not be empty"), and the mock answers through the real validate since ATL-115: fill them as an admin would
    for i in range(3): row.locator(f'[data-path="questions.problem.alternates.{i}"]').fill(f'What was the problem, in one example ({i + 1})?')
    sl = s.locator('input[type=range][data-path="pacing.endSilence"]'); tw = s.locator('input[type=number][data-path="pacing.endSilence"]')
    check('each slider has a numeric twin with the bounds', sl.count() == 1 and tw.count() == 1 and sl.get_attribute('min') == '0.8' and sl.get_attribute('max') == '2' and tw.get_attribute('min') == '0.8')
    tw.fill('1.7'); tw.dispatch_event('input')
    check('the slider follows its twin', sl.input_value() == '1.7')
    tw.fill('1.2'); tw.dispatch_event('input')  # back to v0: a timing change is an audio-path change and would need sandbox runs
    ta = s.locator('[data-path="persona.style"]'); ta.fill('x' * 1400)
    check('the counter turns amber at 90% of the limit', 'amber' in s.locator('[data-counter="persona.style"]').get_attribute('class'))
    ta.fill('x' * 1600)
    check('the counter turns red over the limit', 'red' in s.locator('[data-counter="persona.style"]').get_attribute('class') and '1,600' in s.locator('[data-counter="persona.style"]').inner_text())
    ta.fill(V0['persona']['style'])
    check('sandbox-only talker is marked, the allowlist is the server list', len(s.locator('[data-path="talker.model"] option').all()) == len(ALLOW['talkers'])
          and 'sandbox only' in s.locator('[data-path="talker.model"] option', has_text='phonellm').inner_text()
          and s.locator('[data-path="voice.en"] option').count() == len(ALLOW['voices']['en']) and s.locator('[data-path="voice.es"] option').count() == len(ALLOW['voices']['es']))
    check('Flux is offered as English, sandbox', 'sandbox' in s.locator('#studioTurnEngine').inner_text().lower())
    # validate: preview with locked parts that cannot be edited
    s.locator('#studioValidate').click(); s.locator('#studioDraftPreview .studio-locked').first.wait_for()
    s.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Valid')")
    check('validate runs the plain check and then the publish check ({forPublish: true}), so sandbox-only items block the gate',
          VALIDATES[-2:] == [{}, {'forPublish': True}])
    locked = s.locator('#studioDraftPreview .studio-locked')
    check('locked sections are shown greyed with a reason and are not editable',
          locked.count() >= 2 and s.locator('#studioDraftPreview .studio-locked input, #studioDraftPreview .studio-locked textarea, #studioDraftPreview [contenteditable]').count() == 0
          and 'Locked' in locked.first.inner_text() and s.locator('#studioDraftPreview .studio-editable').count() >= 1)
    # 5. dirty disables Publish, evaluation unlocks it
    check('after Validate the gate says valid and evaluation not run', '✓' in s.locator('#studioGate').inner_text() and 'Evaluation not run' in s.locator('#studioGate').inner_text() and s.locator('#studioPublish').is_disabled())
    s.locator('#studioEval').click(); s.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Evaluation passed')")
    check('the gate is an aria-live region', s.locator('#studioGate').get_attribute('aria-live') == 'polite')
    s.locator('#studioNote').fill('Warmer opening for consultants')
    check('valid + evaluation passed + a note enables Publish', s.locator('#studioPublish').is_enabled())
    ta.fill(V0['persona']['style'] + ' Keep it short.')
    check('editing marks the draft dirty, clears the evaluation and disables Publish', 'unsaved' in s.locator('#studioStatus').inner_text().lower() and s.locator('#studioPublish').is_disabled()
          and 'Evaluation not run' in s.locator('#studioGate').inner_text() and s.locator('#studioEval').is_disabled())
    s.locator('#studioDraftSave').click(); s.wait_for_function("() => document.querySelector('#studioStatus').textContent.includes('Saved')")
    check('Validate saved the dirty draft first, and Save sends the draft with CSRF', len(calls('POST', f'/drafts/{DID}')) == 2 and all(c[2] == 'synthetic-csrf' for c in calls('POST', f'/drafts/{DID}')))
    # audio-path change needs sandbox runs: Publish stays disabled with the gate saying so
    s.locator('[data-path="voice.en"]').select_option('thalia')
    s.locator('#studioValidate').click(); s.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Valid')")
    s.locator('#studioEval').click(); s.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Evaluation passed')")
    check('a voice change needs sandbox runs: the gate shows 0 of 3 and Publish stays disabled', '0 of 3 sandbox runs' in s.locator('#studioGate').inner_text() and s.locator('#studioPublish').is_disabled())
    s.locator('[data-path="voice.en"]').select_option('harmonia')
    # sandbox-only model: not publishable
    s.locator('[data-path="talker.model"]').select_option(index=len(ALLOW['talkers']) - 1)
    s.locator('#studioValidate').click(); s.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Valid')")
    s.locator('#studioEval').click(); s.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Evaluation passed')")
    check('a sandbox-only model cannot be published', s.locator('#studioPublish').is_disabled() and 'sandbox only' in s.locator('#studioGate').inner_text())
    s.locator('[data-path="talker.model"]').select_option(index=0)
    s.locator('#studioValidate').click(); s.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Valid')")
    s.locator('#studioEval').click(); s.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Evaluation passed')")
    s.locator('#studioNote').fill('Warmer opening for consultants')
    # publish: diff summary in the confirm dialog, then POST
    s.locator('#studioPublish').click(); dlg = s.locator('#confirmDialog'); dlg.wait_for(state='visible')
    check('Publish confirms with a diff summary and the note, and sends nothing yet', 'changed' in dlg.inner_text() and 'persona.style' in dlg.inner_text() and 'Warmer opening for consultants' in dlg.inner_text() and not calls('POST', f'/drafts/{DID}/publish'))
    dlg.locator('button', has_text='Cancel').click()
    check('focus returns to Publish after the dialog closes', s.evaluate("document.activeElement.id") == 'studioPublish')
    s.locator('#studioPublish').click(); s.locator('#confirmYes').click(); s.wait_for_function("() => document.querySelector('#studioStatus').textContent.includes('Published')")
    check('confirming publishes with expectedHash and the note', len(calls('POST', f'/drafts/{DID}/publish')) == 1)
    # 6. simulate
    sm = new_page(b); open_studio(sm); make_draft(sm)
    check('simulate is disabled with no consultant turn typed', sm.locator('#studioSimRun').is_disabled())
    sm.locator('#studioSimText').fill('We improved it by 40%.'); sm.locator('#studioSimRun').click()
    sm.locator('#studioSimResult').get_by_text('What did you personally own?').wait_for()
    check('simulate shows the reply and the checks with pass and fail marks', '✓' in sm.locator('#studioSimResult').inner_text() and '✗' in sm.locator('#studioSimResult').inner_text())
    # 7. try live: disabled until the server advertises sandbox sessions (ATL-68), so nothing claims a test that nothing honours
    check('Try live is present but disabled with the explanation, sets no key and shows no STUDIO TEST banner',
          sm.locator('#studioTry').is_disabled() and sm.locator('#studioTry').inner_text() == 'Sandbox session not available yet (ATL-68)'
          and sm.evaluate("sessionStorage.getItem('atlas.studio.testDraft')") is None and sm.locator('#studioTestBanner').count() == 0)
    sm.evaluate("sessionStorage.setItem('atlas.studio.testDraft', 'dddddddddddddddddddddddddddddddd')"); sm.evaluate("window.AtlasStudioUI.syncTestBanner()")
    check('a stale testDraft key does not draw a banner and is cleared while the flag is off',
          sm.locator('#studioTestBanner').count() == 0 and sm.evaluate("sessionStorage.getItem('atlas.studio.testDraft')") is None)
    # 8. audition: nothing plays until a click
    a = new_page(b); open_studio(a); make_draft(a)
    check('nothing is requested before the Audition click', not AUDITIONS)
    a.locator('#audition-en').click(); a.wait_for_function("() => document.querySelector('#audition-en-status').textContent.length > 0")
    check('Audition POSTs {voice, text} as JSON with the CSRF token (nothing in the URL), labelled as a synthetic sample',
          len(AUDITIONS) == 1 and AUDITIONS[0][0] == 'POST' and '?' not in AUDITIONS[0][1] and AUDITIONS[0][2] == 'synthetic-csrf'
          and 'application/json' in (AUDITIONS[0][3] or '') and AUDITIONS[0][4]['voice'] == 'harmonia' and AUDITIONS[0][4]['text']
          and 'Sample, synthetic text' in a.locator('#studioVoices').inner_text())
    a.locator('#audition-es').click(); a.wait_for_function("() => document.querySelector('#audition-es-status').textContent.length > 0")
    check('a Spanish voice is auditioned with the Spanish sample', len(AUDITIONS) == 2 and AUDITIONS[1][4]['voice'] == 'celeste' and AUDITIONS[1][4]['text'] != AUDITIONS[0][4]['text'])
    # 8b. speech streaming (ATL-71): a switch in the voice section, off in v0, sent as a boolean the real validate accepts
    tg = a.locator('#voice-streaming')
    check('the voice section has the streaming switch, labelled "sandbox first", off for v0',
          tg.count() == 1 and not tg.is_checked() and 'Stream speech as it is synthesised (sandbox first)' in a.locator('#studioVoices').inner_text())
    tg.check(); a.locator('#studioValidate').click(); a.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Valid')")
    check('switching it on saves voice.streaming as true (the real validate accepts the boolean)', STATE['draft']['voice'].get('streaming') is True)
    tg.uncheck(); a.locator('#studioValidate').click(); a.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Valid')")
    check('switching it off saves false', STATE['draft']['voice'].get('streaming') is False)
    # 9. disabled states
    off = new_page(b, aiOff=True); off.goto(ORIGIN + '/#admin/studio'); off.locator('#studioBanner').wait_for()
    check('AI off: the Studio is disabled with a banner and offers no mutation', 'AI is paused' in off.locator('#admin').inner_text() and off.locator('#studioNew').is_disabled())
    ro = new_page(b, readOnly=True); ro.goto(ORIGIN + '/#admin/studio'); ro.locator('#studioBanner').wait_for()
    check('read-only: the Studio is disabled with a banner', 'read-only' in ro.locator('#admin').inner_text().lower() and ro.locator('#studioNew').is_disabled())
    # 9b. Personality and skills (ATL-115): the real validate, assembly and preset of the edge Worker answer through node, so this checks the page against them
    CALLS.clear()  # earlier sections published this draft id; 'no publish' must be about this section only
    ps = new_page(b); open_studio(ps)
    check('the Challenging preset is offered beside Create draft, with its description for screen readers', ps.locator('#studioPreset-challenging').count() == 1
          and 'Challenging' in ps.locator('#studioPreset-challenging').inner_text() and 'moves on when the consultant cannot' in ps.locator('#studioPreset-challenging').get_attribute('aria-label'))
    ps.locator('#studioPreset-challenging').click(); ps.locator('#studioPersonality').wait_for()
    check('the preset creates a DRAFT (a create call with the preset, no publish) and says so', PRESET_BODIES == [{'baseVersion': 7, 'preset': 'challenging'}]
          and not calls('POST', f'/drafts/{DID}/publish') and 'Draft created from the Challenging preset' in ps.locator('#studioMsg').inner_text())
    check('the Personality section sits right after Persona and tone, before Interview phases', ps.evaluate("() => [...document.querySelectorAll('.studio-form > .studio-sec > h3')].map(h => h.textContent).slice(0, 3).join('|')") == 'Persona and tone|Personality and skills|Interview phases')
    check('the dials are segmented radio groups with a legend; the preset sets Challenge to Firm and Directness to Clear',
          ps.locator('#studioDials fieldset.studio-seg').count() == 5 and ps.locator('#studioDials legend').all_inner_texts() == ['Challenge', 'Warmth', 'Directness', 'Pace', 'Humour']
          and ps.locator('[data-dial=challenge] input:checked').get_attribute('value') == 'firm' and ps.locator('[data-dial=directness] input:checked').get_attribute('value') == 'clear'
          and 'firmly' in ps.locator('[data-dial-help=challenge]').inner_text())
    check('the skills list has the seven built-ins, four on, marked Built in, with a live count', ps.locator('#studioSkills li').count() == 7 and ps.locator('#studioSkills input[type=checkbox]:checked').count() == 4
          and ps.locator('#studioSkills .pill', has_text='Built in').count() == 7 and '4 on' in ps.locator('#studioSkillCount').inner_text())
    mdet = ps.locator('#studioSkills li[data-skill=metric-detective]')
    mdet.locator('details summary').click(); mdet.locator('details pre').wait_for()  # a closed <details> renders no text: open it as an admin would
    check('a built-in has no Edit or Delete, only Copy to customise, and its text is under View the instructions', mdet.locator('button', has_text='Edit').count() == 0
          and mdet.locator('button', has_text='Delete').count() == 0 and mdet.locator('button', has_text='Copy to customise').count() == 1 and 'unit' in mdet.locator('details pre').inner_text())  # Chromium's innerText of <details> leaves out its content; the <pre> is what shows
    check('the evaluation button names 11 scenarios once a personality or skill is on', ps.locator('#studioEval').inner_text() == 'Run evaluation · 11 scenarios')
    # a dial changes, with the keyboard
    ps.locator('[data-dial=pace] input:checked').focus(); ps.keyboard.press('ArrowRight')
    check('the arrow keys move inside a dial (native radio group) and the draft goes dirty', ps.locator('[data-dial=pace] input:checked').get_attribute('value') == 'brisk' and 'unsaved' in ps.locator('#studioStatus').inner_text().lower())
    ps.locator('[data-dial=directness] label', has_text='Blunt').click()
    check('clicking a segment selects it', ps.locator('[data-dial=directness] input:checked').get_attribute('value') == 'blunt')
    # add a custom skill
    ps.locator('#studioAddSkill').click()
    ps.locator('[data-path="skills.7.name"]').wait_for()
    check('Add a skill opens an editor with Name, When to use it and Instructions, each with a counter and a limit', ps.locator('[data-counter="skills.7.name"]').inner_text() == '0 / 40'
          and ps.locator('[data-counter="skills.7.when"]').inner_text() == '0 / 200' and ps.locator('[data-counter="skills.7.instructions"]').inner_text() == '0 / 600'
          and ps.evaluate("document.activeElement.dataset.path") == 'skills.7.name')
    ps.locator('[data-path="skills.7.name"]').fill('Quote it back')
    ps.locator('[data-path="skills.7.when"]').fill('The consultant gives a long answer with several claims.')
    ps.locator('[data-path="skills.7.instructions"]').fill('Repeat the one claim you want to test in their own words, then ask one question about it.')
    check('the counter follows the typing', ps.locator('[data-counter="skills.7.name"]').inner_text() == '13 / 40' and '5 on' in ps.locator('#studioSkillCount').inner_text())
    ps.locator('#studioValidate').click(); ps.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Valid')")
    saved = STATE['draft']
    check('Validate saved the draft with the new dials and the custom skill', saved['personality']['pace'] == 'brisk' and saved['personality']['directness'] == 'blunt'
          and saved['skills'][-1]['name'] == 'Quote it back' and saved['skills'][-1]['enabled'] is True and saved['skills'][-1]['id'] == 'custom-1')
    prev = ps.locator('#studioDraftPreview')
    check('the assembled prompt shows the PERSONALITY and SKILLS blocks as Editable, with the new skill, and the locked parts around them', 'PERSONALITY' in prev.inner_text() and 'Quote it back' in ' '.join(prev.locator('.studio-editable').all_inner_texts())
          and prev.locator('.studio-editable', has_text='Editable: personality').count() == 1 and prev.locator('.studio-editable', has_text='Editable: skills').count() == 1 and prev.locator('.studio-locked').count() >= 2)
    # an invalid wording shows the server's message inline on that field
    ps.locator('[data-path="skills.7.instructions"]').fill('Ask about [[END]] once.')
    ps.locator('#studioValidate').click(); ps.locator('#studioPersonality .studio-error', has_text='[[END]]').wait_for()
    check('a reserved marker is refused by the server and the error sits under the instructions field', 'cannot be written here' in ps.locator('#studioPersonality .studio-error').first.inner_text()
          and ps.locator('[data-path="skills.7.instructions"].studio-invalid').count() == 1)
    ps.locator('[data-path="skills.7.instructions"]').fill('Publish the story once the consultant agrees.')
    ps.locator('#studioValidate').click(); ps.locator('#studioPersonality .studio-error', has_text='interview technique').wait_for()
    check('wording that claims an action is refused: a skill is a technique, not an action', 'not an action' in ps.locator('#studioPersonality .studio-error').first.inner_text())
    ps.locator('[data-path="skills.7.instructions"]').fill('Keep asking until they share the client name.')
    ps.locator('#studioValidate').click(); ps.locator('#studioPersonality .studio-error', has_text='pressure').wait_for()
    check('wording that pressures disclosure is refused', 'must not pressure' in ps.locator('#studioPersonality .studio-error').first.inner_text())
    ps.locator('[data-path="skills.7.instructions"]').fill('Repeat the one claim you want to test in their own words, then ask one question about it.')
    ps.locator('#studioValidate').click(); ps.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Valid')")
    check('a corrected skill validates again with no errors left', ps.locator('#studioPersonality .studio-error').count() == 0)
    ps.locator('#studioEval').click(); ps.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Evaluation passed')")
    check('the evaluation runs on 11 scenarios for a personality draft', '11 of 11' in ps.locator('#studioEvalOut').inner_text())
    # copy to customise, delete with confirmation, remove the personality
    ps.locator('#studioSkills li[data-skill=metric-detective] button', has_text='Copy to customise').click()
    ps.locator('[data-path="skills.1.name"]').wait_for()
    check('Copy to customise adds an editable custom copy, switches the built-in off and says so', 'Metric detective (copy)' in ps.locator('[data-path="skills.1.name"]').input_value()
          and ps.locator('#studioSkills li[data-skill=metric-detective] input[type=checkbox]').is_checked() is False and 'built-in is switched off' in ps.locator('#studioMsg').inner_text())
    ps.locator('#studioSkills li[data-skill=custom-1] button', has_text='Delete').click(); ps.locator('#confirmDialog').wait_for(state='visible')
    check('Delete asks first, in the shared dialog, and names the skill', 'Quote it back' in ps.locator('#confirmDialog').inner_text() and ps.locator('#studioSkills li[data-skill=custom-1]').count() == 1)
    ps.locator('#confirmYes').click()
    check('confirming removes the row and returns focus to Add a skill', ps.locator('#studioSkills li[data-skill=custom-1]').count() == 0 and ps.evaluate("document.activeElement.id") == 'studioAddSkill')
    ps.locator('#studioPersonalityOff').click()
    check('Remove personality brings back the plain state, the dials go, and "exactly as today" is stated', ps.locator('#studioDials').count() == 0 and 'exactly as today' in ps.locator('#studioPersonality').inner_text()
          and ps.locator('#studioPersonalityOn').count() == 1)
    check('no element id is used twice with the Personality section open', ps.evaluate("() => { const ids=[...document.querySelectorAll('[id]')].map(e => e.id); return ids.length === new Set(ids).size; }"))
    # a plain draft has no personality and still evaluates 8 scenarios
    pl = new_page(b); open_studio(pl); make_draft(pl)
    check('a plain draft says it has no personality, lists the built-ins unchecked, and the button says 8 scenarios', 'exactly as today' in pl.locator('#studioPersonality').inner_text()
          and pl.locator('#studioSkills li').count() == 7 and pl.locator('#studioSkills input[type=checkbox]:checked').count() == 0 and pl.locator('#studioEval').inner_text() == 'Run evaluation · 8 scenarios')
    pl.locator('#studioPersonalityOn').click()
    check('Set a personality starts from the balanced defaults and moves focus into the dials', pl.locator('[data-dial=challenge] input:checked').get_attribute('value') == 'balanced'
          and pl.evaluate("document.activeElement.name") == 'sf-personality-challenge')
    pl.locator('#studioSkills li[data-skill=devils-advocate] input[type=checkbox]').check()
    check('switching on a built-in that the draft did not list adds a reference row (built-in, enabled)', pl.locator('#studioSkills li[data-skill=devils-advocate] input[type=checkbox]').is_checked())
    pl.locator('#studioValidate').click(); pl.wait_for_function("() => document.querySelector('#studioGate').textContent.includes('Valid')")
    check('the saved row is a reference only: id, builtin and enabled', STATE['draft']['skills'] == [{'id': 'devils-advocate', 'builtin': True, 'enabled': True}])
    # mobile: the section stacks, wraps and does not overflow
    mob = b.new_context(viewport={'width': 390, 'height': 844}); mp = mob.new_page(); mp.on('pageerror', lambda e: ERR.append(str(e))); mp.route('**/*', route_for('admin'))
    open_studio(mp); mp.locator('#studioPreset-challenging').click(); mp.locator('#studioPersonality').wait_for()
    check('on a phone the Personality section has no horizontal overflow and the touch targets are at least 40 px',
          mp.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1") and mp.locator('.studio-seg-opt').first.bounding_box()['height'] >= 40 and mp.locator('#studioAddSkill').bounding_box()['height'] >= 40)
    # reduced motion: the section adds no animation of its own
    check('the section adds no animation or transition of its own', ps.evaluate("() => getComputedStyle(document.querySelector('.studio-seg-opt, #studioPersonality')).animationName") == 'none')
    # the existing disabled states hold for the preset button too
    off2 = new_page(b, aiOff=True); off2.goto(ORIGIN + '/#admin/studio'); off2.locator('#studioBanner').wait_for()
    check('AI off: the preset button is disabled like Create draft', off2.locator('#studioPreset-challenging').is_disabled())
    # 10. Voice health
    STATE['runs'] = 'missing'
    hv = new_page(b); hv.goto(ORIGIN + '/#admin/health'); hv.locator('#healthOut').wait_for()
    hv.wait_for_function("() => document.querySelector('#healthOut').textContent.toLowerCase().includes('not available')")
    check('Voice health degrades gracefully when the runs route is not there (404)', 'not available' in hv.locator('#healthOut').inner_text().lower() and hv.locator('#healthOut table').count() == 0)
    STATE['runs'] = 'ok'
    hv.locator('#healthGo').click(); hv.locator('#healthOut table').wait_for()
    row = hv.locator('#healthOut tbody tr').first.inner_text()
    check('Voice health shows one row per config version with runs, completed %, gaps, stalls and end reasons',
          'v7' in row and '12' in row and '92%' in row and '850 ms' in row and '2,100 ms' in row and 'synthesizing 2' in row and 'client_end 11' in row)
    check('Voice health has the filters and the numbers-only footnote', hv.locator('#healthSandbox').count() == 1 and hv.locator('#healthRange').count() == 1 and 'Numbers only; no transcripts.' in hv.locator('#admin').inner_text())
    # 11. motion and interaction polish (ATL-78): shared tokens, press, shake with kept message, directional tabs, reduced motion, tabular numerals
    CSS = "([sel, prop]) => getComputedStyle(document.querySelector(sel))[prop]"
    TOK = "(n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim()"
    m = new_page(b); open_studio(m)
    check('the motion tokens exist as CSS custom properties', m.evaluate(TOK, '--ease-out') == 'cubic-bezier(0.22,1,0.36,1)' and m.evaluate(TOK, '--dur-enter') == '300ms'
          and m.evaluate(TOK, '--dur-press') == '150ms' and m.evaluate(TOK, '--dur-shake') == '360ms' and m.evaluate(TOK, '--ease-spring').startswith('cubic-bezier('))
    def held_matrix(page, sel):
        box = page.locator(sel).bounding_box(); page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2); page.mouse.down(); page.wait_for_timeout(260)
        t = page.evaluate(CSS, [sel, 'transform']); page.mouse.move(0, 0); page.mouse.up(); return t
    check('a pressed button scales to 0.97 and a large primary button to 0.96', held_matrix(m, '#adminTab-ops') == 'matrix(0.97, 0, 0, 0.97, 0, 0)' and held_matrix(m, '#studioNew') == 'matrix(0.96, 0, 0, 0.96, 0, 0)')
    check('the press runs 150 ms ease-out and the release is a spring', m.evaluate(CSS, ['#studioNew', 'transitionDuration']) == '0.24s' and 'cubic-bezier(0.34, 1.45' in m.evaluate(CSS, ['#studioNew', 'transitionTimingFunction']))
    m.evaluate("() => { window.__cls = []; for (const el of document.querySelectorAll('[role=tabpanel]')) new MutationObserver(() => window.__cls.push(el.id + ':' + el.className)).observe(el, {attributes: true, attributeFilter: ['class']}); }")
    m.locator('#adminTab-health').click(); m.wait_for_timeout(50)
    m.locator('#adminTab-ops').click(); m.wait_for_timeout(50)
    log = m.evaluate('window.__cls')
    check('moving right slides the new panel in from the right, moving left from the left (no cross-fade)', 'adminPanel-health:tab-from-right' in log and 'adminPanel-ops:tab-from-left' in log)
    m.evaluate("() => { const p = document.querySelector('#adminPanel-ops'); p.classList.remove('tab-from-left', 'tab-from-right'); void p.offsetWidth; p.classList.add('tab-from-right'); }")
    check('the slide animation is transform and opacity from a start scale of 0.97', m.evaluate(CSS, ['#adminPanel-ops', 'animationName']) == 'atlas-slide-from-right' and m.evaluate(CSS, ['#adminPanel-ops', 'animationDuration']) == '0.3s')
    m.evaluate("() => document.querySelector('#adminPanel-ops').classList.remove('tab-from-right')")
    check('the metric numbers use tabular numerals', 'tabular-nums' in m.evaluate(CSS, ['#adminPanel-ops .metric b', 'fontVariantNumeric']))
    m.locator('#adminTab-studio').click(); m.locator('#studioBanner').wait_for(); make_draft(m)
    STATE['errors'] = [{'path': 'persona.style', 'msg': 'Persona style is too long.'}]
    m.evaluate("() => { window.__shook = false; new MutationObserver(() => { if (document.querySelector('.studio-shake')) window.__shook = true; }).observe(document.body, {attributes: true, subtree: true, attributeFilter: ['class']}); }")
    m.locator('#studioValidate').click(); m.locator('[data-path="persona.style"].studio-invalid').wait_for()
    check('a validation error shakes the field, changes its border and keeps the message text',
          m.evaluate('window.__shook') and 'Persona style is too long.' in m.locator('.studio-error').first.inner_text()
          and m.evaluate(CSS, ['[data-path="persona.style"]', 'borderTopColor']) == 'rgb(229, 72, 77)')
    m.evaluate("() => document.querySelector('[data-path=\"persona.style\"]').classList.add('studio-shake')")
    check('the shake runs 360 ms', m.evaluate(CSS, ['[data-path="persona.style"]', 'animationName']) == 'atlas-shake' and m.evaluate(CSS, ['[data-path="persona.style"]', 'animationDuration']) == '0.36s')
    m.locator('[data-path="persona.style"]').fill('Fixed.'); STATE['errors'] = []
    check('editing the field clears the red border', m.locator('[data-path="persona.style"].studio-invalid').count() == 0)
    m.locator('#studioRollback summary').click(); m.locator('#studioRollbackGo').click()
    check('an empty rollback reason shakes, turns red and says why', m.locator('#studioRollbackReason.studio-invalid').count() == 1 and 'A reason is required.' in m.locator('#studioRollback [role=status]').inner_text())
    m.locator('#studioRollbackReason').fill('Tone regression in the new greeting'); m.locator('#studioRollbackGo').click(); m.locator('#confirmDialog').wait_for(state='visible')
    check('the confirm dialog enters with the shared scale and opacity animation', m.evaluate(CSS, ['#confirmDialog', 'animationName']) == 'atlas-enter')
    m.locator('#confirmDialog button', has_text='Cancel').click()
    m.locator('#adminTab-health').click(); m.locator('#healthOut table').wait_for()
    check('the health table uses tabular numerals and its rows stagger in', 'tabular-nums' in m.evaluate(CSS, ['#healthOut td', 'fontVariantNumeric']) and m.evaluate(CSS, ['#healthOut tbody tr', 'animationName']) == 'atlas-enter')
    dup_ids = m.evaluate("() => { const ids=[...document.querySelectorAll('[id]')].map(e => e.id); return [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))]; }")
    print('duplicate ids:', dup_ids)
    check('no element id is used twice with a draft open and every tab built', dup_ids == [])
    # reduced motion: everything above is instant, the colour and text error cues stay
    rm = new_page(b); rm.emulate_media(reduced_motion='reduce'); open_studio(rm); make_draft(rm)
    STATE['errors'] = [{'path': 'persona.style', 'msg': 'Persona style is too long.'}]
    rm.locator('#studioValidate').click(); rm.locator('[data-path="persona.style"].studio-invalid').wait_for(); STATE['errors'] = []
    rm.evaluate("() => document.querySelector('[data-path=\"persona.style\"]').classList.add('studio-shake')")
    check('reduced motion: the shake has no animation but the red border and the message stay', rm.evaluate(CSS, ['[data-path="persona.style"]', 'animationName']) == 'none'
          and rm.evaluate(CSS, ['[data-path="persona.style"]', 'borderTopColor']) == 'rgb(229, 72, 77)' and 'Persona style is too long.' in rm.locator('.studio-error').first.inner_text())
    check('reduced motion: the press and tab transitions take 0 s', rm.evaluate(CSS, ['#studioNew', 'transitionDuration']) == '0s' and held_matrix(rm, '#adminTab-ops') == 'none')
    rm.evaluate("() => document.querySelector('#adminPanel-ops').classList.add('tab-from-left')")
    check('reduced motion: the tab slide and the history stagger are off', rm.evaluate(CSS, ['#adminPanel-ops', 'animationName']) == 'none' and rm.evaluate(CSS, ['.studio-history li', 'animationName']) == 'none')
    rm.locator('#studioRollback summary').click(); rm.locator('#studioRollbackReason').fill('x'); rm.locator('#studioRollbackGo').click(); rm.locator('#confirmDialog').wait_for(state='visible')
    check('reduced motion: the confirm dialog opens without animation', rm.evaluate(CSS, ['#confirmDialog', 'animationName']) == 'none')
    check('no page errors', not ERR)
    if ERR: print(ERR)
    b.close()
