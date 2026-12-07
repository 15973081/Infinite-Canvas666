/* Canvas-only presentation. Records never enter the persisted node graph. */
const AgentCanvasMotion=(()=>{
    const active=new Map(),drawing=new Map();
    let frame=0,interval=0;
    const selector=id=>'.image-node[data-id="'+CSS.escape(id)+'"]';
    const edgeSelector=(from,to)=>'.smart-connection[data-from="'+CSS.escape(from)+'"][data-to="'+CSS.escape(to)+'"] > path:first-child';
    function remove(id){
        const record=active.get(id);
        if(!record)return;
        clearTimeout(record.timeout);
        record.el?.classList.remove('node-agent-'+record.phase);
        record.el?.querySelector(':scope > .agent-motion-overlay')?.remove();
        record.edges?.forEach(edge=>edge.classList.remove('edge-agent-flowing'));
        active.delete(id);
        if(![...active.values()].some(r=>r.phase==='generating')){clearInterval(interval);interval=0;}
    }
    function clock(){
        for(const r of active.values())if(r.phase==='generating'&&r.badge){
            r.badge.textContent=r.label+' · '+((performance.now()-r.start)/1000).toFixed(1)+'s';
        }
    }
    function sync(){
        frame=0;
        for(const [id,r] of active){
            const el=document.querySelector(selector(id));
            if(!el)continue;
            if(r.phase==='loading'){
                const ready=[...el.querySelectorAll('.node-body img,.node-body video')].some(m=>{
                    const src=m.currentSrc||m.src;
                    if(!src||(m.tagName==='IMG'?!(m.complete&&m.naturalWidth):m.readyState<2))return false;
                    const displayed=new URL(src,location.href);
                    const original=m.dataset.originalSrc||m.dataset.url||displayed.searchParams.get('url')||m.closest('[data-url]')?.dataset.url;
                    return displayed.href===r.url||(!src.startsWith('data:')&&original&&new URL(original,location.href).href===r.url);
                });
                if(ready)mark(id,'delivered',500);
                continue;
            }
            el.classList.add('node-agent-'+r.phase);
            if(el!==r.el||!r.overlay?.isConnected){
                r.el=el;
                const overlay=document.createElement('span');overlay.className='agent-motion-overlay';overlay.setAttribute('aria-hidden','true');
                if(r.label){
                    const badge=document.createElement('span');badge.className='agent-motion-badge';badge.textContent=r.label;
                    overlay.append(badge);r.badge=badge;
                }
                el.append(overlay);r.overlay=overlay;
            }
            if(r.phase==='generating'){
                for(const edge of document.querySelectorAll('.smart-connection[data-to="'+CSS.escape(id)+'"] > path:first-child')){
                    edge.classList.add('edge-agent-flowing');r.edges.add(edge);
                }
            }
        }
        for(const r of drawing.values()){
            const path=document.querySelector(edgeSelector(r.from,r.to));if(!path||path.classList.contains('edge-agent-drawing'))continue;
            path.style.setProperty('--agent-path-length',path.getTotalLength());path.classList.add('edge-agent-drawing');r.el=path;
        }
    }
    function refresh(){if(!frame&&(active.size||drawing.size))frame=requestAnimationFrame(sync);}
    function mark(id,phase,ms,label=''){
        remove(id);
        const r={phase,label,start:performance.now(),edges:new Set()};active.set(id,r);
        if(ms)r.timeout=setTimeout(()=>remove(id),ms);
        refresh();return r;
    }
    function read(ids){
        for(const id of new Set(ids.filter(Boolean)))if(!active.has(id)||active.get(id).phase==='reading')mark(id,'reading',2100,'Agent 读取中');
    }
    function endReads(){for(const [id,r] of active)if(r.phase==='reading')remove(id);}
    function ghostsClear(){document.querySelectorAll('.agent-ghost').forEach(el=>el.remove());}
    function plan(preview){
        ghostsClear();
        for(const n of preview){
            const box=nodeRect(n),el=document.createElement('div');el.className='agent-ghost';el.textContent='正在规划节点…';
            Object.assign(el.style,{left:n.x+'px',top:n.y+'px',width:box.width+'px',height:box.height+'px'});
            document.getElementById('world').append(el);
        }
    }
    function built(created,edges){
        ghostsClear();for(const n of created)mark(n.id,'enter',250);
        for(const {from,to} of edges){
            const key=JSON.stringify([from,to]);if(drawing.has(key))continue;
            const r={from,to};drawing.set(key,r);r.timeout=setTimeout(()=>{r.el?.classList.remove('edge-agent-drawing');r.el?.style.removeProperty('--agent-path-length');drawing.delete(key);},320);
        }
        refresh();
    }
    function state(n,value){
        remove(n.id);
        if(value==='running'){
            mark(n.id,'generating',0,n.generationKind==='video'?'生视频中':'生图中');
            if(!interval)interval=setInterval(clock,100);
        }else if(value==='succeeded'){
            const media=n.images?.findLast(m=>m.url&&mediaKindForItem(m)===n.generationKind);
            if(media)mark(n.id,'loading',30000).url=new URL(media.url,location.href).href;
        }else if(['failed','blocked_by_upstream'].includes(value))mark(n.id,'failed',0);
    }
    function clear(){
        ghostsClear();for(const id of [...active.keys()])remove(id);
        for(const r of drawing.values()){clearTimeout(r.timeout);r.el?.classList.remove('edge-agent-drawing');r.el?.style.removeProperty('--agent-path-length');}
        drawing.clear();cancelAnimationFrame(frame);frame=0;
    }
    for(const type of ['load','loadeddata'])document.addEventListener(type,e=>{if(e.target.closest?.('.image-node'))refresh();},true);
    window.addEventListener('pagehide',clear);
    return {read,endReads,plan,built,state,refresh,clear,ghostsClear};
})();
window.AgentMotionRefresh=AgentCanvasMotion.refresh;
window.clearAllAgentCanvasAnimations=AgentCanvasMotion.clear;
