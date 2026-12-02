/* The planner only edits nodes owned by this storyboard. */
const CanvasAgentTools=(()=>{
    const columns={text:0,image:1,video:2};
    function providerFor(kind,model,id){
        const matches=apiProviders.filter(p=>p.enabled!==false&&p.has_key&&(!id||p.id===id)&&p[kind+'_models']?.includes(model));
        if(matches.length>1)throw Error('多个供应商提供同名模型，请明确指定 provider_id');
        return matches[0];
    }
    function normalizeVideos(calls,goal=''){
        const notes=[];
        // Only a single output length is unambiguous; reference clip lengths belong to input validation.
        const lengths=[...goal.matchAll(/(\d+)\s*(?:秒|s\b)/ig)];
        const requested=lengths.length===1&&!/(?:参考视频|输入视频|源视频|素材).{0,5}\d+\s*(?:秒|s)|\d+\s*(?:秒|s).{0,4}(?:参考视频|输入视频|源视频|素材)/i.test(goal)?lengths[0]:null;
        const catalog=apiProviders.filter(p=>p.enabled!==false&&p.has_key).flatMap(provider=>(provider.video_models||[]).filter(model=>{
            const rule=provider.model_policies?.['video:'+model];return rule?.enabled!==false&&rule?.visible!==false;
        }).map(model=>({provider,model})));
        const oneShot=calls.filter(c=>c.tool==='create_node'&&c.args.type==='video').length<=1;
        for(const {tool,args} of calls){
            const existing=tool==='update_node'&&nodes.find(n=>n.id===args.node_id);
            if(!(tool==='create_node'&&args.type==='video')&&existing?.generationKind!=='video')continue;
            if(existing&&args.prompt===undefined&&args.params?.duration===undefined)continue;
            const config=existing?.runSettings,defaults=CanvasCore.workspaceModelDefault(apiProviders,'video');
            const model=args.model_id||config?.videoModel||defaults?.model;
            let choice=catalog.find(c=>c.model===model&&(!(args.provider_id||config?.videoProvider)||c.provider.id===(args.provider_id||config.videoProvider)));
            if(!args.provider_id&&!existing&&model)providerFor('video',model);
            if(!choice&&!args.model_id&&!existing)choice=catalog.find(c=>!args.provider_id||args.provider_id===c.provider.id);
            const named=oneShot&&catalog.filter(c=>[c.model,...(c.provider.capabilities?.[c.model]?.aliases||[])].some(name=>goal.toLowerCase().includes(name.toLowerCase())))
                .sort((a,b)=>b.model.length-a.model.length)[0];
            if(named&&!existing)choice=named;
            if(!choice)continue;
            let wanted=args.params?.duration;
            if(requested&&oneShot)wanted=Number(requested[1]);
            const output=c=>c.provider.capabilities?.[c.model]?.output_duration;
            const fits=c=>{
                const spec=output(c);
                return spec&&spec.min<=wanted&&wanted<=spec.max&&(!spec.allowed||spec.allowed.includes(wanted));
            };
            if(goal&&!named&&!existing&&wanted!=null&&!/指定|强制使用|必须使用/.test(goal)&&!fits(choice)){
                choice=catalog.find(c=>c.provider===choice.provider&&fits(c))||catalog.find(fits)||choice;
            }
            const range=output(choice);
            if(!range)continue;
            if(!existing){args.provider_id=choice.provider.id;args.model_id=choice.model;}
            if(wanted!=null&&!Number.isInteger(wanted))throw Error('视频时长必须为整数秒');
            const duration=VideoDurationPolicy.clamp(wanted??range.default,range);
            args.params={...args.params,duration};
            if(wanted!=null&&wanted!==duration)notes.push((args.title||existing?.label||'视频')+'：时长已按模型规则从 '+wanted+'s 调整为 '+duration+'s');
        }
        return notes;
    }
    function expandShots(calls){
        return calls.flatMap(call=>{
            if(call.tool==='update_node_prompt')return [{...call,tool:'update_node'}];
            if(!['branch_from_node','create_shot_pipeline'].includes(call.tool))return [call];
            const {source_id,source_port,...shot}=call.args;
            const actions=[{tool:'create_node',args:{...shot,type:'video'}}];
            if(source_id){
                const port=source_port||'image_out';
                actions.push({tool:'connect_nodes',args:{source_id,source_port:port,target_id:shot.temp_id,target_port:port==='video_out'?'video_ref':'image_ref'}});
            }
            return actions;
        });
    }
    function describe(node){
        return {id:node.id,title:node.label,type:node.generationKind||node.type,lane_row:node.agentRow,stage_col:node.agentCol,prompt:node.text||node.promptDraftText,
            resolution:node.runSettings?.videoResolution||node.runSettings?.resolution,duration:node.runSettings?.videoDuration,
            state:node.agentState||((node.images||[]).length?'succeeded':'ready'),error:node.agentError,
            media:(node.images||[]).map(({url,width,height,duration,name})=>({url,width,height,duration,name}))};
    }
    function previewNodes(owner,calls){
        const box=nodeRect(owner),all=nodes.map(n=>({...n})),byId=new Map(all.map(n=>[n.id,n]));
        byId.set('$anchor_node',owner);
        const created=calls.filter(c=>c.tool==='create_node').map(({args:a})=>{
            const n={id:a.temp_id,type:a.type==='text'?'smart-prompt':'smart-image',generationKind:a.type,images:[],label:a.title,
                agentRow:a.lane_row,agentCol:a.stage_col,x:box.x+box.width+140+a.stage_col*380,y:box.y+a.lane_row*320};
            byId.set(n.id,n);return n;
        });
        for(const {tool,args} of calls)if(tool==='move_node'&&byId.has(args.node_id))Object.assign(byId.get(args.node_id),{x:args.x,y:args.y});
        placeNodes(box,all.filter(n=>n.agentOwner===owner.id),created,calls.filter(c=>c.tool==='connect_nodes').map(c=>c.args),byId,byId,all);
        return created;
    }
    function placeNodes(box,members,created,edges,sources,objects,all){
        if(created.length){
            const layout=[...members,...created],rows=[...new Set(layout.map(n=>n.agentRow))].sort((a,b)=>a-b);
            let bottom=box.y;
            for(const row of rows){
                const lane=layout.filter(n=>n.agentRow===row),y=Math.max(box.y+row*320,bottom);
                for(const n of lane)if(created.includes(n))n.y=y;
                bottom=Math.max(...lane.map(n=>{const rect=nodeRect(n);return rect.y+rect.height+40;}));
            }
        }
        const pending=new Set(created),occupied=all.filter(n=>!pending.has(n)&&!ShadoxAICanvasFrames.isFrame(n));
        while(pending.size){
            for(const target of pending){
                const upstream=edges.filter(e=>objects.get(e.target_id)===target).map(e=>sources.get(e.source_id));
                if(upstream.some(n=>pending.has(n)))continue;
                if(upstream.length){
                    target.x=Math.max(...upstream.map(n=>n.x+nodeRect(n).width+140));
                    target.y=Math.max(target.y,...upstream.map(n=>n.y));
                }
                const box=ShadoxAICanvasFrames.place({...nodeRect(target),x:target.x,y:target.y},occupied);
                target.y=box.y;occupied.push(target);pending.delete(target);
            }
        }
    }
    function checkScope(scope,calls){
        if(!scope)return;
        const target=id=>scope.modify.includes(id),known=id=>target(id)||scope.reference.includes(id);
        for(const {tool,args} of calls){
            if(Object.hasOwn(CanvasAgentContext.readers,tool)||tool==='answer_user')continue;
            const ok=tool==='batch_run_subgraph'?[args.root_node_ids,args.target_node_ids].every(ids=>ids?.length&&ids.every(target)):
                ['connect_nodes','disconnect_nodes'].includes(tool)?known(args.source_id)&&target(args.target_id):
                ['update_node','move_node'].includes(tool)&&target(args.node_id);
            if(!ok)throw Error('计划超出本轮显式选择范围，请重新规划');
        }
    }
    function apply(owner,calls,refs,previewOnly=false){
        if(!Array.isArray(calls)||!calls.length)throw Error('模型未返回画布操作');
        if(calls.some(c=>['branch_from_node','create_shot_pipeline','update_node_prompt'].includes(c.tool))){
            calls=expandShots(structuredClone(calls));normalizeVideos(calls);
        }
        checkScope(owner.agentDraft?.scope,calls);
        const members=nodes.filter(n=>n.agentOwner===owner.id||(!n.agentOwner&&owner.agentDraft?.scope?.modify.includes(n.id))),objects=new Map(members.map(n=>[n.id,n]));
        const sources=new Map([...refs,...members].map(n=>[n.id,n]));
        sources.set('$anchor_node',owner);
        const removed=new Set(calls.filter(c=>c.tool==='delete_node').map(c=>c.args.node_id));
        const detached=[],detachedTargets=new Set();
        for(const id of removed){
            const node=objects.get(id);
            if(!node||node.running||smartPendingTasks(node).length)throw Error('无法删除运行中或不属于当前分镜的节点');
        }
        const moves=[],queries=[],creates=[],edges=[],updates=[],inspections=[],slots=new Set(members.filter(n=>!removed.has(n.id)).map(n=>n.agentRow+':'+n.agentCol));
        const rootsToInclude=new Map();
        const edgeResults=new Map();
        let selection=null;
        for(const {tool,args:a} of calls){
            if(tool!=='create_node')continue;
            if(!Object.hasOwn(columns,a.type)||typeof a.temp_id!=='string'||!a.temp_id||sources.has(a.temp_id)||typeof a.prompt!=='string'||!a.prompt.trim()||
               typeof a.title!=='string'||!Number.isSafeInteger(a.lane_row)||a.lane_row<0||!Number.isSafeInteger(a.stage_col)||a.stage_col<0)throw Error('分镜节点类型、位置或编号无效');
            const slot=a.lane_row+':'+a.stage_col;
            if(slots.has(slot)&&!members.some(n=>n.agentRow===a.lane_row&&n.agentCol===a.stage_col&&n.generationKind===a.type))throw Error('分镜位置已使用，请修改已有节点');
            slots.add(slot);creates.push(a);
            const item={id:a.temp_id,type:a.type==='text'?'smart-prompt':'smart-image',generationKind:a.type,agentCol:a.stage_col};
            objects.set(a.temp_id,item);sources.set(a.temp_id,item);
        }
        for(const {tool,args:a} of calls){
            if(tool==='delete_node')continue;
            if([a.source_id,a.target_id,a.node_id,...(a.root_node_ids||[]),...(a.target_node_ids||[])].some(id=>removed.has(id)))throw Error('计划重复使用了待删除节点');
            if(tool==='disconnect_nodes'){
                const edge=canvas.connections.find(e=>e.kind==='input'&&e.from===a.source_id&&e.to===a.target_id);
                if(!objects.has(a.target_id)||!edge)throw Error('未找到当前分镜的输入连线');
                detached.push(edge);detachedTargets.add(edge.to);
            }else if(Object.hasOwn(CanvasAgentContext.readers,tool)&&!(tool==='inspect_node_result'&&creates.some(n=>n.temp_id===a.node_id))){
                queries.push({tool,value:CanvasAgentContext.readers[tool](owner,a)});
            }else if(tool==='move_node'){
                if(!objects.has(a.node_id)||!Number.isFinite(a.x)||!Number.isFinite(a.y))throw Error('移动目标或坐标无效');
                moves.push(a);
            }else if(tool==='connect_nodes'){
                const existing=canvas.connections.find(e=>e.kind==='input'&&e.from===a.source_id&&e.to===a.target_id&&e.source_port===a.source_port&&e.target_port===a.target_port);
                if(existing&&!detached.includes(existing)){edgeResults.set(a,{edge_id:a.source_id+'->'+a.target_id,status:'already_connected'});continue;}
                // Asset discovery covers every image on the active canvas.
                if(!sources.has(a.source_id)){
                    const asset=nodes.find(n=>n.id===a.source_id&&n.images?.some(m=>['image','video'].includes(mediaKindForItem(m))));
                    if(asset)sources.set(asset.id,asset);
                }
                const from=sources.get(a.source_id),to=objects.get(a.target_id);
                if(!to&&nodes.some(n=>n.id===a.target_id&&n.agentOwner&&n.agentOwner!==owner.id))throw Error('目标节点属于另一个分镜，请选中该镜头后打开创作助手');
                const text=from?.type==='smart-prompt',image=from?.generationKind==='image'||from?.images?.some(m=>mediaKindForItem(m)==='image');
                const video=from?.generationKind==='video'||from?.images?.some(m=>mediaKindForItem(m)==='video');
                if(!from||!to||from===to||!(video&&to.generationKind==='video'&&a.source_port==='video_out'&&a.target_port==='video_ref'||text&&a.source_port==='text_out'&&a.target_port==='prompt'||
                    image&&a.source_port==='image_out'&&(to.generationKind==='image'&&a.target_port==='image_ref'||to.generationKind==='video'&&['image_ref','start_frame','end_frame'].includes(a.target_port))))throw Error('分镜连线端口不兼容');
                edges.push(a);
            }else if(tool==='update_node'){
                if(!objects.has(a.node_id)||typeof a.prompt!=='string'&&!a.params&&!a.reset_status)throw Error('无法定位要修改的分镜');
                updates.push(a);
            }else if(tool==='inspect_node_result'){
                if(!sources.has(a.node_id))throw Error('找不到待检查节点');inspections.push(a.node_id);
            }else if(tool==='batch_run_subgraph'){
                for(const id of a.root_node_ids||[]){
                    const source=sources.get(id);
                    if(!objects.has(id)&&source?.generationKind==='image'&&!source.agentOwner&&!source.frameId&&!source.running&&!smartPendingTasks(source).length&&!source.images?.some(m=>m.url)
                        &&calls.some(c=>c.tool==='connect_nodes'&&c.args.source_id===id&&a.target_node_ids.includes(c.args.target_id)))rootsToInclude.set(id,source);
                }
                if(!Array.isArray(a.root_node_ids)||!Array.isArray(a.target_node_ids)||a.root_node_ids.some(id=>!objects.has(id)&&!rootsToInclude.has(id))||a.target_node_ids.some(id=>!objects.has(id)))throw Error('执行范围包含未知节点');
                selection=a;
            }else if(tool!=='create_node')throw Error('无法识别的画布操作');
        }
        const planned=canvas.connections.filter(e=>!removed.has(e.from)&&!removed.has(e.to)&&!detached.includes(e)).map(e=>({...e}));
        for(const edge of edges){
            const from=sources.get(edge.source_id).id,to=objects.get(edge.target_id).id;
            const existing=planned.find(e=>e.from===from&&e.to===to&&e.kind==='input');
            if(existing?.target_port&&existing.target_port!==edge.target_port)throw Error('同一条连线不能占用两个输入端口');
            if(edge.target_port.endsWith('_frame')&&planned.some(e=>e.to===to&&e.from!==from&&e.target_port===edge.target_port))throw Error('该帧输入已连接到其他节点');
            planned.push({from,to,kind:'input',target_port:edge.target_port});
        }
        for(const edge of edges){
            const from=sources.get(edge.source_id).id,to=objects.get(edge.target_id).id,seen=new Set([to]);
            for(const id of seen)for(const e of planned)if(e.from===id&&e.kind!=='history')seen.add(e.to);
            if(seen.has(from))throw Error('该连线会使分镜形成循环');
        }
        for(const a of creates)if(a.model_id&&!apiProviders.some(p=>p.enabled!==false&&p.has_key&&p[a.type+'_models']?.includes(a.model_id)))throw Error('分镜指定的生成模型不可用');
        for(const a of [...creates,...updates]){
            const n=objects.get(a.node_id||a.temp_id),kind=n.generationKind;
            const params=a.params||{};
            if(Object.keys(params).some(k=>!['duration','aspect_ratio'].includes(k)))throw Error('模型参数未开放');
            if(params.duration!==undefined){
                const model=a.model_id||n.runSettings?.videoModel||CanvasCore.workspaceModelDefault(apiProviders,'video')?.model;
                const provider=providerFor('video',model,a.provider_id||n.runSettings?.videoProvider);
                if(kind!=='video'||!provider)throw Error('时长参数需要可用的视频模型');
                const range=provider.capabilities?.[model]?.output_duration;
                const policy=provider.model_policies?.['video:'+model];
                if(!Number.isInteger(params.duration)||params.duration<(range?.min??policy?.duration_min)||params.duration>(range?.max??policy?.duration_max)||(range?.allowed&&!range.allowed.includes(params.duration)))throw Error('时长超出模型范围');
            }
            if(params.aspect_ratio&&!['image','video'].includes(kind))throw Error('该节点不支持画幅参数');
            if(params.aspect_ratio&&!/^[1-9][0-9]?:[1-9][0-9]?$/.test(params.aspect_ratio)){
                const model=a.model_id||n.runSettings?.videoModel;
                const provider=kind==='video'&&model&&providerFor(kind,model,a.provider_id||n.runSettings?.videoProvider);
                if(params.aspect_ratio!=='adaptive'||!provider||!CanvasAgentContext.modelSchema(provider,kind,model).aspect_ratio?.includes('adaptive'))throw Error('画幅格式无效');
            }
            if(a.model_id){
                const provider=providerFor(kind,a.model_id,a.provider_id);
                const rule=provider?.model_policies?.[kind+':'+a.model_id];
                if(!provider||rule?.visible===false||rule?.enabled===false)throw Error('所选模型已停用');
                const schema=CanvasAgentContext.modelSchema(provider,kind,a.model_id);
                if(params.aspect_ratio&&schema.aspect_ratio?.length&&!schema.aspect_ratio.includes(params.aspect_ratio))throw Error('所选模型不支持此画幅');
            }
        }
        if(edgeResults.size===calls.length){
            const duplicateEdges=[...edgeResults.values()];
            if(!previewOnly)owner.agentObservations={edges:duplicateEdges};
            return duplicateEdges;
        }
        if(previewOnly)return;
        if(queries.length===calls.length){
            owner.agentObservations={queries};return;
        }
        for(const edge of canvas.connections)if(removed.has(edge.from)&&!removed.has(edge.to))detachedTargets.add(edge.to);
        if(removed.size)deleteSmartNodes([...removed],{skipUndo:true});
        for(const edge of detached){
            canvas.connections=canvas.connections.filter(e=>e!==edge);
            const target=objects.get(edge.to);
            target.inputNodeIds=(target.inputNodeIds||[]).filter(id=>id!==edge.from);
        }
        for(const [id,source] of rootsToInclude){
            const edge=edges.find(e=>e.source_id===id);
            const next=creates.find(c=>c.temp_id===edge.target_id)||objects.get(edge.target_id);
            Object.assign(source,{agentOwner:owner.id,agentState:'ready',agentRow:next.lane_row??next.agentRow??0,agentCol:1});
            members.push(source);objects.set(id,source);
        }
        const selected=members.filter(n=>!n.agentOwner&&owner.agentDraft?.scope?.modify.includes(n.id));
        if(selected.length){
            let frame=nodes.find(n=>n.id===owner.agentFrame);
            if(!frame)frame=ShadoxAICanvasFrames.create(selected.map(n=>n.id),{label:'分镜出片',skipUndo:true,select:false,allowSingle:true});
            if(frame){owner.agentFrame=frame.id;for(const n of selected){n.agentOwner=owner.id;n.frameId=frame.id;}}
        }
        const box=nodeRect(owner),created=[];
        function configure(node,a){
            if(typeof a.prompt==='string'){
                if(node.type==='smart-prompt')node.text=a.prompt;
                else{node.runPrompt=a.prompt;node.promptDraftText=a.prompt;node.promptDraftHtml=escapeHtml(a.prompt);if(node.nativePrompt?.schemaVersion===1)ShadoxAIReshootReferences.setPrompt(node,a.prompt);}
            }
            if(node.runSettings){
                if(a.params?.duration)node.runSettings.videoDuration=a.params.duration;
                if(a.params?.aspect_ratio){
                    const ratio=a.params.aspect_ratio;
                    if(node.generationKind==='video')node.runSettings.videoAspect=ratio;
                    else{
                        const key={'1:1':'square','2:3':'portrait','3:2':'landscape','3:4':'portrait43','4:3':'landscape43','9:16':'story','16:9':'wide','21:9':'ultrawide','9:21':'ultratall'}[ratio];
                        node.runSettings.ratio=key||'custom';
                        if(!key)node.runSettings.customRatio=ratio;
                    }
                }
                if(a.model_id){
                    const p=providerFor(node.generationKind,a.model_id,a.provider_id);
                    Object.assign(node.runSettings,node.generationKind==='video'?{videoProvider:p.id,videoModel:a.model_id}:{provider_id:p.id,model:a.model_id});
                }
            }
            node.agentState='ready';delete node.agentError;
        }
        for(const a of creates){
            const x=box.x+box.width+140+a.stage_col*380,y=box.y+a.lane_row*320;
            const opts={select:false,skipUndo:true,deferRender:true};
            const n=a.type==='text'?createPromptNode(x,y,opts):createNode(x,y,[],{...opts,generationKind:a.type});
            Object.assign(n,{label:a.title,agentOwner:owner.id,agentRow:a.lane_row,agentCol:a.stage_col});
            const primary=members.find(m=>!m.agentVersionOf&&m.agentRow===a.lane_row&&m.agentCol===a.stage_col&&m.generationKind===a.type);
            if(primary)n.agentVersionOf=primary.id;
            configure(n,a);created.push(n);objects.set(a.temp_id,n);sources.set(a.temp_id,n);
        }
        for(const a of moves)Object.assign(objects.get(a.node_id),{x:a.x,y:a.y});
        placeNodes(box,members,created,edges,sources,objects,nodes);
        for(const a of updates)configure(objects.get(a.node_id),a);
        for(const a of edges.sort((a,b)=>Number(a.target_port==='end_frame')-Number(b.target_port==='end_frame'))){
            const from=sources.get(a.source_id),to=objects.get(a.target_id);
            connectInputNode(from.id,to.id);
            const edge=canvas.connections.find(e=>e.from===from.id&&e.to===to.id&&e.kind==='input');
            Object.assign(edge,{source_port:a.source_port,target_port:a.target_port});
            if(a.target_port==='image_ref'&&to.generationKind==='video'){
                const config=to.runSettings;
                config.videoUseFrameRoles=false;
                config.videoTaskMode='auto';
                config.videoReferenceMode=ShadoxAIVideoModes.supported(config)?'referToVideo':'auto';
            }else if(a.target_port.endsWith('_frame')){
                const config=to.runSettings;
                if(ShadoxAIVideoModes.supported(config)){
                    config.videoReferenceMode=a.target_port==='end_frame'?'firstAndLastFrame':'imageToVideo';
                    if(ShadoxAIVideoModes.lockedAspect(config))config.videoAspect='adaptive';
                }else{config.videoReferenceMode='auto';config.videoUseFrameRoles=true;}
            }
        }
        const dirty=new Set([...detachedTargets,...updates.map(a=>objects.get(a.node_id).id),...edges.map(a=>objects.get(a.target_id).id)]);
        for(const id of dirty){
            for(const e of canvas.connections)if(e.from===id&&members.some(n=>n.id===e.to))dirty.add(e.to);
        }
        for(const n of members)if(dirty.has(n.id)&&(!owner.agentDraft?.scope||owner.agentDraft.scope.modify.includes(n.id)))n.agentState='ready';
        if(created.length){
            let frame=nodes.find(n=>n.id===owner.agentFrame);
            if(frame)[...created,...rootsToInclude.values()].forEach(n=>n.frameId=frame.id);
            else{
                const group=[...members,...created];
                frame=ShadoxAICanvasFrames.create(group.map(n=>n.id),{label:'分镜出片',skipUndo:true,select:false,allowSingle:true});
                if(frame)owner.agentFrame=frame.id;
            }
            for(const target of created){
                const parent=edges.filter(e=>objects.get(e.target_id)===target).map(e=>sources.get(e.source_id))
                    .find(n=>n.agentOwner===owner.id&&n.frameId&&n.frameId!==frame?.id);
                if(parent)target.frameId=parent.frameId;
            }
            for(const id of new Set(created.map(n=>n.agentVersionOf).filter(Boolean)))ShadoxAICanvasFrames.arrangeVersions(objects.get(id));
            for(const id of new Set(created.map(n=>n.frameId))){
                const parent=nodes.find(n=>n.id===id);
                if(parent&&parent!==frame)ShadoxAICanvasFrames.fitStoryboard(parent);
            }
            if(frame)ShadoxAICanvasFrames.fitStoryboard(frame);
            render();

        }else if(dirty.size){
            refreshSmartNodes([...dirty]);
        }
        if(moves.length)render();
        const mapIds=ids=>ids.map(id=>objects.get(id).id);
        owner.agentRange=selection?{roots:mapIds(selection.root_node_ids),targets:mapIds(selection.target_node_ids)}:null;
        owner.agentObservations={queries,deleted:[...removed],disconnected:detached.map(e=>({source_id:e.from,target_id:e.to})),moves:moves.map(a=>({node_id:objects.get(a.node_id).id,position:[a.x,a.y]})),nodes:created.map((n,i)=>({node_id:n.id,temp_id:creates[i].temp_id,position:[n.x,n.y]})),edges:calls.filter(c=>c.tool==='connect_nodes').map(({args:e})=>edgeResults.get(e)||{edge_id:sources.get(e.source_id).id+'->'+objects.get(e.target_id).id,status:'connected'}),updates:updates.map(a=>({node_id:objects.get(a.node_id).id,updated_fields:Object.keys(a).filter(k=>k!=='node_id')})),results:inspections.map(id=>describe(sources.get(id)))};
        return [...removed].map(id=>'已删除 '+id).concat(detached.map(e=>'已断开 '+e.from+' → '+e.to),[...created.map(n=>n.label),...updates.map(a=>'已更新 '+objects.get(a.node_id).label),...inspections.map(id=>JSON.stringify(describe(sources.get(id))))]).join('\n')||'已准备执行分镜';
    }
    return {apply,describe,previewNodes,normalizeVideos,expandShots};
})();
