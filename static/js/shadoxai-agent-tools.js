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
            const output=c=>c.provider.capabilities?.[c.model]?.output_duration &&
                VideoDurationPolicy.bounds(c.provider,c.model,undefined,args.params?.resolution||config?.videoResolution);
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
    function compileReferences(calls){
        const result=[...calls];
        for(const {tool,args} of calls){
            if(!['create_node','update_node'].includes(tool))continue;
            const target=args.temp_id||args.node_id;
            for(const ref of [...(args.reference_slots||[])].sort((a,b)=>Number(a.slot.match(/\d+$/)[0])-Number(b.slot.match(/\d+$/)[0]))){
                const kind=ref.slot.startsWith('@视频')?'video':'image';
                if(!result.some(c=>c.tool==='connect_nodes'&&c.args.source_id===ref.source_id&&c.args.target_id===target)&&
                    !canvas.connections.some(e=>e.kind==='input'&&e.from===ref.source_id&&e.to===target))
                    result.push({tool:'connect_nodes',args:{source_id:ref.source_id,target_id:target,source_port:kind+'_out',target_port:kind+'_ref'}});
            }
        }
        return result;
    }
    function restoreDeclaredEdges(owner,items){
        const repairs=[];
        for(const n of items)for(const ref of n.agentReferenceSlots||[]){
            if(!nodes.some(source=>source.id===ref.source_id)||canvas.connections.some(e=>e.kind==='input'&&e.from===ref.source_id&&e.to===n.id))continue;
            const kind=ref.slot.startsWith('@视频')?'video':'image';
            repairs.push({tool:'connect_nodes',args:{source_id:ref.source_id,target_id:n.id,source_port:kind+'_out',target_port:kind+'_ref'}});
        }
        if(!repairs.length)return;
        const range=owner.agentRange,observation=owner.agentObservations;
        apply(owner,repairs,CanvasAgentContext.references(owner),true);
        apply(owner,repairs,CanvasAgentContext.references(owner));
        owner.agentRange=range;owner.agentObservations=observation;scheduleSave();
    }
    function segmentReview(node,pending=new Set()){
        const prompt=node.promptDraftText||node.runPrompt||'';
        const tokens=[...new Set(prompt.match(/@(?:图片|视频)\d+/g)||[])];
        const slots=node.agentReferenceSlots||[];
        const edges=canvas.connections.filter(e=>e.kind==='input'&&e.to===node.id);
        const media=ShadoxAIReshootReferences.plan(node).resources.filter(r=>['image','video'].includes(r.kind)&&edges.some(e=>e.from===r.nodeId));
        const entries=media.map(r=>{
            const source=nodes.find(n=>n.id===r.nodeId),slot='@'+r.alias;
            const image=source?.images?.[r.imageIndex||0],visual=image?.visualMeta?.source_url===image?.url?image?.visualMeta:null;
            const person=r.kind==='image'&&(visual?visual.hasHumanFace:(slots.some(s=>s.source_id===r.nodeId&&s.person)||source?.subjectReference||r.media?.face_auth_status||
                /人物|人脸|定妆|角色|面部/.test((prompt.split(slot)[1]||'').split(/[@。；]/)[0]?.slice(0,24)||'')));
            const ready=r.kind==='image'&&smartFaceAuthState(smartCurrentFaceAuthRef(r.media)).ready;
            return {slot,name:r.media?.name||source?.label||r.name,id:r.nodeId,index:r.imageIndex||0,person,ready,visual};
        });
        for(const e of edges){
            const source=nodes.find(n=>n.id===e.from);
            if(!pending.has(e.from)||source?.images?.length||!['image','video'].includes(source?.generationKind))continue;
            const prefix=source.generationKind==='image'?'@图片':'@视频';
            if(!entries.some(r=>r.id===source.id))entries.push({slot:prefix+(entries.filter(r=>r.slot.startsWith(prefix)).length+1),name:source.label+'（待交付）',id:source.id});
        }
        const missing=tokens.filter(slot=>!entries.some(r=>r.slot===slot&&slots.filter(s=>s.slot===slot).every(s=>s.source_id===r.id)));
        return {entries,missing};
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
    function confirmation(draft,calls){
        const modify=new Set(draft.scope?.modify),run=new Set(),reference=new Set(draft.scope?.reference),edges=[];
        for(const {tool,args} of calls){
            if(tool==='create_node')modify.add(args.temp_id);
            if(args.node_id)(Object.hasOwn(CanvasAgentContext.readers,tool)?reference:modify).add(args.node_id);
            if(tool==='batch_run_subgraph')for(const id of [...args.root_node_ids,...args.target_node_ids])run.add(id);
            if(['connect_nodes','disconnect_nodes'].includes(tool)){
                reference.add(args.source_id);modify.add(args.target_id);edges.push({...args,operation:tool});
            }
        }
        const links=canvas.connections.filter(e=>e.kind==='input'&&!edges.some(d=>d.operation==='disconnect_nodes'&&d.source_id===e.from&&d.target_id===e.to))
            .map(e=>({source_id:e.from,target_id:e.to,source_port:e.source_port,target_port:e.target_port,operation:'existing'}));
        links.push(...edges.filter(e=>e.operation==='connect_nodes'));
        const batch=calls.findLast(c=>c.tool==='batch_run_subgraph')?.args;
        if(batch){
            const removed=new Set(calls.filter(c=>c.tool==='delete_node').map(c=>c.args.node_id));
            const affected=new Set(calls.filter(c=>c.tool==='update_node').map(c=>c.args.node_id));
            for(const e of edges)affected.add(e.target_id);
            for(const e of canvas.connections)if(removed.has(e.from))affected.add(e.to);
            if(draft.scope)for(const id of batch.target_node_ids)affected.add(id);
            for(const id of affected)for(const e of links)if(e.source_id===id)affected.add(e.target_id);
            const candidates=[...nodes.filter(n=>n.agentOwner===draft.conversation_id).map(n=>n.id),...calls.filter(c=>c.tool==='create_node').map(c=>c.args.temp_id)];
            function reachable(start,from,to){
                const found=new Set(start.length?start:candidates);for(const id of found)for(const link of links)if(link[from]===id)found.add(link[to]);return found;
            }
            const forward=reachable(batch.root_node_ids,'source_id','target_id'),back=reachable(batch.target_node_ids,'target_id','source_id');
            run.clear();
            for(const id of forward){
                if(removed.has(id)||!back.has(id)||(draft.scope&&!modify.has(id)))continue;
                const planned=calls.find(c=>c.tool==='create_node'&&c.args.temp_id===id),node=nodes.find(n=>n.id===id);
                if(['image','video'].includes(planned?.args.type||node?.generationKind)&&(planned||affected.has(id)||node.agentState!=='succeeded'))run.add(id);
            }
        }
        for(const e of links)if(run.has(e.target_id)){
            reference.add(e.source_id);
            if(e.operation==='existing'&&!edges.some(link=>link.source_id===e.source_id&&link.target_id===e.target_id))edges.push(e);
        }
        return {type:'node_update_confirmation',canvas_id:draft.canvas_id,conversation_id:draft.conversation_id,run_id:draft.run_id,modify:[...modify],run:[...run],reference:[...reference].filter(id=>!modify.has(id)&&!run.has(id)),edges};
    }
    const matches=(row,e)=>row.kind==='input'&&row.from===e.source_id&&row.to===e.target_id;
    function captureReadback(ids,fields,edges=[]){
        const local=new Map();
        for(const node of nodes)if(ids.includes(node.id)){
            local.set(node.id,{node,fields:Object.fromEntries(fields.map(k=>[k,JSON.stringify(node[k])]))});
        }
        return {local,fields,edges,originalEdges:edges.map(e=>JSON.stringify(canvas.connections.find(row=>matches(row,e))))};
    }
    async function readback(token,capture,valid=()=>true){
        if(!CanvasAgentContext.accepts(token)||!valid())return null;
        const {local,fields,edges:edgeChanges,originalEdges}=capture;
        const revision=canvas.revision;
        const response=await fetch(CanvasSession.url('/api/canvases/'+encodeURIComponent(token.canvas_id)),{cache:'no-store',headers:{'X-Member-ID':CanvasSession.context.member.id}});
        if(!response.ok)throw Error('无法回读已保存的画布结果');
        const snapshot=(await response.json()).canvas;
        if(!snapshot||!CanvasAgentContext.accepts(token,{canvas_id:snapshot.id??'',workspace_id:snapshot.workspace_id})||!valid()||snapshot.revision<Math.max(revision,canvas.revision))return null;
        const verified=[];
        for(const fresh of snapshot.nodes||[]){
            const entry=local.get(fresh.id);
            if(!entry||!nodes.includes(entry.node))continue;
            for(const key of fields)if(key in fresh&&JSON.stringify(entry.node[key])===entry.fields[key])entry.node[key]=structuredClone(fresh[key]);
            verified.push(fresh);
        }
        edgeChanges.forEach((e,i)=>{
            const current=canvas.connections.find(row=>matches(row,e)),saved=snapshot.connections?.find(row=>matches(row,e));
            if(JSON.stringify(current)!==originalEdges[i])return;
            if(saved&&current)Object.assign(current,saved);
            else if(saved&&nodes.some(n=>n.id===saved.from)&&nodes.some(n=>n.id===saved.to))canvas.connections.push(structuredClone(saved));
            else if(current)canvas.connections.splice(canvas.connections.indexOf(current),1);
        });
        if(verified.length)refreshSmartNodes(verified.map(n=>n.id));
        return verified;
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
        const derived=new Set(!scope.modify.length?calls.filter(c=>c.tool==='create_node'&&!nodes.some(n=>n.id===c.args.temp_id)).map(c=>c.args.temp_id):[]);
        const target=id=>scope.modify.includes(id)||scope.derived?.includes(id)||derived.has(id),known=id=>target(id)||scope.reference.includes(id);
        for(const {tool,args} of calls){
            if(Object.hasOwn(CanvasAgentContext.readers,tool)||tool==='answer_user')continue;
            const ok=tool==='create_node'?derived.has(args.temp_id):tool==='batch_run_subgraph'?[args.root_node_ids,args.target_node_ids].every(ids=>ids?.length&&ids.every(target)):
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
        calls=compileReferences(calls);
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
        for(const a of [...creates,...updates]){
            const target=a.temp_id||a.node_id;
            const incoming=planned.filter(e=>e.kind==='input'&&e.to===target);
            const tokens=new Set((a.prompt||'').match(/@(?:图片|视频)\d+/g)||[]);
            for(const token of tokens){
                const kind=token.startsWith('@图片')?'image':'video';
                const bound=incoming.flatMap(e=>{
                    const source=sources.get(e.from)||nodes.find(n=>n.id===e.from);
                    if(!source)return [];
                    const media=(source.images||[]).filter(m=>mediaKindForItem(m)===kind);
                    return media.length?media.map(()=>source.id):!source.images?.length&&source.generationKind===kind?[source.id]:[];
                });
                if(Number(token.match(/\d+$/)[0])>bound.length)throw Error((a.title||objects.get(target)?.label||target)+' 缺少引用槽位 '+token);
            }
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
                if(node.generationKind==='video'&&typeof a.params?.generate_audio==='boolean')node.runSettings.videoGenerateAudio=a.params.generate_audio;
                else if(node.generationKind==='video'&&a.prompt){
                    if(/静音|无声视频|关闭音轨/.test(a.prompt))node.runSettings.videoGenerateAudio=false;
                    else if(/台词|对白|旁白|音效|环境音|环境声|配音|有声|声音[：:]|说[：:“]|心跳声|脚步声|碰撞声|\b(dialogue|voiceover|sound effects?|ambient sound)\b/i.test(a.prompt.replace(/无(?:台词|对白|旁白|音效)|没有(?:台词|对白)/g,'')))node.runSettings.videoGenerateAudio=true;
                }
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
            configure(n,a);if(owner.agentDraft?.scope)(owner.agentDraft.scope.derived||=[]).push(n.id);created.push(n);objects.set(a.temp_id,n);sources.set(a.temp_id,n);
        }
        for(const a of [...creates,...updates])if(a.reference_slots){
            objects.get(a.temp_id||a.node_id).agentReferenceSlots=a.reference_slots.map(r=>({...r,source_id:sources.get(r.source_id)?.id||r.source_id}));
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
        for(const a of [...creates,...updates].filter(a=>a.reference_slots?.length)){
            const node=objects.get(a.temp_id||a.node_id),ordered=[];
            const resources=ShadoxAIReshootReferences.plan(node).resources;
            for(const kind of ['image','video']){
                const group=resources.filter(r=>r.kind===kind);
                for(const ref of node.agentReferenceSlots){
                    const i=group.findIndex(r=>r.nodeId===ref.source_id);
                    if(i<0||!ref.slot.startsWith(kind==='image'?'@图片':'@视频'))continue;
                    const slot=Number(ref.slot.match(/\d+$/)[0])-1;
                    if(slot<group.length)group.splice(slot,0,group.splice(i,1)[0]);
                }
                ordered.push(...group.map(r=>smartMediaRefKey(r.media)));
            }
            node.mediaReferenceOrder=[...new Set([...ordered,...(node.mediaReferenceOrder||[])])];
        }
        const dirty=new Set([...detachedTargets,...updates.map(a=>objects.get(a.node_id).id),...edges.map(a=>objects.get(a.target_id).id)]);
        if(owner.agentDraft?.scope&&selection)for(const id of selection.target_node_ids)dirty.add(id);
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
        if(created.length||edges.length)AgentCanvasMotion.built(created,edges.filter(e=>sources.has(e.source_id)&&objects.has(e.target_id)).map(e=>({from:sources.get(e.source_id).id,to:objects.get(e.target_id).id})));
        const mapIds=ids=>ids.map(id=>objects.get(id).id);
        owner.agentRange=selection?{roots:mapIds(selection.root_node_ids),targets:mapIds(selection.target_node_ids)}:null;
        owner.agentObservations={queries,deleted:[...removed],disconnected:detached.map(e=>({source_id:e.from,target_id:e.to})),moves:moves.map(a=>({node_id:objects.get(a.node_id).id,position:[a.x,a.y]})),nodes:created.map((n,i)=>({node_id:n.id,temp_id:creates[i].temp_id,position:[n.x,n.y]})),edges:calls.filter(c=>c.tool==='connect_nodes').map(({args:e})=>edgeResults.get(e)||{edge_id:sources.get(e.source_id).id+'->'+objects.get(e.target_id).id,status:'connected'}),updates:updates.map(a=>({node_id:objects.get(a.node_id).id,updated_fields:Object.keys(a).filter(k=>k!=='node_id')})),results:inspections.map(id=>describe(sources.get(id)))};
        return [...removed].map(id=>'已删除 '+id).concat(detached.map(e=>'已断开 '+e.from+' → '+e.to),[...created.map(n=>n.label),...updates.map(a=>'已更新 '+objects.get(a.node_id).label),...inspections.map(id=>JSON.stringify(describe(sources.get(id))))]).join('\n')||'已准备执行分镜';
    }
    const timelineTools={
        open_timeline_editor:async(owner,sources)=>({editor:await openAssistantSequence(owner,sources)}),
        async assemble_timeline_concat(owner,sources,valid){
            const editor=await openAssistantSequence(owner,sources);
            if(!valid())throw Error('画布编辑状态已变化');
            const urls=sources.map(n=>n.images.find(m=>mediaKindForItem(m)==='video').url);
            const previous=nodes.find(n=>n.id===editor.sequenceResultId&&n.images?.length);
            if(previous&&JSON.stringify(editor.sequenceUrls)===JSON.stringify(urls))return {editor,result:previous};
            const response=await MemberCanvasEdit.send('/api/smart-canvas/timeline-concat',{method:'POST',
                headers:{'Content-Type':'application/json'},body:JSON.stringify({urls})});
            if(!response.ok)throw Error(await responseErrorMessage(response,'无损顺片导出失败'));
            const media=await response.json();
            if(!valid()||!nodes.includes(editor))throw Error('画布编辑状态已变化');
            pushUndo();
            const result=createNode(editor.x+editor.w+100,editor.y,[media],{skipUndo:true,select:false});
            result.label='整集顺片';editor.studioPreview=media;editor.sequenceResultId=result.id;editor.sequenceUrls=urls;
            connectInputNode(editor.id,result.id);render();scheduleSave();
            return {editor,result};
        }
    };
    async function runTimeline(tool,owner,nodeIds,scope,valid){
        if(!Object.hasOwn(timelineTools,tool)||!valid())throw Error('剪辑请求已失效');
        const locked=scope?[...scope.modify,...scope.reference]:null;
        const ids=nodeIds??locked;
        if(ids&&(!ids.length||new Set(ids).size!==ids.length||ids.some(id=>locked&&!locked.includes(id))))throw Error('请确认剪辑片段及顺序');
        const sources=ids?ids.map(id=>nodes.find(n=>n.id===id)):nodes.filter(n=>n.agentOwner===owner.id&&n.generationKind==='video')
            .sort((a,b)=>(a.agentRow??Infinity)-(b.agentRow??Infinity)||String(a.label).localeCompare(String(b.label),'zh',{numeric:true}));
        if(!sources.length||sources.some(n=>!n||n.images?.filter(m=>mediaKindForItem(m)==='video').length!==1))throw Error('请选择各含一个已交付视频的节点');
        const {editor,result}=await timelineTools[tool](owner,sources,valid);
        return {tool,editor_id:editor.id,node_ids:sources.map(n=>n.id),result_node_id:result?.id};
    }
    return {runTimeline,compileReferences,restoreDeclaredEdges,segmentReview,confirmation,captureReadback,readback,apply,describe,previewNodes,normalizeVideos,expandShots};
})();
