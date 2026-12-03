// KMA Watch collector pilot. No credentials in source. Cloudflare Worker module.
const N=149*253, H=3600000, M=60000, KST=9*H;
const BASE='https://apihub.kma.go.kr/api/typ01/cgi-bin/url/';
// Exact production origins during the site migration.
const ORIGINS=new Set(['https://hellokma.weather-check.workers.dev','https://donghyuck-yoon.github.io']);
const LEADS=[12,24,48,60];
const MISS=-32768, VERSION='0.5.7-forecast-retry';
function stamp(ms){return new Date(ms+KST).toISOString().slice(0,16).replace(/[-T:]/g,'')}
function issue(target,lead){const cutoff=target-lead*H;return Math.floor((cutoff+KST-2*H)/(3*H))*3*H+2*H-KST}
function extended(target,issued){const day=ms=>Math.floor((ms+KST)/(24*H));const hour=Number(stamp(issued).slice(8,10));return day(target)-day(issued)>=(hour>=17?4:3)}
function fkey(target,lead,varname){return 'f/'+stamp(target)+'/'+stamp(issue(target,lead))+'/'+varname}
function okey(target,varname){return 'o/'+stamp(target)+'/'+varname}
function pack(raw,varname){
 const parts=raw.split(',');if(parts[parts.length-1].trim()==='')parts.pop();
 if(parts.length!==N)throw Error('grid-count');
 const buf=new ArrayBuffer(N*2),dv=new DataView(buf);let valid=0;
 const rain=varname==='RN1'||varname==='PCP';
 for(let i=0;i<N;i++){const t=parts[i].trim();if(!t)throw Error('empty-cell');const x=Number(t);if(!Number.isFinite(x))throw Error('non-numeric');
 let v=MISS;if(x!==-99&&x!==-999){if(rain?(x<0||x>327.67):(x<-80||x>65))throw Error('range');v=Math.round(x*100);valid++}dv.setInt16(2*i,v,true)}
 if(!valid)throw Error('all-missing');return {buf,valid};
}
function classifyError(e){const m=String(e?.message||'').toLowerCase();if(e?.name==='TimeoutError'||e?.name==='AbortError'||m.includes('timeout'))return 'timeout';if(m.includes('redirect'))return 'redirect-option-or-response';if(m.includes('ssl')||m.includes('tls')||m.includes('certificate'))return 'tls-error';if(m.includes('dns'))return 'dns-error';if(m.includes('connection')||m.includes('network'))return 'network-error';if(m.includes('quota')||m.includes('limit'))return 'limit-error';return e?.name==='TypeError'?'fetch-type-error':'request-or-storage-failed'}
async function store(env,kind,target,varname,lead){
 const issued=kind==='f'?issue(target,lead):null;
 if(kind==='f'&&extended(target,issued)&&(varname==='PCP'||Number(stamp(target).slice(8,10))%3!==0))return;
 const key=kind==='o'?okey(target,varname):fkey(target,lead,varname);
 if(await env.WEATHER.get(key,'arrayBuffer'))return {result:'cached',kind,varname,target:stamp(target),lead};
 const url=new URL(BASE+(kind==='o'?'nph-dfs_odam_grd':'nph-dfs_shrt_grd'));
 url.searchParams.set('tmfc',stamp(kind==='o'?target:issued).slice(0,kind==='o'?12:10));
 if(kind==='f')url.searchParams.set('tmef',stamp(target).slice(0,10));
 url.searchParams.set('vars',varname);url.searchParams.set('authKey',env.KMA_AUTH_KEY);
 let stage='fetch';
 try{console.log(JSON.stringify({event:'collect-start',kind,varname,target:stamp(target),lead}));const r=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(kind==='f'?45000:20000)});
 if(r.status>=300&&r.status<400)throw Error('redirect-'+r.status);
 if(!r.ok)throw Error('http-'+r.status);
 stage='read-body';const raw=await r.text();stage='parse-grid';console.log(JSON.stringify({event:'api-response',kind,varname,target:stamp(target),http:r.status,chars:raw.length}));
 const {buf,valid}=pack(raw,varname);stage='kv-write';
 const received=Date.now();
 await env.WEATHER.put(key,buf,{expirationTtl:3*86400,metadata:{valid,received,delayMinutes:kind==='o'?Math.round((received-target)/M*10)/10:null}});
 const result={result:'ok',kind,varname,target:stamp(target),lead,valid,received:iso(received),delayMinutes:kind==='o'?Math.round((received-target)/M*10)/10:null};console.log(JSON.stringify(result));return result;
 }catch(e){const result={result:'error',kind,varname,target:stamp(target),lead,stage,error:['grid-count','empty-cell','non-numeric','range','all-missing'].includes(e.message)||/^(http|redirect)-\d+$/.test(e.message)?e.message:classifyError(e)};console.error(JSON.stringify(result));return result}
}
async function exists(env,key){return !!(await env.WEATHER.get(key,'arrayBuffer'))}
async function publish(env,key,target){const old=Number(await env.WEATHER.get(key)||0);if(target>old)await env.WEATHER.put(key,String(target))}
async function collect(event,env){
 if(!env.KMA_AUTH_KEY||!env.WEATHER){console.log('bindings-missing');return}
 const now=event.scheduledTime, minute=new Date(now+KST).getUTCMinutes(),digit=minute%10;
 if(Date.now()-now>15*M)return;
 const obs=Math.floor(now/(10*M))*10*M-10*M, target=Math.floor(now/H)*H;
 // Collect the previous 10-minute observation to allow time for publication.
 if(digit===0){await env.WEATHER.put('diag/cron',JSON.stringify({time:iso(now),executed:iso(Date.now()),cron:event.cron||null}),{expirationTtl:86400});}
 // One nationwide field per scheduled invocation, repeated once for late arrivals.
 if(digit===1||digit===5){const result=await store(env,'o',obs,'T1H');if(digit===5&&result)await env.WEATHER.put('diag/observation',JSON.stringify({...result,checked:iso(Date.now())}),{expirationTtl:86400});return;}
 if(digit===2||digit===6)return store(env,'o',obs,'RN1');
 if(digit===7){if(await exists(env,okey(obs,'T1H'))&&await exists(env,okey(obs,'RN1')))await publish(env,'latest-current',obs);return}
 if(minute===20)return store(env,'o',target,'T1H');
 if(minute===23)return store(env,'o',target,'RN1');
 // Give the primary verification pair two extra late retries. Existing KV fields are skipped.
 if([43,44,53,54].includes(minute))return store(env,'f',target,minute%10===3?'TMP':'PCP',12);
 const primary=[3,4,8,9,10,13,14,18], retry=[24,28,29,30,33,34,38,40];
 const i=primary.includes(minute)?primary.indexOf(minute):retry.indexOf(minute);
 if(i>=0)return store(env,'f',target,i%2?'PCP':'TMP',LEADS[Math.floor(i/2)]);
 if([19,39,49,59].includes(minute)){
 if(await exists(env,okey(target,'T1H'))&&await exists(env,okey(target,'RN1'))&&await exists(env,fkey(target,12,'TMP'))&&await exists(env,fkey(target,12,'PCP')))await publish(env,'latest-verify',target);
 }
}
async function value(env,key,index){const buf=await env.WEATHER.get(key,'arrayBuffer');if(!buf||buf.byteLength!==N*2)return null;const n=new DataView(buf).getInt16(index*2,true);return n===MISS?null:n/100}
function iso(ms){return ms?new Date(ms+KST).toISOString().slice(0,19)+'+09:00':null}
function json(body,status=200){return new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':status===200?'public, max-age=30':'no-store','X-Content-Type-Options':'nosniff'}})}
function cors(response,request){const headers=new Headers(response.headers);headers.delete('Access-Control-Allow-Origin');headers.set('Vary','Origin');const origin=request.headers.get('Origin');if(ORIGINS.has(origin))headers.set('Access-Control-Allow-Origin',origin);return new Response(response.body,{status:response.status,headers});}
async function verificationInputs(env,target){
 const check=async(key)=>{const {value,metadata}=await env.WEATHER.getWithMetadata(key,{type:'arrayBuffer'});return value&&value.byteLength===N*2?{state:'ready',valid:metadata?.valid??null,received:metadata?.received?iso(metadata.received):null}:{state:'missing'}};
 const [temperature,rain,forecasts]=await Promise.all([check(okey(target,'T1H')),check(okey(target,'RN1')),Promise.all(LEADS.map(async lead=>{const issued=issue(target,lead),ext=extended(target,issued);const [temperature,rain]=await Promise.all([ext&&Number(stamp(target).slice(8,10))%3!==0?{state:'not-provided'}:check(fkey(target,lead,'TMP')),ext?{state:'not-provided'}:check(fkey(target,lead,'PCP'))]);return {lead,issue:iso(issued),temperature,rain}}))]);
 return {target:iso(target),temperature,rain,forecasts};
}
async function handle(request,env,ctx){
 const u=new URL(request.url);if(request.method!=='GET')return json({error:'method'},405);
 if(!env.WEATHER)return json({error:'storage-not-configured'},503);
 if(u.pathname==='/'||u.pathname==='/status'){const [current,verification,lastCron,lastObservation]=await Promise.all(['latest-current','latest-verify','diag/cron','diag/observation'].map(k=>env.WEATHER.get(k)));const body={service:'kma-watch',current:iso(Number(current)),verification:iso(Number(verification)),mode:'pilot',version:VERSION,authConfigured:!!env.KMA_AUTH_KEY,lastCron:lastCron?JSON.parse(lastCron):null,lastObservation:lastObservation?JSON.parse(lastObservation):null,verificationInputs:await verificationInputs(env,Math.floor(Date.now()/H)*H)};const response=json(body);response.headers.set('Cache-Control','no-store');return response;}
 if(u.pathname!=='/grid')return json({error:'not-found'},404);
 const x=Number(u.searchParams.get('x')),y=Number(u.searchParams.get('y'));
 if(!Number.isInteger(x)||!Number.isInteger(y)||x<1||x>149||y<1||y>253)return json({error:'invalid-grid'},400);
 const cacheKey=new Request(u.origin+'/grid?x='+x+'&y='+y),cache=caches.default;
 const cached=await cache.match(cacheKey);if(cached)return cached;
 const [c,t]=await Promise.all(['latest-current','latest-verify'].map(k=>env.WEATHER.get(k))).then(a=>a.map(Number).map(v=>Date.now()-v<3*86400000?v:0));
 if(!c&&!t)return json({error:'collecting'},503);
 const idx=(y-1)*149+x-1, val=k=>value(env,k,idx);
 const current=c?{time:iso(c),temperature:await val(okey(c,'T1H')),rain:await val(okey(c,'RN1'))}:null;
 const verification=t?{time:iso(t),temperature:await val(okey(t,'T1H')),rain:await val(okey(t,'RN1')),forecasts:await Promise.all(LEADS.map(async lead=>{const issued=issue(t,lead),ext=extended(t,issued);
 return {lead,actualHours:(t-issued)/H,issue:iso(issued),temperature:ext&&Number(stamp(t).slice(8,10))%3!==0?null:await val(fkey(t,lead,'TMP')),rain:ext?null:await val(fkey(t,lead,'PCP')),rainMode:ext?'qualitative-not-scored':'quantitative'};}))}:null;
 const response=json({x,y,current,verification,source:'KMA API Hub',retrievedAt:new Date().toISOString()});ctx.waitUntil(cache.put(cacheKey,response.clone()).catch(()=>{}));return response;
}
export default {async scheduled(event,env,ctx){console.log(JSON.stringify({event:'cron-start',time:iso(event.scheduledTime),cron:event.cron,version:VERSION,authConfigured:!!env.KMA_AUTH_KEY,kvConfigured:!!env.WEATHER}));try{await collect(event,env)}catch(e){console.error(JSON.stringify({event:'cron-failed',error:'collection-or-storage-failed'}));throw new Error('collection-or-storage-failed')}},async fetch(request,env,ctx){try{return cors(await handle(request,env,ctx),request)}catch{return cors(json({error:'temporarily-unavailable'},503),request)}}};
