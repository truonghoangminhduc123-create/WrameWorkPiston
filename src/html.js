const ENTITIES = {"&amp;":"&","&quot;":'"',"&#39;":"'","&apos;":"'","&lt;":"<","&gt;":">","&nbsp;":" ","&ndash;":"–","&mdash;":"—"};
export function decodeEntities(s=""){return String(s).replace(/&(?:amp|quot|#39|apos|lt|gt|nbsp|ndash|mdash);/gi,m=>ENTITIES[m.toLowerCase()]??m).replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Math.min(Number(n),0x10ffff))).replace(/&#x([0-9a-f]+);/gi,(_,n)=>String.fromCodePoint(Math.min(parseInt(n,16),0x10ffff)));}
export function stripHtml(html=""){return decodeEntities(String(html).replace(/<!--[\s\S]*?-->/g," ").replace(/<(script|style|noscript|svg|template|nav|footer|header|aside)\b[^>]*>[\s\S]*?<\/\1\s*>/gi," ").replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/article|\/section|\/tr)\b[^>]*>/gi,"\n").replace(/<[^>]+>/g," ").replace(/[ \t\f\v]+/g," ").replace(/\n\s+/g,"\n").replace(/\n{3,}/g,"\n\n")).trim();}
export function extractTag(html,tag){const re=new RegExp("<"+tag+"\\b[^>]*>([\\s\\S]*?)<\\/"+tag+"\\s*>","i");return decodeEntities((html.match(re)?.[1]??"").replace(/<[^>]+>/g," ").trim());}
export function extractMeta(html,keys){for(const tag of html.match(/<meta\b[^>]*>/gi)??[]){const name=(tag.match(/\b(?:name|property)\s*=\s*["']([^"']+)["']/i)?.[1]??"").toLowerCase();if(!keys.includes(name))continue;const content=tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1];if(content)return decodeEntities(content.trim());}return "";}
function classValue(tag){return tag.match(/\bclass\s*=\s*["']([^"']*)["']/i)?.[1]??"";}
function cleanUrl(raw,base,source=""){if(!raw)return null;try{let u=new URL(decodeEntities(raw.replace(/&amp;/g,"&")),base);if((u.hostname==="www.google.com"||u.hostname==="google.com")&&u.pathname==="/url"){const t=u.searchParams.get("q")||u.searchParams.get("url");if(t)u=new URL(t);}if(u.hostname.endsWith("duckduckgo.com")){const t=u.searchParams.get("uddg");if(t)u=new URL(t);}if(!["http:","https:"].includes(u.protocol)||u.username||u.password)return null;const host=u.hostname.toLowerCase();if(["google.com","bing.com","duckduckgo.com"].some(d=>host===d||host.endsWith("."+d)))return null;if(source==="searx"){const baseHost=new URL(base).hostname.toLowerCase();if(host===baseHost)return null;}u.hash="";return u.href;}catch{return null;}}
function addUrl(out,seen,raw,base,source){const u=cleanUrl(raw,base,source);if(u&&!seen.has(u)){seen.add(u);out.push(u);}}
function firstAnchor(block,pattern){const anchors=block.match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi)??[];for(const a of anchors){if(pattern&&!pattern.test(a))continue;const href=a.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];if(href)return href;}return null;}
function attr(tag,name){const re=new RegExp("\\b"+name+"\\s*=\\s*([\"'])(.*?)\\1","i");return tag.match(re)?.[2]??"";}
function resultBlocks(html){const blocks=[];const re=/<(article|div)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;let m;while((m=re.exec(html))){if(/\bresult(?:[-_\s]|$)/i.test(attr("<x "+m[2]+">","class")))blocks.push(m[0]);}return blocks;}
export function parseSearchResults(html,source,base,limit=10){
 const out=[],seen=new Set();
 const add=(raw)=>addUrl(out,seen,raw,base,source);
 const text=String(html);
 const tags=text.match(/<a\b[^>]*>/gi)??[];
 if(source==="duckduckgo"||source==="duckduckgo-lite"){
  for(const tag of tags){
   const cls=attr(tag,"class");
   const wanted=source==="duckduckgo"?/(^|\s)result__a(\s|$)/i.test(cls):/(^|\s)(result-link|result__a)(\s|$)/i.test(cls);
   if(!wanted)continue;
   add(attr(tag,"href"));
   if(out.length>=limit)break;
  }
 }else if(source==="searx"){
  const articles=text.match(/<article\b[^>]*>[\s\S]*?<\/article\s*>/gi)??[];
  for(const block of articles){
   const links=block.match(/<a\b[^>]*>/gi)??[];
   let href="";
   for(const tag of links){
    if(/\b(url_header|result_url|result_header)\b/i.test(attr(tag,"class"))){
     href=attr(tag,"href");if(href)break;
    }
   }
   if(!href){
    const heading=block.match(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/i)?.[0]??"";
    const tag=heading.match(/<a\b[^>]*>/i)?.[0];if(tag)href=attr(tag,"href");
   }
   if(!href){
    for(const tag of links){const candidate=attr(tag,"href");if(candidate&&cleanUrl(candidate,base,source)){href=candidate;break;}}
   }
   add(href);if(out.length>=limit)break;
  }
  if(!out.length){
   const headings=text.match(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/gi)??[];
   for(const heading of headings){const tag=heading.match(/<a\b[^>]*>/i)?.[0];if(tag)add(attr(tag,"href"));if(out.length>=limit)break;}
  }
 }else if(source==="bing"){
  const cards=text.match(/<li\b[^>]*class=["'][^"']*\bb_algo\b[^"']*["'][^>]*>[\s\S]*?<\/li\s*>/gi)??[];
  for(const card of cards){
   const links=card.match(/<a\b[^>]*>/gi)??[];
   let href="";
   const heading=card.match(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/i)?.[0]??"";
   const titleLink=heading.match(/<a\b[^>]*>/i)?.[0];
   if(titleLink)href=attr(titleLink,"href");
   if(!href){for(const tag of links){const candidate=attr(tag,"href");if(candidate&&cleanUrl(candidate,base,source)){href=candidate;break;}}}
   add(href);if(out.length>=limit)break;
  }
  // Fallback for Bing markup variants that no longer use b_algo list items.
  if(!out.length){
   const headings=text.match(/<h2\b[^>]*>[\s\S]*?<\/h2\s*>/gi)??[];
   for(const heading of headings){const tag=heading.match(/<a\b[^>]*>/i)?.[0];if(tag)add(attr(tag,"href"));if(out.length>=limit)break;}
  }
 }else if(source==="brave"){
  for(const tag of tags){
   const cls=attr(tag,"class"),testid=attr(tag,"data-testid");
   if(testid==="result-title-a"||/result-title|snippet-title|heading/i.test(cls+" "+testid)){
    add(attr(tag,"href"));if(out.length>=limit)break;
   }
  }
  // Brave result cards commonly expose the title as an h2/h3 anchor.
  if(!out.length){
   const headings=text.match(/<h[2-4]\b[^>]*>[\s\S]*?<\/h[2-4]\s*>/gi)??[];
   for(const heading of headings){const tag=heading.match(/<a\b[^>]*>/i)?.[0];if(tag)add(attr(tag,"href"));if(out.length>=limit)break;}
  }
 }else if(source==="yahoo"||source==="google"||source==="generic"){
  // Search-result title links can wrap a heading or sit inside one.
  for(const tag of tags){
   const pos=text.indexOf(tag);
   const tail=text.slice(pos,pos+500);
   if(!/<h[2-4]\b/i.test(tail))continue;
   add(attr(tag,"href"));
   if(out.length>=limit)break;
  }
  if(!out.length){
   const headings=text.match(/<h[2-4]\b[^>]*>[\s\S]*?<\/h[2-4]\s*>/gi)??[];
   for(const heading of headings){const tag=heading.match(/<a\b[^>]*>/i)?.[0];if(tag)add(attr(tag,"href"));if(out.length>=limit)break;}
  }
 }
 return out;
}

export function parseAllUrls(html,base,source="",limit=1000){
 const out=[],seen=new Set(),re=/<a\b[^>]*>/gi;let m;
 while((m=re.exec(String(html)))&&out.length<limit){
  const tag=m[0],href=attr(tag,"href");
  addUrl(out,seen,href,base,source);
 }
 return out;
}
export function parseReadablePage(html,url){const title=extractTag(html,"title")||extractMeta(html,["og:title","twitter:title"]);const description=extractMeta(html,["description","og:description","twitter:description"]);const main=html.match(/<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)\s*>/i)?.[1]??html;const text=stripHtml(main).slice(0,60000);return{title:title||url,description:description||text.slice(0,280),text};}
