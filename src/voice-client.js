/* Real PersonaPlex transport. No browser speech recognition or synthetic read-aloud fallback. */
'use strict';
(()=>{
const {html,setHTML,insertHTML,trusted}=window.AtlasSafe;
const $=id=>document.getElementById(id), bridge=window.ATLAS_VOICE_BRIDGE;
const labels=['Context','Contribution','Approach','Outcome','Evidence','Customer relevance'];
let boot=null, generation=0, socket=null, stream=null, audio=null, node=null, source=null;
let phase='idle', muted=false, current=null, startedAt=0, timer=null, heardOutput=false, accumulated='', lastNotes=null;let micLabel='',micPeak=0,micWatch=0;
let outputItem=null, lastPlaybackAck=0;
let halted=false, droppedTotal=0;
const providerName=()=>boot?.providerLabel||(boot?.provider==='openai'?'OpenAI Realtime':'NVIDIA PersonaPlex');
// ATL-68: a Studio sandbox test. The Studio sets a draft id (and the consultant switch) in sessionStorage; it counts only while the server's bootstrap
// says studioSandbox: true (verified admins). Then the socket opens /api/voice?studio=..&as=.. and the start carries no project, no gap and no memory;
// nothing the interview produces is saved (no autoSave, no library sync, no private memory, Apply disabled). Anything else is a normal interview.
const SANDBOX_NOTE='Studio test: not saved to any project';
function sandboxTest(b){if(b?.studioSandbox!==true)return null;let id=null,consultant=false;try{id=sessionStorage.getItem('atlas.studio.testDraft');consultant=sessionStorage.getItem('atlas.studio.testConsultant')==='1';}catch{}return id&&/^[0-9a-f]{32}$/.test(id)?{draft:id,as:consultant?'consultant':'admin'}:null;}
let sandboxRun=null; // the test the running (or last) interview started as, or null
let checking=null, readyWatch=null, activeSnapshot=null, permissionPending=false;
// Restart: the consent given on this page (reused only for the same project and the same terms), the teardown of the last
// session (so a new one never overlaps it), and a guard against double clicks.
let lastConsent=null, teardown=Promise.resolve(), restarting=false;
// A proof request (F2) is one-shot: the start that carried it consumes it on 'ready', on an error or close before 'ready',
// and a consent dialog closed without starting consumes it too, so the next start is a full interview. Only the request
// this start used is consumed, and only while the workspace still offers it (a newer request is never cleared).
let gapUsed=null, consentStarting=false;
function consumeGap(){const g=gapUsed;gapUsed=null;try{if(g&&bridge.context()?.gap===g)bridge.gapConsumed?.();}catch{}}
// Session event bus for the live story board and the gap results (F5, F2): the server's session events, plus 'reset'
// wherever the 'atlas-quality' reset fires. 'atlas-quality' itself is unchanged.
const SESSION_EVENTS=['ready','time_up','wrap_up','audio_stopped','reporting','notes','ended'];
function sessionEvent(detail){window.dispatchEvent(new CustomEvent('atlas-session',{detail}));}
function resetBoards(){window.dispatchEvent(new CustomEvent('atlas-quality',{detail:{type:'reset'}}));sessionEvent({type:'reset'});}
const closed=(s,ms)=>!s||s.readyState===3?Promise.resolve():new Promise(r=>{const t=setTimeout(r,ms);s.onclose=()=>{clearTimeout(t);r();};});
// Memory is part of the one consent sentence whenever it is configured and switched on (WOW_ZERO_CONFIG §3.4); unknown counts as on.
const memoryWanted=b=>!!b?.memory&&bridge.memoryState?.().on!==false;
const terms=b=>JSON.stringify({provider:b.provider,captureRequired:!!b.captureRequired,transcription:!!b.transcription,memory:!!b.memory,memoryOn:memoryWanted(b),identity:b.identity?.name||''});
// The idle label and the start control follow the page mode (AtlasAuth.mode, §3.3).
const IDLE={live:'Ready',offline:'Not connected',network:'Not reachable',expired:'Signed out'};
const idleLabel=()=>IDLE[window.AtlasAuth?.mode]||'Not connected';
const homeUrl=()=>typeof window.ATLAS_HOME==='string'&&/^https:\/\/[a-z0-9.-]+$/.test(window.ATLAS_HOME)?window.ATLAS_HOME+'/go/start':'';
let readyFor=0,queuedFor=0;
// ATL-109: the one source of the wait text (the server sends only position and etaMinutes). Nothing is started while waiting, so nothing is lost.
const queuedText=(n,m)=>'All interview lines are busy. You are number '+n+', expected wait about '+m+(m===1?' minute':' minutes')+'. Nothing is lost.';
window.AtlasQueuedText=queuedText;
const showQueued=on=>{const q=$('voiceQueued');if(q)q.hidden=!on;};
const reusable=(b,c)=>!!(lastConsent&&b&&c&&b.codecAvailable&&!b.busy&&c.workspaceId===lastConsent.workspaceId&&c.project?.id===lastConsent.projectId&&terms(b)===lastConsent.terms&&b.voices?.includes(lastConsent.voice));
const canReuse=()=>reusable(boot,bridge.context());
// How the reused choices are described, from what this server actually does with them.
const choices=()=>{const b=boot||{};if(b.captureRequired)return 'transcribed and saved with a report';if(!lastConsent?.capture)return ['kyutai','workers'].includes(b.provider)?'transcribed live, not kept after the session':'not transcribed';return 'transcribed and saved to your project'+(b.liveLedger||b.structuredNotes?' with a report':'');};
function status(state,heading,message){phase=state;const rec=$('recordingLive');if(rec)rec.hidden=state!=='live';queueMicrotask(livePill);if($('soundHelp')){$('soundHelp').hidden=!['connecting','live'].includes(state);if($('soundHelp').hidden)$('soundHelpPanel').hidden=true;}$('voiceState').textContent=state==='live'?providerName()+' connected':state==='idle'?idleLabel():state==='ending'?'Preparing notes':state.charAt(0).toUpperCase()+state.slice(1);$('voiceHeading').textContent=heading;$('voiceMessage').textContent=message;if($('voiceRestartDialog')?.open&&!['connecting','live','error'].includes(state))$('voiceRestartDialog').close();if(state==='idle'||state==='error')$('voicePrivacy').textContent='Microphone off. No audio is streaming. Live voice starts only after connection and consent.';controls();}
function controls(){const active=['preparing','connecting','live'].includes(phase), ending=phase==='ending';$('voiceStart').disabled=active||ending;$('voiceMute').disabled=phase!=='live';$('voiceEnd').disabled=!active&&!ending;$('voiceEnd').textContent=ending?'Discard pending notes':phase==='preparing'||phase==='connecting'?'Cancel connection':'End interview';const again=['connecting','live'].includes(phase)||(phase==='error'&&canReuse());$('voiceRestart').disabled=!again||restarting;if(['connecting','live'].includes(phase))$('voiceRestart').setAttribute('aria-haspopup','dialog');else $('voiceRestart').removeAttribute('aria-haspopup');$('voiceMute').textContent=muted?'Unmute microphone':'Mute microphone';$('voiceMute').setAttribute('aria-pressed',String(muted));$('voiceOrb').classList.toggle('active',phase==='live');window.AtlasOrbUI?.state(phase,muted);}
function after(message){$('voiceAfter').hidden=false;$('voiceAfter').textContent=message;}
function sync(){livePill();const c=bridge.context();$('voicePanel').hidden=false;const real=c&&!c.isNew;$('orbProjectTitle').textContent=real?c.project.title:c?'A new project':'No project selected yet.';$('orbProjectMeta').textContent=real?[c.display?.consultant,c.display?.role,c.project.stage].filter(Boolean).join(' · '):c?'Just start talking. ATLAS creates the project from your story.':'Give the interviewer an authorized project alias. It will ask for the details.';document.body.classList.toggle('has-voice-project',!!real);if(current&&c&&(c.workspaceId!==current.workspaceId||c.project.id!==current.project.id))cancel('Project changed. The microphone was stopped.');if(current&&!c)cancel('Project closed.');controls();}
function request(path,options={}){return window.AtlasAuth.fetch(path,options);}
const NOT_ANSWERING='ATLAS isn’t answering right now. Try again in a minute.';
// Same bootstrap contract as before, through AtlasAuth: an expiry throws AtlasAuth.Expired, other failures give one line.
// It never opens the address form: #connectionDetails is only for the "Connection & privacy" panel the user opens.
async function check(){
 if(checking)return checking;
 checking=(async()=>{boot=null;$('connectionSummary').textContent='Checking ATLAS…';$('connectionDetails').replaceChildren();$('remotePreferenceBox').hidden=true;$('voiceSignout').hidden=true;
 try{if(!['http:','https:'].includes(location.protocol))throw Error('This is an offline copy of ATLAS.');const r=await request('/api/bootstrap',{signal:AbortSignal.timeout(8000)});if(!r.ok)throw Error(NOT_ANSWERING);let b;try{b=await r.json();}catch{throw Error(NOT_ANSWERING);}if(b?.protocol!=='atlas-personaplex-pcm-v1')throw Error(window.ATLAS_RUNTIME?NOT_ANSWERING:'This is not a compatible ATLAS voice gateway.');boot=b;$('connectionSummary').textContent=b.codecAvailable?'ATLAS is ready. The voice model is checked when you start, not assumed from configuration.':'Voice isn’t available right now. Your projects are safe.';
 const values=[['Identity',b.identity.name+' · '+(b.identity.mode==='entra'?'Microsoft sign-in':b.identity.mode==='access'?'signed in':'local developer only')],['Voice model',b.model+' · not yet inference-tested'],['Capacity',b.busy?'All interview slots are in use':(b.capacity>1?'Up to '+b.capacity+' interviews at once':'One interview at a time')],['Per-user memory',b.memory?(bridge.memoryState?.().on===false?'Off for your conversations':'Hindsight configured; recall checked on start'):'Not configured'],['Consultant notes',b.transcription?(b.liveLedger?'Live input transcription + quote-grounded candidate ledger configured':['kyutai','workers'].includes(b.provider)?'Live transcription configured; evidence analyst not configured':b.structuredNotes?'NVIDIA transcription + extractive topic notes configured':'NVIDIA transcription configured; manually organize notes'):'Transcription not configured'],['Session limit',Math.floor(b.maxSeconds/60)+' minutes']];for(const [k,v]of values){const row=document.createElement('div'),a=document.createElement('strong'),z=document.createElement('span');a.textContent=k;z.textContent=v;row.append(a,z);$('connectionDetails').append(row);} $('remotePreferenceBox').hidden=!b.memory||b.provider==='workers';$('voiceSignout').hidden=!(b.provider==='workers'||b.identity.mode==='entra');return b;
 }catch(e){if(e instanceof window.AtlasAuth.Expired){$('connectionSummary').textContent=e.message;throw e;}$('connectionSummary').textContent=e.message;return null;}finally{checking=null;}
 })().finally(()=>{checking=null;});return checking;
}
// Live: an information panel. Offline: one link to the live workspace; the address form only under "Use a different ATLAS address".
function paintSetup(){const off=window.AtlasAuth?.mode==='offline',home=homeUrl();$('offlineHome').hidden=!(off&&home);if(home)$('offlineOpenHome').href=home;
 let local=false;try{local=!!window.ATLAS_LOCAL?.snapshot().profiles.some(u=>u.projects.some(p=>!p.sample));}catch{}$('offlineProjects').hidden=!(off&&local);
 $('gatewayAdvanced').hidden=!off;if(off&&!home)$('gatewayAdvanced').open=true;$('voiceCheck').hidden=off;}
async function showSetup(){paintSetup();if(!$('voiceConnectionDialog').open)$('voiceConnectionDialog').showModal();try{await check();}catch{}}
function renderStart(){const mode=window.AtlasAuth?.mode,home=homeUrl(),offline=mode==='offline'&&!!home,link=$('voiceOpenHome');
 $('voiceStart').hidden=offline||mode==='network';link.hidden=!offline;if(home)link.href=home;else link.removeAttribute('href');$('voiceNetwork').hidden=mode!=='network';
 if($('emptyVoiceNote'))$('emptyVoiceNote').hidden=!(mode==='offline'&&!home);
 const card=$('cardConnection');if(card){card.hidden=mode!=='offline';card.textContent=offline?'Open ATLAS ↗':'Set up conversational voice ↗';}
 if(phase==='idle')$('voiceState').textContent=idleLabel();controls();}
// The consent sentence names memory only when it is configured and on; widening it clears the tick (§3.4).
function paintConsent(b){if(!b?.captureRequired)return;const mem=memoryWanted(b);
 $('modelConsentText').textContent='I agree that this conversation is transcribed and saved with a report to my project, and that, once reviewed and validated, it may be used as reference material for future Mantu projects.'+(mem?' ATLAS also keeps a private memory of our conversations, stored with its memory service (Hindsight), so it can pick up where we left off. I can see or erase it in my profile.':'')+' I am allowed to share this project’s details.';
 const line=$('memoryLine');line.hidden=!b.memory;line.disabled=false;line.textContent=mem?'Turn off memory for my conversations':'Turn on memory';}
async function begin(){
 showQueued(false);
 window.AtlasOrbUI?.stopPreview();if(['preparing','connecting','live','ending'].includes(phase))return;
 const attempt=++generation,A=window.AtlasAuth,ready='One thoughtful question at a time. Your contribution, the decisions, and what really changed.';status('preparing','Checking your voice connection.','Microphone off. Checking that ATLAS is ready.');
 await A.probe();if(attempt!==generation)return;
 if(A.mode==='offline'){status('idle','Tell me about the work.',ready);showSetup();return;}
 let b=null;try{b=await check();}catch(e){if(attempt!==generation)return;if(e instanceof A.Expired){status('idle','Your sign-in expired.','Your work is kept on this page. Reconnect, then start again.');A.expired({resume:'start'});return;}}
 if(attempt!==generation)return;
 if(!b){status('idle','ATLAS isn’t answering right now.','Try again in a minute. Your projects are safe.');return;}
 if(!b.codecAvailable){status('idle','Voice isn’t available right now.','Your projects are safe.');return;}
 if(b.busy){status('idle','The interviewer is in another session.','Try again when that interview ends. Your project is unchanged.');return;}
 await Promise.race([bridge.restored?.(),new Promise(r=>setTimeout(r,3000))]);if(attempt!==generation)return; // a returning user's projects (§3.6)
 if(b.memory&&b.captureRequired){await bridge.loadMemory?.();if(attempt!==generation)return;}
 status('idle','Tell me about the work.',ready);
 const c=bridge.context();if(!c){status('idle','Editing is paused.','Recover this workspace before starting an interview.');return;}
 $('modelVoice').replaceChildren();for(const value of b.voices){const opt=document.createElement('option'),name=value.replace('.pt','');opt.value=value;opt.textContent=name+' · '+providerName();$('modelVoice').append(opt);}
 $('modelVoice').value=b.defaultVoice;document.getElementById('providerConsentText').textContent='Your microphone audio and current project context will be sent through ATLAS to '+providerName()+'. The AI will ask questions aloud. Use only material authorized for this provider.'+(['kyutai','workers'].includes(b.provider)?' Your speech is transcribed live so ATLAS can reply; without transcript capture that text is not kept after the session.':'');document.querySelector('#captureConsentRow span').textContent=b.provider!=='personaplex'?'Transcribe my microphone input during this session and use exact recognized excerpts for candidate notes and quality follow-ups. No raw audio is saved by this gateway.':'Temporarily buffer microphone-only audio in server memory, then use the configured NVIDIA transcription service for notes I will review.';$('modelConsent').checked=false;$('voiceConsentStart').disabled=true;
 $('captureConsent').checked=false;$('captureConsentRow').hidden=!b.transcription;$('captureUnavailable').hidden=b.transcription;
 $('voicePickRow').hidden=b.voices.length<=1;
 $('voiceConsentEyebrow').textContent='BEFORE WE LISTEN';$('voiceConsentTitle').textContent='A conversation with ATLAS.';$('memoryLine').hidden=true;
 $('memoryConsentRow').hidden=!b.memory;$('memoryConsent').checked=b.memory;
 $('consentIdentity').textContent='Session identity: '+b.identity.name+'. Per-user memory is selected by the server, never by a local workspace selector.';
 if(b.captureRequired){ // ONE consent step (§3.4): one tick, the only required action. Its sentence names memory only when it is on.
  const P=window.AtlasProfile,first=P?.firstName?.()||'',name=P?.confirmedName?.()||'',email=P?.email?.()||b.email||b.identity?.name||'';
  $('voiceConsentEyebrow').textContent='BEFORE WE START';if(first)$('voiceConsentTitle').textContent='Ready when you are, '+first+'.';
  $('providerConsentText').textContent='ATLAS will ask about this project out loud and listen to your answers. It takes fifteen minutes at most, and you can pause or stop at any time.'+(sandboxTest(b)?' This is a Studio test of a draft: it is not saved to any project.':'');
  $('consentTip').textContent='Your browser will then ask to use your microphone. Headphones give the clearest conversation.'+(b.admin?' Admin mode: a faster interview. Say “wrap it up” whenever you want to finish.':'');
  paintConsent(b);$('memoryConsentRow').hidden=true;$('memoryConsent').checked=false;
  $('consentIdentity').textContent=email?'Signed in as '+(name?name+' · ':'')+email:'';
  $('captureConsentRow').hidden=true;$('captureConsent').checked=true;$('voiceConsentStart').textContent='Start conversation';}
 if(b.features?.gapInterview&&c.gap)$('providerConsentText').textContent+=' This is a 5-minute proof request for '+(c.gapAlias||'a bid')+'.';
 if(!$('voiceConsentDialog').open)$('voiceConsentDialog').showModal();
}
async function stopDevices(){clearTimeout(readyWatch);readyWatch=null;clearInterval(timer);timer=null;if(stream){stream.getTracks().forEach(t=>t.stop());stream=null;}if(node){try{node.port.postMessage({type:'state',enabled:false,muted:true});node.port.postMessage({type:'flush'});node.disconnect();}catch{}node=null;}if(source){try{source.disconnect();}catch{}source=null;}const old=audio;audio=null;if(old)try{await old.close();}catch{}$('inputMeter').value=0;$('outputMeter').value=0;$('voiceOrb').style.setProperty('--voice-scale','1');window.AtlasOrbUI?.reset();}
function cancel(message='Voice session stopped.'){if(!['preparing','connecting','live','ending'].includes(phase))return;consumeGap();generation++;const s=socket;socket=null;try{if(s?.readyState===1)s.send(JSON.stringify({type:'discard'}));s?.close();}catch{}teardown=Promise.all([closed(s,3000),stopDevices()]);current=null;permissionPending=false;status('idle','Your microphone is off.',message);}
function fail(message){consumeGap();generation++;const s=socket;socket=null;try{s?.close();}catch{}teardown=Promise.all([closed(s,3000),stopDevices()]);permissionPending=false;status('error','The voice connection stopped.',message+' No fallback voice was used.');}
async function start(){outputItem=null;lastPlaybackAck=0;resetBoards();if(!$('modelConsent').checked||!boot)return;const snapshot=bridge.context();if(!snapshot)return;const sb=sandboxTest(boot);sandboxRun=sb;gapUsed=sb?null:snapshot.gap||null;consentStarting=$('voiceConsentDialog').open;$('voiceConsentDialog').close();const memory=sb?false:boot.captureRequired?memoryWanted(boot):$('memoryConsent').checked;lastConsent={workspaceId:snapshot.workspaceId,projectId:snapshot.project?.id,terms:terms(boot),voice:$('modelVoice').value,capture:$('captureConsent').checked,memory};const token=++generation;current=snapshot;activeSnapshot=snapshot;lastNotes=null;heardOutput=false;accumulated='';$('agentText').textContent='';$('voiceTimer').textContent='00:00';$('voiceAfter').hidden=true;muted=false;status('preparing','Let’s connect your microphone.','The model will introduce itself and lead the interview.');permissionPending=true;
 try{
 if(!window.isSecureContext||!navigator.mediaDevices?.getUserMedia)throw Error('Microphone access requires HTTPS or localhost in a full browser.');
 const acquired=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false});
 if(token!==generation){acquired.getTracks().forEach(t=>t.stop());return;}stream=acquired;permissionPending=false;micLabel=stream.getAudioTracks()[0]?.label||'default input';micPeak=0;for(const track of stream.getAudioTracks()){track.addEventListener?.('ended',()=>{if(token===generation&&['preparing','connecting','live'].includes(phase))fail('The microphone was disconnected. Reconnect it, then start a new session.');},{once:true});}
 audio=new AudioContext({latencyHint:'interactive'});await audio.resume().catch(()=>{});if(token!==generation)return;halted=false;audio.onstatechange=onAudioState;
 if(audio.state!=='running')soundBlocked();
 const url=URL.createObjectURL(new Blob([$('atlasVoiceWorklet').textContent],{type:'text/javascript'}));try{await audio.audioWorklet.addModule(url);}finally{URL.revokeObjectURL(url);}if(token!==generation)return;
 node=new AudioWorkletNode(audio,'atlas-duplex',{numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1]});source=audio.createMediaStreamSource(stream);
 // Straight into the worklet: its band-limited resampler is the anti-alias filter (flat to 10 kHz, aliases >= 80 dB down).
 source.connect(node);node.connect(audio.destination);
 node.port.onmessage=e=>{if(token!==generation)return;onWorkletMessage(e.data);};
 const voiceTarget=(window.ATLAS_RUNTIME&&(window.ATLAS_RUNTIME.basePath==='/run/atlas/'||window.ATLAS_RUNTIME.basePath==='/run/atlas-dev/'))?new URL(window.ATLAS_RUNTIME.basePath.replace(/\/$/,'')+'/api/voice',location.href):new URL('/api/voice',location.href);
 if(sb){voiceTarget.searchParams.set('studio',sb.draft);voiceTarget.searchParams.set('as',sb.as);}socket=new WebSocket(voiceTarget.href.replace(/^http/,'ws'));socket.binaryType='arraybuffer';const mine=socket;
 readyWatch=setTimeout(()=>{if(token===generation&&phase==='connecting')fail('The voice provider did not become ready within 60 seconds. Check the configured service and retry.');},60000);
 status('connecting','Preparing your voice interviewer.','Your microphone is open locally. Audio is not sent until the selected provider confirms it is ready.');
 mine.onopen=()=>{if(token!==generation){mine.close();return;}mine.send(JSON.stringify({type:'start',csrf:boot.csrf,consent:true,...(sb?{}:{project:snapshot.project}),voice:$('modelVoice').value,capture:$('captureConsent').checked,memory,language:(navigator.languages&&navigator.languages[0])||navigator.language||'en',...(!sb&&boot.features?.gapInterview&&snapshot.gap?{gap:snapshot.gap}:{})}));};
 mine.onmessage=e=>{if(token!==generation)return;if(e.data instanceof ArrayBuffer){if(e.data.byteLength%2){fail('Invalid audio frame from the gateway.');return;}heardOutput=true;node?.port.postMessage({type:'audio',buffer:e.data,item_id:outputItem},[e.data]);return;}let m;try{m=JSON.parse(e.data);}catch{fail('Invalid gateway message.');return;}receive(m,token);};
 // Before 'ready', an error or a close runs ONE handler per attempt: devices off, idle, then a bootstrap check that tells an
 // expired sign-in (§3.7) from a voice failure. After 'ready', the handlers are unchanged.
 let settled=false;const early=kind=>{if(token!==generation||readyFor===token)return false;if(queuedFor===token)return true;if(!settled){settled=true;preReady(token,kind);}return true;};
 mine.onerror=()=>{if(early('error'))return;if(token===generation)fail('The secure voice gateway could not be reached. Check the selected voice service.');};
 mine.onclose=()=>{if(early('close'))return;if(token!==generation)return;consumeGap();socket=null;stopDevices();if(['preparing','connecting','live'].includes(phase))status('error','The microphone is off.','The voice connection closed before the interview finished. Nothing was approved.');else if(phase==='ending')status('idle','Your interview has ended.','The microphone and voice stream are closed.');controls();};
 }catch(e){if(token!==generation)return;fail(e.name==='NotAllowedError'?'Microphone permission was declined, by the browser or by macOS/Windows privacy settings. Allow it (macOS: System Settings → Privacy & Security → Microphone → enable your browser) and start again.':e.name==='NotFoundError'?'No microphone was found. Connect or select an input device, then start again.':e.name==='NotReadableError'?'The microphone is in use by another app or blocked by the system. Close the other app or check privacy settings, then start again.':e.message||'The browser could not start audio.');}}
async function preReady(token,kind){consumeGap();clearTimeout(readyWatch);const s=socket;socket=null;try{s?.close();}catch{}permissionPending=false;await stopDevices();if(token!==generation)return;
 status('idle','Checking the connection.','Microphone off. No audio is streaming.');
 try{await check();}catch(e){if(token!==generation)return;if(e instanceof window.AtlasAuth.Expired){status('idle','Your sign-in expired.','Your work is kept on this page. Reconnect, then start again.');window.AtlasAuth.expired({resume:'start'});return;}}
 if(token!==generation)return;
 if(kind==='error')fail('The secure voice gateway could not be reached. Check the selected voice service.');else{current=null;status('error','The microphone is off.','The voice connection closed before the interview finished. Nothing was approved.');}}
function receive(m,token){
 if(m.type==='queued'){queuedFor=token;clearTimeout(readyWatch);consumeGap();const q=socket;socket=null;try{q?.close();}catch{}permissionPending=false;stopDevices().then(()=>{if(token!==generation)return;const n=Math.max(1,Math.floor(Number(m.position))||1),e=Math.max(1,Math.ceil(Number(m.etaMinutes))||1);status('idle',queuedText(n,e),'Microphone off. No audio is streaming. Retry when you are ready.');if($('voiceQueuedText'))$('voiceQueuedText').textContent=queuedText(n,e);showQueued(true);});return;}
 if(m.type==='ready'){readyFor=token;consumeGap();clearTimeout(readyWatch);chime();clearTimeout(micWatch);micPeak=0;
  // Permission can be granted while the OS still delivers silence; say so instead of waiting forever.
  micWatch=setTimeout(()=>{if(token===generation&&phase==='live'&&!muted&&micPeak<.0015){const t=stream?.getAudioTracks()[0];$('voiceMessage').textContent='ATLAS is not receiving sound from “'+micLabel+'”'+(t?.muted?' (the system is muting it)':'')+'. Check the input device and your system privacy settings for this browser, then speak again.';}},6000);startedAt=Date.now();phase='live';node?.port.postMessage({type:'state',enabled:true,muted:false});status('live','I’m here. Let’s talk about the work.',providerName()+' is connected. Answer naturally; ATLAS will ask one follow-up at a time.');$('voicePrivacy').textContent=boot?.provider!=='personaplex'?(m.capture?'Audio is streaming to '+providerName()+'. Consultant ASR text is processed for quote-grounded candidate notes; no automatic wiki publication.':'Audio is streaming to '+providerName()+'. Consultant transcript capture is off.'):(m.capture?'Audio is streaming to NVIDIA. Microphone-only audio is buffered in server memory for post-session transcription.':'Audio is streaming to NVIDIA. Consultant transcription is off for this session.');timer=setInterval(()=>{const seconds=Math.floor((Date.now()-startedAt)/1000);$('voiceTimer').textContent=String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0');},500);readyWatch=setTimeout(()=>{if(token===generation&&phase==='live'&&!heardOutput)after('The provider completed its handshake but no generated audio has arrived. Check the voice service. A handshake alone does not prove the model is speaking.');},20000);}
 else if(m.type==='agent_text'){accumulated=(accumulated+(typeof m.text==='string'?m.text:'')).slice(-60000);$('agentText').textContent=accumulated;$('agentText').scrollTop=$('agentText').scrollHeight;}
 else if(m.type==='agent_retract'){const n=Number.isInteger(m.chars)&&m.chars>0?Math.min(m.chars,accumulated.length):0;accumulated=accumulated.slice(0,accumulated.length-n);$('agentText').textContent=accumulated;} // a reply taken back: the consultant had not finished
 else if(m.type==='audio_turn'){outputItem=m.item_id;}
 else if(m.type==='clear_audio'){node?.port.postMessage({type:'flush'});window.AtlasOrbUI?.levels(0,0,{low:0,mid:0,high:0});}
 else if(['quality','user_text','quality_warning','user_speaking'].includes(m.type)){window.dispatchEvent(new CustomEvent('atlas-quality',{detail:m}));}
 else if(m.type==='error')fail(m.message||'The selected voice service is unavailable.');
 else if(m.type==='memory'){$('voiceTranscriptLabel').textContent=m.message+' · agent text is not consultant evidence';}
 else if(m.type==='status'){if(m.state==='transcribing'){status('ending','Let’s check what you said.',m.message);}else if(m.state==='connecting')$('voiceMessage').textContent=m.message;}
 else if(m.type==='audio_stopped'){stopDevices();if(phase==='live'||phase==='connecting')status('ending','Your microphone is off.','The voice stream has closed. Finishing the session.');}
 else if(m.type==='time_up'){if(phase==='live'){$('voiceHeading').textContent='Time is up.';$('voiceMessage').textContent=m.message||'Time is up.';}}
 else if(m.type==='wrap_up'){if(phase==='live'){status('live','ATLAS is wrapping up.','Closing the conversation and preparing your report.');setTimeout(()=>{if(phase==='live')end();},300);}}
  else if(m.type==='reporting'){if(phase==='ending')status('ending','Writing your report…','ATLAS is drafting a report from your conversation. This takes a few seconds.');}
  else if(m.type==='language'){if(phase==='live')$('voiceMessage').textContent=m.voice?`ATLAS switched to ${m.name}.`:`ATLAS understands ${m.name}; its voice answers in English for now.`;}
  else if(m.type==='notes'){lastNotes=m;if(sandboxRun||m.sandbox){current=null;after(SANDBOX_NOTE+'. Nothing from this test is added to a project, the library or private memory.');if(m.transcript)showNotes(m);}else if(m.transcript){autoSave(m);}else after(m.message||'No consultant transcript was captured.');}
 else if(m.type==='ended'){stopDevices();const s=socket;socket=null;try{s?.close();}catch{} /* the session is over: nothing is left to receive, and an open socket would read as "voice active" */status('idle',sandboxRun?'Studio test finished.':'Great work. Worth capturing.',sandboxRun?SANDBOX_NOTE+'.':lastNotes?.savedTo?'Saved to “'+lastNotes.savedTo+'”.'+(lastNotes.savedReport?' Your report is open for review.':'')+(lastNotes.persisted||lastNotes.library?'':' Not yet stored on this device.'):lastNotes?.transcript?'Review the consultant transcript before adding it to your project.':'The microphone and model stream are closed. '+(lastNotes?.message||'No project facts were approved.'));}
 if(SESSION_EVENTS.includes(m.type))sessionEvent(m);
}
function end(){if(phase==='ending'){cancel('Pending notes discarded. No project changes were applied.');return;}if(phase==='preparing'||phase==='connecting'){cancel('Connection cancelled. Your microphone is off.');return;}if(phase!=='live')return;stopDevices();status('ending','Your microphone is off.','Closing the voice session and preparing any enabled consultant transcript.');if(socket?.readyState===1)socket.send(JSON.stringify({type:'end'}));else cancel('The voice stream was already closed.');}
// Restart: throw this conversation away (never saved: discard, not end) and start a new one about the same project.
function askRestart(){if(restarting)return;if(phase==='error'){restart();return;}if(!['connecting','live'].includes(phase))return;const c=bridge.context();$('voiceRestartText').textContent='ATLAS stops listening now and throws this conversation away. Nothing from it is saved: no transcript, no report, no change to your project, and ATLAS will not remember it. A new conversation about “'+(c?.isNew?'a new project':(c?.project?.title||'this project'))+'” starts straight away, with the same choices you agreed to: '+choices()+(lastConsent?.memory?', private memory on':'')+'.';$('voiceRestartConfirm').disabled=false;if(!$('voiceRestartDialog').open)$('voiceRestartDialog').showModal();}
async function restart(){if(restarting)return;restarting=true;if($('voiceRestartDialog').open)$('voiceRestartDialog').close();
 try{cancel('This conversation was discarded. Nothing from it was saved.');const token=++generation;
  // Nothing of the discarded conversation stays on screen, whichever way the new one starts.
  resetBoards();accumulated='';$('agentText').textContent='';$('voiceTimer').textContent='00:00';
  if($('orbAccessibleState'))$('orbAccessibleState').textContent='Conversation discarded. Starting a new conversation.';
  status('preparing','Starting a new conversation.','Nothing from the previous conversation was saved.');
  await teardown;if(token!==generation)return; // the server lets go of the old conversation first
  const lapsed=e=>{if(!(e instanceof window.AtlasAuth.Expired))return null;if(token===generation){status('idle','Your sign-in expired.','Your work is kept on this page. Reconnect, then start again.');window.AtlasAuth.expired({resume:'start'});}return 'expired';};
  let b=await check().catch(lapsed);if(token!==generation||b==='expired')return;
  for(let i=0;i<5&&b?.busy;i++){await new Promise(r=>setTimeout(r,1000));if(token!==generation)return;b=await check().catch(lapsed);if(token!==generation||b==='expired')return;} // the server may still be letting go of the old one
  const c=bridge.context();
  if(reusable(b,c)){$('modelVoice').value=lastConsent.voice;$('modelConsent').checked=true;$('captureConsent').checked=lastConsent.capture;$('memoryConsent').checked=lastConsent.memory&&!!b.memory;restarting=false;await start();}
  else{status('idle','Tell me about the work.','Please confirm how this conversation may be used.');restarting=false;begin();}
 }finally{restarting=false;controls();const a=document.activeElement;if(!a?.matches?.('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href]')||a.closest('dialog:not([open])')){const t=['voiceRestart','voiceEnd','voiceStart'].map($).find(x=>x&&!x.disabled&&x.offsetParent);t?.focus();}}}
function toggleMute(){if(phase!=='live')return;muted=!muted;stream?.getAudioTracks().forEach(t=>t.enabled=!muted);node?.port.postMessage({type:'state',enabled:true,muted});controls();$('voiceState').textContent=muted?'Microphone muted · ATLAS may still speak':providerName()+' · listening';}
function autoSave(m){current=null; /* the session already delivered its notes: saving may create/switch the project without cancelling */try{const gap=m.mode==='gap',r=bridge.autoSave(activeSnapshot,m.sections||[],m.transcript,m.report||null,{mode:m.mode||'full',requestId:m.gap?.requestId,results:m.gap?.results,sandbox:!!sandboxRun||!!m.sandbox});activeSnapshot=null;m.savedTo=r.title;m.savedReport=r.report;m.persisted=r.persisted;const lib=!gap&&!!boot?.library;m.library=lib;after(gap?'Your proof answers are kept on this device only; nothing was sent. Review them, then choose to send them to the bid team or add them to your reference.'+(r.persisted?'':' Turn on “Save on this device” or export a backup before closing this tab.'):(r.report?'Saved to “'+r.title+'” with your report, notes and story draft. Your N+1 can now validate it.':'Saved to “'+r.title+'” with your notes and transcript.')+(r.persisted||lib?'':' It is kept in this browser tab only: turn on “Save on this device” or export a backup before closing.'));
 if(!gap)window.AtlasProfile?.guessPrompt?.($('voiceAfter'),r.projectId);if(r.report)(bridge.scheduleAutoReport||bridge.showReport)?.(r.projectId);
 // "Save on this device?" only when the library is off, the sync failed or was still pending at 10 s, or after a proof
 // interview (gap answers stay local, WOW §0 rule 6). A full interview the library accepted needs nothing more (§3.8).
 const t0=Date.now();Promise.race([lib?Promise.resolve(r.synced).catch(()=>null):Promise.resolve(null),new Promise(res=>setTimeout(()=>res(null),10000))]).then(res=>{
  if(lib&&!res){const note=document.createTextNode(' Not saved to ATLAS yet: it is kept in this tab. Turn on “Save on this device” or export a backup before closing.');$('voiceAfter').insertBefore(note,$('voiceAfter').querySelector('.guess-prompt'));}
  if(!r.persisted&&(gap||!lib||!res))setTimeout(()=>{if(!['preparing','connecting','live','ending'].includes(phase))bridge.enableSave?.();},Math.max(0,900-(Date.now()-t0)));});}
 catch(e){showNotes(m);$('voiceApplyStatus').textContent='Not saved automatically: '+e.message;}}
function showNotes(result){$('voiceNotesStatus').textContent=result.report?'Here is the report ATLAS drafted from your conversation, with your own words below. Check both, then save them to the project.':result.message||'The selected speech service transcribed the microphone. Review all text before use.';$('voiceReport').hidden=!result.report;bridge.renderReport?.($('voiceReport'),result.report||null);$('voiceNotesTitle').textContent=result.report?'Your interview report.':'Check what we captured.';$('voiceApplyNotes').textContent=sandboxRun?SANDBOX_NOTE:result.report?'Save report and checked notes to this project →':'Apply checked notes to this project →';$('consultantTranscript').textContent=result.transcript;const wrap=$('voiceNoteFields');wrap.replaceChildren();labels.forEach((label,i)=>{const section=document.createElement('div'),check=document.createElement('input'),l=document.createElement('label'),area=document.createElement('textarea');check.type='checkbox';check.id='acceptVoiceNote'+i;check.checked=!!result.sections?.[i];l.className='check';l.htmlFor=check.id;const t=document.createElement('span');t.textContent=label;l.append(check,t);area.id='voiceNote'+i;area.maxLength=6000;area.value=result.sections?.[i]||'';area.placeholder='Copy the relevant part of your transcript, or leave this topic open.';area.setAttribute('aria-label',label+' candidate notes');section.append(l,area);wrap.append(section);});$('voiceNotesConfirm').checked=false;$('voiceNotesConfirm').disabled=!!sandboxRun;$('voiceApplyNotes').disabled=true;$('voiceApplyStatus').textContent=sandboxRun?SANDBOX_NOTE:'';if(!$('voiceNotesDialog').open)$('voiceNotesDialog').showModal();}
$('voiceStart').onclick=begin;$('voiceSetup').onclick=showSetup;$('voiceCheck').onclick=()=>check().catch(()=>{});$('voiceRetry').onclick=()=>window.AtlasAuth.probe({fresh:true});if($('voiceQueuedRetry'))$('voiceQueuedRetry').onclick=begin;
$('memoryLine').onclick=async()=>{const b=boot;if(!b?.memory)return;const was=memoryWanted(b),line=$('memoryLine');line.disabled=true;
 try{await bridge.setMemory(!was);}catch(e){window.ATLAS_APP?.toast?.(e.message||'Memory could not be changed right now.');}
 if(memoryWanted(b)&&!was){$('modelConsent').checked=false;$('voiceConsentStart').disabled=true;}paintConsent(b);};$('modelConsent').onchange=e=>$('voiceConsentStart').disabled=!e.target.checked;$('voiceConsentStart').onclick=start;$('voiceMute').onclick=toggleMute;$('voiceEnd').onclick=end;$('voiceRestart').onclick=askRestart;$('voiceRestartConfirm').onclick=()=>{$('voiceRestartConfirm').disabled=true;restart();};$('voiceRestartDialog').addEventListener('close',()=>{$('voiceRestartConfirm').disabled=false;if(!$('voiceRestart').disabled)$('voiceRestart').focus();});
$('voiceTextToggle').onclick=()=>{cancel('Voice stopped before editing notes.');document.body.classList.toggle('voice-first');const first=document.body.classList.contains('voice-first');$('voiceTextToggle').textContent=first?'Review or type project notes ↗':'Hide note editor ↑';if(!first)document.querySelector('.interview-layout')?.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth',block:'start'});};
$('voiceNotesConfirm').onchange=e=>$('voiceApplyNotes').disabled=!e.target.checked;
$('voiceConsentDialog').addEventListener('close',()=>{const started=consentStarting;consentStarting=false;if(!started){try{if(bridge.context()?.gap)bridge.gapConsumed?.();}catch{}}});
$('voiceApplyNotes').onclick=()=>{if(sandboxRun||!$('voiceNotesConfirm').checked||!lastNotes?.transcript)return;const sections=labels.map((_,i)=>$('acceptVoiceNote'+i).checked?$('voiceNote'+i).value.trim():null);try{bridge.apply(activeSnapshot,sections,lastNotes.transcript,lastNotes.report||null,{sandbox:!!sandboxRun||!!lastNotes.sandbox});$('voiceApplyStatus').textContent=lastNotes.report?'Report saved. Open Projects to send it to your N+1 for validation.':'Selected notes appended as self-reported text. Evidence and sharing still need review.';$('voiceApplyNotes').disabled=true;$('voiceNotesConfirm').checked=false;activeSnapshot=null;after(lastNotes.report?'Your report was saved to this project. Open Projects to view it and ask your N+1 to validate it.':'Your checked notes were added to this project. Open Projects to review them, then prepare the story.');}catch(e){$('voiceApplyStatus').textContent=e.message;}};
$('voiceDownloadTranscript').onclick=()=>{if(!lastNotes?.transcript)return;const r=lastNotes.report,report=r?'\n\nATLAS DRAFT REPORT (model-written from your words; not verified)\n'+r.headline+'\n'+r.summary+'\n'+Object.entries(r.topics||{}).filter(([,v])=>v).map(([k,v])=>k+': '+v).join('\n')+(r.gaps?.length?'\nOpen points: '+r.gaps.join('; '):''):'';const content='ATLAS — SELF-REPORTED CONSULTANT TRANSCRIPT\nUnverified speech recognition. Not independent project evidence.\n\n'+lastNotes.transcript+report;const u=URL.createObjectURL(new Blob([content],{type:'text/plain'}));const a=document.createElement('a');a.href=u;a.download='ATLAS_Consultant_Transcript_Unverified.txt';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);};
$('remotePreferenceSave').onclick=async()=>{if(!boot?.memory)return;const value=$('remotePreference').value.trim();if(!value)return;$('remotePreferenceSave').disabled=true;try{const r=await request('/api/preference',{method:'POST',headers:{'Content-Type':'application/json','X-Atlas-CSRF':boot.csrf},body:JSON.stringify({preference:value}),signal:AbortSignal.timeout(25000)});if(!r.ok)throw Error(await r.text());$('connectionActionMessage').textContent='Hindsight confirmed the preference for this signed-in identity.';$('remotePreference').value='';}catch{$('connectionActionMessage').textContent='Hindsight did not confirm the write. No saved state is assumed.';}finally{$('remotePreferenceSave').disabled=false;}};
$('voiceSignout').onclick=async()=>{cancel('Signing out.');if(boot?.provider==='workers'){location.href='/cdn-cgi/access/logout';return;}try{const r=await request('/api/logout',{method:'POST',headers:{'X-Atlas-CSRF':boot.csrf}});if(!r.ok)throw Error();location.reload();}catch{$('connectionActionMessage').textContent='Sign-out was not confirmed. Close this tab and sign out through your identity provider.';}};
document.addEventListener('click',e=>{if(e.target.closest('[data-voice-close]'))e.target.closest('dialog')?.close();});
window.addEventListener('atlas-context',sync);// Messages from the audio worklet: microphone PCM, meters, and playback reports (acknowledgements, dropped samples).
function onWorkletMessage(m){
 if(m.type==='pcm'){if(phase!=='live'||socket?.readyState!==1)return;if(socket.bufferedAmount>24000){fail('The connection cannot keep up with real-time audio. Check the network and restart.');return;}socket.send(m.buffer);}else if(m.type==='meter'){if(phase==='live'&&!muted)micPeak=Math.max(micPeak,m.mic||0); $('inputMeter').value=Math.min(1,m.mic*5);$('outputMeter').value=Math.min(1,m.speaker*5);window.AtlasOrbUI?.levels(m.mic,m.speaker,m.bands||null);if(boot?.playbackAck&&m.playedItem&&socket?.readyState===1&&performance.now()-lastPlaybackAck>80){lastPlaybackAck=performance.now();socket.send(JSON.stringify({type:'playback',item_id:m.playedItem,played_ms:m.playedMs}));}noteDropped(m);if(phase==='live')$('voiceState').textContent=m.speaker>.009?'ATLAS is speaking':muted?'Microphone muted':providerName()+' · listening';}
}
// Playback health. A ring overflow is not fatal: the worklet already dropped the oldest audio, the orb and the playback
// acknowledgements follow only samples actually played, and the dropped count is reported once (the worklet resets it).
function noteDropped(m){
 if(!(m.droppedSamples>0)||boot?.provider==='personaplex')return 0;
 droppedTotal+=m.droppedSamples;console.warn('ATLAS playback buffer dropped '+Math.round(1000*m.droppedSamples/(audio?.sampleRate||24000))+' ms of the oldest audio (total '+Math.round(1000*droppedTotal/(audio?.sampleRate||24000))+' ms).');
 return m.droppedSamples;
}
// A suspended or interrupted AudioContext (background tab, a call, a route change) plays nothing: try to resume it.
function resumeAudio(){
 const a=audio;if(!a||!['preparing','connecting','live'].includes(phase)||a.state==='running')return;
 try{Promise.resolve(a.resume()).catch(()=>{});}catch{}
}
// Back to running after a halt: what queued meanwhile is stale speech, so the ring is flushed rather than played late.
// While it is halted the page says so (the Play test sound button resumes it inside a user gesture, which a browser accepts
// where an automatic resume is refused); the notice goes away when sound runs again.
function onAudioState(){
 const a=audio;if(!a)return;
 if(a.state==='running'){if(halted){halted=false;node?.port.postMessage({type:'flush'});}soundRunning();return;}
 halted=true;if(phase==='live')soundBlocked();if(!document.hidden)resumeAudio();
}
function onVisibility(){
 if(!document.hidden)resumeAudio();
}
document.addEventListener('visibilitychange',onVisibility);
// Audible confirmation and output selection. The chime goes straight to the speakers (not through the
// worklet), so it proves the output path without ever animating the orb or pretending to be ATLAS speaking.
function chime(){try{if(!audio||audio.state!=='running'||!audio.createOscillator)return;const t=audio.currentTime+.03;[[659.25,0],[880,.15]].forEach(([f,d])=>{const o=audio.createOscillator(),g=audio.createGain();o.type='sine';o.frequency.value=f;g.gain.setValueAtTime(0,t+d);g.gain.linearRampToValueAtTime(.06,t+d+.02);g.gain.exponentialRampToValueAtTime(.0001,t+d+.3);o.connect(g);g.connect(audio.destination);o.start(t+d);o.stop(t+d+.32);});}catch{}}
function soundRunning(){if(!$('soundHelp')||$('soundHelp').hidden)return;$('soundHelp').hidden=true;$('soundHelpPanel').hidden=true;}
function soundBlocked(){if(!$('soundHelp'))return;$('soundHelp').hidden=false;$('soundHelpPanel').hidden=false;$('soundHelpNote').textContent='Your browser paused sound for this page. Press “Play test sound” to turn it on.';listOutputs();}
async function listOutputs(){const sel=$('soundOutput');if(!sel)return;sel.replaceChildren();let devs=[];try{devs=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='audiooutput');}catch{}
 for(const d of devs){const o=document.createElement('option');o.value=d.deviceId;o.textContent=d.label||(d.deviceId==='default'?'System default':'Speaker');sel.append(o);}
 const canSwitch=!!audio?.setSinkId&&devs.length>0;sel.disabled=!canSwitch;$('soundOutputRow').hidden=!canSwitch;
 if(!/paused sound/.test($('soundHelpNote').textContent))$('soundHelpNote').textContent=canSwitch?'Choose where ATLAS plays. You will hear a short chime on the selected output.':'Choose the output in your system sound settings (Mac: System Settings → Sound → Output · Windows: Settings → System → Sound → Output), and check that this tab is not muted.';}
if($('soundHelpToggle')){$('soundHelpToggle').onclick=()=>{const p=$('soundHelpPanel');p.hidden=!p.hidden;$('soundHelpToggle').setAttribute('aria-expanded',String(!p.hidden));if(!p.hidden)listOutputs();};
 $('soundOutput').onchange=async e=>{try{await audio?.setSinkId(e.target.value==='default'?'':e.target.value);chime();$('soundHelpNote').textContent='Switched. Did you hear the chime?';}catch{$('soundHelpNote').textContent='That output could not be selected. Try another, or change it in your system sound settings.';}};
 $('soundTest').onclick=async()=>{try{if(audio&&audio.state!=='running')await audio.resume();}catch{}chime();$('soundHelpNote').textContent=audio?.state==='running'?'Played a chime. If you heard nothing, choose another output or check the system volume.':'Sound is still blocked by the browser. Click anywhere on the page, then try again.';};}
// Live pill: while a conversation runs and you are on another screen, you always see it and can mute, end or go back.
function livePill(){let pill=$('voiceLivePill');if(!pill){pill=document.createElement('div');pill.id='voiceLivePill';pill.className='voice-live-pill';pill.hidden=true;pill.setAttribute('role','status');
 setHTML(pill,(html`<span class="voice-live-dot" aria-hidden="true"></span><span data-pill="label">ATLAS is listening</span><button type="button" data-pill="mute">Mute</button><button type="button" data-pill="end">End</button><button type="button" data-pill="back">Back to conversation</button>`||html``));
 document.body.append(pill);pill.querySelector('[data-pill=mute]').onclick=toggleMute;pill.querySelector('[data-pill=end]').onclick=end;
 pill.querySelector('[data-pill=back]').onclick=()=>document.querySelector('header [data-view=interview]')?.click();}
 const away=!document.body.classList.contains('studio-view');pill.hidden=!(['connecting','live'].includes(phase)&&away);
 pill.querySelector('[data-pill=label]').textContent=phase==='connecting'?'ATLAS is connecting':muted?'Microphone muted':'ATLAS is listening';pill.querySelector('[data-pill=mute]').textContent=muted?'Unmute':'Mute';}
window.addEventListener('pagehide',()=>cancel('Page closed.'));
// "Voice active" (§3.7) is the microphone held or a socket open or connecting, never the phase label.
const active=()=>!!stream||!!(socket&&socket.readyState<=1);
window.AtlasVoice={cancel,checkConnection:check,bootstrap:()=>boot,begin,active,status:()=>({phase,hasMicrophone:!!stream,tracks:stream?.getTracks().map(t=>({state:t.readyState,enabled:t.enabled}))||[],hasAudioContext:!!audio,modelAudioReceived:heardOutput,permissionPending})};
document.body.classList.add('voice-first');sync();
// One probe per load (shared with ATLAS_APP.bootInfo). Live and '#start' (a /go/start link): the consent step opens at once;
// the microphone still waits for the Start click. A re-sign-in honours a Start that the expiry interrupted.
window.addEventListener('atlas-auth',renderStart);renderStart();
window.AtlasAuth.probe().then(()=>{renderStart();if(window.AtlasAuth.mode==='live'&&location.hash==='#start'){try{history.replaceState(null,'',location.pathname+location.search);}catch{}begin();}});
window.AtlasAuth.onSignedIn(async({resume}={})=>{try{await check();}catch{}if(resume==='start')begin();});
})();
