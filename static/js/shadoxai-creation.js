/* ShadoxAI creation workflows share the canvas's task admission and write guards. */
const shadoxaiTextJobs=new WeakSet();

function shadoxaiChatProviders(){
    return (apiProviders||[]).filter(provider=>provider.enabled!==false&&provider.has_key&&(provider.chat_models||[]).length);
}
function shadoxaiTextModelControls(saved={}){
    const providers=shadoxaiChatProviders(),provider=providers.find(item=>item.id===saved.providerId)||providers[0];
    const models=provider?.chat_models||[];
    return `<label>供应商<select data-creation-provider aria-label="文本供应商">${providers.map(item=>`<option value="${escapeAttr(item.id)}" ${item===provider?'selected':''}>${escapeHtml(item.name||item.id)}</option>`).join('')}</select></label><label>模型<select data-creation-model aria-label="文本模型">${models.map(model=>`<option value="${escapeAttr(model)}" ${model===saved.model?'selected':''}>${escapeHtml(model)}</option>`).join('')}</select></label>${providers.length?'':'<span class="shadoxai-creation-hint">请在 API 设置中配置可用的文本模型</span>'}`;
}
function bindShadoxAITextModels(root){
    root.querySelector('[data-creation-provider]')?.addEventListener('change',event=>{
        const models=shadoxaiChatProviders().find(provider=>provider.id===event.target.value)?.chat_models||[];
        root.querySelector('[data-creation-model]').innerHTML=models.map(model=>`<option value="${escapeAttr(model)}">${escapeHtml(model)}</option>`).join('');
    });
}
function shadoxaiTextModelValue(root){
    const providerId=root.querySelector('[data-creation-provider]')?.value,model=root.querySelector('[data-creation-model]')?.value;
    if(!shadoxaiChatProviders().some(provider=>provider.id===providerId&&provider.chat_models.includes(model)))throw new Error('请选择已配置的文本供应商和模型');
    return {providerId,model};
}
function shadoxaiTextModelUnchanged(root,config){
    return root.querySelector('[data-creation-provider]')?.value===config.providerId&&root.querySelector('[data-creation-model]')?.value===config.model;
}
function shadoxaiTextContext(node){
    const incoming=new Set((canvas.connections||[]).filter(edge=>edge.to===node.id).map(edge=>edge.from));
    const sources=nodes.filter(source=>incoming.has(source.id));
    return {text:sources.map(source=>source.text||source.promptDraftText||'').filter(Boolean).join('\n\n'),
        images:sources.flatMap(source=>(source.images||[]).filter(media=>mediaKindForItem(media)==='image').map(media=>media.url)).slice(0,8),
        videos:sources.flatMap(source=>(source.images||[]).filter(media=>mediaKindForItem(media)==='video').map(media=>media.url)).slice(0,3)};
}
async function runShadoxAITextTask(node,request,apply,valid=()=>true,decode=text=>text,options={}){
    if(isSmartCanvasLocked())throw new Error('请先开始编辑画布');
    if(shadoxaiTextJobs.has(node)||window.ShadoxAIBatchExecution?.busy(node.id))throw new Error('此节点正在生成，请等待当前任务完成');
    if(!request.message?.trim())throw new Error('请先填写创作内容');
    shadoxaiTextJobs.add(node);
    try{
        const base=canvasTaskWriteGuard(node),origin=canvas;
        const guard={valid:()=>canvas===origin&&nodes.includes(node)&&!isSmartCanvasLocked()&&base.valid()&&valid(),
            check(){base.check();if(!this.valid())throw new Error('画布、输入或编辑资格已变化，结果未写入');}};
        guard.check();
        const binding=smartTaskInputBinding(node,node,guard);
        const payload={message:request.message,system_prompt:request.systemPrompt||'',model:request.model,provider_id:request.providerId,
            messages:(request.messages||[]).slice(-100).map(({role,content})=>({role,content})),images:request.images||[],videos:request.videos||[]};
        if(request.agentPlan)payload.agent_plan=true;
        if(request.videoSampling)payload.video_sampling=request.videoSampling;
        if(request.videoFrames)payload.video_frames=request.videoFrames;
        let task;
        if(binding){
            if(!window.CanvasLLMTasks?.run)throw new Error('文本任务组件尚未加载，请保存后刷新');
            task=await window.CanvasLLMTasks.run(payload,{binding,canvasId:origin.id,onRemember:options.onStatus,onStatus:options.onStatus});
        }else{
            const input=JSON.stringify(smartTaskInputDocument());
            const result=await window.CanvasApi.canvasLLM({...payload,provider:request.providerId});
            guard.check();
            if(JSON.stringify(smartTaskInputDocument())!==input)throw new Error('生成输入已变化，结果未写入');
            task={result};
        }
        guard.check();
        const result=decode(task.result.text);
        const write=()=>{
            pushUndo();apply(result,task);
            if(task.id){
                node.result_task_id=task.id;
                node.creationResults=[...(node.creationResults||[]).filter(item=>item.taskId!==task.id),{taskId:task.id,text:task.result.text}].slice(-50);
            }
        };
        if(binding)binding.apply(task,write,task.id);else write();
        refreshSmartNodes([node.id]);scheduleSave();
        return task.result.text;
    }finally{shadoxaiTextJobs.delete(node);}
}
function shadoxaiStructuredShots(text){
    const clean=text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'');
    let value;
    try{value=JSON.parse(clean);}catch{throw new Error('模型回复不是有效分镜 JSON，原结果已保留在任务记录中');}
    const shots=Array.isArray(value)?value:value.shots;
    if(!Array.isArray(shots)||!shots.length||shots.length>100)throw new Error('分镜必须包含 1 到 100 个镜头');
    const fields=['description','size','lighting','dialogue','sound','movement','asset','prompt','videoPrompt'];
    return shots.map(shot=>{
        if(!shot||typeof shot!=='object'||Array.isArray(shot))throw new Error('模型返回的镜头格式不正确');
        const duration=Number(shot.duration??5);
        if(!Number.isFinite(duration)||duration<=0||duration>600)throw new Error('镜头时长必须在 0 到 600 秒之间');
        if(!String(shot.description||shot.prompt||shot.videoPrompt||'').trim())throw new Error('模型返回了空镜头，请核对任务回复');
        return Object.fromEntries([['duration',duration],...fields.map(field=>[field,String(shot[field]||'')])]);
    });
}
function shadoxaiCreationModal(title){
    const modal=document.createElement('div');modal.className='studio-modal-backdrop shadoxai-creation-modal';modal.setAttribute('role','dialog');modal.setAttribute('aria-label',title);
    modal.innerHTML=`<section><header><strong>${escapeHtml(title)}</strong><button type="button" data-creation-close aria-label="关闭${escapeAttr(title)}">×</button></header><div class="shadoxai-creation-content"></div><p class="shadoxai-creation-status" role="status"></p></section>`;
    modal.querySelector('[data-creation-close]').onclick=()=>modal.remove();
    modal.addEventListener('keydown',event=>{event.stopPropagation();if(event.key==='Escape')modal.remove();});
    modal.addEventListener('wheel',event=>event.stopPropagation(),{passive:true});
    document.body.appendChild(modal);return modal;
}
function openShadoxAITextGeneration(node){return window.ShadoxAITextGeneration.open(node);}
function focusShadoxAINode(node){
    const bounds=nodeRect(node),center=viewportCenter();
    viewport.x+=(center.x-bounds.x-bounds.width/2)*viewport.scale;
    viewport.y+=(center.y-bounds.y-bounds.height/2)*viewport.scale;
    smartSelection.createdNode(node.id);applyViewport();render();
}
function bindShadoxAISidebarEvents(panel){
    for(const type of ['mousedown','click','dblclick','contextmenu','keydown'])panel.addEventListener(type,event=>event.stopPropagation());
    panel.addEventListener('wheel',event=>event.stopPropagation(),{passive:true});
}
function openShadoxAIPins(){
    return window.ShadoxAITags.openPins();
}
function openShadoxAIAssistant(){
    if(isSmartCanvasLocked())return toast('请先开始编辑画布');
    const origin=canvas,epoch=window.MemberCanvasEdit?.active?.lease?.epoch;
    const panel=document.createElement('aside');panel.id='shadoxaiAssistantPanel';panel.className='shadoxai-assistant-panel';panel.setAttribute('aria-label','创作助手');
    let disposeSelects;
    const close=()=>{disposeSelects?.();panel.remove();};
    if(!window.CanvasOverlays.panel(panel,close))return;
    panel.innerHTML=`<header><strong>创作助手</strong><button type="button" data-assistant-close aria-label="关闭创作助手"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m18 6-12 12M6 6l12 12"/></svg></button></header>
        <div class="assistant-modes"><div class="assistant-segments" role="group" aria-label="助手模式"><button type="button" data-chat-mode aria-pressed="true">对话模式</button><button type="button" data-agent-mode aria-pressed="false">Agent 出片模式</button></div><label data-auto-label hidden><input type="checkbox" data-auto-run> 自动执行</label></div>
        <section class="assistant-plan" data-agent-card hidden><div data-plan-list></div><output data-plan-cost></output><button type="button" data-estimate>预估积分</button><button type="button" data-run disabled>一键执行全流程</button><button type="button" data-pause hidden>暂停后续任务</button></section>
        <div class="assistant-config">${shadoxaiTextModelControls()}</div>
        <div class="shadoxai-assistant-messages" aria-live="polite"></div>
        <footer><div class="assistant-composer">
            <textarea aria-label="助手创作要求" data-assistant-input placeholder="你想创作什么？"></textarea>
            <div class="assistant-actions"><span>Enter 发送 · Shift+Enter 换行</span><button type="button" data-assistant-send disabled>发送</button></div>
        </div><p role="status"></p></footer>`;
    const provider=panel.querySelector('[data-creation-provider]'),modelSelect=panel.querySelector('[data-creation-model]');
    for(const [select,label] of [[provider,'未配置供应商'],[modelSelect,'未配置模型']]){
        if(!select.options.length){
            select.add(new Option(label,''));
            select.disabled=true;
        }
    }
    shell.appendChild(panel);
    bindShadoxAITextModels(panel);
    disposeSelects=StudioSelect.observe(panel);
    panel.querySelector('[data-assistant-close]').onclick=close;
    const field=panel.querySelector('[data-assistant-input]'),send=panel.querySelector('[data-assistant-send]');
    let busy=false;
    const syncSend=()=>{send.disabled=busy||!field.value.trim()||!shadoxaiChatProviders().some(p=>p.id===provider.value&&p.chat_models.includes(modelSelect.value));};
    field.addEventListener('input',syncSend);
    panel.addEventListener('change',syncSend);
    field.addEventListener('keydown',event=>{
        if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing&&event.keyCode!==229){
            event.preventDefault();
            send.click();
        }
    });
    bindShadoxAISidebarEvents(panel);
    let owner=selectedNode();
    const storyboardOwner=()=>nodes.find(n=>n.id===owner?.agentOwner||n.agentFrame===owner?.id);
    const draw=()=>{
        const root=panel.querySelector('.shadoxai-assistant-messages');
        root.innerHTML=(owner?.assistantMessages||[]).map((item,index)=>`<article class="shadoxai-assistant-${item.role}"><strong>${item.role==='user'?'你':'创作助手'}</strong><p>${escapeHtml(item.content)}</p>${item.role==='assistant'?`<button type="button" data-assistant-insert="${index}">插入文本节点</button>`:''}</article>`).join('')||`<div class="assistant-empty"><span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2zM7 8h10M7 12h7"/></svg></span><strong>创作助手</strong><p>引用当前节点的输入与 pin 素材，帮你构思、改写和生成提示词。</p></div>`;root.scrollTop=root.scrollHeight;
    };
    const mode=panel.querySelector('[data-agent-mode]'),card=panel.querySelector('[data-agent-card]');
    const auto=panel.querySelector('[data-auto-run]'),run=card.querySelector('[data-run]'),pause=card.querySelector('[data-pause]'),estimate=card.querySelector('[data-estimate]'),cost=card.querySelector('output');
    let quotation=null,paused=false,agentMode=false,pricing=false;
    const liveStatus=new Map();
    const states={ready:'就绪',running:'生成中',failed:'失败',succeeded:'已完成',waiting_upstream:'等待上游'};
    function drawPlan(node,event){
        if(node&&event)liveStatus.set(node.id,event);
        card.hidden=!agentMode||!owner||!nodes.some(n=>n.agentOwner===owner.id);
        if(agentMode)field.placeholder='描述分镜、画面与时长；画面分析请在对话模式选用多模态模型';
        else field.placeholder='你想创作什么？';
        if(card.hidden)return;
        const list=card.querySelector('[data-plan-list]');list.replaceChildren();
        const phases={queued:'排队中',submitting:'提交中',running:'生成中',polling:'生成中',finalizing:'写入结果',reconnecting:'重新查询原任务'};
        const lanes=new Map();
        for(const n of CanvasDagRunner.graph(owner).items){
            if(!lanes.has(n.agentRow))lanes.set(n.agentRow,[]);
            lanes.get(n.agentRow).push(n);
        }
        for(const [row,items] of lanes){
            const group=document.createElement('div'),title=document.createElement('strong'),bar=document.createElement('progress');
            title.textContent='镜头 '+(row+1);bar.max=items.length;bar.value=items.filter(n=>n.agentState==='succeeded').length;
            bar.setAttribute('aria-label',title.textContent+' 完成进度');group.append(title,bar);
            for(const n of items){
                const line=document.createElement('p'),event=liveStatus.get(n.id);
                line.textContent=n.label+' · '+(n.agentState==='running'&&phases[event?.status]||states[n.agentState]||'就绪')+(n.agentError?' · '+n.agentError:'');
                group.append(line);
                if(n.agentState==='failed'&&!smartPendingTasks(n).length){
                    const retry=document.createElement('button');retry.type='button';retry.textContent='AI 改写并重试';
                    retry.onclick=()=>{field.value='请针对节点 '+n.id+' 修正提示词或参数，保留原意并符合生成服务规范。调用 update_node，然后仅计划重跑该节点及其未完成的下游。错误信息：'+n.agentError;field.dispatchEvent(new Event('input'));send.click();};
                    group.append(retry);
                }
            }
            list.append(group);
        }
    }
    const chatMode=panel.querySelector('[data-chat-mode]');
    function changeMode(next){
        if(busy)return;
        if(next&&owner){owner=storyboardOwner()||owner;draw();}
        agentMode=next;mode.setAttribute('aria-pressed',String(next));chatMode.setAttribute('aria-pressed',String(!next));
        panel.querySelector('[data-auto-label]').hidden=!next;drawPlan();
    }
    mode.onclick=()=>changeMode(true);chatMode.onclick=()=>changeMode(false);
    async function price(){
        if(pricing)throw Error('正在更新报价');
        pricing=true;estimate.disabled=true;quotation=null;run.disabled=true;cost.textContent='正在预估…';
        try{
            quotation=await CanvasDagRunner.quote(owner);
            owner.agentObservations={...owner.agentObservations,batch:{batch_id:quotation.batch_id,queue_order:quotation.queue_order,estimated_credits:quotation.total}};
            scheduleSave();cost.textContent='预计 '+quotation.total+' 积分';run.disabled=!quotation.prices.size;
        }catch(e){cost.textContent=e.message;throw e;}
        finally{pricing=false;estimate.disabled=false;}
    }
    estimate.onclick=async()=>{try{await price();}catch(e){cost.textContent=e.message;}};
    async function execute(){
        if(!quotation||!owner||CanvasDagRunner.busy(owner))return;
        const current=quotation;quotation=null;paused=false;pause.hidden=false;estimate.disabled=true;run.disabled=true;
        try{await CanvasDagRunner.run(owner,current,()=>panel.isConnected&&!paused&&canvas===origin&&!isSmartCanvasLocked()&&window.MemberCanvasEdit?.active?.lease?.epoch===epoch,drawPlan);}
        finally{pause.hidden=true;estimate.disabled=false;drawPlan();}
    }
    run.onclick=()=>execute().catch(e=>cost.textContent=e.message);
    pause.onclick=()=>{paused=true;cost.textContent='已暂停后续提交';};
    panel.querySelector('[data-assistant-send]').onclick=async event=>{
        const status=panel.querySelector('[role=status]');
        const valid=()=>panel.isConnected&&canvas===origin&&!isSmartCanvasLocked()&&window.MemberCanvasEdit?.active?.lease?.epoch===epoch;
        try{
            if(!valid())throw new Error('编辑资格已变化，请重新打开助手');
            const input=panel.querySelector('[data-assistant-input]').value.trim(),model=shadoxaiTextModelValue(panel);
            if(!input)throw new Error('请先填写创作要求');
            if(!owner||!nodes.includes(owner)){
                owner=selectedNode();
                if(!owner){const point=viewportCenter();owner=createPromptNode(point.x,point.y,{select:false});owner.label='创作助手';}
            }
            const references=()=>[owner,...nodes.filter(node=>(window.ShadoxAITags?ShadoxAITags.ids(node).length:node.pinned)&&node!==owner)];
            const signature=()=>JSON.stringify(references().map(node=>({id:node.id,text:node.text||'',prompt:node.promptDraftText||'',images:(node.images||[]).map(mediaItemForStorage)})));
            const pinned=references(),snapshot=signature();
            const context=shadoxaiTextContext(owner),pinsText=pinned.map(node=>[node.label||node.title||'素材',node.text||node.promptDraftText||'',...(node.images||[]).map(media=>media.name||media.kind||'素材')].join('\n')).join('\n\n');
            if(agentMode){
                if(pricing||CanvasDagRunner.busy(owner))throw Error('请等待当前预估或出片任务完成');
                busy=true;syncSend();mode.disabled=true;quotation=null;run.disabled=true;
                const incoming=nodes.filter(n=>canvas.connections.some(e=>e.from===n.id&&e.to===owner.id));
                const refs=[...new Set([...pinned,...incoming])],members=nodes.filter(n=>n.agentOwner===owner.id);
                const planContext=()=>JSON.stringify([...refs,...members].map(CanvasAgentTools.describe));const originalContext=planContext();
                const request={...model,agentPlan:true,systemPrompt:'你是分镜导演。仅根据文本和媒体元数据规划。如需分析画面，请通过对话模式选视觉模型。一次返回完整工具调用。按镜头编号从零分行，text/image/video 分别占第 0/1/2 列，每镜连接 text_out 到 prompt、image_out 到 start_frame。已有节点用真实 ID 修改。调用 batch_run_subgraph 指定执行范围。',
                    messages:owner.assistantMessages||[],message:JSON.stringify({要求:input,上轮工具结果:owner.agentObservations,素材:refs.map(CanvasAgentTools.describe),已有分镜:members.map(CanvasAgentTools.describe),连线:canvas.connections.filter(e=>members.some(n=>n.id===e.to))})};
                status.textContent='正在规划分镜…';
                await runShadoxAITextTask(owner,request,(calls)=>{
                    const summary=CanvasAgentTools.apply(owner,calls,refs);
                    owner.assistantMessages=[...(owner.assistantMessages||[]),{role:'user',content:input},{role:'assistant',content:summary}];
                },()=>valid()&&signature()===snapshot&&planContext()===originalContext,JSON.parse);
                field.value='';status.textContent='';draw();drawPlan();
                if(CanvasDagRunner.graph(owner).items.length){await price();if(auto.checked&&owner.agentRange)await execute();}
                return;
            }
            const request={...model,message:[input,context.text,pinsText].filter(Boolean).join('\n\n'),systemPrompt:'你是画布创作助手。依据用户要求和提供的素材上下文，给出可直接使用的创意、剧本或生成提示词。',messages:owner.assistantMessages||[],images:[...context.images,...pinned.flatMap(node=>(node.images||[]).filter(media=>mediaKindForItem(media)==='image').map(media=>media.url))].slice(0,8),videos:context.videos};
            pushUndo();owner.assistantRequest={input,...model};scheduleSave();
            busy=true;syncSend();status.textContent='创作助手正在思考…';
            await runShadoxAITextTask(owner,request,(text,task)=>{owner.assistantMessages=[...(owner.assistantMessages||[]),{role:'user',content:input},{role:'assistant',content:text,...(task.id?{taskId:task.id}:{})}];},()=>valid()&&shadoxaiTextModelUnchanged(panel,model)&&panel.querySelector('[data-assistant-input]').value.trim()===input&&signature()===snapshot);
            panel.querySelector('[data-assistant-input]').value='';status.textContent='';draw();
        }catch(error){status.textContent=error.message||'创作助手请求失败';}
        finally{mode.disabled=false;busy=false;syncSend();}
    };
    panel.addEventListener('click',event=>{
        const button=event.target.closest('[data-assistant-insert]');if(!button||canvas!==origin||isSmartCanvasLocked()||window.MemberCanvasEdit?.active?.lease?.epoch!==epoch)return;
        const message=owner?.assistantMessages?.[Number(button.dataset.assistantInsert)];if(!message)return;
        const point=viewportCenter(),node=createPromptNode(point.x,point.y,{select:false});node.text=message.content;node.label='创作助手 · 文本';if(message.taskId)node.result_task_id=message.taskId;render();scheduleSave();toast('已插入文本节点','success');
    });
    draw();
}
