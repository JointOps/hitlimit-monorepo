const { chromium } = require('playwright')
const { resolveDist, startServer, sitemapPaths, launchOptions } = require('./serve-dist.cjs')
// Usage: node check-pages.cjs <dist-directory>
const dist=resolveDist(process.argv[2])
const urls=sitemapPaths(dist);
(async()=>{ const { server, base } = await startServer(dist); let b; try { b=await chromium.launch(launchOptions()); const out=[]
for (const vp of [{width:1440,height:900},{width:390,height:844}]) {
  const p=await b.newPage({viewport:vp})
  for (const u of urls) {
    const resp=await p.goto(base+u,{waitUntil:'load'})
    if (!resp||resp.status()>=400) { out.push(vp.width+' '+u+' HTTP '+(resp?resp.status():'no response')+' (listed in the sitemap but not served)'); continue }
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
if (out.length) { console.error(out.length+' page(s) with findings'); process.exitCode=1 }
} finally { if (b) await b.close(); server.close() } })().catch(e=>{ console.error(e); process.exit(1) })
