const CanvasDagRunner=(()=>{
    const active=new WeakMap();
    function graph(owner){
        const all=nodes.filter(n=>n.agentOwner===owner.id);
        const ids=new Set(all.map(n=>n.id)),edges=canvas.connections.filter(e=>ids.has(e.from)&&ids.has(e.to));
        function reachable(start,source,target){
            if(!start?.length)return ids;
            const seen=new Set(start),queue=[...start];
            while(queue.length){const id=queue.pop();for(const e of edges)if(e[source]===id&&!seen.has(e[target])){seen.add(e[target]);queue.push(e[target]);}}
            return seen;
        }
        const from=reachable(owner.agentRange?.roots,'from','to'),to=reachable(owner.agentRange?.targets,'to','from');
        return {items:all.filter(n=>from.has(n.id)&&to.has(n.id)&&n.generationKind&&(!owner.agentDraft?.scope||owner.agentDraft.scope.modify.includes(n.id)||owner.agentDraft.scope.derived?.includes(n.id))),edges,all};
    }
    async function progress(id,kind,notify,guard){
        const response=await MemberCanvasEdit.send('/api/canvas-'+kind+'-tasks/'+encodeURIComponent(id)+'?events=true',{cache:'no-store'});
        if(!response.ok||!response.headers.get('content-type')?.includes('text/event-stream'))return;
        const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer='';
        try{
            while(guard.valid()){
                const chunk=await reader.read();if(chunk.done)break;
                buffer+=chunk.value;
                let boundary;
                while((boundary=buffer.indexOf('\n\n'))!==-1){
                    const line=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);
                    if(line.startsWith('data: '))notify(JSON.parse(line.slice(6)));
                }
            }
        }finally{await reader.cancel();}
    }
    async function reconcile(frame,items,token){
        const guard=canvasTaskWriteGuard(frame);
        for(const node of items){
            const receipt=frame.agentReceipts?.[node.id];
            const id=receipt||boundVideoTaskId(node);if(!id)continue;
            const get=node.generationKind==='video'?CanvasApi.getCanvasVideoTaskRequest:CanvasApi.getCanvasImageTaskRequest;
            const response=await get(id);guard.check();
            if(response.status===404&&!smartPendingTasks(node).length){if(receipt)delete frame.agentReceipts[node.id];scheduleSave();continue;}
            if(!response.ok)throw Error('原任务状态暂时无法确认：'+id);
            const record=await response.json();guard.check();if(!CanvasAgentContext.accepts(token,record))throw Error('canvas_mismatch');
            if(record.id!==id||record.canvas_binding?.target_node_id!==node.id)throw Error('原任务回执与分镜不匹配');
            const reviewedOutput=(node.images||[]).some(media=>media.run?.canvasTaskId===id&&media.run.billing_review);
            if(!receipt&&!CanvasTaskResults.boundReview(node,record)&&!(reviewedOutput&&record.status==='succeeded'))continue;
            if(record.status==='succeeded'||CanvasTaskResults.boundReview(node,record)){
                const outputs=resultMediaUrls(record.result?.[node.generationKind==='video'?'videos':'images']||[]);
                if(!outputs.length||!outputs.every(url=>node.images?.some(m=>m.url===url)))throw Error('请先从生成结果加入原任务产物：'+id);
                for(const media of node.images||[])if(media.run?.canvasTaskId===id)media.run.billing_review=record.status==='needs_review';
                node.agentState='succeeded';delete node.agentError;
            }else if(['failed','cancelled'].includes(record.status)){
                node.agentState='failed';node.agentError=record.error||'任务已结束';
            }else throw Error('请等待或核对原任务：'+id+' · '+record.status);
            if(receipt)delete frame.agentReceipts[node.id];scheduleSave();
        }
    }
    function approvedInputs(node,internal){
        const incoming=canvas.connections.filter(e=>e.to===node.id&&e.kind==='input').map(edge=>{
            const source=nodes.find(n=>n.id===edge.from);
            return [edge.from,edge.source_port,edge.target_port,internal.has(edge.from)?null:
                [source?.text,source?.promptDraftText,(source?.images||[]).map(m=>[m.kind,m.url])]];
        });
        const config=node.runSettings||{};
        const contract=apiProviders.find(p=>p.id===config.videoProvider)?.capabilities?.[config.videoModel];
        return structuredClone([contract?.output_duration,contract?.input_video_rules,contract?.aspect_ratios,contract?.edit_input_min_duration,node.promptDraftText||'',node.runPrompt||'',node.nativePrompt,settingsForStorage(node.runSettings),node.inputNodeIds||[],incoming]);
    }
    async function validateVideoInputs(node){
        if(node.generationKind!=='video')return;
        const config=smartSettingsForNode(node),provider=apiProviders.find(p=>p.id===config.videoProvider);
        if(!provider)return;
        await CanvasAgentContext.loadModels();
        const schema=CanvasAgentContext.modelSchema(provider,'video',config.videoModel);
        const editing=node.segmentReshoot||config.videoTaskMode==='edit'||ShadoxAIVideoModes.selected(config)==='videoEdit';
        const rules=editing&&schema.edit_input_video_rules?schema.edit_input_video_rules:schema.input_video_rules;
        const videos=ShadoxAIReshootReferences.plan(node,{configuration:config}).resources.filter(e=>e.kind==='video');
        if(rules.max_count!=null&&videos.length>rules.max_count)throw Error(node.label+' 的参考视频最多允许 '+rules.max_count+' 段');
        if([rules.min_duration,rules.max_duration,rules.total_max_duration].every(v=>v==null))return;
        let total=0;
        for(const entry of videos){
            const name=entry.name||entry.alias;
            let duration;
            try{
                duration=entry.crop?node.segmentReshoot.endSec-node.segmentReshoot.startSec:await ShadoxAISegmentReshoot.readMediaDuration(entry.media);
            }catch(error){throw Error('无法读取参考视频「'+name+'」的时长：'+error.message);}
            if(!(duration>0&&Number.isFinite(duration)))throw Error('无法确认参考视频「'+name+'」的实际时长，请补全媒体元数据后重新报价');
            if((rules.min_duration!=null&&duration<rules.min_duration)||(rules.max_duration!=null&&duration>rules.max_duration))
                throw Error('参考视频「'+name+'」时长 '+duration+'s，允许范围 '+(rules.min_duration??0)+'–'+(rules.max_duration??'∞')+'s');
            total+=duration;
        }
        if(rules.total_max_duration!=null&&total>rules.total_max_duration)throw Error(node.label+' 的参考视频总时长 '+total+'s 超过 '+rules.total_max_duration+'s');
    }
    function requireSlots(node,pending){
        const {entries,missing}=CanvasAgentTools.segmentReview(node,pending);
        if(node.runSettings?.videoProvider==='volcengine'&&/seedance|c-dance/i.test(node.runSettings.videoModel||'')){
            const face=entries.find(r=>r.visual?.hasHumanFace&&!r.ready);if(face)throw Error(face.name+' 尚未通过人物素材认证，请重新预估');
        }
        if(missing.length)throw Error(node.label+' 缺少或错配引用槽位：'+missing.join('、'));
    }
    async function quote(owner,excludedShots=new Set(),approvedPrices){
        await CanvasAgentContext.loadModels(true);
        const items=graph(owner).items.filter(n=>!excludedShots.has(n.agentRow)),frame=nodes.find(n=>n.id===owner.agentFrame);
        if(!frame)throw Error('需要包含生成节点的分镜分组');
        if(excludedShots.size&&!items.length)throw Error('请至少选择一个镜头后再预估');
        await reconcile(frame,items);
        if(!items.length&&owner.agentRange?.targets?.length)throw Error('生成范围内没有可执行节点，请检查根节点到目标节点的连线');
        CanvasAgentTools.restoreDeclaredEdges(owner,items.filter(n=>n.agentState!=='succeeded'));
        const prices=new Map();
        if(items.some(n=>smartPendingTasks(n).length))throw Error('分镜中有待核对的原任务，请先在生成结果中确认');
        const internal=new Set(items.filter(n=>n.agentState!=='succeeded').map(n=>n.id));
        const inputs=new Map(items.map(n=>[n.id,approvedInputs(n,internal)]));
        for(const n of items){
            if(n.agentState==='succeeded')continue;
            if(approvedPrices){
                // The series invoice already priced this node. Its actual inputs
                // are priced again at admission, after its references arrive.
                const price=approvedPrices.get(n.id);
                if(!Number.isFinite(price)||price<0)throw Error('该分镜没有已确认的报价');
                prices.set(n.id,price);continue;
            }
            requireSlots(n,internal);
            await validateVideoInputs(n);
            const upstreamPending=n.generationKind==='video'&&canvas.connections.some(edge=>edge.to===n.id&&items.some(src=>src.id===edge.from&&src.generationKind==='image'&&src.agentState!=='succeeded'));
            if(upstreamPending){
                const config={...smartSettingsForNode(n),videoReferenceMode:'auto'};
                const request=await runApiVideoGeneration(n.promptDraftText||n.label,[],config,null,{preview:true});
                const response=await MemberCanvasEdit.send('/api/canvases/'+encodeURIComponent(canvas.id)+'/generation-preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:'video',request})});
                if(!response.ok)throw Error(await responseErrorMessage(response,n.label+' 无法报价'));
                const {credit_estimate:cost}=await response.json();
                if(cost.status!=='estimated')throw Error(n.label+' 暂无积分报价');
                prices.set(n.id,Number(cost.credits));continue;
            }
            const snapshot=await ShadoxAIBatchExecution.preview(frame,[n.id]);
            if(!snapshot.entries.length||snapshot.unknownCount)throw Error(n.label+' 无法报价：'+(snapshot.skipped[0]?.message||'请核对模型与生成参数'));
            prices.set(n.id,Number(snapshot.estimated_credits));
        }
        const total=[...prices.values()].reduce((a,b)=>a+b,0);
        const response=await fetch('/api/account/credits?page_size=1',{cache:'no-store',headers:{'X-Member-ID':CanvasSession.context.member.id}});
        if(!response.ok)throw Error('无法读取可用积分');
        const {wallet}=await response.json();
        if(Number(wallet.availableBalance)<total)throw Error('预计 '+total+' 积分，可用 '+wallet.availableBalance+' 积分');
        const order=[],remaining=new Set(prices.keys()),edges=canvas.connections||[];
        while(remaining.size){
            const ready=[...remaining].filter(id=>!edges.some(edge=>edge.to===id&&remaining.has(edge.from)));
            if(!ready.length)throw Error('分镜连线形成循环，请修改后重新预估');
            for(const id of ready){order.push(id);remaining.delete(id);}
        }
        return {frame,prices,total,inputs,internal,included:items.map(n=>n.id),batch_id:uid('batch'),queue_order:order};
    }
    // A wave saves all client task IDs before the first POST. The lease holds
    // the saved revision stable until the independent admission requests return.
    function admissionWave(count){
        const requests=[];
        let remaining=count;
        async function dispatch(){
            if(--remaining||!requests.length)return;
            try{
                if(!await saveCanvas({force:true}))throw Error('原任务编号尚未保存');
                await MemberCanvasEdit.active.lease.withMediaAdmissions(send=>Promise.all(requests.map(async r=>{
                    try{r.resolve(await r.issue(send,true));}catch(error){r.reject(error);}
                })));
            }catch(error){for(const r of requests)r.reject(error);}
        }
        return ()=>{
            let arrived=false;
            return issue=>{
                if(arrived)return;
                arrived=true;
                if(!issue){void dispatch();return;}
                return new Promise((resolve,reject)=>{requests.push({issue,resolve,reject});void dispatch();});
            };
        };
    }
    async function run(owner,estimate,valid,changed,token,lifecycle){
        if(active.has(owner))throw Error('分镜正在执行');
        const graphData=graph(owner),{edges,all}=graphData;
        const items=graphData.items.filter(n=>!estimate.included||estimate.included.includes(n.id)),waiting=new Set(items.filter(n=>n.agentState!=='succeeded'));
        CanvasAgentTools.restoreDeclaredEdges(owner,[...waiting]);

        const running=new Map(),failed=new Set(),tickets=new Map(),pendingCancels=new Set(),sentNodes=new Set();
        const stillCurrent=valid,canvasId=canvas.id;
        let stopped=false;
        valid=()=>!stopped&&stillCurrent();
        delete owner.agentCancelError;
        async function cancelTask(ticket){
            const {id,kind}=ticket,early=!ticket.accepted;
            const response=await MemberCanvasEdit.send('/api/canvas-'+kind+'-tasks/'+encodeURIComponent(id)+'/cancel',{
                method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({canvas_id:canvasId})});
            if(early&&response.status===404)return false;
            if(!response.ok){
                const detail=(await response.clone().json().catch(()=>null))?.detail;
                if(detail?.code==='media_task_already_submitted')throw Error('供应商已受理，等待原任务交付');
                throw Error(await responseErrorMessage(response,'任务取消未确认'));
            }
            const result=await response.json();
            const n=items.find(item=>estimate.frame.agentReceipts?.[item.id]===id);
            if(result.status==='cancelled'&&n&&editGuard.valid()){
                n.agentState='cancelled';
                n.pendingTasks=smartPendingTasks(n).filter(t=>t.taskId!==id);n.pending=n.pendingTasks.length;
                record(n,'CANCELLED',id);delete estimate.frame.agentReceipts[n.id];refreshSmartNodes([n.id]);scheduleSave();
            }
            return true;
        }
        function cancelOne(ticket){
            if(ticket.done||ticket.cancelling)return;
            const work=cancelTask(ticket).then(done=>{ticket.done=done;},error=>{
                ticket.done=true;
                if(editGuard.valid()){owner.agentCancelError=error.message;changed();}
            }).finally(()=>{
                pendingCancels.delete(work);ticket.cancelling=false;
                if(ticket.accepted&&!ticket.done)cancelOne(ticket);
            });
            ticket.cancelling=true;pendingCancels.add(work);
        }
        function acknowledged(id){
            const ticket=tickets.get(id);
            if(ticket){ticket.accepted=true;if(stopped)cancelOne(ticket);}
        }
        active.set(owner,()=>{
            stopped=true;
            for(const n of waiting){state(n,'cancelled');record(n,'CANCELLED');}waiting.clear();
            tickets.forEach(cancelOne);
            return Promise.allSettled(pendingCancels);
        });
        function state(n,value,message=''){n.agentState=value;n.agentError=message;refreshSmartNodes([n.id]);if(valid()&&value!=='running')AgentCanvasMotion.state(n,value);scheduleSave();changed();}

        const editGuard=canvasTaskWriteGuard(owner,estimate.frame);
        const dependencies=new Map(items.map(n=>[n,edges.filter(e=>e.to===n.id).map(e=>all.find(p=>p.id===e.from)).filter(p=>p?.generationKind)]));
        const selected=new Set(items);
        function waitingFor(source){
            const hasOutput=(source.images||[]).some(media=>media.url&&mediaKindForItem(media)===source.generationKind);
            return !hasOutput||(selected.has(source)&&source.agentState!=='succeeded');
        }
        function record(node,phase,taskId){
            const log=(estimate.frame.agentExecution||={});
            log[node.id]={phase,task_id:taskId||null,batch_id:estimate.batch_id,at:Date.now()};
            scheduleSave();
        }
        const delivered=new Map();
        function checkInputs(n){
            if(!CanvasAgentContext.same(approvedInputs(n,estimate.internal),estimate.inputs.get(n.id)))throw Error('生成参数或参考连线已变化，请重新预估');
            for(const source of dependencies.get(n)||[]){
                if(delivered.has(source.id)&&delivered.get(source.id)!==JSON.stringify((source.images||[]).map(m=>m.url)))throw Error('上游参考素材已变化，请重新预估');
            }
        }
        async function admit(n,slot,models,preview){
            if(!valid()||!editGuard.valid())return;
            await models;
            if(!valid()||!editGuard.valid())return;
            await validateVideoInputs(n);
            requireSlots(n);
            checkInputs(n);state(n,'running');record(n,'WAITING_TOOL');changed(n,{status:'submitting'});
            const snap=await preview();
            if(!valid()||!editGuard.valid()){if(editGuard.valid())state(n,'ready');return;}
            const entry=snap.entries.find(item=>item.nodeId===n.id);
            const cost=snap.prepared?.find(item=>item.nodeId===n.id)?.credit_estimate;
            if(!entry||cost?.status!=='estimated'||Number(cost.credits)!==estimate.prices.get(n.id))throw Error(snap.skipped.find(item=>item.nodeId===n.id)?.message||'报价或输入已变化，请重新预估');
            checkInputs(n);
            entry.admissionSlot=slot;
            entry.allowDispatch=()=>{
                if(!valid()||!editGuard.valid())return false;
                checkInputs(n);
                return true;
            };
            entry.onSubmitting=id=>{
                sentNodes.add(n);tickets.set(id,{id,kind:n.generationKind});
                lifecycle?.submitting?.(id,n.generationKind);
            };
            entry.onAccepted=(id,kind)=>{
                acknowledged(id);lifecycle?.accepted?.(id,kind);
                if(valid())changed(n,{status:'queued'});
            };
            entry.onUncertain=(id,kind)=>{acknowledged(id);lifecycle?.uncertain?.(id,kind);};
            entry.progress=event=>{if(CanvasAgentContext.accepts(token,event)&&valid())changed(n,event);};
            entry.clientTaskId='canvas_'+(n.generationKind==='video'?'vid':'img')+'_'+crypto.randomUUID().replace(/-/g,'');
            (estimate.frame.agentReceipts||={})[n.id]=entry.clientTaskId;
            record(n,'WAITING_GENERATION',entry.clientTaskId);
            scheduleSave();
            if(!valid()||!editGuard.valid())return;
            await validateVideoInputs(n);
            if(!valid()||!editGuard.valid())return;
            const receipt=await ShadoxAIBatchExecution.submit({...snap,entries:[entry]});
            if(!receipt.accepted.length)throw Object.assign(Error(receipt.failed[0]?.message||'提交失败'),{mediaFailure:receipt.failed[0]?.mediaFailure});
            if(valid()&&editGuard.valid())AgentCanvasMotion.state(n,'running');
            return {entry,receipt};
        }
        async function execute(n,slot,models,preview){
            try{
                const result=await admit(n,slot,models,preview);
                if(!result)return;
                const [ok]=await result.receipt.completion;
                tickets.delete(result.entry.clientTaskId);lifecycle?.completed?.(result.entry.clientTaskId);
                if(!ok){
                    if(!result.entry.failure?.inputChanged||!editGuard.valid()||!valid())throw result.entry.failure||Error('生成未完成，请核对原任务');
                    // The member delivery stream may attach this exact receipt before the poller applies it.
                    if(!(n.images||[]).some(media=>media.url&&media.run?.canvasTaskId===result.entry.clientTaskId)){
                        if(estimate.frame.agentReceipts?.[n.id]!==result.entry.clientTaskId)throw result.entry.failure;
                        await reconcile(estimate.frame,[n],token);
                        if(n.agentState!=='succeeded')throw result.entry.failure;
                    }
                    n.pendingTasks=smartPendingTasks(n).filter(task=>task.taskId!==result.entry.clientTaskId);
                    n.pending=n.pendingTasks.length;
                }
                delivered.set(n.id,JSON.stringify((n.images||[]).map(m=>m.url)));
                if(editGuard.valid()&&nodes.includes(n)&&(CanvasAgentContext.accepts(token)||stopped&&estimate.frame.agentReceipts?.[n.id]===result.entry.clientTaskId)){delete n.agentFailure;record(n,'COMPLETED',result.entry.clientTaskId);delete estimate.frame.agentReceipts[n.id];state(n,'succeeded');}
            }catch(e){
                const task=e.canvasTaskRecord,id=estimate.frame.agentReceipts?.[n.id];
                if(editGuard.valid()&&nodes.includes(n)&&(!stopped&&CanvasAgentContext.accepts(token)||stopped&&id&&task?.id===id&&task.status==='failed')){
                n.agentFailure={...(task?.media_failure||e.mediaFailure||{failure_stage:'dispatch',error_code:'DISPATCH_FAILED',error_message:e.message,retryable:false,refunded_credits:null}),task_id:task?.id||id||null,task_status:task?.status||null};
                failed.add(n);record(n,'FAILED',id);state(n,'failed',n.agentFailure.error_message);}}finally{slot();
                if(stopped&&editGuard.valid()&&!sentNodes.has(n)&&n.agentState!=='succeeded'){
                    delete estimate.frame.agentReceipts[n.id];state(n,'cancelled');record(n,'CANCELLED');
                }
            }
        }
        for(const n of waiting)if(dependencies.get(n).some(waitingFor))state(n,'waiting_upstream');
        try{
            while(valid()&&(waiting.size||running.size)){
                const ready=[...waiting].filter(n=>!dependencies.get(n).some(waitingFor));
                const slotFor=admissionWave(ready.length);
                const models=ready.length&&apiProviders.some(p=>p.billing_authority==='server')?CanvasAgentContext.loadModels(true):null;
                let snapshot;
                const preview=()=>snapshot??=ShadoxAIBatchExecution.preview(estimate.frame,ready.map(n=>n.id));
                for(const n of ready){
                    waiting.delete(n);
                    const promise=execute(n,slotFor(),models,preview).finally(()=>running.delete(n));
                    running.set(n,promise);
                }
                let blocked;
                do{
                    blocked=false;
                    for(const n of waiting){
                        const source=dependencies.get(n).find(up=>failed.has(up)||(up.agentState==='succeeded'&&waitingFor(up)));
                        if(!source)continue;
                        waiting.delete(n);failed.add(n);blocked=true;
                        const reason=failed.has(source)?'失败':'尚无已交付媒体';
                        const message='因上游节点「'+source.label+'」'+reason+'，已跳过派发，未扣费';
                        n.agentFailure={failure_stage:'blocked_by_upstream',error_code:'UPSTREAM_FAILED',error_message:message,upstream_node_id:source.id,refunded_credits:0,retryable:false};
                        record(n,'BLOCKED_BY_UPSTREAM');state(n,'blocked_by_upstream',message);
                    }
                }while(blocked);
                if(!running.size)break;
                await Promise.race(running.values());
            }
            if(valid())for(const n of waiting)state(n,'waiting_upstream');
        }catch(error){
            clearAllAgentCanvasAnimations();throw error;
        }finally{
            await Promise.all(running.values());
            while(pendingCancels.size)await Promise.allSettled(pendingCancels);
            active.delete(owner);
        }
    }
    return {quote,run,graph,progress,cancel:owner=>active.get(owner)?.(),busy:owner=>active.has(owner)};
})();
