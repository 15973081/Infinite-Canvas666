/* Scope the director's observations to the active canvas and workspace catalog. */
const CanvasAgentContext=(()=>{
    const binding={boundCanvasId:null,workspace_id:null,canvasBindingRevision:0,conversation_id:null,run_id:null,lastDiscard:null};
    let activeToken;
    function bindCanvas(){
        const id=typeof canvas==='undefined'?null:canvas?.id,workspace=window.CanvasSession?.context?.workspace?.id;
        if(id!==binding.boundCanvasId||workspace!==binding.workspace_id){
            window.clearAllAgentCanvasAnimations?.();
            Object.assign(binding,{boundCanvasId:id,workspace_id:workspace,conversation_id:null,run_id:null});
            binding.canvasBindingRevision++;
        }
        return binding;
    }
    function startRun(owner,runId){
        bindCanvas();binding.conversation_id=owner.id;binding.run_id=runId||crypto.randomUUID();
        return activeToken=Object.freeze({canvas_id:binding.boundCanvasId,workspace_id:binding.workspace_id,conversation_id:owner.id,run_id:binding.run_id,revision:binding.canvasBindingRevision});
    }
    function accepts(token,event={}){
        bindCanvas();
        if(!token)return true;
        const mismatched=token.canvas_id!==binding.boundCanvasId||token.revision!==binding.canvasBindingRevision||token.workspace_id!==binding.workspace_id||
            (event.workspace_id!=null&&event.workspace_id!==token.workspace_id)||[event.canvas_id,event.canvas_binding?.canvas_id].some(id=>id!=null&&id!==token.canvas_id);
        const stale=token!==activeToken||token.run_id!==binding.run_id||token.conversation_id!==binding.conversation_id||
            (event.run_id!=null&&event.run_id!==token.run_id)||(event.conversation_id!=null&&event.conversation_id!==token.conversation_id);
        if(mismatched&&token===activeToken)window.clearAllAgentCanvasAnimations?.();
        if(mismatched||stale){binding.lastDiscard={reason:mismatched?'canvas_mismatch':'run_mismatch',canvas_id:event.canvas_id??token.canvas_id,run_id:token.run_id};return false;}
        return true;
    }
    function endRun(token){if(token&&activeToken===token){binding.run_id=null;activeToken=null;}}
    let definitions=[];
    async function loadModels(refresh=false){
        if(refresh&&apiProviders.some(p=>p.billing_authority==='server'))applySmartModelConfig(await CanvasApi.getConfig());
        definitions=await ShadoxAIGenerationParameters.definitions();
    }
    function modelSchema(provider,kind,model){
        if(kind==='chat')return {policy:provider.model_policies?.['chat:'+model]||{}};
        const config={apiKind:kind,provider_id:provider.id,videoProvider:provider.id,model,videoModel:model};
        const native=ShadoxAIGenerationParameters.referenceModel(config,definitions);
        const ratio=native?.fields?.find(f=>f.name==='aspectRatio');
        const contract=kind==='video'?provider.capabilities?.[model]:null;
        const range=contract?.output_duration,input=contract?.input_video_rules||{};
        const editMin=contract?.edit_input_min_duration;
        const editRules=editMin==null?null:{...input,min_duration:Math.max(input.min_duration??0,editMin)};
        return {policy:provider.model_policies?.[kind+':'+model]||{},duration:range?{...range,configured:true}:undefined,
            ...(kind==='video'?{output_duration:range??null,input_video_rules:input,edit_input_video_rules:editRules}:{}),
            aspect_ratio:contract?.aspect_ratios||ratio?.options?.map(o=>String(o.value)),
            inputConstraints:native?.inputConstraints?.map(rule=>{
                if(kind!=='video'||!rule.codes.every(code=>code.endsWith('_VIDEO')))return rule;
                return {...rule,length:input.max_count==null?null:'[0,'+input.max_count+']',properties:{...rule.properties,
                    minDuration:input.min_duration??null,maxDuration:input.max_duration??null,totalDuration:input.total_max_duration??null}};
            })};
    }
    function available(provider,kind){
        return (provider[kind+'_models']||[]).filter(model=>{
            const p=provider.model_policies?.[kind+':'+model];return p?.visible!==false&&p?.enabled!==false;
        });
    }
    function references(owner){
        const selected=new Set([owner.id,...(owner.agentDraft?.scope?[...owner.agentDraft.scope.modify,...owner.agentDraft.scope.reference]:selectedNodeIds()),...(owner.agentDraft?.readNodeIds||[])]);
        for(const n of nodes)if(n.agentOwner===owner.id||(window.ShadoxAITags?ShadoxAITags.ids(n).length:n.pinned))selected.add(n.id);
        const roots=new Set(selected);
        for(const e of canvas.connections||[])if(roots.has(e.to)||roots.has(e.from)){selected.add(e.from);selected.add(e.to);}
        return nodes.filter(n=>selected.has(n.id));
    }
    function read(owner){
        const refs=references(owner),ids=new Set(refs.map(n=>n.id));
        const models=apiProviders.filter(p=>p.enabled!==false&&p.has_key).map(p=>({
            video_specs:Object.fromEntries(available(p,'video').map(m=>{const {output_duration,input_video_rules,edit_input_video_rules}=modelSchema(p,'video',m);return [m,{output_duration,input_video_rules,edit_input_video_rules}];})),provider_id:p.id,image:available(p,'image'),video:available(p,'video'),chat:available(p,'chat'),policies:p.model_policies||{},defaults:p.workspace_defaults||{}
        }));
        const detail=refs.map(n=>{
            const rect=nodeRect(n),config=n.runSettings||{},d=CanvasAgentTools.describe(n);
            return {...d,prompt:(d.prompt||'').slice(0,1600),media:d.media.slice(-8).map(({url,...meta})=>({...meta,url:url?.startsWith('data:')?undefined:url})),
                position:[rect.x,rect.y],size:[rect.width,rect.height],provider_id:config.videoProvider&&n.generationKind==='video'?config.videoProvider:config.provider_id,
                model:n.generationKind==='video'?config.videoModel:config.model,aspect:config.videoAspect||config.ratio,
                tasks:smartPendingTasks(n).map(t=>({id:t.taskId,kind:t.kind,paused:t.paused}))};
        });
        return {canvas_id:canvas.id,revision:canvas.revision,workspace_id:window.CanvasSession?.context?.workspace?.id,
            index:nodes.map(n=>[n.id,n.type,n.label||n.title,(n.text||n.promptDraftText||'').slice(0,100),...(n.images||[]).filter(m=>m.visualMeta&&m.visualMeta.source_url===m.url).map(m=>({assetCategory:m.visualMeta.assetCategory,hasHumanFace:m.visualMeta.hasHumanFace,description:m.visualMeta.description}))]),nodes:detail,
            edges:(canvas.connections||[]).filter(e=>ids.has(e.to)&&ids.has(e.from)),models};
    }
    function message(owner,goal){
        const context=read(owner);
        const scope=owner.agentDraft?.scope;
        const reference_nodes=scope?[...scope.modify.map(node_id=>({node_id,role:'modify'})),...scope.reference.map(node_id=>({node_id,role:'reference'}))]:[];
        for(const ref of reference_nodes){const media=scope.media?.[ref.node_id];if(media)ref.media={url:media.url,kind:media.kind,name:media.name};}
        const viewport_nodes=reference_nodes.length?[]:owner.agentDraft?.viewportCandidates||[];
        const claimed=new Set([...reference_nodes.map(n=>n.node_id),...viewport_nodes]);
        const envelope={goal,context,visual_setting:CanvasVisualStory.settings(),last_media_batch:owner.lastMediaBatch,repair_node_ids:owner.agentDraft?.repairIds,canvas_id:canvas.id,conversation_id:owner.id,run_id:owner.agentDraft?.run_id,
            reference_nodes,viewport_nodes,context_nodes:context.nodes.map(n=>n.id).filter(id=>!claimed.has(id)),explicit_targets:owner.agentDraft?.scope?.modify,explicit_references:owner.agentDraft?.scope?.reference,viewport_candidates:owner.agentDraft?.viewportCandidates,existingEdges:context.edges.map(e=>[e.from,e.source_port,e.to,e.target_port])};if(owner.agentDraft?.contentGoal)envelope.content_intent=owner.agentDraft.contentGoal;if(owner.agentDraft?.targetId)envelope.target_node_id=owner.agentDraft.targetId;if(!owner.agentDraft?.rounds?.length)envelope.observations=owner.agentObservations;
        let text=JSON.stringify(envelope);
        if(text.length<=48000)return text;
        context.totals={nodes:context.index.length,details:context.nodes.length,edges:context.edges.length};
        delete envelope.observations;
        const related=new Set(context.nodes.map(n=>n.id));
        context.index=context.index.filter(n=>related.has(n[0]));
        context.nodes.sort((a,b)=>Number(b.id===owner.id)-Number(a.id===owner.id));
        for(const node of context.nodes){node.prompt=node.prompt.slice(0,320);node.media=node.media.slice(-2);}
        text=JSON.stringify(envelope);
        while(text.length>48000&&context.nodes.length>1){
            context.nodes.length=Math.ceil(context.nodes.length/2);
            const keep=new Set(context.nodes.map(n=>n.id));
            context.edges=context.edges.filter(e=>keep.has(e.from)&&keep.has(e.to));
            context.index=context.index.filter(n=>keep.has(n[0]));
            text=JSON.stringify(envelope);
        }
        if(text.length>48000)throw Error('创作要求与可用模型目录超过规划上下文，请缩短本轮要求');
        return text;
    }
    function baseline(owner){
        const {revision,index,...context}=read(owner);
        context.leaseEpoch=window.MemberCanvasEdit?.active?.lease?.epoch;
        context.edges=context.edges.map(e=>({...e}));
        context.inputs=references(owner).map(n=>({id:n.id,prompt:n.text||n.promptDraftText||'',settings:structuredClone(n.runSettings),
            media:(n.images||[]).map(m=>m.media_asset_id||assetIdentity(m.url))}));
        return context;
    }
    function assetIdentity(url){
        return typeof url==='string'?(url.match(/^\/(?:assets\/cloud|api\/media)\/(ast_[a-zA-Z0-9_-]+)(?:\/|$)/)?.[1]||url):url;
    }
    function same(left,right){
        if(left===right)return true;
        if(!left||!right||typeof left!=='object'||typeof right!=='object'||Array.isArray(left)!==Array.isArray(right))return false;
        const keys=value=>Object.keys(value).filter(key=>{
            if(value[key]===undefined)return false;
            if(key!=='media_asset_id')return true;
            const id=typeof value.url==='string'&&value.url.match(/^\/(?:assets\/cloud|api\/media)\/(ast_[a-zA-Z0-9_-]+)(?:\/|$)/)?.[1];
            return !id||id!==value.media_asset_id;
        });
        const fields=keys(left);
        return fields.length===keys(right).length&&fields.every(key=>same(left[key],right[key]));
    }
    function baselineChange(saved,owner,calls=[]){
        if(!saved)return '规划上下文已变化';
        const current=baseline(owner),ids=new Set(),moved=new Set();
        if(saved.leaseEpoch!==undefined&&saved.leaseEpoch!==current.leaseEpoch)return '编辑权已变化';
        for(const {tool,args} of calls){
            for(const id of [args.node_id,args.source_id,args.target_id,...(args.root_node_ids||[]),...(args.target_node_ids||[])])if(saved.inputs.some(n=>n.id===id))ids.add(id);
            if(tool==='move_node')moved.add(args.node_id);
        }
        for(const id of [...(owner.agentDraft?.scope?.modify||[]),...(owner.agentDraft?.scope?.reference||[])])ids.add(id);
        if(owner.agentDraft?.targetId)ids.add(owner.agentDraft.targetId);
        if(!ids.size)for(const n of saved.inputs)ids.add(n.id);
        const relevant=e=>ids.has(e.to);
        const topology=context=>context.edges.filter(relevant).map(({from,to,kind,source_port,target_port})=>({from,to,kind,source_port,target_port}));
        const before=topology(saved),after=topology(current);
        if(!same(before,after))return '目标镜头的参考连线已更换';
        for(const edge of before)ids.add(edge.from);
        for(const id of ids){
            const old=saved.inputs.find(n=>n.id===id),now=current.inputs.find(n=>n.id===id);
            const node=current.nodes.find(n=>n.id===id),label=node?.title||id;
            if(!old||!now)return label+' 已移除或不在当前分镜';
            if(!same(old.media.map(assetIdentity),now.media))return label+' 参考素材已更换';
            if(old.prompt!==now.prompt)return label+' 提示词已修改';
            if(!same(old.settings,now.settings))return label+' 模型或参数已修改';
            const original=saved.nodes.find(n=>n.id===id);
            if(moved.has(id)&&(!same(original?.position,node?.position)||!same(original?.size,node?.size)))return label+' 布局已改变';
        }
        return '';
    }
    const matchesBaseline=(saved,owner,calls)=>!baselineChange(saved,owner,calls);
    const readers={
        get_canvas_outline(owner){const {index,models}=read(owner);return {index,models};},
        get_canvas(owner){const {canvas_id,revision,workspace_id,index}=read(owner);return {canvas_id,revision,workspace_id,index};},
        get_node_detail(owner,args){
            const node=nodes.find(n=>n.id===args.node_id);if(!node)throw Error('当前画布没有该节点');
            return {...CanvasAgentTools.describe(node),visualMeta:node.images?.length===1&&node.visualMeta?.source_url===node.images[0]?.url?node.visualMeta:undefined,position:nodeRect(node),tasks:smartPendingTasks(node).map(t=>t.taskId)};
        },
        inspect_node_result(owner,args){return this.get_node_detail(owner,args);},
        list_assets(){return nodes.flatMap(n=>(n.images||[]).map((m,index)=>({node_id:n.id,title:n.label||n.title,lane_row:n.agentRow,index,name:m.name,kind:mediaKindForItem(m),visualMeta:m.visualMeta?.source_url===m.url?m.visualMeta:undefined})));},
        get_asset_metadata(owner,args){
            const node=nodes.find(n=>n.id===args.node_id),item=node?.images?.[args.index];if(!item)throw Error('当前节点没有指定的资产');
            const {name,url,width,height,duration}=item;return {name,url,width,height,duration,kind:mediaKindForItem(item),visualMeta:item.visualMeta?.source_url===url?item.visualMeta:undefined};
        },
        get_generation_result(owner,args){const {state,media,error}=this.get_node_detail(owner,args);const node=nodes.find(n=>n.id===args.node_id);return {state,media,error,media_failure:node?.agentFailure};},
        list_models(owner){return read(owner).models;},
        get_model_schema(owner,a){
            const p=read(owner).models.find(p=>p.provider_id===a.provider_id);
            if(!p?.[a.kind]?.includes(a.model_id))throw Error('工作区未分配该模型');
            return {provider_id:a.provider_id,kind:a.kind,model:a.model_id,...modelSchema(apiProviders.find(provider=>provider.id===a.provider_id),a.kind,a.model_id)};
        },
        inspect_workflow(owner){const g=CanvasDagRunner.graph(owner);return {nodes:g.all.map(CanvasAgentTools.describe),edges:g.edges};}
    };
    function steps(calls){
        if(!Array.isArray(calls)||!calls.length)throw Error('模型没有返回执行步骤');
        const names={assemble_timeline_concat:'无损顺片',open_timeline_editor:'打开剪辑台',get_canvas_outline:'读取画布与模型规格',list_assets:'查看画布资产',get_asset_metadata:'读取素材属性',get_generation_result:'查看已交付结果',get_canvas:'查看画布',get_node_detail:'读取节点',list_models:'列出模型',get_model_schema:'读取模型参数',inspect_workflow:'查看工作流',move_node:'移动节点',delete_node:'删除节点',disconnect_nodes:'断开连接',create_node:'创建',connect_nodes:'连接',update_node:'修改',inspect_node_result:'查看结果',batch_run_subgraph:'安排生成'};
        const producers=new Map(calls.map((c,i)=>[c.tool==='create_node'?c.args?.temp_id:null,'step-'+(i+1)]));
        return calls.map(({tool,args:a},index)=>{
            if(!Object.hasOwn(names,tool)||!a||typeof a!=='object')throw Error('计划含有不支持的工具');
            const subject=['connect_nodes','disconnect_nodes'].includes(tool)?a.source_id+' → '+a.target_id+(a.target_port?' · '+a.target_port:''):a.title||a.node_id||(a.target_node_ids||[]).join('、');
            const dependencies=tool==='connect_nodes'?[a.source_id,a.target_id]:tool==='batch_run_subgraph'?a.root_node_ids||[]:[];
            return {task_id:'step-'+(index+1),task_type:tool,description:names[tool]+' '+subject+(a.model_id?' · '+a.model_id:''),
                dependencies:dependencies.filter(id=>producers.has(id)).map(id=>producers.get(id)),required_tools:[tool],input:a,expected_output:tool==='create_node'?'node_id':tool==='connect_nodes'?'edge_id':tool==='batch_run_subgraph'?'batch_id':'node_id',
                status:'WAITING_APPROVAL',retry_policy:'inspect_before_retry'};
        });
    }
    function resolveRewrite(scope,goal){
        const request=goal.trim().replace(/^(?:请帮我|帮我|请)(?:直接)?/u,'');
        const match=request.match(/^(?:直接)?(?:原位|就地)?(?:改写|修改|替换|更新)([^，。；：:]+)/u)
            ||request.match(/^(?:把|将)([^，。；：:]+?)(?:的提示词|的内容)?(?:原位|就地)?(?:改为|改成|替换为|更新为)/u);
        if(!match)return;
        const selected=scope.reference.filter(id=>{
            const n=nodes.find(node=>node.id===id);
            return n?.label&&match[1].includes(n.label);
        });
        if(!selected.length&&scope.reference.length===1&&/^(?:这|该|所选|选中)/.test(match[1]))selected.push(scope.reference[0]);
        if(selected.length===1){scope.reference=scope.reference.filter(id=>id!==selected[0]);scope.modify.push(selected[0]);}
    }
    return {resolveRewrite,bindCanvas,startRun,accepts,endRun,loadModels,modelSchema,references,read,message,baseline,baselineChange,matchesBaseline,same,steps,readers};
})();
