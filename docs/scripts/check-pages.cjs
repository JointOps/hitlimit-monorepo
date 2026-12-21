const { chromium } = require('playwright')
const fs = require('fs')
const base='http://localhost:4321'
const xml=fs.readFileSync(process.argv[2]+'/sitemap-0.xml','utf8')
const urls=[...xml.matchAll(/<loc>https?:\/\/[^/]+([^<]*)<\/loc>/g)].map(m=>m[1]);
(async()=>{ const b=await chromium.launch(); const out=[]
for (const vp of [{width:1440,height:900},{width:390,height:844}]) {
  const p=await b.newPage({viewport:vp})
  for (const u of urls) {
    await p.goto(base+u,{waitUntil:'load'})
    const r=await p.evaluate(()=>{
      const pres=[...document.querySelectorAll('pre')]
      const plain=pres.filter(x=>x.textContent.trim().length>40 && !x.querySelector('span')).length
      const overflow=document.documentElement.scrollWidth-document.documentElement.clientWidth
      // paragraphs rendered in monospace
      const mono=[...document.querySelectorAll('main p, article p')].filter(x=>/mono/i.test(getComputedStyle(x).fontFamily)).length
      const wide=[...document.querySelectorAll('main *')].filter(e=>e.getBoundingClientRect().left<-2).length
      return {pres:pres.length,plain,overflow,mono,wide}
    })
    if (r.plain||r.overflow>2||r.mono||r.wide) out.push(vp.width+' '+u+' '+JSON.stringify(r))
  }
  await p.close()
}
console.log(urls.length+' urls'); console.log(out.join('\n'))
await b.close() })()
