/* ATLAS AI providers (ATL-130): pure logic for the admin "AI providers" tab and the Studio "Try live" panel.
   No DOM, no network. UMD so node tests cover it. Nothing here ever holds, returns or formats a key value: the parser copies only the
   fields the contract names, key validation answers with a fixed sentence, and every server code is reduced to short snake_case. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.AtlasAi=api;})(typeof globalThis!=='undefined'?globalThis:this,()=>{
'use strict';
const str=v=>typeof v==='string'?v:'';
const arr=v=>Array.isArray(v)?v:[];
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v)?v:null;
const line=v=>str(v).replace(/\s+/g,' ').trim();
const CODE=/^[a-z][a-z0-9_]{1,31}$/;
const safeCode=(v,fallback='upstream')=>typeof v==='string'&&CODE.test(v)?v:fallback;
const ID=/^[a-z][a-z0-9-]{1,31}$/;
const MODEL=/^[a-z0-9][a-z0-9._:-]{1,80}$/;
const VOICE=/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const LAST4=/^[A-Za-z0-9_-]{4}$/;
const NAME=/\b[A-Z][A-Z0-9_]{2,63}\b/g;
const modelIdOk=v=>typeof v==='string'&&MODEL.test(v);
const label=(v,fallback)=>{const s=line(v).slice(0,60);return s||fallback;};

// ---- GET /api/admin/ai/providers, parsed defensively. Unknown fields (anything key-shaped included) are never copied.
function settingNames(needs){const out=[];for(const n of arr(needs))for(const m of str(n).match(NAME)||[])if(/_/.test(m)&&!out.includes(m))out.push(m);return out.slice(0,8);}
function parseEngine(e){
 const x=obj(e);if(!x||!ID.test(str(x.id)))return null;
 const models=[],voices=[];
 for(const m of arr(x.models))if(modelIdOk(m)&&!models.includes(m))models.push(m);
 for(const v of arr(x.voices))if(typeof v==='string'&&VOICE.test(v)&&!voices.includes(v))voices.push(v);
 return {id:x.id,label:label(x.label,x.id),models:models.slice(0,20),voices:voices.slice(0,40),status:x.status==='approved'?'approved':'sandbox'};}
const timeOf=v=>typeof v==='number'&&Number.isFinite(v)&&v>0?v:typeof v==='string'&&v?v:null;
function parseProvider(p){
 const x=obj(p);if(!x||!ID.test(str(x.id)))return null;
 const keySource=['admin','env','none'].includes(x.keySource)?x.keySource:'none';
 const engines=[];for(const e of arr(x.engines)){const en=parseEngine(e);if(en&&!engines.some(o=>o.id===en.id))engines.push(en);}
 return {id:x.id,label:label(x.label,x.id),keySource,last4:typeof x.last4==='string'&&LAST4.test(x.last4)?x.last4:'',
  setAt:timeOf(x.setAt),testedAt:timeOf(x.testedAt),testOk:x.testOk===true?true:x.testOk===false?false:null,testCode:typeof x.testCode==='string'?safeCode(x.testCode):null,
  usable:keySource!=='none'&&x.usable!==false,engines};}
function parseProviders(body){
 const b=obj(body)||{},v=obj(b.vault)||{};
 const status=typeof v.status==='string'&&/^[A-Za-z_]{1,32}$/.test(v.status)?v.status:'unknown';
 const providers=[];for(const p of arr(b.providers)){const pr=parseProvider(p);if(pr&&!providers.some(o=>o.id===pr.id))providers.push(pr);}
 const approved=arr(b.processorsApproved).filter(x=>typeof x==='string'&&ID.test(x));
 return {vault:{status,needs:settingNames(v.needs),writable:!['BLOCKED_EXTERNAL','error','off','unknown'].includes(status)},approved,providers};}
function vaultLine(vault){
 const v=obj(vault);if(!v||v.writable)return '';
 return 'The key vault is not set up'+(v.needs&&v.needs.length?' (needs '+v.needs.join(', ')+')':'')+'. Keys from the deployment settings still work; admin keys cannot be saved yet.';}

// ---- dates: epoch ms, epoch seconds or ISO. Shown as "10 Dec" in the browser's time zone.
const MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function dateLabel(v){
 let d=null;
 if(typeof v==='number'&&Number.isFinite(v)&&v>0)d=new Date(v>1e11?v:v*1000);
 else if(typeof v==='string'&&v)d=new Date(v);
 if(!d||Number.isNaN(d.getTime()))return '';
 return d.getDate()+' '+MONTHS[d.getMonth()];}

// ---- provider card view model
function cardView(p,approved){
 const x=obj(p);if(!x)return null;
 const ends=x.last4?', ends ...'+x.last4:'',when=dateLabel(x.setAt);
 let sourceLine='No key set';
 if(x.keySource==='admin')sourceLine='Key set by an admin'+ends+(when?', '+when:'')+(x.usable?'':'. It cannot be read (the vault secret changed): replace or remove it.');
 else if(x.keySource==='env')sourceLine='Key from the deployment settings'+ends;
 const word=x.usable?'Usable':x.keySource==='admin'?'Unreadable':'No key';
 const mark=x.usable?'● ':x.keySource==='admin'?'! ':'○ ';
 const tested=dateLabel(x.testedAt);
 const lastTest=tested&&x.testOk!==null?'Last test '+tested+': '+(x.testOk?'ok':safeCode(x.testCode)):'';
 return {id:x.id,label:x.label,sourceLine,word,mark,status:x.usable?'usable':x.keySource==='admin'?'error':'none',canRemove:x.keySource==='admin',saveLabel:x.keySource==='admin'?'Replace key':'Save key',
  sandboxLine:arr(approved).includes(x.id)?'':'Sandbox only: not approved for consultant interviews',lastTest,canTest:x.keySource!=='none',usable:x.usable};}

// ---- key validation, the same rule as the server: printable ASCII, 20 to 512, no whitespace; OpenAI starts with sk-. The value is never echoed.
function validateKey(provider,value){
 const bad=message=>({ok:false,code:'bad_key',message});
 if(typeof value!=='string'||!value)return bad('Paste a key first.');
 if(/\s/.test(value))return bad('A key has no spaces or line breaks.');
 if(!/^[\x21-\x7e]+$/.test(value))return bad('A key uses plain ASCII characters only.');
 if(value.length<20||value.length>512)return bad('A key has 20 to 512 characters.');
 if(provider==='openai'&&!value.startsWith('sk-'))return bad('An OpenAI key starts with sk-.');
 return {ok:true};}

// ---- test connection result
const TEST_TEXT={auth:'The provider refused the key',rate_limited:'The provider is rate limiting this key',not_configured:'No key is set for this provider',upstream:'The provider could not be reached',forbidden:'Only a verified admin of the operator tenant can test keys'};
// source 'env': the server tested the deployment key (no admin key, or one it could not read), so the result says so.
function testResultText(body){
 const b=obj(body),env=!!b&&b.source==='env';
 if(b&&b.ok===true)return (typeof b.ms==='number'&&Number.isFinite(b.ms)&&b.ms>=0?'Connection ok · '+Math.round(b.ms)+' ms':'Connection ok')+(env?' (key from the deployment settings)':'');
 const c=safeCode(b&&b.code);return (TEST_TEXT[c]||'The test failed')+' ('+c+').'+(env?' Tested the key from the deployment settings.':'');}

// ---- key save and remove errors: a fixed sentence plus the short code
const KEY_TEXT={bad_key:'The server refused the key format',rate_limited:'Too many key changes this hour',forbidden:'Only a verified admin of the operator tenant can change keys',not_configured:'The key vault is not set up',csrf:'The page is out of date; reload it'};
function keyErrorText(code,action){const c=safeCode(code);return (KEY_TEXT[c]||(action==='remove'?'The key was not removed':'The key was not saved'))+' ('+c+').';}
// HTTP status to a short code when the body carries none.
function codeFor(status,body){const b=obj(body);if(b&&typeof b.code==='string')return safeCode(b.code);
 return status===400?'bad_request':status===401||status===403?'forbidden':status===429?'rate_limited':status===503?'not_configured':'upstream';}

// ---- Try live: engine options, the ticket body and the banner
function engineOptions(parsed){
 const out=[];
 for(const p of arr(obj(parsed)&&parsed.providers))if(p.usable)for(const e of p.engines)if(e.models.length)out.push({...e,provider:p.id,providerLabel:p.label});
 return out;}
const usableAny=parsed=>engineOptions(parsed).length>0;
const bannerText=provider=>'Sandbox: audio goes to '+(line(provider)||'the provider')+'. Do not use real customer content.';
function ticketBody(engine,pick){
 const e=obj(engine),p=obj(pick)||{};
 if(!e||!ID.test(str(e.id)))return {ok:false,code:'bad_engine',message:'Choose an engine.'};
 const custom=str(p.custom).trim();
 const model=custom||str(p.model);
 if(custom?!modelIdOk(custom):!arr(e.models).includes(model))return {ok:false,code:'bad_model',message:custom?'A custom model ID uses lower-case letters, digits and . _ : - (2 to 81 characters).':'Choose a model.'};
 const voices=arr(e.voices),voice=str(p.voice);
 if(voices.length?!voices.includes(voice):voice!=='')return {ok:false,code:'bad_voice',message:'Choose a voice.'};
 return {ok:true,body:{engine:e.id,model,voice}};}

// ---- Try live state machine: idle -> ticketing -> connecting -> live -> ending -> ended | error. One Start in flight; illegal events are rejected.
const LIVE=['idle','ticketing','connecting','live','ending','ended','error'];
const BUSY=['ticketing','connecting','live','ending'];
const liveInitial=()=>({status:'idle'});
const liveBusy=s=>BUSY.includes(s&&s.status);
function liveTransition(state,event){
 const status=state&&state.status,type=event&&event.type;
 const go=(next,effects)=>({ok:true,ignored:false,state:next,effects});
 const illegal=()=>({ok:false,ignored:false,state,effects:[],rejection:{atlas_metric:'ai_live',illegal:true,status:status||'unknown',event:type||'unknown'}});
 if(!LIVE.includes(status))return illegal();
 switch(type){
  case 'start':
   if(BUSY.includes(status))return {ok:true,ignored:true,state,effects:[]};
   return go({status:'ticketing'},['mic','ticket']);
  case 'ticket_ok':return status==='ticketing'?go({status:'connecting'},['open_socket']):illegal();
  case 'ready':return status==='connecting'?go({status:'live'},['start_timer']):illegal();
  case 'stop':
   if(status==='ticketing'||status==='connecting')return go({status:'ended',reason:'stopped'},['release']);
   if(status==='live')return go({status:'ending',reason:'stopped'},['send_stop']);
   if(status==='ending')return {ok:true,ignored:true,state,effects:[]};
   return illegal();
  case 'cap':return status==='live'?go({status:'ending',reason:'time_cap'},['send_stop']):illegal();
  case 'end':
   if(!['connecting','live','ending'].includes(status))return illegal();
   return go({status:'ended',reason:status==='ending'&&state.reason?state.reason:safeCode(event.reason,'stopped')},['release']);
  case 'closed':
   if(status==='ending')return go({status:'ended',reason:state.reason||'stopped'},['release']);
   if(status==='connecting'||status==='live')return go({status:'error',code:'closed'},['release']);
   return illegal();
  case 'fail':return BUSY.includes(status)?go({status:'error',code:safeCode(event.code)},['release']):illegal();
  case 'reset':return status==='ended'||status==='error'?go({status:'idle'},[]):illegal();
  default:return illegal();}}

// ---- browser protocol frames from the server
const MAX_TEXT=2000,MAX_LINES=400;
function parseFrame(data){
 const ignore={kind:'ignore'};
 if(data instanceof ArrayBuffer||ArrayBuffer.isView(data)){
  const buf=data instanceof ArrayBuffer?data:data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength);
  const n=buf.byteLength-(buf.byteLength%2);
  return n>0?{kind:'audio',pcm:n===buf.byteLength?buf:buf.slice(0,n)}:ignore;}
 if(typeof data!=='string'||!data)return ignore;
 let m;try{m=JSON.parse(data);}catch{return ignore;}
 if(!obj(m))return ignore;
 if(m.type==='ready')return {kind:'ready'};
 if(m.type==='interrupt')return {kind:'interrupt'}; // the person spoke over ATLAS: drop queued playback now
 if(m.type==='transcript'){if(m.who!=='you'&&m.who!=='atlas')return ignore;return {kind:'transcript',who:m.who,text:str(m.text).slice(0,MAX_TEXT),final:m.final===true};}
 if(m.type==='end')return {kind:'end',reason:safeCode(m.reason,'stopped')};
 if(m.type==='error')return {kind:'error',code:safeCode(m.code)};
 return ignore;}
// A non-final frame is a delta for the open line of that side; a final frame carries the full text (kept when empty) and closes it.
function transcriptApply(lines,frame){
 const out=arr(lines).slice(),f=obj(frame);if(!f||(f.who!=='you'&&f.who!=='atlas'))return out;
 let i=-1;for(let k=out.length-1;k>=0;k--)if(out[k].who===f.who&&!out[k].final){i=k;break;}
 const text=str(f.text);
 if(i<0){if(!text)return out;out.push({who:f.who,text:text.slice(0,MAX_TEXT),final:f.final===true});}
 else{const open=out[i];out[i]={who:f.who,text:(f.final&&text?text:open.text+(f.final?'':text)).slice(0,MAX_TEXT),final:f.final===true};}
 return out.length>MAX_LINES?out.slice(out.length-MAX_LINES):out;}

// ---- the WebSocket: no query string; the single-use ticket travels as a subprotocol next to 'atlas-live', which the server echoes.
const TICKET=/^[A-Za-z0-9._~+-]{16,2048}$/; // RFC 7230 token characters only, so it is a valid subprotocol
const ticketOk=t=>typeof t==='string'&&TICKET.test(t);
// path: the route under the app's base path (AtlasAuth.path, the same rule as every API call), e.g. /run/atlas/api/admin/ai/live.
const LIVE_ROUTE='/api/admin/ai/live',LIVE_PATH=/^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*\/api\/admin\/ai\/live$/;
function liveSocketArgs(origin,ticket,path=LIVE_ROUTE){
 if(!ticketOk(ticket)||typeof origin!=='string'||!/^https?:\/\/[^/?#]+$/.test(origin)||typeof path!=='string'||!LIVE_PATH.test(path)||path.split('/').includes('..'))return null;
 return {url:origin.replace(/^http/,'ws')+path,protocols:['atlas-live','ticket.'+ticket]};}

// ---- Try live playback pacing. The provider streams faster than real time and the bridge does not pace; the duplex worklet's ring
// holds 0.35 s and drops the oldest. So received PCM waits here, on the main thread, and is fed to the player about PLAY_AHEAD_MS ahead
// of what it reports queued (the worklet meter's queuedMs, every ~32 ms; the ScriptProcessor fallback's exact queue). Frames are sliced
// to 40 ms so one post never overshoots. A meter can be produced before recent posts reached the audio thread, so posts younger than
// PLAY_GUARD_MS still count as queued: the estimate errs on the full side, never past the ring. Bounded at PLAY_MAX_MS (oldest first).
const PLAY_RATE=24000,PLAY_AHEAD_MS=200,PLAY_GUARD_MS=50,PLAY_SLICE=PLAY_RATE*2*40/1000,PLAY_MAX_MS=120000;
const pcmMs=bytes=>bytes/2/PLAY_RATE*1000;
const playQueue=()=>({items:[],bytes:0,ahead:0,sent:[]});
function playPush(q,buf){
 const n=buf.byteLength-(buf.byteLength%2);
 for(let at=0;at<n;at+=PLAY_SLICE){const b=buf.slice(at,Math.min(n,at+PLAY_SLICE));q.items.push(b);q.bytes+=b.byteLength;}
 while(pcmMs(q.bytes)>PLAY_MAX_MS&&q.items.length){q.bytes-=q.items.shift().byteLength;}}
// queuedMs: what the player reports it holds. now (ms, the worklet path only): when the report arrived.
function playMeter(q,queuedMs,now){
 const held=Number.isFinite(queuedMs)&&queuedMs>0?queuedMs:0;
 if(Number.isFinite(now)){q.sent=q.sent.filter(s=>now-s.at<PLAY_GUARD_MS);q.ahead=held+q.sent.reduce((t,s)=>t+s.ms,0);}
 else q.ahead=held;}
// The frames to hand to the player now; each one raises the estimate of what it holds.
function playTake(q,now){
 const out=[];
 while(q.items.length&&q.ahead<PLAY_AHEAD_MS){const b=q.items.shift(),ms=pcmMs(b.byteLength);q.bytes-=b.byteLength;q.ahead+=ms;if(Number.isFinite(now))q.sent.push({at:now,ms});out.push(b);}
 return out;}
function playClear(q){q.items.length=0;q.bytes=0;q.ahead=0;q.sent.length=0;}
const playQueuedMs=q=>pcmMs(q.bytes);

// ---- clock and messages
const CAP_MS=5*60*1000;
const two=n=>String(n).padStart(2,'0');
function clock(ms){const s=Math.max(0,Math.floor((Number(ms)||0)/1000));return two(Math.floor(s/60))+':'+two(s%60);}
function endText(reason){
 const r=safeCode(reason);
 if(r==='stopped')return 'Session ended.';
 if(r==='time_cap')return 'Session ended at the 5 minute cap.';
 if(r==='idle')return 'Session ended after 60 seconds of silence.';
 return 'Session ended ('+r+').';}
const LIVE_TEXT={mic_denied:'The microphone was not allowed. Allow it for this site, then start again',mic_unavailable:'No microphone is available in this browser',audio_unavailable:'This browser cannot play the session audio',
 closed:'The connection closed during the session',protocol:'The server did not accept the live protocol',rate_limited:'Too many live sessions this hour',forbidden:'Only a verified admin of the operator tenant can try live sessions',not_configured:'No usable key for this provider',
 auth:'The provider refused the key',bad_request:'The server refused this engine, model or voice',ticket:'The session ticket was refused',upstream:'The provider could not be reached'};
function liveErrorText(code){const c=safeCode(code);return (LIVE_TEXT[c]||'The live session failed')+' ('+c+').';}

// ---- PCM helpers for the ScriptProcessor fallback (the AudioWorklet path uses voice-worklet.js)
function floatToPcm16(f){const out=new Int16Array(f.length);for(let i=0;i<f.length;i++){const v=Math.max(-1,Math.min(1,f[i]));out[i]=v<0?Math.round(v*32768):Math.floor(v*32767);}return out;}
function pcm16ToFloat(p){const out=new Float32Array(p.length);for(let i=0;i<p.length;i++)out[i]=p[i]/32768;return out;}
function resampleLinear(input,from,to){
 if(from===to)return input;
 const n=Math.floor(input.length*to/from),out=new Float32Array(n),step=from/to;
 for(let i=0;i<n;i++){const x=i*step,j=Math.floor(x),t=x-j,a=input[j]||0,b=j+1<input.length?input[j+1]:a;out[i]=a+(b-a)*t;}
 return out;}
function rms(f){if(!f||!f.length)return 0;let s=0;for(let i=0;i<f.length;i++)s+=f[i]*f[i];return Math.sqrt(s/f.length);}

return {safeCode,modelIdOk,parseProviders,vaultLine,dateLabel,cardView,validateKey,testResultText,keyErrorText,codeFor,ticketOk,liveSocketArgs,engineOptions,usableAny,bannerText,ticketBody,
 liveInitial,liveTransition,liveBusy,parseFrame,transcriptApply,clock,endText,liveErrorText,floatToPcm16,pcm16ToFloat,resampleLinear,rms,CAP_MS,MAX_LINES,MAX_TEXT,
 playQueue,playPush,playMeter,playTake,playClear,playQueuedMs,PLAY_AHEAD_MS,PLAY_MAX_MS};
});
