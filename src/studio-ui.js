/* Interaction Studio and Voice health panels for the admin view (ATL-69, ATL-70). Plain JavaScript, built with createElement and textContent only:
   nothing the server or an admin typed is ever parsed as markup. State transitions come from studio-machine.js (window.AtlasStudioMachine);
   this file is the only writer of the DOM and the network for these panels. Every call goes through window.ATLAS_APP.libraryApi (CSRF included).
   Try live (ATL-68) opens a sandbox interview of the open draft. It is enabled only when the server says sandbox sessions exist (bootstrap.studioSandbox
   === true, sent for verified admins; absent otherwise). Only then does this file set the sessionStorage key 'atlas.studio.testDraft' (the draft id),
   'atlas.studio.testConsultant' ('1' | '0') and draw the STUDIO TEST banner. src/voice-client.js reads the same keys and, under the same flag, opens
   /api/voice?studio=<draft>&as=consultant|admin, sends a start with no project, and saves nothing. Without the flag a stale key is cleared and no
   banner shows, because the interview would run on the active config and be saved normally. */
(function(){'use strict';
const {initialStudio,studioTransition,canPublish,gateChecklist,audioPathChanged,diffSummary}=window.AtlasStudioMachine;
const LANGS=['en','fr','es','pt','de','it','nl'];
const TEST_DRAFT='atlas.studio.testDraft',TEST_CONSULT='atlas.studio.testConsultant';
let sandboxSupported=false; // bootstrap.studioSandbox === true (verified admins); false until the bootstrap has answered, and for any server that does not send it
let resync=()=>{}; // set to the panel's sync() once the panel exists: the bootstrap answer can arrive after the first paint
const SANDBOX_OFF='Sandbox session not available yet (ATL-68)';
const NEED=3,SAMPLES={en:'Tell me about a project you led, and what you personally owned.',es:'Cuénteme sobre un proyecto que dirigió y qué hizo usted personalmente.'}; // synthetic text, 200 characters at most
const WHY={identity:'Who Atlas is, and that she has no tools.',story:'The evidence contract: what a good story needs.',reference:'Never ask for names, contact details or price.',situations:'How to handle sensitive moments.',memory:'How private memory is treated.',ending:'How the interview ends.',about:'What Atlas says about itself.',rule:'The Opp ID opening rule.',tail:'Closing server rules.',server_rules:'Server rules restated last on purpose.'};
const PACING=[['pacing.interviewMinutes','Interview minutes',8,15,1,true],['pacing.speakingMinutes','Speaking minutes',5,10,1,true],['pacing.earlyPause','Early pause (s)',0.5,1.2,0.05],['pacing.turnProbability','Turn probability',0.7,0.95,0.01],['pacing.endSilence','End silence (s)',0.8,2,0.1],['pacing.thinkingPause','Thinking pause (s)',1.5,4,0.1],['pacing.fillerWords','Filler words',6,30,1,true],['phases.depthFraction','Depth fraction of the time',0.4,0.7,0.01],['phases.closingLeftS','Closing starts with (s) left',120,300,1,true]];
const store={get(k){try{return sessionStorage.getItem(k);}catch{return null;}},set(k,v){try{sessionStorage.setItem(k,v);}catch{}},del(k){try{sessionStorage.removeItem(k);}catch{}}};
function h(tag,attrs,children){const n=document.createElement(tag);if(attrs)for(const [k,v] of Object.entries(attrs)){if(k==='text')n.textContent=v;else if(v!=null)n.setAttribute(k,v);}(children||[]).forEach(c=>n.append(c));return n;}
const A=()=>window.ATLAS_APP;
const api=(path,opts)=>{if(!A()?.libraryApi)return Promise.reject(Error('The library API is not on this page.'));return A().libraryApi(path,opts);};
const clone=x=>JSON.parse(JSON.stringify(x));
const getp=(o,p)=>p.split('.').reduce((a,k)=>a==null?a:a[k],o);
function setp(o,p,v){const ks=p.split('.'),last=ks.pop();let c=o;for(const k of ks){if(c[k]==null||typeof c[k]!=='object')c[k]={};c=c[k];}c[last]=v;}
const fmt=n=>Number(n).toLocaleString('en-US');
const dname=id=>'d-'+String(id).slice(0,4);
const when=s=>String(s||'').slice(0,10);
const idOf=p=>'sf-'+p.replace(/[^a-z0-9]+/gi,'-');
/* Motion cues (ATL-78): restart a CSS animation class and drop it on animationend. The red border and the message text stay; the shake only adds movement. */
function replay(node,cls){node.classList.remove(cls);void node.offsetWidth;node.classList.add(cls);node.addEventListener('animationend',()=>node.classList.remove(cls),{once:true});}
function flag(control){if(!control)return;control.classList.add('studio-invalid');replay(control,'studio-shake');control.addEventListener('input',()=>control.classList.remove('studio-invalid'),{once:true});}
const nice=k=>k.replace(/_/g,' ').replace(/^./,c=>c.toUpperCase());

/* ---- the Studio test banner on the voice view (set by Try live) ---- */
function syncTestBanner(){
 const id=store.get(TEST_DRAFT);let el=document.getElementById('studioTestBanner');
 if(!sandboxSupported){store.del(TEST_DRAFT);store.del(TEST_CONSULT);if(el)el.remove();return;} // a stale key from an older page must not draw a banner that nothing honours
 if(!id||!/^[0-9a-f]{32}$/.test(id)){if(el)el.remove();return;}
 const text='STUDIO TEST · draft '+dname(id)+' · not saved to any project';
 if(!el){const leave=h('button',{type:'button',class:'btn',text:'Leave test'});leave.addEventListener('click',()=>{store.del(TEST_DRAFT);store.del(TEST_CONSULT);syncTestBanner();});
  el=h('p',{id:'studioTestBanner',class:'studio-test-banner',role:'status'});el.append(document.createTextNode(text),leave);const main=document.querySelector('main');if(main)main.prepend(el);}
 else if(el.firstChild)el.firstChild.textContent=text;
}
window.addEventListener('atlas-context',syncTestBanner);syncTestBanner();
try{const A0=window.ATLAS_APP;if(A0&&A0.bootInfo)Promise.resolve(A0.bootInfo()).then(b=>{sandboxSupported=!!b&&b.studioSandbox===true;syncTestBanner();resync();},()=>{});}catch{}

/* ---- Interaction Studio ---- */
function createStudio(){
 const aiLive=window.AtlasAiUI?window.AtlasAiUI.live():null; // ATL-130 Try live panel (ai-ui.js); null in a build without it
 let boot={},ov=null,v0=null,activeCfg=null,draft=null,view=initialStudio(),issues={errors:[],warnings:[]},preview=null,evalRes=null,publishIssues=[],simEarlier=[],loadedOnce=false,audioCtx=null;
 const slots=new Map(),el={};
 const root=h('div',{class:'studio'});
 const frozen=()=>boot.aiOff?'AI is paused on this deployment, so the Studio is read-only.':boot.readOnly?'This deployment is read-only, so the Studio cannot change anything.':'';
 const step=ev=>{const r=studioTransition(view,ev);if(!r.ok){try{console.warn(JSON.stringify(r.rejection));}catch{}return false;}view=r.state;return true;};
 const talkers=()=>(ov&&ov.allowlists&&ov.allowlists.talkers)||[];
 const modelBlocked=()=>!!draft&&talkers().some(t=>t.id===getp(draft.data,'talker.model')&&t.status==='sandbox_only');
 const audioChanged=()=>!!draft&&!!activeCfg&&audioPathChanged(activeCfg.data,draft.data);
 const sandboxRuns=()=>Number(draft&&draft.sandboxRuns)||0;
 const sandboxOk=()=>!audioChanged()||sandboxRuns()>=NEED;
 const busy=()=>['saving','validating','evaluating','publishing'].includes(view.status);
 const unsaved=()=>!!draft&&(view.status==='dirty'||(view.status==='error'&&view.resume==='dirty'));
 function ask(trigger,title,message,onYes){const d=document.getElementById('confirmDialog');const back=()=>{if(d)d.removeEventListener('close',back);setTimeout(()=>{if(trigger&&trigger.isConnected)trigger.focus();},0);};if(d)d.addEventListener('close',back);A().confirm(title,message,onYes);}
 const msg=(text,kind)=>{el.msg.replaceChildren();if(text)el.msg.append(h('p',{class:kind==='error'?'studio-error':'tiny',text}));};
 function failure(type,e){
  step({type,message:e&&e.message?e.message:'The request failed.'});
  if(e&&e.data&&Array.isArray(e.data.errors)){issues={errors:e.data.errors,warnings:e.data.warnings||[]};paintIssues();}
  paintError();sync();
 }
 function paintError(){el.error.replaceChildren();if(view.status!=='error'||!view.error)return;
  const dismiss=h('button',{type:'button',class:'btn',text:'Dismiss'});dismiss.addEventListener('click',()=>{const r=step({type:'dismiss'});if(!r)return;paintError();sync();if(view.status==='loading')paintAll();});
  el.error.append(h('p',{class:'studio-error',text:view.error.message||'That did not work.'}),dismiss);}

  /* -- fields -- */
 function issueSlot(path){let p=path;while(p){if(slots.has(p))return slots.get(p);const i=p.lastIndexOf('.');p=i<0?'':p.slice(0,i);}return null;}
 function paintIssues(){
  for(const s of slots.values())s.replaceChildren();
  root.querySelectorAll('.studio-invalid').forEach(n=>n.classList.remove('studio-invalid'));
  const loose=[];
  const put=(i,cls)=>{const s=issueSlot(i.path||'');const line=h('p',{class:cls,text:(i.path&&!s?i.path+': ':'')+i.msg});if(s)s.append(line);else loose.push(line);if(s&&cls==='studio-error')flag(s.parentNode.querySelector('textarea,select,input'));};
  for(const i of issues.errors)put(i,'studio-error');for(const i of issues.warnings)put(i,'studio-warn');
  el.issues.replaceChildren(...loose);
 }
 function edited(){if(view.status==='error'&&view.resume&&view.resume!=='loading'){step({type:'dismiss'});paintError();}step({type:'edit'});evalRes=null;paintEval();sync();}
 function textBox(path,label,{max,rows=3,line=false}){
  const id=idOf(path),box=line?h('input',{type:'text',id,'data-path':path}):h('textarea',{id,rows:String(rows),'data-path':path});
  box.value=String(getp(draft.data,path)??'');
  const counter=h('span',{class:'studio-counter','data-counter':path}),err=h('div',{class:'studio-issue'});slots.set(path,err);
  const count=()=>{const n=Array.from(box.value).length;counter.textContent=fmt(n)+' / '+fmt(max);counter.className='studio-counter'+(n>max?' red':n>=max*0.9?' amber':'');};
  box.addEventListener('input',()=>{setp(draft.data,path,box.value);count();edited();});count();
  return h('div',{class:'field'},[h('label',{for:id,text:label}),box,counter,err]);
 }
 function slider(path,label,min,max,stepv,int){
  const id=idOf(path),cur=getp(draft.data,path),v0v=v0?getp(v0.data,path):null;
  const range=h('input',{type:'range',id,min:String(min),max:String(max),step:String(stepv),'data-path':path,'aria-label':label}),num=h('input',{type:'number',min:String(min),max:String(max),step:String(stepv),'data-path':path,'aria-label':label+' (number)'});
  range.value=num.value=String(cur);const err=h('div',{class:'studio-issue'});slots.set(path,err);
  const put=v=>{setp(draft.data,path,v);edited();};
  range.addEventListener('input',()=>{num.value=range.value;put(Number(range.value));});
  num.addEventListener('input',()=>{range.value=num.value;put(num.value===''?null:Number(num.value));});
  return h('div',{class:'field studio-slider'},[h('label',{for:id,text:label}),h('div',{class:'studio-slider-row'},[range,num]),h('span',{class:'tiny muted',text:min+' to '+max+(int?' (whole number)':'')+(v0v!=null?' · v0: '+v0v:'')}),err]);
 }
 function selectBox(path,label,options,hint){
  const id=idOf(path),sel=h('select',{id,'data-path':path});
  for(const o of options){const opt=h('option',{value:o.value,text:o.text});if(o.dim)opt.className='muted';sel.append(opt);}
  sel.value=String(getp(draft.data,path));const err=h('div',{class:'studio-issue'});slots.set(path,err);
  const note=h('span',{class:'tiny muted'});const upd=()=>{note.textContent=hint?hint(sel.value):'';};upd();
  sel.addEventListener('change',()=>{setp(draft.data,path,sel.value);upd();edited();});
  return {box:h('div',{class:'field'},[h('label',{for:id,text:label}),sel,note,err]),sel};
 }
 function radios(path,label,options){
  const wrap=h('fieldset',{class:'field studio-radios'},[h('legend',{text:label})]),err=h('div',{class:'studio-issue'});slots.set(path,err);
  for(const o of options){const r=h('input',{type:'radio',name:idOf(path),value:o.value,'data-path':path});r.checked=getp(draft.data,path)===o.value;r.addEventListener('change',()=>{if(r.checked){setp(draft.data,path,o.value);edited();}});wrap.append(h('label',{class:'studio-radio'},[r,h('span',{text:' '+o.text})]));}
  wrap.append(err);return wrap;
 }
 function words(lang){
  const path='acknowledgements.words.'+lang,id=idOf(path),box=h('input',{type:'text',id,'data-path':path,placeholder:'comma separated'});
  box.value=(getp(draft.data,path)||[]).join(', ');const chips=h('span',{class:'studio-chips'}),err=h('div',{class:'studio-issue'});slots.set(path,err);
  const paint=()=>{chips.replaceChildren(...(getp(draft.data,path)||[]).map(w=>h('span',{class:'pill',text:w})));};
  box.addEventListener('input',()=>{setp(draft.data,path,box.value.split(',').map(x=>x.trim()).filter(Boolean));paint();edited();});paint();
  return h('div',{class:'field'},[h('label',{for:id,text:'Acknowledgements ('+lang+', up to 6 of 24 characters)'}),box,chips,err]);
 }
 function questionRow(key){
  const q=draft.data.questions[key],row=h('div',{class:'studio-q'}),alts=h('div'),add=h('button',{type:'button',class:'btn',text:'Add alternate'});
  const paintAlts=()=>{for(const k of [...slots.keys()])if(k.startsWith('questions.'+key+'.alternates'))slots.delete(k);alts.replaceChildren();
   q.alternates.forEach((_,i)=>{const rm=h('button',{type:'button',class:'btn',text:'Remove',title:'Remove alternate '+(i+1),'aria-label':'Remove alternate '+(i+1)});
    rm.addEventListener('click',()=>{q.alternates.splice(i,1);paintAlts();edited();});
    alts.append(h('div',{class:'studio-alt'},[textBox('questions.'+key+'.alternates.'+i,'Alternate '+(i+1),{max:160,line:true}),rm]));});
   add.disabled=q.alternates.length>=3;};
  add.addEventListener('click',()=>{if(q.alternates.length>=3)return;q.alternates.push('');paintAlts();edited();});
  row.append(h('h4',{text:nice(key)}),textBox('questions.'+key+'.primary','Question',{max:160,line:true}),alts,add);paintAlts();return row;
 }
 function audition(lang,btn,status){
  return async()=>{const voice=getp(draft.data,'voice.'+lang);btn.disabled=true;btn.textContent='Loading…';status.textContent='';
   try{
    const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),15000); // the server gives up after 10 s
    let buf;
    try{
     const b=await A().bootInfo(); // the CSRF token; the route refuses a POST without it
     const r=await window.AtlasAuth.fetch('/api/studio/audition',{method:'POST',headers:{'Content-Type':'application/json','X-Atlas-CSRF':b.csrf},body:JSON.stringify({voice,text:SAMPLES[lang]}),signal:ctl.signal});
     if(!r.ok){const d=await r.json().catch(()=>({}));throw Error(d.error||'The sample could not be made.');}
     buf=await r.arrayBuffer();
    }catch(e){throw e&&e.name==='AbortError'?Error('The sample took too long. Try again.'):e;}finally{clearTimeout(timer);}
    const n=buf.byteLength>>1;if(n<2)throw Error('The sample was empty.');
    const AC=window.AudioContext||window.webkitAudioContext;if(!AC)throw Error('This browser cannot play the sample.');
    audioCtx=audioCtx||new AC();await audioCtx.resume();
    const dv=new DataView(buf),ab=audioCtx.createBuffer(1,n,24000),ch=ab.getChannelData(0);for(let i=0;i<n;i++)ch[i]=dv.getInt16(i*2,true)/32768; // server PCM: 24 kHz, 16-bit, little endian
    const src=audioCtx.createBufferSource();src.buffer=ab;src.connect(audioCtx.destination);src.start();status.textContent='Playing the sample.';
   }catch(e){status.textContent=e.message||'The sample could not be played.';}
   btn.disabled=false;btn.textContent='Audition';};
 }
 function voices(){
  const wrap=h('div',{id:'studioVoices'},[h('h3',{text:'Voice'}),h('p',{class:'tiny muted',text:'Sample, synthetic text. Nothing plays until you press Audition.'})]);
  for(const lang of ['en','es']){
   const list=(ov.allowlists.voices&&ov.allowlists.voices[lang])||[];
   const {box}=selectBox('voice.'+lang,lang==='en'?'English voice':'Spanish voice',list.map(v=>({value:v,text:v})));
   const btn=h('button',{type:'button',class:'btn',id:'audition-'+lang,text:'Audition'}),status=h('span',{class:'tiny',id:'audition-'+lang+'-status',role:'status'});
   btn.addEventListener('click',audition(lang,btn,status));wrap.append(h('div',{class:'studio-voice-row'},[box,btn,status]));
  }
  const sOn=h('input',{type:'checkbox',id:'voice-streaming','data-path':'voice.streaming'});sOn.checked=getp(draft.data,'voice.streaming')===true;
  sOn.addEventListener('change',()=>{setp(draft.data,'voice.streaming',sOn.checked);edited();});const sErr=h('div',{class:'studio-issue'});slots.set('voice.streaming',sErr);
  wrap.append(h('div',{class:'field'},[h('label',{class:'studio-radio'},[sOn,h('span',{text:' Stream speech as it is synthesised (sandbox first)'})]),h('span',{class:'tiny muted',text:'Changing this needs the sandbox runs before it can be published. Off: each phrase plays once it is fully made.'}),sErr]));
  return wrap;
 }
 function buildForm(){
  slots.clear();
  const d=draft.data,form=h('fieldset',{class:'studio-form'});el.form=form;
  const sec=(title,...kids)=>h('section',{class:'studio-sec'},[h('h3',{text:title}),...kids]);
  form.append(
   sec('Persona and tone',textBox('persona.style','How Atlas speaks',{max:1500,rows:6}),textBox('persona.challenge','Probing style',{max:1200,rows:5}),textBox('persona.situations','Extra situations (one per line, before the locked ones)',{max:800,rows:3})),
   personalitySec(),sec('Interview phases',textBox('phases.order','Order of the interview (use {interview_minutes} for the length)',{max:1500,rows:6})),
   sec('Opening',textBox('opening.invitation','Opening invitation',{max:600,rows:4}),
    h('details',{open:'open'},[h('summary',{text:'Greetings, one per language'}),...LANGS.map(l=>textBox('greetings.'+l,'Greeting ('+l+')',{max:160,line:true}))]),
    h('details',{open:'open'},[h('summary',{text:'Welcome back, one per language'}),...LANGS.map(l=>textBox('welcomeBack.'+l,'Welcome back ('+l+')',{max:160,line:true}))])));
  const ackOn=h('input',{type:'checkbox',id:idOf('acknowledgements.enabled'),'data-path':'acknowledgements.enabled'});ackOn.checked=d.acknowledgements.enabled===true;
  ackOn.addEventListener('change',()=>{setp(draft.data,'acknowledgements.enabled',ackOn.checked);edited();});
  form.append(sec('Acknowledgements',h('label',{class:'studio-radio'},[ackOn,h('span',{text:' Say a short acknowledgement while thinking'})]),...LANGS.map(words)));
  const qs=h('div',{id:'studioQuestions'});for(const key of Object.keys(d.questions))qs.append(questionRow(key));
  form.append(sec('Question bank',h('p',{class:'tiny muted',text:'12 fields. One primary question and up to 3 alternates each, exactly one question mark.'}),qs));
  form.append(sec('Pacing',h('div',{class:'studio-grid'},PACING.map(p=>slider(...p)))));
  const ids=talkers();
  form.append(h('section',{class:'studio-sec'},[voices()]));
  const model=selectBox('talker.model','Talker model',ids.map(t=>({value:t.id,text:t.id+(t.status==='default'?' (default)':t.status==='sandbox_only'?' (sandbox only, cannot be published)':''),dim:t.status==='sandbox_only'})),v=>ids.some(t=>t.id===v&&t.status==='sandbox_only')?'Sandbox only: it can be tried live but not published.':'');
  form.append(sec('Talker',model.box,h('div',{class:'studio-grid'},[slider('talker.temperature','Temperature',0.2,0.9,0.05),slider('talker.maxTokens','Max tokens',120,400,1,true)])));
  const lang=radios('language.mode','Language',[{value:'follow',text:'Follow the consultant'},{value:'stay',text:'Stay in the session language'}]);
  const eng=radios('turnEngine','Turn engine',[{value:'classic',text:'Classic'},{value:'flux-en',text:'Flux, English (sandbox)'}]);eng.id='studioTurnEngine';
  form.append(sec('Language and turns',lang,eng));
  form.disabled=!!frozen();
  return form;
 }

  /* -- personality and skills (ATL-115): dials as segmented radio groups, skills as interview techniques that switch on and off. Built-ins are read-only (copy to customise);
        custom skills edit in place on the draft paths, so counters and the server's inline errors work like every other field. A skill is never an action. -- */
 const lib=()=>(ov&&ov.library)||{skills:[],dials:{},presets:[],limits:{skills:12},scenarios:{base:8,personality:3}};
 const DIAL_LABELS=[['challenge','Challenge'],['warmth','Warmth'],['directness','Directness'],['pace','Pace'],['humour','Humour']];
 const DIAL_START={challenge:'balanced',warmth:'medium',directness:'clear',pace:'steady',humour:'none'};
 const openSkills=new Set();
 const skillRows=()=>Array.isArray(draft&&draft.data.skills)?draft.data.skills:[];
 const builtinOf=id=>lib().skills.find(x=>x.id===id);
 const evalCount=()=>{const n=lib().scenarios||{base:8,personality:3};return n.base+(draft&&(draft.data.personality||skillRows().some(x=>x&&x.enabled===true))?n.personality:0);};
 function freeId(){const used=new Set(skillRows().map(x=>x&&x.id));let n=1;while(used.has('custom-'+n))n++;return 'custom-'+n;}
 function dialGroup(key,label){
  const path='personality.'+key,opts=lib().dials[key]||[],err=h('div',{class:'studio-issue'});slots.set(path,err);
  const wrap=h('fieldset',{class:'studio-seg field','data-dial':key},[h('legend',{text:label})]),row=h('div',{class:'studio-seg-opts'}),help=h('p',{class:'tiny muted','data-dial-help':key});
  const upd=()=>{const o=opts.find(x=>x.value===getp(draft.data,path));help.textContent=o?o.help:'';};
  for(const o of opts){const r=h('input',{type:'radio',name:idOf(path),value:o.value,'data-path':path});r.checked=getp(draft.data,path)===o.value;
   r.addEventListener('change',()=>{if(r.checked){setp(draft.data,path,o.value);upd();edited();}});row.append(h('label',{class:'studio-seg-opt'},[r,h('span',{text:o.label})]));}
  upd();wrap.append(row,help,err);return wrap;
 }
 function skillItem(x,i,real){
  const b=real&&x.builtin===true?builtinOf(x.id):null,src=real?(b||x):x,name=src.name||'(unnamed skill)',custom=real&&!b;
  const li=h('li',{class:'studio-skill','data-skill':real?x.id:x.id}),box=h('input',{type:'checkbox','data-path':'skills.'+i+'.enabled','aria-label':'Use the skill '+name});
  box.checked=real&&x.enabled===true;
  box.addEventListener('change',()=>{
   if(real){x.enabled=box.checked;edited();paintSkillCount();return;}
   if(box.checked){draft.data.skills=skillRows().concat([{id:x.id,builtin:true,enabled:true}]);edited();paintPersonality();}
  });
  const head=h('div',{class:'studio-skill-head'},[h('label',{class:'studio-radio'},[box,h('span',{text:' '+name})]),h('span',{class:'pill',text:custom?'Custom':'Built in'})]);
  const rowErr=h('div',{class:'studio-issue'});if(real)slots.set('skills.'+i,rowErr);
  const kids=[head,h('p',{class:'tiny muted',text:'Use when: '+(src.when||'')})];
  if(!custom){
   kids.push(h('details',{},[h('summary',{text:'View the instructions'}),h('pre',{class:'studio-json',text:src.instructions})]));
   if(real){const copy=h('button',{type:'button',class:'btn',text:'Copy to customise','aria-label':'Copy the skill '+name+' to customise it'});
    copy.addEventListener('click',()=>{
     if(skillRows().length>=(lib().limits.skills||12)){msg('There is no room for another skill.','error');return;}
     const used=new Set(skillRows().map(r=>r&&r.id)),names=new Set(skillRows().map(r=>String((r&&(r.name||(builtinOf(r.id)||{}).name))||'').toLowerCase()));
     let id=x.id+'-copy',n=2;while(used.has(id))id=x.id+'-copy-'+(n++);
     let nm=(b.name+' (copy)').slice(0,40);for(let k=2;names.has(nm.toLowerCase());k++)nm=(b.name.slice(0,30)+' (copy '+k+')').slice(0,40);
     const row={id,name:nm,when:b.when,instructions:b.instructions,enabled:true};
     x.enabled=false;skillRows().splice(i+1,0,row);openSkills.add(id);edited();paintPersonality(sf('skills.'+(i+1)+'.name'));
     msg('Copied. The built-in is switched off so the copy replaces it.');
    });
    kids.push(h('div',{class:'studio-skill-actions'},[copy]));}
  }else{
   const edit=h('button',{type:'button',class:'btn','aria-expanded':openSkills.has(x.id)?'true':'false',text:openSkills.has(x.id)?'Done':'Edit','aria-label':(openSkills.has(x.id)?'Close the editor for ':'Edit the skill ')+name});
   const del=h('button',{type:'button',class:'btn',text:'Delete','aria-label':'Delete the skill '+name});
   edit.addEventListener('click',()=>{if(openSkills.has(x.id))openSkills.delete(x.id);else openSkills.add(x.id);paintPersonality();});
   del.addEventListener('click',()=>ask({get isConnected(){return !!el.addSkill&&el.addSkill.isConnected;},focus(){if(el.addSkill)el.addSkill.focus();}},'Delete this skill?','"'+name+'" is removed from this draft. Published versions are not affected.',()=>{
    skillRows().splice(i,1);openSkills.delete(x.id);if(!skillRows().length)delete draft.data.skills;edited();paintPersonality();if(el.addSkill)el.addSkill.focus();}));
   kids.push(h('div',{class:'studio-skill-actions'},[edit,del]));
   if(openSkills.has(x.id))kids.push(h('div',{class:'studio-skill-edit'},[textBox('skills.'+i+'.name','Name',{max:40,line:true}),textBox('skills.'+i+'.when','When to use it',{max:200,rows:2}),textBox('skills.'+i+'.instructions','Instructions',{max:600,rows:4})]));
  }
  kids.push(rowErr);li.append(...kids);return li;
 }
 const sf=path=>'#'+idOf(path);
 function paintSkillCount(){if(el.skillCount){const on=skillRows().filter(x=>x&&x.enabled===true).length;el.skillCount.textContent='Skills ('+on+' on, '+skillRows().length+' of '+(lib().limits.skills||12)+' used)';}if(el.evaluate)el.evaluate.textContent='Run evaluation · '+evalCount()+' scenarios';}
 function paintPersonality(focusSel){
  for(const k of [...slots.keys()])if(k==='personality'||k==='skills'||k.startsWith('personality.')||k.startsWith('skills.'))slots.delete(k);
  const L=lib(),max=L.limits.skills||12,have=draft.data.personality&&typeof draft.data.personality==='object';
  const kids=[h('h3',{text:'Personality and skills'}),h('p',{class:'tiny muted',text:'How firmly and warmly Atlas interviews, and the interview techniques she uses. None of this gives her new powers: she still cannot record, publish, approve or grant access, and she never pressures anyone to share what they cannot.'})];
  const perr=h('div',{class:'studio-issue'});slots.set('personality',perr);
  if(have){
   const wrap=h('div',{id:'studioDials'});for(const [k,label] of DIAL_LABELS)wrap.append(dialGroup(k,label));
   const off=h('button',{type:'button',class:'btn',id:'studioPersonalityOff',text:'Remove personality (back to today)'});
   off.addEventListener('click',()=>{delete draft.data.personality;edited();paintPersonality();if(el.personalityOn)el.personalityOn.focus();});
   kids.push(wrap,off,perr);
  }else{
   const on=h('button',{type:'button',class:'btn',id:'studioPersonalityOn',text:'Set a personality'});el.personalityOn=on;
   on.addEventListener('click',()=>{draft.data.personality=clone(DIAL_START);edited();paintPersonality('input[name="'+idOf('personality.challenge')+'"]:checked');});
   kids.push(h('p',{class:'tiny'},[document.createTextNode('No personality set: Atlas behaves exactly as today. ')]),on,perr);
  }
  el.skillCount=h('h4',{id:'studioSkillCount',role:'status'});
  const list=h('ul',{class:'studio-skills',id:'studioSkills'}),have2=new Set(skillRows().map(x=>x&&x.id));
  skillRows().forEach((x,i)=>{if(x&&typeof x==='object')list.append(skillItem(x,i,true));});
  for(const b of L.skills)if(!have2.has(b.id))list.append(skillItem({id:b.id,name:b.name,when:b.when,instructions:b.instructions,builtinRef:true},skillRows().length,false));
  const serr=h('div',{class:'studio-issue'});slots.set('skills',serr);
  el.addSkill=h('button',{type:'button',class:'btn',id:'studioAddSkill',text:'Add a skill'});el.addSkill.disabled=skillRows().length>=max;
  el.addSkill.addEventListener('click',()=>{if(skillRows().length>=max)return;const id=freeId();draft.data.skills=skillRows().concat([{id,name:'',when:'',instructions:'',enabled:true}]);openSkills.add(id);edited();paintPersonality(sf('skills.'+(skillRows().length-1)+'.name'));});
  kids.push(el.skillCount,h('p',{class:'tiny muted',text:'Interview techniques only. Built-in skills are read-only: copy one to change it. Switch a skill off to leave it out of the prompt.'}),list,serr,el.addSkill);
  el.pbox.replaceChildren(...kids);paintSkillCount();paintIssues();
  if(focusSel){const t=el.pbox.querySelector(focusSel);if(t)t.focus();}
 }
 function personalitySec(){el.pbox=h('section',{class:'studio-sec',id:'studioPersonality'});paintPersonality();return el.pbox;}

  /* -- preview, simulate, evaluation -- */
 function parts(list){
  const out=[];let run=null;
  for(const p of list||[]){
   if(p.locked){if(run)run.text+=p.text;else{run={locked:true,key:p.key,text:p.text};out.push(run);}}
   else{run=null;out.push({locked:false,key:p.key,text:p.text});}
  }
  return out.map(p=>p.locked
   ?h('div',{class:'studio-locked'},[h('p',{class:'tiny'},[h('span',{class:'pill',text:'Locked'}),document.createTextNode(' '+(WHY[p.key]||'A server rule that always applies.'))]),h('pre',{text:p.text})])
   :h('div',{class:'studio-editable'},[h('p',{class:'tiny',text:'Editable: '+p.key}),h('pre',{text:p.text})]));
 }
 function paintPreview(){
  el.preview.replaceChildren(h('h2',{text:'Assembled prompt (read-only)'}));
  if(!preview){el.preview.append(h('p',{class:'tiny muted',text:'Validate the draft to see the prompt exactly as Atlas will get it. Locked blocks are the guardrails that always apply.'}));return;}
  el.preview.append(...parts(preview.parts),h('h3',{text:'Opening'}),...parts(preview.openingParts));
 }
 function paintEval(){
  el.evalOut.replaceChildren();if(!evalRes)return;
  el.evalOut.append(h('p',{class:evalRes.passed?'tiny':'studio-error',text:'Evaluation: '+evalRes.passedCount+' of '+evalRes.scenarios+' scenarios passed'+(evalRes.failed&&evalRes.failed.length?'. Failed: '+evalRes.failed.join(', ')+'.':'.')}));
 }
 function simPanel(){
  const wrap=h('div',{class:'panel',id:'studioSim'},[h('h2',{text:'Simulate a turn'}),h('p',{class:'tiny muted',text:'Synthetic text only. This runs the saved draft against the talker model.'})]);
  const list=h('div'),text=h('textarea',{id:'studioSimText',rows:'3','aria-label':'What the consultant says'}),lang=h('select',{id:'studioSimLang','aria-label':'Consultant language'});
  for(const l of LANGS)lang.append(h('option',{value:l,text:l}));
  const addTurn=h('button',{type:'button',class:'btn',text:'Add an earlier turn'}),run=h('button',{type:'button',class:'btn',id:'studioSimRun',text:'Run'}),out=h('div',{id:'studioSimResult',role:'status','aria-live':'polite'}),hint=h('p',{class:'tiny muted',id:'studioSimHint'});
  const paintList=()=>{list.replaceChildren(...simEarlier.map((t,i)=>{const role=h('select',{'aria-label':'Earlier turn '+(i+1)+' speaker'},[h('option',{value:'assistant',text:'Atlas'}),h('option',{value:'user',text:'Consultant'})]);role.value=t.role;role.addEventListener('change',()=>{t.role=role.value;});
   const tx=h('input',{type:'text','aria-label':'Earlier turn '+(i+1)});tx.value=t.text;tx.addEventListener('input',()=>{t.text=tx.value;});
   const rm=h('button',{type:'button',class:'btn',text:'Remove','aria-label':'Remove earlier turn '+(i+1)});rm.addEventListener('click',()=>{simEarlier.splice(i,1);paintList();});return h('div',{class:'studio-alt'},[role,tx,rm]);}));addTurn.disabled=simEarlier.length>=19;};
  addTurn.addEventListener('click',()=>{simEarlier.push({role:'assistant',text:''});paintList();});
  text.addEventListener('input',sync);
  run.addEventListener('click',async()=>{
   const turns=[...simEarlier.filter(t=>t.text.trim()).map(t=>({role:t.role,text:t.text})),{role:'user',text:text.value}];
   const d=draft;run.disabled=true;out.replaceChildren(h('p',{text:'Running…'}));
   try{const body={turns};if(lang.value!=='en')body.language=lang.value;const r=await api('/admin/studio/drafts/'+d.id+'/simulate',{method:'POST',body});
    if(draft!==d)return; // another draft is open now: this answer is not about it
    out.replaceChildren(h('p',{class:'studio-reply',text:r.reply||'(no reply)'}),h('ul',{class:'studio-checks'},(r.checks||[]).map(c=>h('li',{text:(c.ok?'✓ ':'✗ ')+c.id}))));
   }catch(e){if(draft!==d)return;out.replaceChildren(h('p',{class:'studio-error',text:e.message||'The simulation failed.'}));}
   sync();});
  paintList();wrap.append(list,addTurn,h('label',{for:'studioSimText',text:'Consultant says'}),text,h('label',{for:'studioSimLang',text:'Language'}),lang,run,hint,out);
  el.sim={text,run,hint};return wrap;
 }

  /* -- actions -- */
 const statusText=()=>{const s=view.status;return s==='dirty'?'unsaved ●':s==='saving'?'Saving…':s==='saved'?'Saved':s==='validating'?'Validating…':s==='validated'?'Valid':s==='evaluating'?'Running the evaluation…':s==='evaluated'||s==='publishable'?'Evaluated':s==='publishing'?'Publishing…':s==='published'?'Published':s==='error'?'Needs attention':'';};
 function sync(){
  const st=view.status,has=!!draft,off=!!frozen(),isBusy=busy();
  if(el.form)el.form.disabled=off||isBusy||st==='published';
  if(el.newBtn)el.newBtn.disabled=off||isBusy;if(el.openBtn)el.openBtn.disabled=off||isBusy;for(const b of (el.presetBtns||[]))b.disabled=off||isBusy;
  if(!el.save)return;
  if(el.status)el.status.textContent=has?'Draft '+dname(draft.id)+' (from v'+draft.baseVersion+') · '+statusText():'No draft open.';
  el.save.disabled=off||st!=='dirty';
  el.validate.disabled=off||!has||!['dirty','idle','saved','validated','evaluated','publishable'].includes(st);
  el.evaluate.disabled=off||!['validated','evaluated','publishable'].includes(st);
  el.evaluate.textContent='Run evaluation · '+evalCount()+' scenarios';
  el.publish.disabled=off||!canPublish(view)||modelBlocked()||publishIssues.length>0;
  el.discard.disabled=off||!has||isBusy||st==='published'||st==='loading';
  // ATL-130: when the server sends no studioSandbox flag (no draft sandbox), Try live opens the provider sandbox panel when a usable provider key exists.
  const aiReady=!sandboxSupported&&!!aiLive&&aiLive.ready;
  el.tryLive.textContent=sandboxSupported||aiReady?'Try live ▶':SANDBOX_OFF;el.consult.disabled=!sandboxSupported;
  el.tryLive.disabled=sandboxSupported?(off||!has||!['idle','saved','validated','evaluated','publishable'].includes(st)):(off||!aiReady);
  // With the draft sandbox the Try live button above is taken, so the ATL-130 provider panel gets its own control (hidden when Try live already serves it).
  el.tryProvider.hidden=!(sandboxSupported&&aiLive);el.tryProvider.disabled=off||!(aiLive&&aiLive.ready);
  el.note.disabled=off||!has;
  const items=has?gateChecklist(view,{audioChanged:audioChanged(),sandboxRuns:sandboxRuns(),sandboxNeeded:NEED}):[];
  if(has&&modelBlocked())items.push({id:'model',ok:false,text:'The talker model is sandbox only and cannot be published'});
  if(has)for(const e of publishIssues)items.push({id:'publish-check',ok:false,text:(e.path?e.path+': ':'')+(e.msg||'Not publishable')});
  el.gate.replaceChildren(...items.map(i=>h('li',{class:i.ok?'ok':'no',text:(i.ok?'✓ ':'✗ ')+i.text})));
  if(el.sim){const dirty=!has||['dirty','saving','loading','published','error'].includes(st);el.sim.run.disabled=off||dirty||!el.sim.text.value.trim();el.sim.hint.textContent=has&&st==='dirty'?'Save the draft first: the simulation runs the saved draft.':'';}
 }
 async function save(){
  if(!step({type:'save'}))return false;sync();const d=draft;
  try{const r=await api('/admin/studio/drafts/'+d.id,{method:'POST',body:{data:d.data,expectedHash:d.hash}});
   if(draft!==d)return false;
   draft.hash=r.hash;draft.evalCurrent=r.evalCurrent===true;draft.evalPassed=r.evalPassed===true;draft.sandboxRuns=r.sandboxRuns??draft.sandboxRuns;
   issues={errors:[],warnings:r.warnings||[]};step({type:'saved'});paintIssues();sync();return true;
  }catch(e){if(draft!==d)return false;failure('save_failed',e);return false;}
 }
 async function validate(){
  if(view.status==='dirty'&&!await save())return;
  if(!step({type:'validate'}))return;paintError();sync();const d=draft;
  try{const r=await api('/admin/studio/drafts/'+d.id+'/validate',{method:'POST',body:{}});
   if(draft!==d)return;
   // Second check with the publish rules, so sandbox-only voices and models show as blocking in the gate checklist (the plain check lets a sandbox draft be tried and evaluated).
   const pub=r.errors&&r.errors.length?null:await api('/admin/studio/drafts/'+d.id+'/validate',{method:'POST',body:{forPublish:true}});
   if(draft!==d)return;
   publishIssues=pub?(pub.errors||[]):[];
   issues={errors:r.errors||[],warnings:r.warnings||[]};preview=r.preview||null;const ok=issues.errors.length===0;
   step({type:'validated',ok,evalCurrent:ok&&draft.evalCurrent&&draft.evalPassed,sandboxOk:sandboxOk()});paintIssues();paintPreview();sync();
  }catch(e){if(draft!==d)return;failure('validate_failed',e);}
 }
 async function evaluate(){
  if(!step({type:'evaluate'}))return;paintError();sync();const d=draft;
  try{const r=await api('/admin/studio/drafts/'+d.id+'/eval',{method:'POST',body:{}});
   if(draft!==d)return;
   evalRes=r;draft.evalCurrent=true;draft.evalPassed=r.passed===true;step({type:'evaluated',passed:r.passed===true,sandboxOk:sandboxOk()});paintEval();sync();
  }catch(e){if(draft!==d)return;failure('eval_failed',e);}
 }
 async function publish(){
  const note=el.note.value.trim();
  if(!note||Array.from(note).length>200){msg(!note?'Add a note for the history before publishing.':'The note is at most 200 characters.','error');flag(el.note);el.note.focus();return;}
  msg('');const d=draft;
  // The diff is against the version that is active now, read fresh, not the one loaded when the page opened.
  try{const o=await api('/admin/studio');const a=await api('/admin/studio/versions/'+o.active.version);if(draft!==d)return;ov=o;activeCfg=a;}
  catch(e){if(draft===d)msg(e.message||'The active version could not be read, so the change cannot be summarised.','error');return;}
  const text=diffSummary(activeCfg.data,d.data)+' Note: '+note+'. This goes live for every new interview.';
  ask(el.publish,'Publish this version?',text,async()=>{
   if(draft!==d||!step({type:'publish'}))return;sync();let r;
   try{r=await api('/admin/studio/drafts/'+d.id+'/publish',{method:'POST',body:{expectedHash:d.hash,note}});}
   catch(e){if(draft!==d)return;failure('publish_failed',e);return;}
   if(draft!==d)return;
   step({type:'published'});sync();msg('Version '+r.version+' is now active. It takes effect on the next interview; interviews in progress keep their version.');
   // The publish succeeded. A failed refresh must not be reported as a failed publish.
   try{await refresh();}catch(e){msg('Version '+r.version+' is now active. Reload to see the updated history.');}
  });
 }
 function discard(){
  const d=draft;
  ask(el.discard,'Discard this draft?','The draft is closed and cannot be edited again. Published versions are not affected.',async()=>{
   if(draft!==d||busy())return;
   try{await api('/admin/studio/drafts/'+d.id+'/discard',{method:'POST',body:{}});if(draft!==d)return;draft=null;publishIssues=[];view=initialStudio();preview=null;evalRes=null;issues={errors:[],warnings:[]};await refresh();paintAll();}
   catch(e){msg(e.message||'The draft could not be discarded.','error');}
  });
 }
 function tryLive(){
  if(!sandboxSupported){if(aiLive&&aiLive.ready)aiLive.open();return;} // ATL-130 provider sandbox; with the flag, the ATL-68 draft sandbox below
  if(!draft)return;
  store.set(TEST_DRAFT,draft.id);store.set(TEST_CONSULT,el.consult.checked?'1':'0');syncTestBanner();A().switchView('interview');
 }

  /* -- loading and the page chrome -- */
 async function refresh(){
  ov=await api('/admin/studio');
  const [a,z]=await Promise.all([api('/admin/studio/versions/'+ov.active.version),ov.active.version===0?null:api('/admin/studio/versions/0')]);
  activeCfg=a;v0=z||a;paintTop();paintHistory();
 }
 async function openDraft(view0){ // view0: a draft view with data
  if(view.status!=='loading'&&!step({type:'reload'}))view=initialStudio();
  draft={id:view0.id,baseVersion:view0.baseVersion,hash:view0.hash,data:clone(view0.data),evalCurrent:view0.evalCurrent===true,evalPassed:view0.evalPassed===true,sandboxRuns:view0.sandboxRuns};
  preview=null;evalRes=null;publishIssues=[];issues={errors:[],warnings:view0.warnings||[]};simEarlier=[];
  step({type:'loaded'});paintAll();paintIssues();
 }
 async function newDraft(preset){
  if(busy())return;
  if(unsaved()){msg('Save or discard the open draft first. Unsaved edits would be lost.','error');return;}
  const d=draft;el.newBtn.disabled=true;
  try{const r=await api('/admin/studio/drafts',{method:'POST',body:preset?{baseVersion:ov.active.version,preset:preset.id}:{baseVersion:ov.active.version}});if(draft!==d)return;await openDraft(r);if(preset)msg('Draft created from the '+preset.label+' preset. Validate and run the evaluation before publishing.');}
  catch(e){msg(e.message||'The draft could not be created.','error');}
  sync();
 }
 async function resume(id){
  if(busy())return;
  if(unsaved()){msg('Save or discard the open draft first. Unsaved edits would be lost.','error');return;}
  const d=draft;
  try{const r=await api('/admin/studio/drafts/'+id+'/runtime');const row=ov.drafts.find(x=>x.id===id)||{};if(draft!==d)return;await openDraft({id,baseVersion:row.baseVersion??0,hash:r.hash,data:r.data,evalCurrent:row.evalCurrent,evalPassed:row.evalPassed,sandboxRuns:row.sandboxRuns});}
  catch(e){msg(e.message||'The draft could not be opened.','error');}
 }
 function paintTop(){
  const a=ov.active,row=ov.versions.find(v=>v.version===a.version);
  el.banner.textContent=a.version===0?'Active: v0, the built-in default':'Active: v'+a.version+(row&&row.note?' "'+row.note+'"':'')+' · published '+when(a.setAt)+' by '+(a.setBy||'unknown');
  const sel=el.rbVersion;sel.replaceChildren();
  for(const v of [...ov.versions.map(x=>x.version),0])if(v!==a.version)sel.append(h('option',{value:String(v),text:v===0?'v0 (built-in default)':'v'+v}));
  el.rbGo.disabled=!!frozen()||!sel.options.length;
  el.newBtn.textContent='Create draft from v'+a.version;el.newBtn.disabled=!!frozen()||busy();
  el.presets.replaceChildren(...((ov.library&&ov.library.presets)||[]).map(pr=>{const b=h('button',{type:'button',class:'btn',id:'studioPreset-'+pr.id,'aria-label':'Start a draft from preset: '+pr.label+'. '+pr.description,text:'Start a draft from preset: '+pr.label});b.addEventListener('click',()=>newDraft(pr));return b;}));
  el.presetBtns=[...el.presets.children];for(const b of el.presetBtns)b.disabled=!!frozen()||busy();
  const open=(ov.drafts||[]).filter(d=>d.status==='open');
  el.resume.replaceChildren(...(open.length?[h('label',{for:'studioOpen',class:'tiny',text:'Open drafts'}),(()=>{const s=h('select',{id:'studioOpen'},open.map(d=>h('option',{value:d.id,text:dname(d.id)+' (from v'+d.baseVersion+')'})));return s;})(),(()=>{const b=h('button',{type:'button',class:'btn',id:'studioResume',text:'Open draft'});el.openBtn=b;b.disabled=!!frozen()||busy();b.addEventListener('click',()=>resume(document.getElementById('studioOpen').value));return b;})()]:[]));
 }
 function rollbackGo(){
  const reason=el.rbReason.value.trim(),version=Number(el.rbVersion.value);el.rbMsg.textContent='';
  if(!reason||Array.from(reason).length>200){el.rbMsg.textContent=!reason?'A reason is required.':'The reason is at most 200 characters.';el.rbMsg.className='studio-error';flag(el.rbReason);replay(el.rbMsg,'studio-pop');el.rbReason.focus();return;}
  ask(el.rbGo,'Roll back to '+(version===0?'v0':'v'+version)+'?','This takes effect on the next interview; interviews in progress keep their version. Reason: '+reason,async()=>{
   try{await api('/admin/studio/rollback',{method:'POST',body:{version,reason}});}
   catch(e){el.rbMsg.textContent=e.message||'The rollback failed.';el.rbMsg.className='studio-error';return;}
   el.rbReason.value='';
   try{await refresh();}
   catch(e){el.rbMsg.textContent='Rolled back to v'+version+'. Reload to see the new active version.';el.rbMsg.className='';}
  });
 }
 function paintHistory(){
  const out=[];
  for(const v of [...ov.versions,{version:0,author:'built in',note:'The default Atlas behaviour',createdAt:'',hash:ov.v0Hash}]){
   const view1=h('button',{type:'button',class:'btn',text:'View'}),roll=h('button',{type:'button',class:'btn',text:'Roll back to this'}),detail=h('div');
   roll.disabled=!!frozen()||v.version===ov.active.version;
   roll.addEventListener('click',()=>{el.rb.open=true;el.rbVersion.value=String(v.version);el.rbReason.focus();});
   view1.addEventListener('click',async()=>{try{const c=await api('/admin/studio/versions/'+v.version);const ev=c.eval;detail.replaceChildren(h('p',{class:'tiny',text:'Hash '+String(c.hash).slice(0,8)+(ev&&ev.scenarios?' · evaluation '+ev.passedCount+' of '+ev.scenarios:' · no stored evaluation')}),h('pre',{class:'studio-json',text:JSON.stringify(c.data,null,1)}));}catch(e){detail.replaceChildren(h('p',{class:'studio-error',text:e.message}));}});
   out.push(h('li',{},[h('strong',{text:'v'+v.version}),document.createTextNode(' · '+(v.author||'')+(v.createdAt?' · '+when(v.createdAt):'')+(v.note?' · '+v.note:'')+(v.hash?' · '+String(v.hash).slice(0,8):'')+(v.version===ov.active.version?' · active':'')),h('div',{class:'studio-row'},[view1,roll]),detail]));
  }
  el.history.replaceChildren(h('h2',{text:'History'}),h('ul',{class:'studio-history'},out));
 }
 function paintAll(){
  if(!draft){el.work.replaceChildren(h('p',{class:'tiny muted',text:'Open a draft, or start a new one from the active version, to edit.'}));el.actions.hidden=true;sync();return;}
  slots.clear();
  const form=buildForm(),left=h('div',{class:'studio-left'},[h('p',{id:'studioStatus',class:'studio-status',role:'status'}),form]);
  el.status=left.firstChild;
  el.work.replaceChildren(left,h('div',{class:'studio-right'},[el.preview,simPanel()]));
  el.actions.hidden=false;paintPreview();paintEval();paintIssues();sync();
 }
 function skeleton(){
  el.banner=h('p',{id:'studioBanner',class:'studio-banner',role:'status'});
  el.frozenBox=h('div',{id:'studioFrozen',role:'status'});
  el.newBtn=h('button',{type:'button',class:'btn primary',id:'studioNew',text:'Create draft'});el.newBtn.addEventListener('click',()=>newDraft());
  el.resume=h('span',{class:'studio-resume'});el.presets=h('span',{class:'studio-row'});
  el.rbVersion=h('select',{id:'studioRollbackVersion','aria-label':'Version to roll back to'});el.rbReason=h('input',{type:'text',id:'studioRollbackReason','aria-label':'Reason for the rollback (required)',placeholder:'Reason (required, up to 200 characters)'});
  el.rbGo=h('button',{type:'button',class:'btn',id:'studioRollbackGo',text:'Roll back…'});el.rbGo.addEventListener('click',rollbackGo);el.rbMsg=h('p',{class:'tiny',role:'status'});
  el.rb=h('details',{id:'studioRollback',class:'studio-rollback'},[h('summary',{text:'Roll back ▾'}),h('p',{class:'tiny muted',text:'Takes effect on the next interview; interviews in progress keep their version.'}),el.rbVersion,el.rbReason,el.rbGo,el.rbMsg]);
  el.work=h('div',{class:'studio-work'});el.preview=h('div',{class:'panel',id:'studioDraftPreview'});
  el.save=h('button',{type:'button',class:'btn',id:'studioDraftSave',text:'Save'});el.validate=h('button',{type:'button',class:'btn',id:'studioValidate',text:'Validate'});
  el.evaluate=h('button',{type:'button',class:'btn',id:'studioEval',text:'Run evaluation · 8 scenarios'});el.tryLive=h('button',{type:'button',class:'btn',id:'studioTry',text:SANDBOX_OFF});el.tryProvider=h('button',{type:'button',class:'btn',id:'studioTryProvider',text:'Try provider voice',hidden:'hidden'});
  el.consult=h('input',{type:'checkbox',id:'studioTryConsultant'});el.consult.checked=true;
  el.publish=h('button',{type:'button',class:'btn primary',id:'studioPublish',text:'Publish…'});el.discard=h('button',{type:'button',class:'btn',id:'studioDiscard',text:'Discard'});
  el.note=h('input',{type:'text',id:'studioNote','aria-label':'Publish note (required, up to 200 characters)',placeholder:'Publish note (required)'});
  el.gate=h('ul',{id:'studioGate',class:'studio-gate','aria-live':'polite','aria-label':'Publish gate'});el.issues=h('div',{id:'studioIssues'});el.error=h('div',{id:'studioError',role:'alert'});el.msg=h('div',{id:'studioMsg',role:'status'});el.evalOut=h('div',{id:'studioEvalOut',role:'status'});
  el.save.addEventListener('click',save);el.validate.addEventListener('click',validate);el.evaluate.addEventListener('click',evaluate);el.publish.addEventListener('click',publish);el.discard.addEventListener('click',discard);el.tryLive.addEventListener('click',tryLive);el.tryProvider.addEventListener('click',()=>{if(aiLive&&aiLive.ready)aiLive.open();});
  el.actions=h('div',{class:'panel studio-actions',hidden:'hidden'},[h('div',{class:'studio-row'},[el.save,el.validate,el.evaluate,el.tryLive,h('label',{class:'tiny'},[el.consult,document.createTextNode(' consultant experience')]),el.discard]),
   h('div',{class:'studio-row'},[el.note,el.publish]),el.gate,el.evalOut,el.issues,el.error,el.msg]);
  el.history=h('section',{class:'panel',id:'studioHistory'});
  root.replaceChildren(el.frozenBox,h('div',{class:'studio-top'},[el.banner,h('div',{class:'studio-row'},[el.newBtn,el.presets,el.resume,el.rb,el.tryProvider])]),...(aiLive?[aiLive.el]:[]),el.work,el.actions,el.history);
 }
 skeleton();
 resync=sync;if(aiLive)aiLive.onReady(()=>sync());
 return {el:root,async show(b){
  boot=b||boot;if(aiLive)aiLive.show();const f=frozen();el.frozenBox.replaceChildren(...(f?[h('p',{class:'pill warn',text:f})]:[]));
  if(loadedOnce){if(ov)paintTop();sync();return;}
  loadedOnce=true;el.banner.textContent='Loading the Studio…';
  try{await refresh();paintAll();}catch(e){loadedOnce=false;el.banner.textContent='';el.work.replaceChildren(h('p',{class:'pill warn',role:'alert',text:e.message||'The Studio could not be loaded.'}));}
 }};
}

/* ---- Voice health ---- */
function createHealth(){
 let boot={};
 const root=h('div',{class:'health'});
 const range=h('select',{id:'healthRange','aria-label':'Date range'},[['7','Last 7 days'],['30','Last 30 days'],['90','Last 90 days']].map(([v,t])=>h('option',{value:v,text:t}))),sandbox=h('input',{type:'checkbox',id:'healthSandbox'}),go=h('button',{type:'button',class:'btn',id:'healthGo',text:'Update'}),out=h('div',{id:'healthOut',role:'status','aria-live':'polite'});
 range.value='30';
 const rowsOf=r=>Array.isArray(r&&r.versions)?r.versions:[];
 const top=(o,n)=>Object.entries(o&&typeof o==='object'?o:{}).filter(([,v])=>Number(v)>0).sort((a,b)=>b[1]-a[1]).slice(0,n).map(([k,v])=>k+' '+v).join(', ')||'none';
 const reasons=(list,n)=>(Array.isArray(list)?list:[]).filter(x=>x&&Number(x.count)>0).slice(0,n).map(x=>String(x.reason)+' '+x.count).join(', ')||'none';
 const num=(v,unit)=>v==null||Number.isNaN(Number(v))?'n/a':fmt(v)+(unit||'');

 async function load(){
  out.replaceChildren(h('p',{text:'Loading…'}));
  const to=new Date(),from=new Date(to.getTime()-Number(range.value)*864e5);
  try{const r=await api('/admin/studio/runs?from='+encodeURIComponent(from.toISOString())+'&to='+encodeURIComponent(to.toISOString())+'&sandbox='+(sandbox.checked?'1':'0'));
   const rows=rowsOf(r).sort((a,b)=>Number(b.configVersion)-Number(a.configVersion));
   if(!rows.length){out.replaceChildren(h('p',{text:'No voice runs in this range.'}));return;}
   const head=['Version','Runs','Completed','Median reply gap','p95 reply gap','Stalls by stage','Top end reasons'];
   out.replaceChildren(h('table',{class:'record-table'},[h('thead',{},[h('tr',{},head.map(t=>h('th',{scope:'col',text:t})))]),h('tbody',{},rows.map(x=>h('tr',{},[
    h('th',{scope:'row',text:x.configVersion==null?'unknown':'v'+x.configVersion}),h('td',{text:num(x.runs)}),h('td',{text:num(x.completedPct,'%')}),h('td',{text:num(x.p50GapMs,' ms')}),h('td',{text:num(x.p95GapMs,' ms')}),h('td',{text:top(x.stalls,3)}),h('td',{text:reasons(x.topEndReasons,3)})])))]),...(r&&r.truncated?[h('p',{class:'tiny muted',text:'Only the first runs in this range are counted; narrow the range for exact figures.'})]:[]));
  }catch(e){out.replaceChildren(h('p',{class:'pill warn',text:e.status===404?'Voice health data is not available on this deployment yet.':(e.message||'Voice health could not be loaded.')}));}
 }
 go.addEventListener('click',load);
 root.append(h('div',{class:'filters'},[h('label',{for:'healthRange',class:'tiny',text:'Date range'}),range,h('label',{class:'tiny'},[sandbox,document.createTextNode(' Sandbox runs only')]),go]),out,h('p',{class:'tiny muted',text:'Numbers only; no transcripts.'}));
 return {el:root,show(b){boot=b||boot;void boot;load();}};
}

let studio=null,health=null;
window.AtlasStudioUI={
 studio(){studio=studio||createStudio();return studio;},
 health(){health=health||createHealth();return health;},
 syncTestBanner,
};
})();
