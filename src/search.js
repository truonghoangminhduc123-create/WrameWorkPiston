import {parseSearchResults} from "./html.js";

const UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_HTML=180000;
const MAX_INSTANCES=6;

async function fetchHtml(url,deadline,maxBytes=MAX_HTML,meta=null){
 const remain=deadline-Date.now();
 if(remain<100)throw new Error("Search deadline reached");
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),Math.max(100,Math.min(remain-50,4000)));
 try{
  const res=await fetch(url,{
   redirect:"follow",
   signal:controller.signal,
   headers:{
    "user-agent":UA,
    "accept":"text/html,application/xhtml+xml,application/rss+xml;q=0.9,*/*;q=0.8",
    "accept-language":"en-US,en;q=0.9",
    "cache-control":"no-cache"
   }
  });
  if(meta){meta.status=res.status;meta.url=res.url||url;meta.type=res.headers.get("content-type")||"unknown";}
  if(!res.ok){try{await res.body?.cancel();}catch{}throw new Error("HTTP "+res.status);}
  const reader=res.body?.getReader();
  if(!reader)return "";
  const chunks=[];let size=0;
  try{
   while(true){
    const part=await reader.read();if(part.done)break;
    const chunk=part.value.subarray(0,Math.max(0,maxBytes-size));
    chunks.push(chunk);size+=chunk.byteLength;
    if(size>=maxBytes||chunk.byteLength<part.value.byteLength){await reader.cancel();break;}
   }
  }finally{reader.releaseLock();}
  const bytes=new Uint8Array(size);let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  if(meta)meta.bytes=size;
  return new TextDecoder().decode(bytes);
 }finally{clearTimeout(timer);}
}

function searchUrl(origin,path,query){
 const url=new URL(path,origin);url.searchParams.set("q",query);return url.href;
}
function titleOf(html){return (html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]||"").replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim().slice(0,70);}
function challengePage(html){
 return /anubis|captcha|verify you are human|bot detection|access denied|making sure.{0,40}not to be a bot|oh noes|unusual traffic/i.test(html.slice(0,24000));
}

async function searchDirect(engine,query,deadline){
 const meta={};
 try{
  const url=searchUrl(engine.origin,engine.path,query);
  const html=await fetchHtml(url,deadline,MAX_HTML,meta);
  const blocked=challengePage(html);
  const urls=blocked?[]:parseSearchResults(html,engine.parser,meta.url||url,15);
  return{
   name:engine.name,urls,
   diag:"HTTP "+meta.status+" | "+(meta.bytes||0)+" bytes | "+(titleOf(html)||"no title")+
    " | links "+(html.match(/<a\b/gi)||[]).length+" | results "+urls.length+
    (blocked?" | anti-bot page":"")
  };
 }catch(error){return{name:engine.name,urls:[],diag:String(error?.message||"fetch failed")};}
}

async function discoverInstances(deadline){
 const meta={};
 try{
  const raw=await fetchHtml("https://searx.space/data/instances.json",deadline,2000000,meta);
  const data=JSON.parse(raw),all=data.instances||{};
  const eligible=Object.entries(all).map(([origin,info])=>{
   const http=info?.http||{};
   const network=info?.network_type??info?.network?.type??"clearnet";
   const median=info?.timing?.search?.median??info?.timing?.initial?.median??999;
   return{origin:origin.replace(/\/+$/,""),status:Number(http.status_code??http.status),network,median:Number(median)||999};
  }).filter(x=>x.origin.startsWith("https://")&&x.status===200&&x.network!=="tor"&&x.network!=="i2p")
    .sort((a,b)=>a.median-b.median);
  return{total:Object.keys(all).length,healthy:eligible.length,list:eligible.slice(0,MAX_INSTANCES)};
 }catch(error){return{total:0,healthy:0,list:[],error:String(error?.message||error)};}
}

async function searchSearx(instance,query,deadline){
 const meta={};
 try{
  const url=searchUrl(instance.origin,"/search",query);
  const parsed=new URL(url);parsed.searchParams.set("language","all");
  const html=await fetchHtml(parsed.href,deadline,MAX_HTML,meta);
  const blocked=challengePage(html);
  const urls=blocked?[]:parseSearchResults(html,"searx",meta.url||url,15);
  return{name:instance.origin,urls,diag:"HTTP "+meta.status+" | "+(meta.bytes||0)+" bytes | "+(titleOf(html)||"no title")+" | results "+urls.length+(blocked?" | anti-bot page":"")};
 }catch(error){return{name:instance.origin,urls:[],diag:String(error?.message||"fetch failed")};}
}

export async function searchWeb(query,deadline){
 const started=Date.now(),q=String(query??"").trim().slice(0,300);
 if(!q)return{text:"Search query is empty.",results:[],elapsedSeconds:0};

 // Independent public HTML search pages. No search API keys or JSON APIs.
 const engines=[
  {name:"DuckDuckGo HTML",origin:"https://html.duckduckgo.com",path:"/html/",parser:"duckduckgo"},
  {name:"DuckDuckGo Lite",origin:"https://lite.duckduckgo.com",path:"/lite/",parser:"duckduckgo-lite"},
  {name:"Bing HTML",origin:"https://www.bing.com",path:"/search",parser:"bing"},
  {name:"Brave Search HTML",origin:"https://search.brave.com",path:"/search",parser:"brave"},
  {name:"Google HTML",origin:"https://www.google.com",path:"/search",parser:"google"},
  {name:"Yahoo HTML",origin:"https://search.yahoo.com",path:"/search",parser:"yahoo"},
  {name:"Mojeek HTML",origin:"https://www.mojeek.com",path:"/search",parser:"generic"},
  {name:"Ecosia HTML",origin:"https://www.ecosia.org",path:"/search",parser:"generic"}
 ];
 const direct=await Promise.allSettled(engines.map(e=>searchDirect(e,q,deadline)));
 const directResults=direct.map((x,i)=>x.status==="fulfilled"?x.value:{name:engines[i].name,urls:[],diag:"request failed"});
 let responses=directResults;

 // SearXNG is a secondary pool, not the only search path.
 if(Date.now()<deadline-250){
  const directory=await discoverInstances(deadline);
  if(directory.list.length){
   const pool=await Promise.allSettled(directory.list.map(x=>searchSearx(x,q,deadline)));
   responses=responses.concat(pool.map((x,i)=>x.status==="fulfilled"?x.value:{name:directory.list[i].origin,urls:[],diag:"request failed"}));
  }
  const total=directory.total,healthy=directory.healthy;
  const unique=[...new Set(responses.flatMap(x=>x.urls))];
  const elapsed=Number(((Date.now()-started)/1000).toFixed(2));
  const output=[
   'Search "'+q.replace(/"/g,'\\"')+'" | '+elapsed+" seconds",
   "-- Search sources --",
   "HTML engines: DuckDuckGo HTML/Lite, Bing, Brave, Google, Yahoo, Mojeek, Ecosia.",
   "SearXNG directory: "+total+" listed; "+healthy+" healthy HTTPS clearnet; tried "+directory.list.length+".",
   directory.error?"SearXNG discovery: "+directory.error:"",
   "-- Results --",
   unique.length?unique.join("\n"):"Empty — all sources returned no parsable result links.",
   "Unique URLs: "+unique.length+" | Sources returning results: "+responses.filter(x=>x.urls.length).length+"/"+responses.length,
   "-- Diagnostics --",
   responses.map(x=>x.name+" -> "+x.diag).join("\n")
  ].filter(Boolean).join("\n\n");
  return{text:output,results:unique,elapsedSeconds:elapsed};
 }

 const unique=[...new Set(responses.flatMap(x=>x.urls))];
 const elapsed=Number(((Date.now()-started)/1000).toFixed(2));
 return{text:'Search "'+q+'" | '+elapsed+" seconds\n"+(unique.join("\n")||"No results")+"\n"+responses.map(x=>x.name+" -> "+x.diag).join("\n"),results:unique,elapsedSeconds:elapsed};
}
