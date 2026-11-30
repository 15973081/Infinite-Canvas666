/* The planner only edits nodes owned by this storyboard. */
const CanvasAgentTools=(()=>{
    const columns={text:0,image:1,video:2};
    function describe(node){
        return {id:node.id,title:node.label,type:node.generationKind||node.type,lane_row:node.agentRow,stage_col:node.agentCol,prompt:node.text||node.promptDraftText,
            resolution:node.runSettings?.videoResolution||node.runSettings?.resolution,duration:node.runSettings?.videoDuration,
            state:node.agentState||((node.images||[]).length?'succeeded':'ready'),error:node.agentError,
            media:(node.images||[]).map(({url,width,height,duration,name})=>({url,width,height,duration,name}))};
    }
    function apply(owner,calls,refs){
        if(!Array.isArray(calls)||!calls.length)throw Error('模型未返回画布操作');
        const members=nodes.filter(n=>n.agentOwner===owner.id),objects=new Map(members.map(n=>[n.id,n]));
        const sources=new Map([...refs,...members].map(n=>[n.id,n]));
        sources.set('$anchor_node',owner);
        const creates=[],edges=[],updates=[],inspections=[],slots=new Set(members.map(n=>n.agentRow+':'+n.agentCol));
        let selection=null;
        for(const {tool,args:a} of calls){
            if(tool!=='create_node')continue;
            if(!Object.hasOwn(columns,a.type)||typeof a.temp_id!=='string'||!a.temp_id||sources.has(a.temp_id)||typeof a.prompt!=='string'||!a.prompt.trim()||
               typeof a.title!=='string'||!Number.isSafeInteger(a.lane_row)||a.lane_row<0||columns[a.type]!==a.stage_col)throw Error('分镜节点类型、位置或编号无效');
            const slot=a.lane_row+':'+a.stage_col;
            if(slots.has(slot))throw Error('分镜位置已使用，请修改已有节点');
            slots.add(slot);creates.push(a);
            const item={id:a.temp_id,type:a.type==='text'?'smart-prompt':'smart-image',generationKind:a.type,agentCol:a.stage_col};
            objects.set(a.temp_id,item);sources.set(a.temp_id,item);
        }
        for(const {tool,args:a} of calls){
            if(tool==='connect_nodes'){
                const from=sources.get(a.source_id),to=objects.get(a.target_id);
                const text=from?.type==='smart-prompt',image=from?.generationKind==='image'||from?.images?.some(m=>mediaKindForItem(m)==='image');
                if(!from||!to||from===to||from.agentCol>=to.agentCol||!(text&&a.source_port==='text_out'&&a.target_port==='prompt'||
                    image&&a.source_port==='image_out'&&(to.generationKind==='image'&&a.target_port==='image_ref'||to.generationKind==='video'&&['start_frame','end_frame'].includes(a.target_port))))throw Error('分镜连线端口不兼容');
                edges.push(a);
            }else if(tool==='update_node'){
                if(!objects.has(a.node_id)||typeof a.prompt!=='string'&&!a.params&&!a.reset_status)throw Error('无法定位要修改的分镜');
                updates.push(a);
            }else if(tool==='inspect_node_result'){
                if(!sources.has(a.node_id))throw Error('找不到待检查节点');inspections.push(a.node_id);
            }else if(tool==='batch_run_subgraph'){
                if(!Array.isArray(a.root_node_ids)||!Array.isArray(a.target_node_ids)||[...a.root_node_ids,...a.target_node_ids].some(id=>!objects.has(id)))throw Error('执行范围包含未知节点');
                selection=a;
            }else if(tool!=='create_node')throw Error('无法识别的画布操作');
        }
        const planned=canvas.connections.map(e=>({...e}));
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
                    const p=apiProviders.find(p=>p.enabled!==false&&p.has_key&&p[a.type+'_models']?.includes(a.model_id));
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
            configure(n,a);created.push(n);objects.set(a.temp_id,n);sources.set(a.temp_id,n);
        }
        if(created.length){
            const layout=[...members,...created],rows=[...new Set(layout.map(n=>n.agentRow))].sort((a,b)=>a-b);
            let bottom=box.y;
            for(const row of rows){
                const lane=layout.filter(n=>n.agentRow===row),y=Math.max(box.y+row*320,bottom);
                for(const n of lane)if(created.includes(n))n.y=y;
                bottom=Math.max(...lane.map(n=>{const rect=nodeRect(n);return rect.y+rect.height+40;}));
            }
        }
        for(const a of updates)configure(objects.get(a.node_id),a);
        for(const a of edges.sort((a,b)=>Number(a.target_port==='end_frame')-Number(b.target_port==='end_frame'))){
            const from=sources.get(a.source_id),to=objects.get(a.target_id);
            connectInputNode(from.id,to.id);
            const edge=canvas.connections.find(e=>e.from===from.id&&e.to===to.id&&e.kind==='input');
            Object.assign(edge,{source_port:a.source_port,target_port:a.target_port});
            if(a.target_port.endsWith('_frame')){
                const config=to.runSettings;
                if(ShadoxAIVideoModes.supported(config)){
                    config.videoReferenceMode=a.target_port==='end_frame'?'firstAndLastFrame':'imageToVideo';
                    if(ShadoxAIVideoModes.lockedAspect(config))config.videoAspect='adaptive';
                }else{config.videoReferenceMode='auto';config.videoUseFrameRoles=true;}
            }
        }
        const dirty=new Set([...updates.map(a=>objects.get(a.node_id).id),...edges.map(a=>objects.get(a.target_id).id)]);
        for(const id of dirty){
            for(const e of canvas.connections)if(e.from===id&&members.some(n=>n.id===e.to))dirty.add(e.to);
        }
        for(const n of members)if(dirty.has(n.id))n.agentState='ready';
        if(created.length){
            let frame=nodes.find(n=>n.id===owner.agentFrame);
            if(frame)created.forEach(n=>n.frameId=frame.id);
            else{
                const group=[...members,...created];
                frame=ShadoxAICanvasFrames.create(group.map(n=>n.id),{label:'分镜出片',skipUndo:true,select:false,allowSingle:true});
                if(frame)owner.agentFrame=frame.id;
            }
            render();
            const before=world.style.transform;
            fitAllNodesViewport(created,80);
            if(before&&!matchMedia('(prefers-reduced-motion: reduce)').matches)world.animate([{transform:before},{transform:world.style.transform}],{duration:180,easing:'ease-out'});
        }else if(dirty.size){
            refreshSmartNodes([...dirty]);
        }
        const mapIds=ids=>ids.map(id=>objects.get(id).id);
        owner.agentRange=selection?{roots:mapIds(selection.root_node_ids),targets:mapIds(selection.target_node_ids)}:null;
        owner.agentObservations={nodes:created.map((n,i)=>({node_id:n.id,temp_id:creates[i].temp_id,position:[n.x,n.y]})),edges:edges.map(e=>({edge_id:sources.get(e.source_id).id+'->'+objects.get(e.target_id).id,status:'connected'})),updates:updates.map(a=>({node_id:objects.get(a.node_id).id,updated_fields:Object.keys(a).filter(k=>k!=='node_id')})),results:inspections.map(id=>describe(sources.get(id)))};
        return [...created.map(n=>n.label),...updates.map(a=>'已更新 '+objects.get(a.node_id).label),...inspections.map(id=>JSON.stringify(describe(sources.get(id))))].join('\n')||'已准备执行分镜';
    }
    return {apply,describe};
})();
