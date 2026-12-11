/* AI providers (ATL-130): the admin "AI providers" tab and the Studio "Try live" panel. Plain JavaScript; every string is set with
   textContent. Pure rules live in ai-core.js (window.AtlasAi). Keys: typed into a password input, sent once in a PUT body, the input is
   emptied as the request starts, and nothing is ever written to storage or a URL. The live panel's orb follows only the level of the
   PCM the audio graph actually played; the microphone, transcripts and the timer never move it. */
(function(){'use strict';
const C=window.AtlasAi;if(!C)return;
const $=id=>document.getElementById(id);
function h(tag,attrs,children){const n=document.createElement(tag);if(attrs)for(const [k,v] of Object.entries(attrs)){if(k==='text')n.textContent=v;else if(v!=null)n.setAttribute(k,v);}(children||[]).forEach(c=>n.append(c));return n;}
const app=()=>window.ATLAS_APP;
const auth=()=>window.AtlasAuth;
async function csrf(){try{const b=await app().bootInfo();return b&&typeof b.csrf==='string'?b.csrf:'';}catch{return '';}}
function shake(el){el.classList.add('studio-invalid','studio-shake');el.addEventListener('animationend',()=>el.classList.remove('studio-shake'),{once:true});const off=()=>el.classList.remove('studio-invalid');el.addEventListener('input',off,{once:true});}
const banner=text=>h('p',{class:'pill warn',role:'alert',text});

/* ---- one read of GET /api/admin/ai/providers shared by the tab and the Studio panel ---- */
let readP=null;const listeners=new Set();
function readProviders(fresh){
 if(readP&&!fresh)return readP;
 const p=(async()=>{
  const r=await auth().fetch('/api/admin/ai/providers',{headers:{Accept:'application/json'}});
  const d=await r.json().catch(()=>null);
  if(!r.ok){const e=Error(d&&typeof d.error==='string'?d.error.slice(0,200):r.status===503?'The AI provider store cannot be read right now.':'AI providers could not be read.');e.status=r.status;throw e;}
  const parsed=C.parseProviders(d);
  for(const f of listeners)try{f(parsed);}catch{}
  return parsed;})();
 readP=p;p.catch(()=>{if(readP===p)readP=null;});
 return p;}
const usable=()=>readProviders(false).then(C.usableAny,()=>false);

/* ---- admin tab ---- */
function providersPanel(){
 const out=h('div',{id:'aiOut'}),status=h('p',{id:'aiStatus',class:'tiny',role:'status','aria-live':'polite'});
 const results={}; // provider id -> last Test connection text on this page (kept across repaints)
 let loading=false;
 async function load(fresh){
  if(loading)return;loading=true;
  if(!out.firstChild)out.replaceChildren(h('p',{role:'status',text:'Loading…'}));
  try{paint(await readProviders(fresh));}
  catch(e){out.replaceChildren(banner(e.message||'AI providers could not be read.'));}
  finally{loading=false;}}
 function paint(p){
  const list=h('ul',{class:'ai-list',id:'aiList'});
  for(const pr of p.providers)list.append(card(pr,p));
  const vault=C.vaultLine(p.vault);
  out.replaceChildren(...(vault?[h('p',{class:'pill warn ai-vault',role:'status',text:vault})]:[]),
   p.providers.length?list:h('p',{text:'The server reported no AI providers.'}),
   h('p',{class:'tiny muted',text:'Keys are encrypted on the server and never shown again; only the last four characters are listed. Approval for consultant interviews is a signed processor decision (AI_PROCESSORS_APPROVED), not a switch here.'}));}
 function card(pr,p){
  const v=C.cardView(pr,p.approved),id=pr.id;
  const head=h('div',{class:'ai-head'},[h('h3',{text:v.label}),h('span',{class:'pill ai-word',role:'status',text:v.mark+v.word})]);
  const body=[head,h('p',{class:'ai-source',text:v.sourceLine})];
  if(v.sandboxLine)body.push(h('p',{class:'tiny ai-sandbox',text:v.sandboxLine}));
  if(v.lastTest)body.push(h('p',{class:'tiny muted ai-last',text:v.lastTest}));
  // Test connection: one POST per click, disabled while it runs, never retried.
  const testBtn=h('button',{type:'button',class:'btn ai-test',text:'Test connection'}),res=h('span',{class:'tiny ai-result',role:'status','aria-live':'polite',text:results[id]||''});
  testBtn.disabled=!v.canTest;
  testBtn.addEventListener('click',async()=>{
   if(testBtn.disabled)return;testBtn.disabled=true;testBtn.setAttribute('aria-busy','true');res.classList.remove('studio-invalid');res.textContent='Testing…';
   let text;
   try{const r=await auth().fetch('/api/admin/ai/providers/'+id+'/test',{method:'POST',headers:{'X-Atlas-CSRF':await csrf()}});const d=await r.json().catch(()=>null);
    text=C.testResultText(r.ok&&d?d:{ok:false,code:C.codeFor(r.status,d)});}
   catch(e){text=C.testResultText({ok:false,code:'upstream'});}
   results[id]=text;res.textContent=text;if(!/^Connection ok/.test(text)){res.classList.add('studio-invalid');shake(res);}
   testBtn.disabled=false;testBtn.removeAttribute('aria-busy');});
  body.push(h('div',{class:'ai-row'},[testBtn,res]));
  // Key form. The input has no name, so even a form submitted without this script puts nothing in a URL.
  const inputId='aiKey-'+id,input=h('input',{type:'password',id:inputId,class:'ai-key',autocomplete:'off',spellcheck:'false',autocapitalize:'off','aria-describedby':'aiKeyMsg-'+id});
  const save=h('button',{type:'submit',class:'btn primary',text:v.saveLabel}),msg=h('span',{class:'tiny ai-msg',id:'aiKeyMsg-'+id,role:'status'});
  const form=h('form',{class:'ai-key-form',autocomplete:'off',novalidate:'novalidate'},[h('label',{for:inputId,class:'tiny',text:(v.canRemove?'Replace the ':'New ')+v.label+' key'}),input,save]);
  if(!p.vault.writable){input.disabled=true;save.disabled=true;}
  let busy=false;
  form.addEventListener('submit',async e=>{
   e.preventDefault();if(busy||save.disabled)return;
   let value=input.value;const check=C.validateKey(id,value);
   if(!check.ok){msg.textContent=check.message;shake(input);input.focus();return;}
   input.value='';busy=true;save.disabled=true;msg.textContent='Saving…';
   try{
    const req=auth().fetch('/api/admin/ai/providers/'+id+'/key',{method:'PUT',headers:{'Content-Type':'application/json','X-Atlas-CSRF':await csrf()},body:JSON.stringify({key:value})});
    value=null;
    const r=await req,d=await r.json().catch(()=>null);
    if(!r.ok||!d||d.ok!==true){msg.textContent=C.keyErrorText(C.codeFor(r.status,d),'save');shake(msg);return;}
    delete results[id];
    const ends=typeof d.last4==='string'&&/^[A-Za-z0-9_-]{4}$/.test(d.last4)?' (ends ...'+d.last4+')':'';
    status.textContent=v.label+' key saved'+ends+'.';
    await load(true);
   }catch(err){value=null;msg.textContent=C.keyErrorText('upstream','save');}
   finally{busy=false;if(save.isConnected&&p.vault.writable)save.disabled=false;}});
  const row=[form,msg];
  if(v.canRemove){
   const rm=h('button',{type:'button',class:'btn ai-remove',text:'Remove key'});
   rm.addEventListener('click',()=>{
    const d=$('confirmDialog');const back=()=>{if(d)d.removeEventListener('close',back);setTimeout(()=>{if(rm.isConnected)rm.focus();},0);};if(d)d.addEventListener('close',back);
    app().confirm('Remove the '+v.label+' key?','The admin key is deleted from the vault. A key from the deployment settings, if any, becomes active again.',async()=>{
     rm.disabled=true;
     try{const r=await auth().fetch('/api/admin/ai/providers/'+id+'/key',{method:'DELETE',headers:{'X-Atlas-CSRF':await csrf()}});const b=await r.json().catch(()=>null);
      if(!r.ok||!b||b.ok!==true){msg.textContent=C.keyErrorText(C.codeFor(r.status,b),'remove');rm.disabled=false;return;}
      delete results[id];status.textContent=v.label+' key removed.';await load(true);}
     catch{msg.textContent=C.keyErrorText('upstream','remove');rm.disabled=false;}});});
   row.splice(1,0,rm);}
  body.push(h('div',{class:'ai-row ai-key-row'},row));
  return h('li',{class:'ai-card','data-provider':id,'data-status':v.status},body);}
 const refresh=h('button',{type:'button',class:'btn',text:'Refresh'});
 refresh.addEventListener('click',()=>load(true));
 return {el:h('div',{},[h('div',{class:'filters'},[refresh]),status,out]),show(){load(false);}};}

/* ---- audio: capture PCM16 mono 24 kHz and play received PCM, metering only what was played ---- */
async function openAudio(onPcm,onLevel){
 if(!window.isSecureContext||!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){const e=Error('mic');e.code='mic_unavailable';throw e;}
 let stream;
 try{stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false});}
 catch(err){const e=Error('mic');e.code=err&&(err.name==='NotAllowedError'||err.name==='SecurityError')?'mic_denied':'mic_unavailable';throw e;}
 const AC=window.AudioContext||window.webkitAudioContext;
 if(!AC){stream.getTracks().forEach(t=>t.stop());const e=Error('audio');e.code='audio_unavailable';throw e;}
 // Any failure past getUserMedia releases the microphone and the context before it is reported.
 let ctx=null;
 try{
 ctx=new AC({latencyHint:'interactive'});await ctx.resume().catch(()=>{});
 const source=ctx.createMediaStreamSource(stream);
 // Received PCM waits in a paced queue (ai-core playQueue) and reaches the player about 200 ms ahead of what it reports holding.
 let sending=false,io;const q=C.playQueue();
 const worklet=$('atlasVoiceWorklet');
 if(window.AudioWorkletNode&&ctx.audioWorklet&&worklet){
  // The page's duplex worklet (voice-worklet.js): band-limited resampling both ways, a ring buffer, a meter of the samples it played.
  const url=URL.createObjectURL(new Blob([worklet.textContent],{type:'text/javascript'}));
  try{await ctx.audioWorklet.addModule(url);}finally{URL.revokeObjectURL(url);}
  const node=new AudioWorkletNode(ctx,'atlas-duplex',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1]});
  source.connect(node);node.connect(ctx.destination);
  node.port.postMessage({type:'state',enabled:false,muted:false});
  const feed=()=>{for(const b of C.playTake(q,performance.now()))node.port.postMessage({type:'audio',buffer:b},[b]);};
  node.port.onmessage=e=>{const m=e.data;if(!m)return;if(m.type==='pcm'){if(sending)onPcm(m.buffer);}else if(m.type==='meter'){onLevel(Number(m.speaker)||0);C.playMeter(q,Number(m.queuedMs),performance.now());feed();}};
  io={kind:'worklet',play(buf){C.playPush(q,buf);feed();},flush(){C.playClear(q);node.port.postMessage({type:'flush'});},
   send(on){sending=on;node.port.postMessage({type:'state',enabled:on,muted:false});},close(){C.playClear(q);try{node.port.postMessage({type:'state',enabled:false,muted:true});node.disconnect();}catch{}}};
 }else{
  // Fallback: one ScriptProcessor captures, resamples linearly to 24 kHz, and plays queued PCM. The level is measured on what it wrote out.
  const proc=ctx.createScriptProcessor(2048,1,1),queue=[],cap=ctx.sampleRate*2;let queued=0;
  const take=()=>{C.playMeter(q,queued/ctx.sampleRate*1000);for(const b of C.playTake(q)){const f=C.resampleLinear(C.pcm16ToFloat(new Int16Array(b)),24000,ctx.sampleRate);queue.push({data:f,at:0});queued+=f.length;}
   while(queued>cap&&queue.length>1){const d=queue.shift();queued-=d.data.length-d.at;}};
  proc.onaudioprocess=e=>{
   const inp=e.inputBuffer.getChannelData(0),outp=e.outputBuffer.getChannelData(0);
   if(sending){const pcm=C.floatToPcm16(C.resampleLinear(inp,ctx.sampleRate,24000));onPcm(pcm.buffer);}
   take();
   let i=0;while(i<outp.length&&queue.length){const head=queue[0],n=Math.min(head.data.length-head.at,outp.length-i);outp.set(head.data.subarray(head.at,head.at+n),i);head.at+=n;i+=n;queued-=n;if(head.at>=head.data.length)queue.shift();}
   outp.fill(0,i);onLevel(C.rms(outp));};
  source.connect(proc);proc.connect(ctx.destination);
  io={kind:'script',play(buf){C.playPush(q,buf);take();},
   flush(){C.playClear(q);queue.length=0;queued=0;},send(on){sending=on;},close(){C.playClear(q);try{proc.onaudioprocess=null;proc.disconnect();}catch{}}};
 }
 return {kind:io.kind,play:io.play,flush:io.flush,send:io.send,
  async close(){sending=false;io.close();try{source.disconnect();}catch{}stream.getTracks().forEach(t=>t.stop());try{await ctx.close();}catch{}}};
 }catch(err){
  stream.getTracks().forEach(t=>t.stop());if(ctx)try{await ctx.close();}catch{}
  if(err&&typeof err.code==='string')throw err;const e=Error('audio');e.code='audio_unavailable';throw e;}} // a DOMException's code is a legacy number

/* ---- Studio "Try live" panel ---- */
function livePanel(){
 let state=C.liveInitial(),lines=[],opts=[],audio=null,socket=null,timer=0,t0=0,gen=0,guard=0,loaded=false,ready=false;
 const onReady=new Set();
 const box=h('details',{id:'aiLive',class:'panel ai-live'});
 const summary=h('summary',{text:'Try live (sandbox)'});
 const intro=h('p',{class:'tiny muted',text:'Talk to a provider voice model directly. Runs the published interview instructions; nothing is recorded or stored. The page stops the session at 5 minutes.'});
 const bannerEl=h('p',{id:'aiLiveBanner',class:'ai-live-banner',role:'note'});
 const engine=h('select',{id:'aiLiveEngine'}),model=h('select',{id:'aiLiveModel'}),voice=h('select',{id:'aiLiveVoice'});
 const custom=h('input',{type:'text',id:'aiLiveCustom',autocomplete:'off',spellcheck:'false',autocapitalize:'off',placeholder:'e.g. gpt-realtime-2.1-mini'});
 const start=h('button',{type:'button',class:'btn primary',id:'aiLiveStart',text:'Start'}),stop=h('button',{type:'button',class:'btn',id:'aiLiveStop',text:'Stop'});
 const stateEl=h('p',{id:'aiLiveState',class:'ai-live-state',role:'status','aria-live':'polite'}),clockEl=h('span',{id:'aiLiveTimer',class:'ai-live-timer',text:'00:00 / 05:00'});
 const orb=h('div',{id:'aiLiveOrb',class:'ai-orb','aria-hidden':'true','data-level':'0'}),level=h('meter',{id:'aiLiveLevel',min:'0',max:'1',value:'0','aria-label':'ATLAS played audio level'});
 const log=h('ol',{id:'aiLiveLog',class:'ai-live-log',role:'log','aria-live':'polite','aria-label':'Live transcript'});
 const err=h('p',{id:'aiLiveError',class:'ai-live-error',role:'alert'});
 const field=(id,text,ctl)=>h('div',{class:'field ai-field'},[h('label',{for:id,class:'tiny',text}),ctl]);
 const controls=h('div',{class:'ai-live-controls'},[field('aiLiveEngine','Engine',engine),field('aiLiveModel','Model',model),field('aiLiveVoice','Voice',voice),field('aiLiveCustom','Custom model ID (optional, sandbox only)',custom)]);
 const stage=h('div',{class:'ai-live-stage'},[orb,h('div',{class:'ai-live-meta'},[clockEl,level,stateEl])]);
 const body=h('div',{class:'ai-live-body'},[intro,bannerEl,controls,h('div',{class:'studio-row'},[start,stop]),stage,err,log]);
 const none=h('p',{id:'aiLiveNone',class:'tiny',text:'No usable AI provider key yet. An admin adds one under Admin, AI providers.'});
 box.append(summary,none,body);
 const current=()=>opts[Number(engine.value)]||null;
 function fillSelect(sel,values,labelOf){const keep=sel.value;sel.replaceChildren(...values.map((v,i)=>h('option',{value:labelOf?String(i):v,text:labelOf?labelOf(v):v})));if([...sel.options].some(o=>o.value===keep))sel.value=keep;}
 function pickers(){const e=current();fillSelect(model,e?e.models:[]);fillSelect(voice,e?e.voices:[]);voice.disabled=!e||!e.voices.length||C.liveBusy(state);bannerEl.textContent=C.bannerText(e?e.providerLabel:'');}
 function apply(parsed){
  opts=C.engineOptions(parsed);ready=opts.length>0;
  fillSelect(engine,opts,o=>o.label+' · '+o.providerLabel+(o.status==='approved'?'':' (sandbox)'));pickers();
  none.hidden=ready;body.hidden=!ready;paint();for(const f of onReady)try{f(ready);}catch{}}
 listeners.add(apply);
 engine.addEventListener('change',pickers);
 function paint(){
  const busy=C.liveBusy(state),s=state.status;
  start.disabled=busy||!ready;stop.disabled=!busy||s==='ending';
  for(const c of [engine,model,voice,custom])c.disabled=busy||!ready;
  if(!busy&&ready){const e=current();voice.disabled=!e||!e.voices.length;}
  box.dataset.state=s;
  stateEl.textContent=s==='idle'?'Ready. The microphone is off.':s==='ticketing'?'Asking for the microphone and a session ticket…':s==='connecting'?'Connecting to '+((current()||{}).providerLabel||'the provider')+'…':
   s==='live'?'Live. Speak normally; the provider hears you.':s==='ending'?'Ending…':s==='ended'?C.endText(state.reason)+' The microphone is off.':'Stopped. The microphone is off.';
  err.textContent=s==='error'?C.liveErrorText(state.code):'';}
 function setLevel(v){const x=Math.max(0,Math.min(1,v*5));level.value=x;orb.style.setProperty('--ai-level',x.toFixed(3));orb.dataset.level=x>0.02?'1':'0';}
 function paintLog(){
  const items=lines.map(l=>h('li',{class:'ai-line ai-'+l.who+(l.final?'':' ai-partial')},[h('b',{text:l.who==='you'?'You':'ATLAS'}),document.createTextNode(' '+l.text)]));
  log.replaceChildren(...items);log.scrollTop=log.scrollHeight;}
 function dispatch(ev){
  const r=C.liveTransition(state,ev);
  if(!r.ok){try{console.warn(JSON.stringify(r.rejection));}catch{}return false;}
  if(r.ignored)return false;
  const was=state.status;state=r.state;
  for(const fx of r.effects){
   if(fx==='start_timer'){t0=performance.now();clearInterval(timer);timer=setInterval(tick,250);audio&&audio.send(true);}
   else if(fx==='send_stop'){audio&&audio.send(false);try{if(socket&&socket.readyState===1)socket.send(JSON.stringify({type:'stop'}));}catch{}clearTimeout(guard);guard=setTimeout(()=>dispatch({type:'closed'}),5000);}
   else if(fx==='release')release();}
  paint();
  if(state.status==='live'&&was!=='live')stop.focus();
  if(state.status==='ended'||state.status==='error'){if(document.activeElement===stop||document.activeElement===document.body)start.focus();}
  return true;}
 function tick(){const ms=performance.now()-t0;clockEl.textContent=C.clock(Math.min(ms,C.CAP_MS))+' / '+C.clock(C.CAP_MS);if(ms>=C.CAP_MS&&state.status==='live')dispatch({type:'cap'});}
 function release(){
  gen++;clearInterval(timer);timer=0;clearTimeout(guard);guard=0;
  const s=socket;socket=null;if(s){s.onmessage=s.onclose=s.onerror=null;try{s.close(1000);}catch{}}
  const a=audio;audio=null;if(a)a.close();
  setLevel(0);}
 async function begin(){
  err.textContent='';
  const e=current(),pick=C.ticketBody(e,{model:model.value,voice:voice.value,custom:custom.value});
  if(!pick.ok){err.textContent=pick.message;if(pick.code==='bad_model'&&custom.value.trim())shake(custom);return;}
  if(!dispatch({type:'start'}))return;
  const my=gen;lines=[];paintLog();clockEl.textContent='00:00 / 05:00';
  let a;
  try{a=await openAudio(buf=>{if(state.status==='live'&&socket&&socket.readyState===1&&socket.bufferedAmount<96000)socket.send(buf);},setLevel);}
  catch(x){if(my===gen)dispatch({type:'fail',code:x&&x.code||'mic_unavailable'});return;}
  if(my!==gen){a.close();return;}
  audio=a;
  let ticket;
  try{const r=await auth().fetch('/api/admin/ai/live/ticket',{method:'POST',headers:{'Content-Type':'application/json','X-Atlas-CSRF':await csrf()},body:JSON.stringify(pick.body)});const d=await r.json().catch(()=>null);
   if(my!==gen)return;
   if(!r.ok||!d||!C.ticketOk(d.ticket)){dispatch({type:'fail',code:r.ok?'ticket':C.codeFor(r.status,d)});return;}
   ticket=d.ticket;}
  catch{if(my===gen)dispatch({type:'fail',code:'upstream'});return;}
  if(!dispatch({type:'ticket_ok'}))return;
  // No query string: the ticket would land in URL logs. It travels as a subprotocol; the server echoes 'atlas-live'.
  const args=C.liveSocketArgs(location.origin,ticket,auth().path('/api/admin/ai/live'));ticket=null;
  if(!args){dispatch({type:'fail',code:'ticket'});return;}
  let ws;try{ws=new WebSocket(args.url,args.protocols);}catch{dispatch({type:'fail',code:'upstream'});return;}
  ws.onopen=()=>{if(socket===ws&&ws.protocol!=='atlas-live'){dispatch({type:'fail',code:'protocol'});}};
  ws.binaryType='arraybuffer';socket=ws;
  ws.onmessage=ev=>{if(socket!==ws)return;const f=C.parseFrame(ev.data);
   if(f.kind==='audio'){if((state.status==='live'||state.status==='ending')&&audio)audio.play(f.pcm);}
   else if(f.kind==='ready')dispatch({type:'ready'});
   else if(f.kind==='transcript'){lines=C.transcriptApply(lines,f);paintLog();}
   else if(f.kind==='interrupt'){audio&&audio.flush();}
   else if(f.kind==='end')dispatch({type:'end',reason:f.reason});
   else if(f.kind==='error')dispatch({type:'fail',code:f.code});};
  ws.onclose=()=>{if(socket===ws)dispatch({type:'closed'});};}
 function end(){if(C.liveBusy(state))dispatch({type:'stop'});}
 start.addEventListener('click',begin);
 stop.addEventListener('click',end);
 try{auth().dirty(()=>C.liveBusy(state));}catch{}
 window.addEventListener('hashchange',()=>{if(!/^#admin\/studio$/.test(location.hash))end();});
 window.addEventListener('pagehide',()=>{if(C.liveBusy(state)){try{socket&&socket.send(JSON.stringify({type:'stop'}));}catch{}release();state=C.liveInitial();}});
 body.hidden=true;none.hidden=false;paint();
 return {el:box,
  show(){if(loaded)return;loaded=true;readProviders(false).catch(()=>{loaded=false;});},
  // The Studio animates details content (content-visibility, journey.css): its controls become focusable a frame after opening.
  open(){const focus=()=>{box.scrollIntoView({block:'nearest'});(start.disabled?engine:start).focus();};if(box.open){focus();return;}box.open=true;requestAnimationFrame(()=>requestAnimationFrame(focus));},
  stop:end,get ready(){return ready;},onReady(f){onReady.add(f);if(ready)f(true);}};}

let live=null;
window.AtlasAiUI={providers:providersPanel,live(){live=live||livePanel();return live;},usable,leave(){if(live)live.stop();}};
})();
