const test=require('node:test'),assert=require('node:assert/strict');
const {setup}=require('./helpers/shadoxai-batch.cjs');
test('native planner excludes downstream generators through selected non-generator nodes, cycles and busy nodes',async t=>{
    const {page,errors}=await setup(t);
    const plan=await page.evaluate(()=>{
        nodes=[{id:'a',type:'smart-image',generationKind:'image'},{id:'bridge',type:'smart-prompt',shadoxaiSourceType:'BASE_TEXT'},{id:'b',type:'smart-image',generationKind:'video'},
            {id:'busy',type:'smart-audio',pending:1},{id:'cycle-a',type:'smart-model'},{id:'cycle-b',type:'smart-prompt'}];
        canvas.connections=[{from:'a',to:'bridge'},{from:'bridge',to:'b'},{from:'cycle-a',to:'cycle-b'},{from:'cycle-b',to:'cycle-a'}];return ShadoxAIBatchExecution.plan(nodes.map(node=>node.id));
    });
    assert.deepEqual(plan.candidates,[{nodeId:'a',kind:'image'}]);assert.deepEqual(plan.excludedDownstreamIds,['b']);
    assert.deepEqual(plan.skipped.map(item=>item.reason),['downstream-in-selection','busy','cyclic-selection','cyclic-selection']);assert.deepEqual(errors,[]);
});
test('frame toolbar previews five generation types, server estimate and unknown fees; cancelling admits no tasks',async t=>{
    const {page,submissions,errors}=await setup(t);
    const diagnostic=await page.evaluate(async()=>{const data=await ShadoxAIBatchExecution.preview(batchFrame);return {count:data.entries.length,skipped:data.skipped};});assert.equal(diagnostic.count,5,JSON.stringify(diagnostic));await page.locator('[data-frame-run]').click();
    await page.locator('[data-batch-confirm]').waitFor();const dialog=page.getByRole('dialog',{name:'批量执行'});
    for(const label of ['图像生成','视频生成','文本生成','音频生成','3D 生成'])assert.match(await dialog.textContent(),new RegExp(label));
    assert.match(await dialog.textContent(),/预计消耗：20 积分/);assert.match(await dialog.textContent(),/2 个节点暂无积分报价/);
    await page.screenshot({path:'.local/shadoxai-batch-preview.png'});await page.locator('[data-batch-cancel]').click();assert.equal(submissions.length,0);assert.deepEqual(errors,[]);
});
test('confirmation admits each mixed generation exactly once and saves recoverable original task IDs',async t=>{
    const {page,submissions,errors}=await setup(t);await page.locator('[data-frame-run]').click();await page.locator('[data-batch-confirm]').click();
    await page.waitForFunction(()=>document.querySelector('.shadoxai-creation-status')?.textContent.includes('已提交 5 个任务'));
    assert.equal(submissions.length,5);assert.equal(new Set(submissions.map(body=>body.client_task_id)).size,5);
    assert.deepEqual(await page.evaluate(()=>nodes.filter(node=>!ShadoxAICanvasFrames.isFrame(node)).map(node=>smartPendingTasks(node).length)),[1,1,1,1,1]);
    assert.equal(await page.evaluate(()=>smartTaskRecovery().list().length),5);assert.deepEqual(errors,[]);
});
test('changing a prompt after preview prevents every admission',async t=>{
    const {page,submissions,errors}=await setup(t);await page.locator('[data-frame-run]').click();await page.locator('[data-batch-confirm]').waitFor();
    await page.evaluate(()=>nodes.find(node=>node.id==='image').promptDraftText='新的提示词');await page.locator('[data-batch-confirm]').click();
    await page.waitForFunction(()=>document.querySelector('.shadoxai-creation-status')?.textContent.includes('已变化'));assert.equal(submissions.length,0);assert.deepEqual(errors,[]);
});
test('five mixed completions have separate undo steps and acknowledged results stay removed after reload',async t=>{
    const {page,submissions,errors}=await setup(t,{completed:true});
    await page.evaluate(async()=>ShadoxAIBatchExecution.submit(await ShadoxAIBatchExecution.preview(batchFrame)));
    await page.waitForFunction(()=>!ShadoxAIBatchExecution.busy()&&nodes.find(node=>node.id==='text').text==='新生成的文本'&&nodes.filter(node=>['image','video','audio','model'].includes(node.id)).every(node=>node.images.length===1));
    assert.equal(await page.evaluate(()=>canvas.task_result_version),5);
    const counts=await page.evaluate(()=>{const count=()=>nodes.reduce((sum,node)=>sum+(node.images?.length||0)+(node.id==='text'&&node.text==='新生成的文本'?1:0),0),values=[count()];for(let i=0;i<5;i++){performUndo();values.push(count());}return values;});
    assert.deepEqual(counts,[5,4,3,2,1,0]);assert.equal(await page.evaluate(()=>nodes.every(node=>smartPendingTasks(node).length===0)),true);
    assert.equal(await page.evaluate(()=>saveCanvas({force:true})),true);await page.reload();await page.waitForFunction(()=>canvas?.id==='canvas-test');
    assert.equal(await page.evaluate(()=>nodes.every(node=>!node.images?.length&&!smartPendingTasks(node).length)),true);assert.equal(await page.evaluate(()=>nodes.find(node=>node.id==='text').text),'旧文本');assert.equal(submissions.length,5);assert.deepEqual(errors,[]);
});
test('simultaneous confirmations reserve the whole batch before the first async save',async t=>{
    const {page,submissions,errors}=await setup(t);
    const statuses=await page.evaluate(async()=>{const preview=await ShadoxAIBatchExecution.preview(batchFrame);return (await Promise.allSettled([ShadoxAIBatchExecution.submit(preview),ShadoxAIBatchExecution.submit(preview)])).map(item=>item.status);});
    assert.deepEqual(statuses,['fulfilled','rejected']);assert.equal(submissions.length,5);assert.deepEqual(errors,[]);
});
test('one preview flushes the document once regardless of the number of prepared nodes',async t=>{
    const {page,writes,submissions,errors}=await setup(t),before=writes.filter(item=>item.method==='PUT').length;
    const count=await page.evaluate(async()=>(await ShadoxAIBatchExecution.preview(batchFrame)).entries.length);
    assert.equal(count,5);assert.equal(writes.filter(item=>item.method==='PUT').length-before,1);assert.equal(submissions.length,0);assert.deepEqual(errors,[]);
});
for(const [uncertain,kind,nodeId] of [[false,'audio','audio'],[true,'audio','audio'],[true,'llm','text']])test('partial '+kind+' '+(uncertain?'uncertain':'rejected')+' admission preserves sibling receipts and never automatically resubmits',async t=>{
    const {page,submissions,errors}=await setup(t,uncertain?{uncertain:kind}:{reject:kind});
    const result=await page.evaluate(async()=>ShadoxAIBatchExecution.submit(await ShadoxAIBatchExecution.preview(batchFrame)));
    assert.equal(result.accepted.length,4);assert.equal(result.failed.length,1);assert.equal(submissions.length,5);
    assert.equal(await page.evaluate(id=>smartPendingTasks(nodes.find(node=>node.id===id)).length,nodeId),uncertain?1:0);
    if(uncertain){assert.equal(await page.evaluate(id=>smartPendingTasks(nodes.find(node=>node.id===id))[0].paused,nodeId),true);assert.match(await page.evaluate(id=>smartPendingTasks(nodes.find(node=>node.id===id))[0].taskId,nodeId),new RegExp('^canvas_'+kind+'_'));assert.equal(await page.evaluate(()=>smartTaskRecovery().list().length),5);}
    assert.equal(submissions.length,5);assert.deepEqual(errors,[]);
});
for(const change of ['lease','workspace','membership'])test(change+' changing after preview prevents task admission',async t=>{
    const {page,submissions,errors}=await setup(t);
    const message=await page.evaluate(async change=>{const snapshot=await ShadoxAIBatchExecution.preview(batchFrame);if(change==='lease')MemberCanvasEdit.setEditable(false);else if(change==='workspace')CanvasSession.context.workspace.id='other';else delete nodes.find(node=>node.id==='image').frameId;try{await ShadoxAIBatchExecution.submit(snapshot);return 'unexpected';}catch(error){return error.message;}},change);
    assert.match(message,/已变化/);assert.equal(submissions.length,0);assert.deepEqual(errors,[]);
});
test('agent runs the video only after the storyboard image is committed and bound as first frame',async t=>{
    const {page,submissions}=await setup(t,{completed:true});
    await page.route('**/batch-preview',route=>{
        const body=route.request().postDataJSON();
        return route.fulfill({json:{prepared:body.items.map(i=>({nodeId:i.node_id,credit_estimate:{status:'estimated',credits:10}})),skipped:[],estimated_credits:String(10*body.items.length),unknownCount:0}});
    });
    await page.route('**/generation-preview',route=>route.fulfill({json:{credit_estimate:{status:'estimated',credits:'10'}}}));
    await page.route('**/api/account/credits?*',route=>route.fulfill({json:{wallet:{availableBalance:100}}}));
    const states=await page.evaluate(async()=>{
        const owner=nodes.find(n=>n.id==='text'),image=nodes.find(n=>n.id==='image'),video=nodes.find(n=>n.id==='video');
        owner.agentFrame=batchFrame.id;
        image.agentOwner=video.agentOwner=owner.id;
        connectInputNode(image.id,video.id);video.runSettings.videoUseFrameRoles=true;
        const quote=await CanvasDagRunner.quote(owner);
        await CanvasDagRunner.run(owner,quote,()=>true,()=>{});
        return [image,video].map(n=>[n.agentState,n.agentError]);
    });
    assert.deepEqual(states,[['succeeded',''],['succeeded','']]);assert.equal(submissions.length,2);
    assert.deepEqual(submissions[1].images.map(i=>[i.url,i.role]),[['/output/generated-image.png','first_frame']]);
});
test('one rejected storyboard lane blocks its dependent video while the other lane finishes',async t=>{
    const {page,submissions}=await setup(t,{completed:true});
    await page.route('**/batch-preview',route=>route.fulfill({json:{prepared:route.request().postDataJSON().items.map(i=>({nodeId:i.node_id,credit_estimate:{status:'estimated',credits:10}})),skipped:[],estimated_credits:String(10*route.request().postDataJSON().items.length),unknownCount:0}}));
    await page.route('**/api/canvas-image-tasks',route=>route.request().postDataJSON().canvas_target.target_node_id==='bad'?route.fulfill({status:422,json:{detail:'生成参数无效'}}):route.fallback());
    await page.route('**/generation-preview',route=>route.fulfill({json:{credit_estimate:{status:'estimated',credits:'10'}}}));
    await page.route('**/api/account/credits?*',route=>route.fulfill({json:{wallet:{availableBalance:100}}}));
    const states=await page.evaluate(async()=>{
        const owner=nodes.find(n=>n.id==='text'),image=nodes.find(n=>n.id==='image'),video=nodes.find(n=>n.id==='video');
        const bad={...structuredClone(image),id:'bad'},blocked={...structuredClone(video),id:'blocked'};
        nodes.push(bad,blocked);
        owner.agentFrame=batchFrame.id;
        for(const n of [image,video,bad,blocked])n.agentOwner=owner.id;
        connectInputNode(image.id,video.id);connectInputNode(bad.id,blocked.id);render();
        const estimate=await CanvasDagRunner.quote(owner);
        await CanvasDagRunner.run(owner,estimate,()=>true,()=>{});
        return [image,video,bad,blocked].map(n=>[n.agentState,n.agentError]);
    });
    assert.deepEqual(states.map(s=>s[0]),['succeeded','succeeded','failed','blocked_by_upstream'],JSON.stringify(states));
    assert.equal(submissions.length,2);
});
test('one approved visual feeds three paid video tasks exactly once and recovered receipts use existing outputs',async t=>{
    const {page,submissions}=await setup(t,{completed:true});
    await page.route('**/batch-preview',route=>route.fulfill({json:{prepared:route.request().postDataJSON().items.map(i=>({nodeId:i.node_id,credit_estimate:{status:'estimated',credits:10}})),skipped:[],estimated_credits:String(10*route.request().postDataJSON().items.length),unknownCount:0}}));
    await page.route('**/generation-preview',route=>route.fulfill({json:{credit_estimate:{status:'estimated',credits:'10'}}}));
    await page.route('**/api/account/credits?*',route=>route.fulfill({json:{wallet:{availableBalance:100}}}));
    const result=await page.evaluate(async()=>{
        const owner=nodes.find(n=>n.id==='text'),image=nodes.find(n=>n.id==='image'),video=nodes.find(n=>n.id==='video');
        const clips=[video,...['pan','tilt'].map(id=>({...structuredClone(video),id}))];
        nodes.push(...clips.slice(1));owner.agentFrame=batchFrame.id;image.agentOwner=owner.id;
        for(const n of clips){n.agentOwner=owner.id;n.runSettings.videoUseFrameRoles=true;connectInputNode(image.id,n.id);}
        render();const quote=await CanvasDagRunner.quote(owner);
        await CanvasDagRunner.run(owner,quote,()=>true,()=>{});
        return {states:[image,...clips].map(n=>n.agentState),price:quote.total};
    });
    assert.deepEqual(result,{states:['succeeded','succeeded','succeeded','succeeded'],price:40});
    assert.equal(submissions.length,4);
    assert.ok(submissions.slice(1).every(v=>v.images[0].url==='/output/generated-image.png'&&v.images[0].role==='first_frame'));
    const recovered=await page.evaluate(async id=>{
        const image=nodes.find(n=>n.id==='image');image.agentState='running';batchFrame.agentReceipts={image:id};
        const quote=await CanvasDagRunner.quote(nodes.find(n=>n.id==='text'));
        return [image.agentState,quote.total,Object.keys(batchFrame.agentReceipts).length];
    },submissions[0].client_task_id);
    assert.deepEqual(recovered,['succeeded',0,0]);assert.equal(submissions.length,4);
});
test('a video-only run uses an existing frame from a ready image node without submitting the image again',async t=>{
    const {page,submissions}=await setup(t,{completed:true});
    await page.route('**/batch-preview',route=>route.fulfill({json:{prepared:route.request().postDataJSON().items.map(i=>({nodeId:i.node_id,credit_estimate:{status:'estimated',credits:70}})),skipped:[],estimated_credits:String(70*route.request().postDataJSON().items.length),unknownCount:0}}));
    await page.route('**/api/account/credits?*',route=>route.fulfill({json:{wallet:{availableBalance:100}}}));
    await page.evaluate(async()=>{
        const owner=nodes.find(n=>n.id==='text'),img=nodes.find(n=>n.id==='image'),vid=nodes.find(n=>n.id==='video');
        owner.agentFrame=batchFrame.id;owner.agentRange={roots:[vid.id],targets:[vid.id]};
        img.agentOwner=vid.agentOwner=owner.id;img.agentState='ready';img.images=[{kind:'image',url:'/output/scene2.png'}];
        connectInputNode(img.id,vid.id);vid.runSettings.videoUseFrameRoles=true;vid.runSettings.videoOutputFormat='mp4';render();
        await CanvasDagRunner.run(owner,await CanvasDagRunner.quote(owner),()=>true,()=>{});
    });
    assert.equal(submissions.length,1);assert.equal(submissions[0].canvas_target.target_node_id,'video');
    assert.equal(submissions[0].images[0].role,'first_frame');assert.equal(submissions[0].output_format,undefined);
});
test('selection batch preview does not create a frame or submit before confirmation',async t=>{
    const {page,submissions,errors}=await setup(t);
    await page.evaluate(()=>ShadoxAICanvasFrames.ungroup([batchFrame.id]));
    const request=page.waitForRequest(r=>r.url().includes('/batch-preview')&&r.method()==='POST');
    await page.getByRole('toolbar',{name:'选区操作'}).getByRole('button',{name:'批量执行'}).click();
    const body=(await request).postDataJSON();
    assert.equal(body.frame_id,undefined);assert.equal(body.items.length,5);
    await page.locator('[data-batch-confirm]').waitFor();
    assert.equal(submissions.length,0);
    await page.locator('[data-batch-confirm]').click();
    await page.waitForFunction(()=>document.querySelector('.shadoxai-creation-status')?.textContent.includes('已提交 5 个任务'));
    assert.equal(await page.evaluate(()=>smartTaskRecovery().list().length),5);
    assert.equal(submissions.length,5);
    assert.equal(await page.locator('.shadoxai-frame-node').count(),0);assert.deepEqual(errors,[]);
});
