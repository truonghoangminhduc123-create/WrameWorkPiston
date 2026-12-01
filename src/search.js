import {parseSearchResults} from "./html.js";

const UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_HTML=180000;
const MAX_INSTANCES=10;

async function fetchHtml(url,deadline,maxBytes=MAX_HTML,meta=null,redirect="follow"){
 const remain=deadline-Date.now();
 if(remain<80)throw new Error("Search deadline reached");
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),Math.max(100,Math.min(remain-50,4500)));
 try{
  const res=await fetch(url,{
   redirect,
   signal:controller.signal,
   headers:{
    "user-agent":UA,
    "accept":"text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
    "accept-language":"en-US,en;q=0.9"
   }
  });
  if(meta){
   meta.status=res.status;
   meta.url=res.url||url;
   meta.type=res.headers.get("content-type")||"unknown";
  }
  if(!res.ok){
   try{await res.body?.cancel();}catch{}
   throw new Error("HTTP "+res.status);
  }
  const reader=res.body?.getReader();
  if(!reader)return "";
  const chunks=[];
  let size=0;
  try{
   while(true){
    const part=await reader.read();
    if(part.done)break;
    const chunk=part.value.subarray(0,Math.max(0,maxBytes-size));
    chunks.push(chunk);
    size+=chunk.byteLength;
    if(size>=maxBytes||chunk.byteLength<part.value.byteLength){
     await reader.cancel();
     break;
    }
   }
  }finally{reader.releaseLock();}
  const bytes=new Uint8Array(size);
  let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  if(meta)meta.bytes=size;
  return new TextDecoder().decode(bytes);
 }finally{clearTimeout(timer);}
}

function makeSearchUrl(origin,query){
 const url=new URL("/search",origin);
 url.searchParams.set("q",query);
 url.searchParams.set("language","all");
 // Deliberately omit format=json: fetch the normal SearXNG HTML user interface.
 return url.href;
}

async function discoverInstances(deadline){
 const meta={};
 try{
  const raw=await fetchHtml("https://searx.space/data/instances.json",deadline,2000000,meta,"manual");
  const data=JSON.parse(raw);
  const all=data.instances||{};
  const candidates=Object.entries(all).map(([origin,info])=>{
   const http=info?.http||{};
   const network=info?.network_type??info?.network?.type??"clearnet";
   const median=info?.timing?.search?.median??info?.timing?.initial?.median??999;
   return{
    origin:origin.replace(/\/+$/,""),
    status:Number(http.status_code??http.status),
    network,
    median:Number.isFinite(Number(median))?Number(median):999
   };
  }).filter(item=>
   item.origin.startsWith("https://")&&
   item.status===200&&
   item.network!=="tor"&&
   item.network!=="i2p"
  ).sort((a,b)=>a.median-b.median);

  return{
   total:Object.keys(all).length,
   healthy:candidates.length,
   list:candidates.slice(0,MAX_INSTANCES),
   error:"",
   diag:"HTTP "+meta.status+" | "+meta.bytes+" bytes | "+meta.type+
    " | "+candidates.length+" healthy HTTPS clearnet instances | selected "+Math.min(candidates.length,MAX_INSTANCES)
  };
 }catch(error){
  return{
   total:0,healthy:0,list:[],
   error:String(error?.message||"Instance discovery failed"),
   diag:"HTTP "+(meta.status??"no response")+" | "+(meta.type||"unknown type")
  };
 }
}

async function searchInstance(instance,query,deadline){
 const meta={};
 const url=makeSearchUrl(instance.origin,query);
 try{
  // Follow canonical redirects so the actual SearXNG HTML interface is fetched.
  const html=await fetchHtml(url,deadline,MAX_HTML,meta,"follow");
  const title=(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]||"")
   .replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim().slice(0,80);
  const challenge=/anubis|captcha|verify you are human|bot detection|access denied|making sure.{0,40}not to be a bot|oh noes/i.test(html.slice(0,20000));
  const articles=(html.match(/<article\\b/gi)||[]).length;
  const resultClasses=(html.match(/class=["'][^"']*\\bresult(?:[-_\\s]|["'])/gi)||[]).length;
  const headings=(html.match(/<h[1-6]\\b/gi)||[]).length;
  const anchors=(html.match(/<a\\b/gi)||[]).length;
  // Never expose anti-bot/challenge navigation links as search results.
  const urls=challenge?[]:parseSearchResults(html,"searx",meta.url||url,20);
  return{
   name:instance.origin,
   urls,
   error:"",
   diag:"HTTP "+meta.status+" | "+meta.bytes+" bytes | "+(title||"no title")+
    " | articles "+articles+" | result classes "+resultClasses+
    " | headings "+headings+" | anchors "+anchors+
    " | URLs "+urls.length+(challenge?" | blocked by anti-bot challenge":"")
  };
 }catch(error){
  return{
   name:instance.origin,
   urls:[],
   error:String(error?.message||"Fetch failed"),
   diag:"HTTP "+(meta.status??"no response")+" | "+(meta.type||"unknown type")
  };
 }
}

export async function searchWeb(query,deadline){
 const started=Date.now();
 const q=String(query??"").trim().slice(0,300);
 if(!q)return{text:"Search query is empty.",results:[],elapsedSeconds:0};

 const directory=await discoverInstances(deadline);
 if(!directory.list.length){
  const elapsed=Number(((Date.now()-started)/1000).toFixed(2));
  return{
   text:'Search "'+q.replace(/"/g,'\\"')+'" | '+elapsed+" seconds\n"+
    "SearXNG directory: "+(directory.error||"No healthy instances")+
    "\n"+directory.diag,
   results:[],
   elapsedSeconds:elapsed
  };
 }

 // Schedule every selected instance in one batch; Promise.allSettled keeps failures isolated.
 const settled=await Promise.allSettled(
  directory.list.map(instance=>searchInstance(instance,q,deadline))
 );
 const responses=settled.map((item,index)=>
  item.status==="fulfilled"?item.value:{
   name:directory.list[index].origin,urls:[],
   error:String(item.reason?.message||"Request failed"),
   diag:"Request rejected"
  }
 );
 const successful=responses.filter(item=>item.urls.length>0);
 const unique=[...new Set(responses.flatMap(item=>item.urls))];
 const elapsed=Number(((Date.now()-started)/1000).toFixed(2));
 const diagnostics=responses.map(item=>
  item.name+" -> "+item.diag+(item.error?" ("+item.error+")":"")
 ).join("\n");

 const output=[
  'Search "'+q.replace(/"/g,'\\"')+'" | '+elapsed+" seconds",
  "-- SearXNG directory --",
  "Found "+directory.total+" listed instances; "+directory.healthy+
   " healthy HTTPS clearnet; fetched "+directory.list.length+
   " in one concurrent batch.",
  directory.diag,
  "-- SearXNG results --",
  unique.length?unique.join("\n"):"Empty",
  "Unique URLs: "+unique.length+" | Instances returning URLs: "+successful.length+
   "/"+responses.length,
  "-- Instance diagnostics --",
  diagnostics||"No instances attempted"
 ].join("\n\n");

 return{text:output,results:unique,elapsedSeconds:elapsed};
}
