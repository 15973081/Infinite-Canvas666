/* Multi-episode production uses the same member quotes, receipts and DAG as single shots. */
const CanvasSeries=(()=>{
    function errorText(value,status){
        const fallback='请求失败，请稍后重试';
        if(status===404||value?.code==='route_not_migrated')return '工作台接口尚未热更新，请重启本地服务后刷新页面';
        if(value&&typeof value==='object')return errorText(value.detail??value.message??value.error??value.code);
        const message=String(value||'').trim();
        if(/route_not_migrated|^404\b/.test(message))return errorText(null,404);
        if(/^[{["]/.test(message)){
            try{return errorText(JSON.parse(message));}catch{return fallback;}
        }
        return message||fallback;
    }
    async function workspaceCatalog(config){
        if(!Array.isArray(config.api_providers))throw Error(errorText(config));
        applySmartModelConfig(config);
        await CanvasAgentContext.loadModels();
        const result={image:[],video:[]};
        for(const provider of apiProviders.filter(p=>p.has_key&&p.enabled!==false)){
            for(const kind of Object.keys(result)){
                for(const name of provider[kind+'_models']||[]){
                    const schema=CanvasAgentContext.modelSchema(provider,kind,name),cap=provider.capabilities?.[name]||{};
                    const cfg={apiKind:kind,provider_id:provider.id,model:name,videoProvider:provider.id,videoModel:name};
                    const choices=ShadoxAIGenerationParameters.resolutions(cfg);
                    const tiers=(cap.resolutions??schema.policy.resolutions??choices).filter(r=>r&&r!=='custom'&&
                        (!schema.policy.resolutions||schema.policy.resolutions.includes(r)));
                    const duration=kind==='video'?VideoDurationPolicy.bounds(provider,name):null;
                    if(!tiers.length||duration&&!duration.configured)continue;
                    result[kind].push({provider:provider.id,provider_name:provider.name,name,resolutions:tiers,
                        ratios:schema.aspect_ratio||cap.aspect_ratios,duration,maxima:cap.duration_max_by_resolution});
                }
            }
        }
        return result;
    }
    function chunks(text,limit){
        const result=[];let block='';
        for(const line of text.split(/\n+/).map(s=>s.trim()).filter(Boolean)){
            if(block&&block.length+line.length>limit){result.push(block);block='';}
            for(let i=0;i<line.length;i+=limit){
                if(i){result.push(block);block='';}
                block+=(block?'\n':'')+line.slice(i,i+limit);
            }
        }
        if(block)result.push(block);
        return result;
    }
    function shots(text){
        const scenes=text.split(/\n(?=\s*(?:#{1,6}\s*)?(?:镜头\s*[\d一二三四五六七八九十]+|第\s*[\d一二三四五六七八九十]+\s*镜|shot\s+\d+|\d+[、.)]\s*))/i);
        return scenes.flatMap(scene=>chunks(scene,240));
    }
    function parse(text){
        const groups=[];let title='',lines=[];
        function flush(){if(lines.join('').trim())groups.push({title,shots:shots(lines.join('\n'))});lines=[];}
        const heading=/^\s*(?:#{1,6}\s*)?(第\s*[零〇一二三四五六七八九十百千万两\d]+\s*[集章回]|episode\s+\d+)(?=$|[\s·:：.、—-]|[^\x00-\x7f])(.*)$/i;
        const source=text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
        if(!source.split('\n').some(line=>heading.test(line))){
            return chunks(source,2000).map((part,i)=>({title:'第 '+(i+1)+' 集',shots:shots(part)}));
        }
        for(const line of source.split('\n')){
            const match=line.match(heading);
            if(match){
                if(title)flush();
                const number=match[1].replace(/^第|[集章回]$|^episode\s+/gi,'').trim();
                const name=match[2].replace(/^[\s·:：.、—-]+/,'');
                title='第 '+number+' 集'+(name?' · '+name:'');
            }
            else lines.push(line);
        }
        flush();return groups;
    }
    function decode(buffer){
        try{return new TextDecoder('utf-8',{fatal:true}).decode(buffer);}
        catch{return new TextDecoder('gbk',{fatal:true}).decode(buffer);}
    }
    function mount(root,editable){
        const q=name=>root.querySelector('[data-'+name+']'),origin=canvas;
        let episodes=[],catalog=null,invoice=null,revision=0,fileSeq=0,working=false,halted=false,disposed=false;
        let current=null,loading=false,reading=false;
        const admitted=new Map(),submitting=new Set();
        async function cancel(id,kind){
            if(!admitted.delete(id))return;
            try{
                const record=await request('/api/canvas-'+kind+'-tasks/'+encodeURIComponent(id)+'/cancel',{method:'POST'});
                if(record.status==='cancelled'&&valid()){
                    const n=nodes.find(n=>n.frameId&&nodes.find(f=>f.id===n.frameId)?.agentReceipts?.[n.id]===id);
                    if(n){
                        const frame=nodes.find(f=>f.id===n.frameId);
                        n.agentState='cancelled';frame.agentExecution[n.id].phase='CANCELLED';
                        delete frame.agentReceipts[n.id];refreshSmartNodes([n.id]);scheduleSave();
                    }
                }
            }catch(error){q('notice').textContent='取消回执：'+errorText(error);}
        }
        function track(id,kind){submitting.delete(id);admitted.set(id,kind);if(halted)void cancel(id,kind);}
        const lifecycle={
            submitting(id){submitting.add(id);},accepted:track,uncertain:track,
            completed(id){admitted.delete(id);submitting.delete(id);}
        };
        const valid=()=>!disposed&&canvas===origin&&editable();
        const chosen=()=>episodes.filter(e=>e.checked&&!e.finished);
        function options(el,values,labels=values){
            const old=el.value;el.replaceChildren(...values.map((v,i)=>new Option(labels[i],v)));
            if(values.includes(old))el.value=old;
        }
        const model=k=>catalog?.[k]?.[Number(q(k).value)];
        function tiers(kind){
            const spec=model(kind);options(q(kind+'-res'),spec?.resolutions||[]);
            if(kind==='image'){
                const ratios=spec?.ratios?.filter(r=>/^\d+:\d+$/.test(r));
                const nativeRatios=ShadoxAIGenerationParameters.imageAspectOptions().map(([,label])=>label).filter(r=>/^\d+:\d+$/.test(r));
                const values=ratios?.length?ratios:['',...nativeRatios,'custom'];
                options(q('ratio'),values,values.map(v=>v==='custom'?'自定义':v||'模型默认'));
                q('custom-wrap').hidden=q('ratio').value!=='custom';
            }
            else q('duration').value=spec?.duration?.default??spec?.duration?.min??'';
        }
        function config(){
            const image=model('image'),video=model('video');
            if(!image||!video)throw Error('请在工作区配置可报价的图片和视频模型');
            const res=q('video-res').value,range={...video.duration,max:Math.min(video.duration.max,video.maxima?.[res]??Infinity)};
            if(range.max<range.min||range.allowed&&!range.allowed.some(n=>n>=range.min&&n<=range.max))throw Error('此分辨率没有可用时长档位');
            const requested=Number(q('duration').value)||range.default||range.min;
            const duration=VideoDurationPolicy.clamp(requested,range);
            q('duration').value=duration;
            q('duration').min=range.min;q('duration').max=range.max;
            q('duration').placeholder='默认 '+VideoDurationPolicy.clamp(range.default??range.min,range)+'s';
            q('range').textContent=range.allowed?'可选时长：'+range.allowed.filter(n=>n>=range.min&&n<=range.max).join('、')+' 秒':'单镜 '+range.min+'–'+range.max+' 秒';
            if(requested!==duration)q('adaptation').textContent='单镜时长已从 '+requested+' 秒调整为 '+duration+' 秒';
            const ratio=q('ratio').value==='custom'?q('custom').value.trim():q('ratio').value;
            if(q('ratio').value==='custom'&&!/^[1-9]\d?:[1-9]\d?$/.test(ratio))throw Error('请输入宽:高画幅比');
            const refs=Array.from(q('refs').querySelectorAll('input:checked'),el=>nodes.find(n=>n.id===el.value));
            if(refs.some(n=>!n))throw Error('参考节点已移除，请重新选择');
            const styles=refs.filter(n=>n.visualSetting);
            const ids=new Set(refs.filter(n=>!n.visualSetting).map(n=>n.id));
            for(const n of styles)for(const id of Object.values(CanvasVisualStory.parse(n.text).bindings))ids.add(id);
            const images=Array.from(ids,id=>nodes.find(n=>n.id===id));
            if(images.some(n=>!n?.images?.some(m=>m.url&&mediaKindForItem(m)==='image')))throw Error('全局设定中有不可用的参考图');
            const common={engine:'api',count:1};
            return {image:{...common,apiKind:'image',provider_id:image.provider,model:image.name,quality:'auto',resolution:q('image-res').value,...(ratio?{ratio:'custom',customRatio:ratio}:{})},
                video:{...common,apiKind:'video',videoProvider:video.provider,videoModel:video.name,videoResolution:res,videoDraft:false,videoAspect:video.ratios?.includes(ratio)?ratio:video.ratios?.[0],videoDuration:duration,videoReferenceMode:'auto',videoTaskMode:'auto',videoGenerateAudio:true},
                images,style:styles.map(n=>CanvasVisualStory.parse(n.text).style).join('\n')};
        }
        function display(){
            const list=q('episodes'),opened=new Set(Array.from(list.querySelectorAll('details[open]'),d=>Number(d.dataset.index)));
            list.replaceChildren();
            episodes.forEach((e,i)=>{
                const box=document.createElement('details'),head=document.createElement('summary'),cb=document.createElement('input');
                box.dataset.index=i;box.open=opened.has(i);cb.type='checkbox';cb.checked=e.checked&&!e.finished;cb.disabled=working||!!e.finished;
                cb.setAttribute('aria-label','选择 '+e.title);cb.onclick=ev=>ev.stopPropagation();cb.onchange=()=>{e.checked=cb.checked;void price();};
                head.append(q('arrow').content.cloneNode(true),cb,document.createTextNode(e.title+' · '+e.shots.length+' 镜 · '+(e.phase||'排队中')));box.append(head);
                if(e.frame){const view=document.createElement('button');view.textContent='定位分镜框';view.onclick=()=>fitAllNodesViewport([e.frame],80);box.append(view);}
                if(e.frame?.seriesResult){
                    const result=document.createElement('button');result.textContent='查看成片';
                    result.onclick=()=>{const node=nodes.find(n=>n.id===e.frame.seriesResult);if(node)fitAllNodesViewport([node],80);};box.append(result);
                }
                const info=document.createElement('p');info.textContent=(e.errors||[]).join('\n')||e.shots.map((s,j)=>(j+1)+'. '+s).join('\n');box.append(info);list.append(box);
            });
            const locked=episodes.some(e=>e.frame);q('locked-note').hidden=!locked;
            for(const e of root.querySelectorAll('.series-fields input,.series-fields select,[data-refs] input'))e.disabled=working||locked;
            q('file').disabled=working;
            for(const b of q('picks').children)b.disabled=working;

            q('outline').disabled=q('launch').disabled=reading||working||!invoice||!chosen().length||invoice.total>invoice.balance;
            q('launch').textContent='启动狂暴出片'+(invoice?' · '+invoice.total+' 积分':'');
            q('stop').hidden=!working;q('stop').disabled=halted;
        }
        async function request(url,init){const r=url.endsWith('/generation-preview')?await fetch(url,init):await MemberCanvasEdit.send(url,init);if(!r.ok)throw Error(errorText(await r.text(),r.status));return r.json();}
        const post=body=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        async function price(){
            const ticket=++revision;invoice=null;display();
            const group=chosen(),count=group.reduce((sum,e)=>sum+e.shots.length,0);
            q('bill').textContent='已选 '+group.length+' 集 · 预估 '+count+' 镜';
            if(!catalog)return;
            if(!count){if(model('video')){try{config();}catch(error){q('notice').textContent=errorText(error);}}return;}
            try{
                const cfg=config(),prompt=group[0].shots[0];
                const get=async(kind,body)=>{
                    if(kind==='video'&&(body.duration!==cfg.video.videoDuration||body.resolution!==cfg.video.videoResolution))throw Error('模型规格已更新，请重新选择时长与分辨率');
                    const data=await request('/api/canvases/'+encodeURIComponent(origin.id)+'/generation-preview',post({kind,request:body}));
                    const c=data.credit_estimate,v=Number(c?.credits);if(c?.status!=='estimated'||!Number.isFinite(v)||v<0)throw Error('缺少有效的'+kind+'报价');return v;
                };
                const imgs=cfg.images.map(n=>n.images.find(m=>mediaKindForItem(m)==='image'));
                const [image,video,wallet]=await Promise.all([runApiGeneration(prompt,imgs,cfg.image,null,null,{preview:true}).then(v=>get('image',v)),
                    runApiVideoGeneration(prompt,[],cfg.video,null,{preview:true}).then(v=>get('video',v)),request('/api/account/credits?page_size=1',{cache:'no-store',headers:{'X-Member-ID':CanvasSession.context.member.id}})]);
                if(ticket!==revision||!valid())return;
                const balance=Number(wallet.wallet?.availableBalance);
                if(!Number.isFinite(balance))throw Error('无法读取可用余额');
                invoice={image,video,total:count*(image+video),balance};
                q('bill').textContent+=' · 预计 '+invoice.total+' 积分 · 可用 '+balance+' 积分';if(!halted)q('notice').textContent=balance<invoice.total?'余额不足':'';
            }catch(e){if(ticket===revision)q('notice').textContent=errorText(e);}
            if(ticket===revision)display();
        }
        function connect(source,target,port){
            connectInputNode(source.id,target.id);
            const edge=canvas.connections.find(e=>e.from===source.id&&e.to===target.id&&e.kind==='input');
            if(!edge)throw Error('分镜输入连接失败');
            Object.assign(edge,{source_port:'image_out',target_port:port});
        }
        function build(e,cfg){
            if(e.frame){if(!nodes.includes(e.frame))throw Error('分镜框已移除，请重新导入剧本');return;}
            let bottom=nodes.reduce((v,n)=>{const b=nodeRect(n);return Math.max(v,b.y+b.height);},0)+112;
            const members=[];pushUndo();
            for(const [j,text] of e.shots.entries()){
                const image=createNode(32,bottom,[],{generationKind:'image',skipUndo:true,select:false,deferRender:true});
                const video=createNode(32+nodeRect(image).width+140,bottom,[],{generationKind:'video',skipUndo:true,select:false,deferRender:true});
                for(const [node,kind] of [[image,'image'],[video,'video']]){
                    const instruction=kind==='image'?'据原文绘制本镜关键画面，沿用人物造型、场景和构图设定。':'延续上游画面中的人物与空间关系，按原文展现动作，保留原台词。';
                    const prompt=[cfg.style,instruction,text,...(kind==='image'?cfg.images.map((n,i)=>'@图片'+(i+1)+' · '+(n.label||'参考图')):['@图片1 · 本镜画面'])].filter(Boolean).join('\n');
                    Object.assign(node,{label:'镜头 '+(j+1)+(kind==='image'?' · 画面':' · 视频'),agentRow:j,agentCol:kind==='image'?1:2,agentState:'ready',promptDraftText:prompt,runPrompt:prompt,promptDraftHtml:escapeHtml(prompt)});
                    node.runSettings={...cfg[kind]};const box=nodeRect(node);node.w=box.width;node.h=box.height;members.push(node);
                }
                image.agentReferenceSlots=cfg.images.map((n,i)=>({source_id:n.id,slot:'@图片'+(i+1)}));
                video.agentReferenceSlots=[{source_id:image.id,slot:'@图片1'}];
                for(const ref of cfg.images)connect(ref,image,'image_ref');connect(image,video,'image_ref');
                bottom+=Math.max(nodeRect(image).height,nodeRect(video).height)+80;
            }
            e.frame=ShadoxAICanvasFrames.create(members.map(n=>n.id),{label:e.title,skipUndo:true,select:false,deferRender:true});
            if(!e.frame)throw Error('无法保存分集分镜框');
            e.memberIds=members.map(n=>n.id);e.frame.agentFrame=e.frame.id;members.forEach(n=>n.agentOwner=e.frame.id);
            ShadoxAICanvasFrames.fitStoryboard(e.frame);e.phase='已拆镜';render();scheduleSave();
        }
        async function finishEpisode(e,items){
            const clips=items.filter(n=>n.generationKind==='video').sort((a,b)=>a.agentRow-b.agentRow);
            const urls=clips.map(n=>n.images?.find(m=>m.url&&mediaKindForItem(m)==='video')?.url);
            if(!urls.length||urls.some(url=>!url))throw Error('视频交付不完整');
            if(urls.length===1){e.frame.seriesResult=clips[0].id;return;}
            const media=await request('/api/smart-canvas/timeline-concat',post({urls}));
            if(halted||!valid())return;
            const rect=nodeRect(e.frame),n=createNode(rect.x+rect.width+140,rect.y,[media],{select:false});
            n.label=e.title+' · 成片';e.frame.seriesResult=n.id;render();scheduleSave();
        }
        async function run(paid){
            if(reading||working||!valid()||(!invoice||invoice.total>invoice.balance))return;
            const approved=invoice,group=chosen();
            if(!group.length)return;
            working=true;halted=false;++revision;display();q('notice').textContent='';q('summary').textContent='';
            let remaining=approved?.total??0,ok=0,failed=0;const total=group.reduce((v,e)=>v+e.shots.length,0),progress=q('progress');
            progress.hidden=false;progress.max=total;progress.value=0;
            try{
                const cfg=config();
                for(const [i,e] of group.entries()){
                    if(halted||!valid())break;
                    e.phase='拆镜中';display();
                    try{
                        build(e,cfg);
                        if(!await saveCanvas({force:true}))throw Error('分镜尚未保存');
                        if(!paid){progress.value+=e.shots.length;continue;}
                        if(halted||!valid())break;
                        current=e;
                        const items=CanvasDagRunner.graph(e.frame).items;
                        if(items.length!==e.memberIds.length||items.some(n=>!e.memberIds.includes(n.id)))throw Error('分集节点已改变，请重新核对批处理范围');
                        e.errors=[];
                        const rows=[...new Set(items.map(n=>n.agentRow))];
                        for(const row of rows){
                            if(halted||!valid())break;
                            const pair=items.filter(n=>n.agentRow===row);
                            try{
                                const quote=await CanvasDagRunner.quote(e.frame,new Set(rows.filter(r=>r!==row)));
                                if(quote.prices.size!==pair.length||quote.total>remaining||pair.some(n=>quote.prices.get(n.id)!==approved[n.generationKind]))throw Error('分镜范围或报价发生变化，请重新预估');
                                remaining-=quote.total;
                                if(halted||!valid())break;
                                const changed=n=>{
                                    if(halted||!valid())return;
                                    e.phase=n?.generationKind==='video'?'出视频中':'出图中';
                                    progress.value=ok+failed+items.filter(v=>v.generationKind==='video'&&['succeeded','failed','blocked_by_upstream'].includes(v.agentState)).length;
                                    q('summary').textContent='正在执行 第 '+(i+1)+'/'+group.length+' 集 · '+progress.value+'/'+total+' 镜';display();
                                };
                                changed();await CanvasDagRunner.run(e.frame,quote,()=>!halted&&valid(),changed,undefined,lifecycle);
                            }catch(error){
                                if(halted||!valid())break;
                                for(const n of pair.filter(n=>n.agentState!=='succeeded')){
                                    n.agentState='failed';n.agentError=error.message;
                                    n.agentFailure=error.mediaFailure||{error_code:'SHOT_PREFLIGHT_FAILED',error_message:error.message};
                                }
                                scheduleSave();
                            }
                        }
                        if(halted||!valid())break;
                        const successes=items.filter(n=>n.generationKind==='video'&&n.agentState==='succeeded').length;
                        ok+=successes;failed+=e.shots.length-successes;e.counted=e.shots.length;progress.value=ok+failed;
                        e.errors=items.filter(n=>n.agentFailure).map(n=>n.label+' · '+n.agentFailure.error_code+' · '+errorText(n.agentFailure.error_message)+(n.agentFailure.refunded_credits>0?' · 已退 '+n.agentFailure.refunded_credits+' 积分':''));
                        if(successes===e.shots.length){await finishEpisode(e,items);e.phase='已完成';}else e.phase='部分失败';
                        e.finished=true;
                    }catch(error){e.errors=[...(e.errors||[]),errorText(error)];e.phase='部分失败';if(paid){failed+=Math.max(0,e.shots.length-(e.counted||0));e.finished=true;}}
                    finally{current=null;if(e.frame&&valid()){e.frame.seriesStatus={phase:e.phase,errors:e.errors||[]};scheduleSave();}display();}
                }
            }catch(error){q('notice').textContent=errorText(error);}
            finally{working=false;invoice=null;progress.hidden=true;q('summary').textContent=!disposed&&!valid()?'编辑权已变化，批处理已停止':halted?'批处理已停止':paid?'成功 '+ok+' 镜，失败 '+failed+' 镜':'分镜拆解结束';display();if(!disposed&&valid())void price();}
        }
        async function stop(){
            if(!working||halted)return;
            halted=true;for(const e of chosen())if(e!==current)e.phase='已停止 · 未派发';display();
            if(current){
                current.phase='已停止';current.finished=true;
                if(current.frame&&valid()){
                    const frame=current.frame;
                    for(const n of CanvasDagRunner.graph(frame).items){
                        const id=frame.agentReceipts?.[n.id];
                        if(id&&(submitting.has(id)||admitted.has(id)||smartPendingTasks(n).some(task=>task.taskId===id)))continue;
                        if(['ready','running','waiting_upstream'].includes(n.agentState)){
                            n.agentState='cancelled';if(id)delete frame.agentReceipts[n.id];
                            (frame.agentExecution||={})[n.id]={phase:'CANCELLED',reason:'未派发',at:Date.now()};
                        }
                    }
                    scheduleSave();
                }
            }
            await Promise.all([...admitted].map(([id,kind])=>cancel(id,kind)));
        }
        async function file(f){
            if(!f||working)return;
            if(!/\.(md|txt)$/i.test(f.name)){q('notice').textContent='狂暴出片仅支持 .md 和 .txt 文件';return;}
            const seq=++fileSeq;reading=true;invoice=null;++revision;display();
            try{const parsed=parse(decode(await f.arrayBuffer()));if(seq!==fileSeq||disposed)return;
                if(!parsed.length)throw Error('文件中没有可拆分的正文');if(working)return;
                episodes=parsed.map(e=>({...e,checked:true}));q('summary').textContent='';q('notice').textContent='';await price();
            }catch(e){q('notice').textContent=errorText(e);}finally{if(seq===fileSeq){reading=false;display();}}
        }
        q('file').onchange=e=>{void file(e.target.files[0]);e.target.value='';};
        const drop=root.querySelector('.series-drop');
        for(const type of ['dragenter','dragover','dragleave','drop'])drop.addEventListener(type,e=>{e.preventDefault();e.stopPropagation();drop.classList.toggle('is-over',type==='dragover');if(type==='drop')void file(e.dataTransfer.files[0]);});
        q('picks').onclick=e=>{const limit=e.target.dataset.limit;if(!limit||working)return;episodes.forEach((ep,i)=>ep.checked=!ep.finished&&(limit==='all'||i<Number(limit)));void price();};
        q('outline').onclick=()=>run(false);q('launch').onclick=()=>run(true);q('stop').onclick=stop;
        function filterRefs(){
            const term=q('ref-search').value.trim().replace(/^@/,'').toLowerCase();
            for(const label of q('refs').children)label.hidden=!label.textContent.toLowerCase().includes(term);
            const count=q('refs').querySelectorAll('input:checked').length;
            q('ref-summary').lastElementChild.textContent='@ 全局参考'+(count?' · '+count:'');
        }
        q('ref-search').oninput=filterRefs;
        q('ref-search').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();q('refs').querySelector('label:not([hidden]) input:not(:disabled)')?.click();}};
        root.onchange=e=>{if(e.target===q('ref-search'))return;filterRefs();if(e.target===q('file')||e.target.closest('[data-episodes]'))return;if(e.target===q('ratio'))q('custom-wrap').hidden=q('ratio').value!=='custom';if(e.target===q('image'))tiers('image');if(e.target===q('video'))tiers('video');q('adaptation').textContent='';void price();};
        async function open(){
            if(loading||working)return;loading=true;
            try{
                if(!catalog){
                    const specs=await workspaceCatalog(await request('/api/config',{cache:'no-store'}));
                    if(disposed)return;catalog=specs;
                    for(const k of ['image','video']){options(q(k),catalog[k].map((_,i)=>String(i)),catalog[k].map(m=>m.name+' · '+(m.provider_name||m.provider)));tiers(k);}
                }
                const selected=new Set(Array.from(q('refs').querySelectorAll('input:checked'),n=>n.value));q('refs').replaceChildren();
                for(const n of nodes.filter(n=>n.visualSetting||n.images?.some(m=>m.url&&mediaKindForItem(m)==='image'))){
                    const label=document.createElement('label'),cb=document.createElement('input');cb.type='checkbox';cb.value=n.id;cb.checked=selected.has(n.id);label.append(cb,document.createTextNode('@'+(n.label||n.title||n.id)));q('refs').append(label);
                }
                filterRefs();await price();
                if(!catalog.image.length||!catalog.video.length)q('notice').textContent='请在工作区配置可用的生图和视频模型及生成规格';
            }catch(error){catalog=null;q('notice').textContent=errorText(error);}
            finally{loading=false;display();}
        }
        return {open,running:()=>working,dispose(){void stop();disposed=true;++revision;}};
    }
    return {parse,decode,mount};
})();
