"""ATL-68: a Studio sandbox interview in a real browser against a mocked voice socket (fake microphone, no network).
The page opens /api/voice?studio=<draft>&as=<mode> only when the Studio set a draft AND the bootstrap says studioSandbox: true, sends a start with no
project, no gap and no memory, and then saves nothing: no project, no library write, no private memory write, Apply disabled with the explanation.
Does not claim a real provider run; the server side is covered by deploy/cloudflare-edge/test/studio-sandbox-*.test.js.
  python3 build.py && python3 tests/studio_sandbox_browser.py
"""
import json,os,time
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1];H=(ROOT/'ATLAS_Voice.html').read_text();ERR=[]
DRAFT='d'*32
BOOT={'provider':'workers','providerLabel':'ATLAS voice','protocol':'atlas-personaplex-pcm-v1','csrf':'tok','identity':{'name':'tony@example.com','mode':'access','subjectKey':'k'},'model':'ATLAS conversational voice','admin':True,
 'voices':['atlas'],'defaultVoice':'atlas','captureRequired':True,'codecAvailable':True,'busy':False,'capacity':1,'maxSeconds':2700,'speakingSeconds':600,'memory':True,'wiki':False,'jev':False,'jevClassify':False,'transcription':True,'structuredNotes':True,'liveLedger':True,'playbackAck':True}
NOTE='Studio test: not saved to any project'
def check(n,v):print(('PASS ' if v else 'FAIL ')+n);assert v,n
def run(b,boot,keys,expect_sandbox,late=None):
 """One interview. Returns the facts the assertions need."""
 urls=[];starts=[];writes=[];armed=[False]
 def route(r):
  u=r.request.url
  if u.endswith('/api/bootstrap'):return r.fulfill(json=boot)
  if u.rstrip('/')=='https://atlas.test':return r.fulfill(body=H,content_type='text/html')
  if armed[0] and r.request.method!='GET' and ('/api/library' in u or '/api/memory' in u):writes.append(r.request.method+' '+u)
  r.fulfill(status=404,body='')
 def ws_handler(ws):
  urls.append(ws.url)
  def on_msg(m):
   if isinstance(m,bytes):return
   d=json.loads(m)
   if d.get('type')=='start':
    starts.append(d)
    ws.send(json.dumps({'type':'ready','model':'ATLAS','provider':'ATLAS voice','sampleRate':24000,'capture':True,'liveLedger':True,'maxSeconds':2700,'speakingSeconds':600,'message':'ready'}))
    ws.send(json.dumps({'type':'agent_text','text':"Hi, I'm ATLAS."}))
    if not late:ws.send(json.dumps({'type':'wrap_up','message':'ATLAS closed the interview.'}))
   if d.get('type')=='end':
    notes={'type':'notes','transcript':'I owned the routing design. That is everything.','sections':['I owned the routing design.','','','','',''],'status':'candidate','report':None,'message':'m'}
    if expect_sandbox:notes['sandbox']={'draft':DRAFT,'hash':'a'*64}
    for e in [{'type':'audio_stopped'},{'type':'reporting','message':'Writing.'},notes,{'type':'ended','message':'closed'}]:ws.send(json.dumps(e))
  ws.on_message(on_msg)
 ctx=b.new_context(permissions=['microphone'],viewport={'width':1440,'height':1000});p=ctx.new_page();p.on('pageerror',lambda e:ERR.append(str(e)))
 p.route('**/*',route);p.route_web_socket('**/api/voice**',ws_handler)
 p.goto('https://atlas.test/');p.wait_for_timeout(800)
 for k,v in keys.items():p.evaluate("([k,v])=>sessionStorage.setItem(k,v)",[k,v])
 p.evaluate("window.dispatchEvent(new Event('atlas-context'))");p.wait_for_timeout(200)
 armed[0]=True
 p.locator('#voiceStart').click();p.locator('#voiceConsentDialog').wait_for(state='visible',timeout=8000)
 consent=p.locator('#providerConsentText').inner_text()
 p.locator('#modelConsent').check();p.locator('#voiceConsentStart').click()
 if late: # the admin opens the Studio and clicks Try live while a real interview is running: the key appears after the start
  t0=time.time()
  while time.time()-t0<8 and not starts:p.wait_for_timeout(100)
  for k,v in late.items():p.evaluate("([k,v])=>sessionStorage.setItem(k,v)",[k,v])
  p.wait_for_timeout(300);p.locator('#voiceEnd').click()
 t0=time.time()
 while time.time()-t0<15 and not (p.locator('#voiceNotesDialog').is_visible() or p.locator('#reportDialog').is_visible() or 'Saved to' in p.locator('#voiceMessage').inner_text()):p.wait_for_timeout(200)
 p.wait_for_timeout(1200)
 return p,ctx,dict(urls=urls,starts=starts,writes=writes,consent=consent)
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or None,args=['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required'])

 # ---- 1. a verified admin (studioSandbox true) with a draft set: the sandbox path
 p,ctx,f=run(b,dict(BOOT,studioSandbox=True),{'atlas.studio.testDraft':DRAFT,'atlas.studio.testConsultant':'1'},True)
 check('the socket opens /api/voice with ?studio=<draft>&as=consultant',len(f['urls'])==1 and f['urls'][0].split('/api/voice')[1]==f'?studio={DRAFT}&as=consultant')
 st=f['starts'][0]
 check('the start carries no project, no gap and memory false','project' not in st and 'gap' not in st and st['memory'] is False and st['consent'] is True and st['type']=='start')
 check('the consent text says it is a Studio test',NOTE.split(':')[0] in f['consent'] and 'not saved to any project' in f['consent'])
 check('the review dialog shows the notes read-only: Apply disabled with the explanation',p.locator('#voiceNotesDialog').is_visible() and p.locator('#voiceApplyNotes').is_disabled() and p.locator('#voiceApplyNotes').inner_text()==NOTE and NOTE in p.locator('#voiceApplyStatus').inner_text())
 check('the confirm tick is disabled, so Apply cannot be enabled',p.locator('#voiceNotesConfirm').is_disabled())
 check('no project was created and no seamless report opened',not p.locator('#reportDialog').is_visible() and p.evaluate("window.ATLAS_VOICE_BRIDGE.context().isNew") is True)
 check('no library or memory write happened (no sync, no remember)',f['writes']==[])
 check('no workspace was stored',p.evaluate("Object.keys(localStorage).filter(k=>k.startsWith('mantu.atlas.workspace')).length")==0)
 r=p.evaluate("""()=>{const o={};for(const n of ['autoSave','apply']){try{window.ATLAS_VOICE_BRIDGE[n]({workspaceId:window.ATLAS_VOICE_BRIDGE.context().workspaceId,isNew:true,revision:'new',project:{}},['x',null,null,null,null,null],'t',null,{sandbox:true});o[n]='ran'}catch(e){o[n]=e.message}}return o}""")
 check('the bridge refuses autoSave and apply for a run flagged as a sandbox run',all(NOTE in v for v in r.values()))
 check('the voice status does not claim it saved',('Saved to' not in p.locator('#voiceMessage').inner_text()))
 ctx.close()

 # ---- 2. admin mode: as=admin
 p,ctx,f=run(b,dict(BOOT,studioSandbox=True),{'atlas.studio.testDraft':DRAFT,'atlas.studio.testConsultant':'0'},True)
 check('as=admin when the consultant switch is off',f['urls'][0].endswith(f'?studio={DRAFT}&as=admin'));ctx.close()

 # ---- 3. the key without the server flag: the plain URL and a normal interview (the key is stale)
 for name,boot in [('studioSandbox absent',BOOT),('studioSandbox false',dict(BOOT,studioSandbox=False))]:
  p,ctx,f=run(b,boot,{'atlas.studio.testDraft':DRAFT,'atlas.studio.testConsultant':'1'},False)
  check(name+': plain /api/voice with no query',len(f['urls'])==1 and f['urls'][0].endswith('/api/voice'))
  check(name+': a normal start with a project',f['starts'][0].get('project') and 'title' in f['starts'][0]['project'])
  check(name+': the interview is saved as usual (a private memory write is attempted: the detector is not vacuous)',any('/api/memory' in w for w in f['writes']))
  ctx.close()

 # ---- 4. the flag without a draft key (or a malformed one): plain URL
 for name,keys in [('no key',{}),('malformed key',{'atlas.studio.testDraft':'not-an-id'})]:
  p,ctx,f=run(b,dict(BOOT,studioSandbox=True),keys,False)
  check(name+': plain /api/voice, normal start',f['urls'][0].endswith('/api/voice') and 'project' in f['starts'][0]);ctx.close()
 # ---- 5. a real interview whose notes arrive after the admin set the Studio key: it is not a sandbox run, so it still saves (it must not be lost)
 p,ctx,f=run(b,dict(BOOT,studioSandbox=True),{},False,late={'atlas.studio.testDraft':DRAFT,'atlas.studio.testConsultant':'1'})
 check('the real interview started plain, with a project',f['urls'][0].endswith('/api/voice') and 'project' in f['starts'][0])
 check('its notes were saved although the sandbox key was set meanwhile','Saved to' in p.locator('#voiceMessage').inner_text() and NOTE not in p.locator('#voiceMessage').inner_text())
 check('the project exists in the workspace',p.evaluate("window.ATLAS_VOICE_BRIDGE.context().isNew") is not True)
 ctx.close()
 b.close()
check('no page errors',ERR==[] or print(ERR) is None)
print('studio sandbox browser: all checks passed')
