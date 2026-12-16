// ATL-46: the Kill switches panel (src/switches-ui.js) against a small fake DOM, so the flow is checked even where no browser is installed.
// tests/switches_browser.py runs the same flow in Chromium on the built page. Nothing here touches a network: window.AtlasAuth.fetch is a recorder.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),vm=require('vm');
const CODE=fs.readFileSync(path.join(__dirname,'..','src','switches-ui.js'),'utf8');

class El{
  constructor(tag){this.tag=tag;this.attrs={};this.children=[];this.listeners={};this._text='';this.disabled=false;this.checked=false;this.value='';this.classes=new Set();this.classList={add:c=>this.classes.add(c),remove:c=>this.classes.delete(c)};}
  setAttribute(k,v){this.attrs[k]=String(v);if(k==='class')this.classes=new Set(String(v).split(/\s+/).filter(Boolean));}
  getAttribute(k){return this.attrs[k]??null;}
  set textContent(v){this._text=String(v);this.children=[];}
  get textContent(){return this._text+this.children.map(c=>c.textContent).join('');}
  append(...n){for(const c of n)this.children.push(typeof c==='string'?Object.assign(new El('#text'),{_text:c}):c);}
  replaceChildren(...n){this.children=[];this._text='';this.append(...n);}
  get firstChild(){return this.children[0]||null;}
  addEventListener(t,f){(this.listeners[t]||=[]).push(f);}
  async click(){if(this.disabled)return;for(const f of this.listeners.click||[])await f({target:this});}
  change(){for(const f of this.listeners.change||[])f({target:this});}
  walk(fn){fn(this);for(const c of this.children)c.walk(fn);}
  find(pred){const out=[];this.walk(n=>{if(pred(n))out.push(n);});return out;}
  cls(c){return this.find(n=>n.classes.has(c));}
  querySelector(sel){const m=/^\[data-switch="([a-z_]+)"\]$/.exec(sel);return m?this.card(m[1])||null:null;}
  card(key){return this.find(n=>n.attrs['data-switch']===key)[0];}
}
const view=(over={})=>({ttlSeconds:15,updatedAt:1000,switches:[
  {key:'read_only',name:'ATLAS_READ_ONLY',kind:'flag',env:false,stored:false,effective:false,source:'off',locked:false,stops:'Stops every save.'},
  {key:'ai_off',name:'ATLAS_AI_OFF',kind:'flag',env:true,stored:false,effective:true,source:'env',locked:true,stops:'Stops every model call.'},
  {key:'egress_off',name:'ATLAS_EGRESS_OFF',kind:'list',env:['teams'],stored:[],effective:['teams'],source:'env',locked:false,stops:'Stops outbound.',known:['crm','hindsight','teams']},
  {key:'blocked_subs',name:'ATLAS_BLOCKED_SUBS',kind:'list',env:[],stored:[],effective:[],source:'off',locked:false,stops:'Locks accounts out.'}],...over});

function boot(){
  const calls=[],state={get:view(),put:null,failGet:false};
  const doc={createElement:t=>new El(t),getElementById:()=>null};
  const win={ATLAS_APP:{bootInfo:async()=>({csrf:'csrf-x'})},AtlasAuth:{fetch:async(p,o={})=>{
    calls.push({path:p,method:o.method||'GET',body:o.body?JSON.parse(o.body):null,headers:o.headers||{},csrf:(o.headers||{})['X-Atlas-CSRF']});
    if(!o.method||o.method==='GET')return state.failGet?{ok:false,status:503,json:async()=>({error:'The switch store could not be reached. Nothing was changed.'})}:{ok:true,status:200,json:async()=>state.get};
    return state.put?state.put(JSON.parse(o.body)):{ok:true,status:200,json:async()=>state.get};}}};
  vm.runInNewContext(CODE,{window:win,document:doc});
  return {ui:win.AtlasSwitchesUI,calls,state};
}
const settle=async()=>{for(let i=0;i<10;i++)await new Promise(r=>setImmediate(r));};

test('parse keeps known switches and drops anything unexpected',()=>{
  const {ui}=boot();
  assert.equal(ui.parse(null),null);assert.equal(ui.parse({switches:'x'}),null);
  const p=ui.parse({switches:[{key:'nope'},null,{key:'read_only',kind:'flag',effective:true,source:'weird',stops:7},{key:'egress_off',kind:'list',env:['a',3],stored:'x',effective:[],known:['crm']}]});
  assert.equal(p.switches.length,2);assert.equal(p.ttl,15);
  assert.deepEqual([p.switches[0].source,p.switches[0].stops],['off','7']);
  assert.deepEqual([...p.switches[1].env],['a']);assert.deepEqual([...p.switches[1].stored],[]);
});

test('the panel lists each switch, locks one the deployment forces on, and says what each stops',async()=>{
  const {ui,calls}=boot(),p=ui.panel();await p.show();
  assert.deepEqual(calls.map(c=>c.method+' '+c.path),['GET /api/admin/switches']);
  const root=p.el;
  assert.equal(root.find(n=>n.classes.has('switch-card')).length,4);
  const ai=root.card('ai_off');
  assert.equal(ai.cls('switch-toggle')[0].disabled,true);assert.equal(ai.cls('switch-toggle')[0].textContent,'Set by deployment');
  assert.match(ai.textContent,/Locked: the deployment forces this on\. Remove ATLAS_AI_OFF/);assert.match(ai.textContent,/Stops every model call\./);
  assert.equal(root.card('read_only').getAttribute('data-effective'),'off');assert.equal(ai.getAttribute('data-effective'),'on');
  const eg=root.card('egress_off');
  assert.equal(eg.find(n=>n.attrs['data-locked']).length,1);assert.equal(eg.find(n=>n.attrs.type==='checkbox').length,2,'the env-forced target is not a checkbox');
});

test('a switch change is confirmed first and sends one PUT with the CSRF header and only that switch',async()=>{
  const {ui,calls,state}=boot(),p=ui.panel();await p.show();
  state.put=body=>{const v=view();v.switches[0]={...v.switches[0],stored:body.read_only,effective:body.read_only,source:'stored'};state.get=v;return {ok:true,status:200,json:async()=>v};};
  let card=p.el.card('read_only');
  await card.cls('switch-toggle')[0].click();
  assert.match(card.cls('switch-confirm')[0].textContent,/This will stop: Stops every save\..*within 15 seconds/);assert.equal(calls.length,1,'nothing is sent before Confirm');
  await card.cls('switch-no')[0].click();assert.equal(card.cls('switch-confirm').length,0);assert.equal(calls.length,1);
  await card.cls('switch-toggle')[0].click();await card.cls('switch-yes')[0].click();await settle();
  const put=calls.at(-1);assert.deepEqual([put.method,put.body,put.csrf],['PUT',{read_only:true,updatedAt:1000},'csrf-x']);
  assert.equal(put.headers.Accept,'application/json','L4: the caller headers are merged, not substituted');assert.equal(put.headers['Content-Type'],'application/json');
  card=p.el.card('read_only');assert.equal(card.getAttribute('data-effective'),'on');assert.equal(card.cls('switch-toggle')[0].textContent,'Turn off');
  assert.match(p.el.find(n=>n.attrs.id==='switchStatus')[0].textContent,/within 15 seconds/);
});

test('outbound targets: ticking one enables Save, the confirm names it, the whole list is sent',async()=>{
  const {ui,calls}=boot(),p=ui.panel();await p.show();
  const eg=p.el.card('egress_off'),save=eg.cls('switch-save')[0];assert.equal(save.disabled,true);
  const cb=eg.find(n=>n.attrs['data-name']==='hindsight')[0];cb.checked=true;cb.change();assert.equal(save.disabled,false);
  await save.click();assert.match(eg.cls('switch-confirm')[0].textContent,/Add 1 to Outbound connections off: hindsight\./);assert.equal(calls.length,1);
  await eg.cls('switch-yes')[0].click();await settle();assert.deepEqual(calls.at(-1).body,{egress_off:['hindsight'],updatedAt:1000});
});

test('blocked accounts: a bad key is refused in the page; a server refusal shows on that card',async()=>{
  const {ui,calls,state}=boot(),p=ui.panel();await p.show();
  const card=p.el.card('blocked_subs'),input=card.cls('switch-add')[0],add=card.cls('switch-add-btn')[0],status=()=>p.el.find(n=>n.attrs.id==='switchStatus')[0].textContent;
  input.value='not-hex';await add.click();assert.match(status(),/hexadecimal/);assert.equal(calls.length,1);
  input.value='ABCDEF0123456789';await add.click();assert.match(card.textContent,/abcdef0123456789/);assert.equal(card.cls('switch-save')[0].disabled,false);
  state.put=()=>({ok:false,status:400,json:async()=>({error:'You cannot block your own account. Nothing was changed.',code:'SELF_BLOCK'})});
  await card.cls('switch-save')[0].click();await card.cls('switch-yes')[0].click();await settle();
  assert.match(p.el.card('blocked_subs').find(n=>n.attrs.role==='alert')[0].textContent,/cannot block your own account/);
});

test('a store outage on load shows the server sentence and no cards',async()=>{
  const {ui,state}=boot(),p=ui.panel();state.failGet=true;await p.show();
  assert.match(p.el.find(n=>n.attrs.id==='switchOut')[0].textContent,/could not be reached/);assert.equal(p.el.find(n=>n.classes.has('switch-card')).length,0);
});

test('M3: a 409 stale answer shows the reload message on the card and reloads the current switches',async()=>{
  const {ui,calls,state}=boot(),p=ui.panel();await p.show();
  const fresh=view({updatedAt:2000});fresh.switches[0]={...fresh.switches[0],stored:true,effective:true,source:'stored'};
  state.put=()=>{state.get=fresh;return {ok:false,status:409,json:async()=>({error:'Another admin changed the switches since you loaded them. Nothing was changed. Reload and try again.',code:'stale'})};};
  const card=p.el.card('read_only');await card.cls('switch-toggle')[0].click();await card.cls('switch-yes')[0].click();await settle();
  assert.equal(calls.filter(c=>c.method==='GET').length,2,'the panel reloaded after the 409');
  assert.equal(p.el.card('read_only').getAttribute('data-effective'),'on','and shows what the other admin stored');
  assert.match(p.el.find(n=>n.attrs.id==='switchStatus')[0].textContent,/Another admin changed the switches/);
  // the next save carries the new stamp
  state.put=()=>({ok:true,status:200,json:async()=>fresh});
  await p.el.card('read_only').cls('switch-toggle')[0].click();await p.el.card('read_only').cls('switch-yes')[0].click();await settle();
  assert.equal(calls.at(-1).body.updatedAt,2000);
});
