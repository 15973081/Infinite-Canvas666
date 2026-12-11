const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {fixture}=require('./helpers/canvas-browser.cjs');

async function setup(t){
    const result=await fixture(t,'smart',true,{secureOrigin:true});
    for(const file of ['canvas-task-bindings.js','canvas-llm-tasks.js'])await result.page.addScriptTag({url:'/static/js/'+file});
    await result.page.evaluate(()=>{
        apiProviders=[{id:'writer',name:'测试文本服务',enabled:true,has_key:true,chat_models:['writer-model']}];
        Object.defineProperty(MemberCanvasEdit,'canSave',{get(){return this.canEdit;}});
        Object.defineProperty(MemberCanvasEdit.active.lease,'revision',{get(){return canvas.revision;}});
    });
    return result;
}
async function textService(page,replies,{held=false}={}){
    const calls=[],records=new Map();let release,seenPoll;
    const gate=new Promise(resolve=>release=resolve),polling=new Promise(resolve=>seenPoll=resolve);
    await page.route('**/api/canvas-llm-tasks**',async route=>{
        const request=route.request();
        if(request.method()==='POST'){
            const payload=request.postDataJSON(),target=payload.canvas_target;
            calls.push(payload);
            const record={id:payload.client_task_id,status:'succeeded',result:{text:replies[Math.min(calls.length-1,replies.length-1)]},
                canvas_binding:{version:3,canvas_id:payload.canvas_id,canvas_kind:'smart',source_node_id:target.source_node_id,target_node_id:target.target_node_id,submitted_revision:target.base_revision,graph_sha256:target.input_sha256,request_sha256:'a'.repeat(64)}};
            records.set(record.id,record);return route.fulfill({json:{...record,task_id:record.id}});
        }
        seenPoll();if(held)await gate;
        const id=new URL(request.url()).pathname.split('/').pop();return route.fulfill({json:records.get(id)});
    });
    return {calls,polling,release};
}

test('native ShadoxAI JSON import preserves typed media, prompt and remapped input links through reload and undo',async t=>{
    const {page,errors}=await setup(t);
    const source={data:{nodes:[
        {uuid:'original-text',type:'GENERATE_TEXT',nodeText:'故事文本',params:{prompt:'创作要求'},metaData:JSON.stringify({position:{x:100,y:100},width:240,height:240})},
        {uuid:'original-image',type:'GENERATE_IMAGE',params:{prompt:'<img onerror=alert(1)>电影画面',model:'picture',resolution:'2k',aspectRatio:'16:9'},prevNodeUuids:['original-text'],defaultAsset:{webUrl:'/test-image.svg',type:'IMAGE',width:320,height:240},metaData:JSON.stringify({position:{x:500,y:100}}),generatingTask:{id:'foreign-paid-task'}}
    ]}};
    await page.evaluate(async value=>{await importSmartWorkflowFile(new File([JSON.stringify(value)],'shadoxai-canvas.json',{type:'application/json'}));},source);
    const imported=await page.evaluate(()=>nodes.map(node=>({id:node.id,type:node.type,text:node.text,inputs:node.inputNodeIds,prompt:node.promptDraftText,foreign:node.generatingTask})));
    assert.equal(imported[0].type,'smart-prompt');assert.equal(imported[0].text,'故事文本');assert.notEqual(imported[0].id,'original-text');
    assert.deepEqual(imported[1].inputs,[imported[0].id]);assert.equal(imported[1].prompt,source.data.nodes[1].params.prompt);assert.equal(imported[1].foreign,undefined);
    assert.deepEqual(await page.evaluate(()=>({ratio:nodes[1].runSettings.ratio,resolution:nodes[1].runSettings.resolution})),{ratio:'wide',resolution:'2k'});
    assert.equal(await page.locator('#promptInput img').count(),0);
    await page.evaluate(()=>performUndo());assert.equal(await page.evaluate(()=>nodes.length),0);
    await page.evaluate(value=>insertSmartWorkflowIntoCanvas(value),source);await page.evaluate(()=>saveCanvas({force:true}));
    await page.reload();await page.waitForFunction(()=>nodes.length===2);
    assert.equal(await page.evaluate(()=>canvas.connections[0].from===nodes[0].id&&nodes[1].inputNodeIds[0]===nodes[0].id),true);assert.deepEqual(errors,[]);
});

test('text generation uses saved input receipts and updates the existing text node',async t=>{
    const {page,errors,record}=await setup(t),service=await textService(page,['电影剧本已生成']);
    await page.evaluate(()=>{const node=createPromptNode(200,150);node.text='原始内容';openShadoxAITextGeneration(node);});
    await page.getByRole('textbox',{name:'文本创作要求',exact:true}).fill('写一个电影开场');
    await page.locator('[data-native-generation-submit]').click();
    await page.waitForFunction(()=>nodes[0].text==='电影剧本已生成');
    assert.equal(service.calls.length,1);assert.equal(service.calls[0].provider_id,'writer');assert.equal(service.calls[0].model,'writer-model');
    assert.equal(service.calls[0].canvas_target.source_node_id,await page.evaluate(()=>nodes[0].id));
    await page.evaluate(()=>saveCanvas({force:true}));assert.equal(record.nodes[0].text,'电影剧本已生成');assert.ok(record.nodes[0].result_task_id);assert.deepEqual(errors,[]);
});

test('text generation captures current upstream references at submission rather than modal opening',async t=>{
    const {page,errors}=await setup(t),service=await textService(page,['新引用生成结果']);
    await page.evaluate(()=>{
        const source=createPromptNode(100,150,{select:false}),target=createPromptNode(440,150);source.text='打开时的引用';
        canvas.connections.push({from:source.id,to:target.id,kind:'input'});openShadoxAITextGeneration(target);
        source.text='提交时的引用';
    });
    await page.getByRole('textbox',{name:'文本创作要求',exact:true}).fill('依据最新输入创作');
    await page.locator('[data-native-generation-submit]').click();await page.waitForFunction(()=>nodes[1].text==='新引用生成结果');
    assert.match(service.calls[0].message,/提交时的引用/);assert.doesNotMatch(service.calls[0].message,/打开时的引用/);assert.deepEqual(errors,[]);
});

test('shared creation transport preserves explicit full-video sampling options and saved source binding',async t=>{
    const {page,errors}=await setup(t),service=await textService(page,[JSON.stringify({shots:[{duration:2,description:'片尾的蓝色画面'}]})]);
    await page.route('**/assets/coverage.mp4',route=>route.fulfill({path:path.resolve('tests/fixtures/shadoxai-audio-source.mp4'),contentType:'video/mp4'}));
    await page.evaluate(async()=>{
        const source=createNode(100,100,[{url:'/assets/coverage.mp4',kind:'video'}],{select:false}),target=createSmartStudioNode('storyboard',{x:500,y:300});
        canvas.connections.push({from:source.id,to:target.id,kind:'input'});
        await runShadoxAITextTask(target,{providerId:'writer',model:'writer-model',message:'解析全片镜头',videos:[source.images[0].url],videoSampling:'uniform',videoFrames:24},
            shots=>target.shots=shots,()=>true,shadoxaiStructuredShots);
    });
    assert.equal(service.calls.length,1);assert.equal(service.calls[0].video_sampling,'uniform');assert.equal(service.calls[0].video_frames,24);
    assert.deepEqual(service.calls[0].videos,['/assets/coverage.mp4']);assert.equal(await page.evaluate(()=>nodes[1].shots[0].description),'片尾的蓝色画面');assert.deepEqual(errors,[]);
});

test('storyboard generates shots, prepares assets and generates prompts through three durable tasks',async t=>{
    const {page,errors}=await setup(t);
    const shots=[{duration:4,description:'雨夜街道',size:'全景',movement:'推进'},{duration:6,description:'人物回头',size:'近景',movement:'固定'}];
    const service=await textService(page,[JSON.stringify({shots}),JSON.stringify({shots:shots.map((shot,index)=>({...shot,asset:'角色和街景 '+index}))}),JSON.stringify({shots:shots.map((shot,index)=>({...shot,prompt:'电影画面提示词 '+index}))})]);
    await page.evaluate(()=>openSmartStoryboard(createSmartStudioNode('storyboard',{x:400,y:250})));
    await page.getByRole('textbox',{name:'分镜故事剧本'}).fill('一个人在雨夜寻找旧友');await page.getByRole('spinbutton',{name:'分镜镜头数量'}).fill('2');
    await page.getByRole('button',{name:'自动拆分镜头'}).click();await page.waitForFunction(()=>nodes[0].shots.length===2);
    await page.getByRole('button',{name:'2 准备资产',exact:true}).click();await page.getByRole('button',{name:'生成资产说明',exact:true}).click();
    await page.waitForFunction(()=>nodes[0].shots[0].asset==='角色和街景 0');
    await page.getByRole('button',{name:'3 生成提示词',exact:true}).click();await page.getByRole('button',{name:'生成镜头提示词',exact:true}).click();
    await page.waitForFunction(()=>nodes[0].shots[0].prompt==='电影画面提示词 0');
    await page.getByRole('button',{name:'插入画布',exact:true}).click();
    const result=await page.evaluate(()=>({count:nodes.length,links:canvas.connections.length,text:nodes.slice(1).map(node=>node.text),shots:nodes[0].shots}));
    assert.equal(result.count,3);assert.equal(result.links,2);assert.deepEqual(result.text,['电影画面提示词 0','电影画面提示词 1']);assert.equal(result.shots[0].duration,4);assert.equal(result.shots[0].asset,'角色和街景 0');assert.equal(service.calls.length,3);assert.deepEqual(errors,[]);
});

for(const change of ['input','lease','delete'])test('text generation refuses delayed results after '+change,async t=>{
    const {page,errors}=await setup(t),service=await textService(page,['迟到的回复'],{held:true});
    await page.evaluate(()=>{const node=createPromptNode(200,150);node.text='保留文本';openShadoxAITextGeneration(node);});
    await page.getByRole('textbox',{name:'文本创作要求'}).fill('第一条创作要求');await page.locator('[data-native-generation-submit]').click();await service.polling;
    if(change==='input'){assert.equal(await page.getByRole('textbox',{name:'文本创作要求'}).getAttribute('aria-readonly'),'true');await page.evaluate(()=>{nodes[0].textGeneration.input='其他窗口的新创作要求';});}
    if(change==='lease')await page.evaluate(()=>MemberCanvasEdit.setEditable(false));
    if(change==='delete')await page.evaluate(()=>{window.removedTextNode=nodes[0];nodes=[];render();});
    service.release();
    await page.waitForFunction(()=>!shadoxaiTextJobs.has(window.removedTextNode||nodes[0]));
    assert.equal(await page.evaluate(()=>(window.removedTextNode||nodes[0]).text),'保留文本');assert.equal(service.calls.length,1);assert.equal(await page.evaluate(()=>(window.removedTextNode||nodes[0]).result_task_id),undefined);assert.deepEqual(errors,[]);
});

test('invalid storyboard reply preserves manually edited shots and reports a useful error',async t=>{
    const {page,errors}=await setup(t);await textService(page,['{"shots":[{"duration":-1,"description":"错误镜头"}]}']);
    await page.evaluate(()=>{const node=createSmartStudioNode('storyboard',{x:400,y:250});node.shots=[{duration:7,description:'已有镜头'}];openSmartStoryboard(node);});
    await page.getByRole('textbox',{name:'分镜故事剧本'}).fill('剧本');await page.getByRole('button',{name:'自动拆分镜头'}).click();
    await page.getByRole('status').filter({hasText:'镜头时长'}).waitFor();
    assert.deepEqual(await page.evaluate(()=>nodes[0].shots),[{duration:7,description:'已有镜头'}]);assert.deepEqual(errors,[]);
});

test('pin summary locates saved nodes and assistant uses pinned context then inserts its reply',async t=>{
    const {page,errors,record}=await setup(t),service=await textService(page,['以雨夜为主题的创作提示词']);
    await page.evaluate(()=>{const node=createPromptNode(120,160,{select:false});node.text='雨夜的街景';node.label='参考故事';node.pinned=true;clearSelection();render();});
    await page.getByRole('button',{name:'pin汇总',exact:true}).click();await page.getByRole('button',{name:'定位 参考故事',exact:true}).click();
    assert.equal(await page.evaluate(()=>selectedNode().label),'参考故事');
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.getByRole('textbox',{name:'助手创作要求'}).fill('写一段画面提示词');await page.getByRole('button',{name:'发送',exact:true}).click();
    await page.getByRole('button',{name:'插入文本节点',exact:true}).waitFor({timeout:5000}).catch(async error=>{throw new Error(error.message+'; assistant: '+await page.locator('#shadoxaiAssistantPanel').innerText()+'; requests: '+service.calls.length+'; errors: '+errors.join('; '));});
    assert.match(service.calls[0].message,/写一段画面提示词/);assert.match(service.calls[0].message,/雨夜的街景/);
    await page.getByRole('button',{name:'插入文本节点',exact:true}).click();
    assert.equal(await page.evaluate(()=>nodes[1].text),'以雨夜为主题的创作提示词');
    await page.evaluate(()=>saveCanvas({force:true}));assert.equal(record.nodes[0].pinned,true);assert.deepEqual(record.nodes[0].assistantMessages.map(m=>m.role),['user','assistant','status']);assert.deepEqual(errors,[]);
});

test('image canvas defers the native runtime until a video player is needed',async t=>{
    const {page,errors}=await fixture(t,'smart',false),requests=[];page.on('request',request=>requests.push(new URL(request.url()).pathname));
    const initial=await page.evaluate(()=>performance.getEntriesByType('resource').map(item=>new URL(item.name).pathname));assert.equal(initial.includes('/static/vendor/shadoxai/editors.js'),false);
    await page.route('**/native.webm',route=>route.fulfill({path:path.resolve('tests/fixtures/smart-preview.webm'),contentType:'video/webm'}));
    await page.evaluate(()=>createNode(200,160,[{url:'/native.webm',kind:'video',natural_w:320,natural_h:240}],{select:false}));
    await page.locator('.shadoxai-inline-video').waitFor();
    assert.equal(requests.filter(path=>path==='/static/vendor/shadoxai/editors.js').length,1);assert.deepEqual(errors,[]);
});

test('native image thumbnails load on the canvas and in the node list while the full viewer keeps the original',async t=>{
    const {page,errors}=await fixture(t,'smart',false),calls=[];
    const svg='<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#90acb0"/></svg>';
    await page.route('**/api/download-output?**',route=>{const url=new URL(route.request().url()).searchParams.get('url');calls.push(url);return route.fulfill({contentType:'image/svg+xml',body:svg});});
    await page.evaluate(()=>{
        insertSmartWorkflowIntoCanvas({nodes:[{uuid:'native-image',type:'BASE_IMAGE',defaultAsset:{type:'IMAGE',webUrl:'/static/img/original.png',thumbnailWebUrl:'/static/img/thumbnail.webp',width:320,height:180}}]});
        nodes[0].x=650;nodes[0].y=180;render();
    });
    await page.waitForFunction(()=>document.querySelector('.image-node img')?.naturalWidth>0);
    assert.ok(calls.some(url=>url.endsWith('/static/img/thumbnail.webp')));assert.equal(calls.some(url=>url.endsWith('/static/img/original.png')),false);
    const urls=await page.evaluate(()=>({preview:smartMediaPreviewUrl(nodes[0].images[0],768),large:smartMediaPreviewUrl(nodes[0].images[0],2048),raw:nodes[0].images[0].url}));
    assert.match(urls.preview,/thumbnail/);assert.match(urls.large,/original/);assert.equal(urls.raw,'https://pixmax-prod.oss-accelerate.aliyuncs.com/static/img/original.png');
    await page.getByRole('button',{name:'画布目录',exact:true}).click();await page.getByRole('tab',{name:'节点',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('[data-node-row] img')?.naturalWidth>0);
    assert.equal(calls.some(url=>url.endsWith('/static/img/original.png')),false);
    await page.evaluate(()=>openImageEditor(nodes[0].id));await page.waitForFunction(()=>smartImageEditor.state.ready);
    assert.ok(calls.some(url=>url.endsWith('/static/img/original.png')));assert.deepEqual(errors,[]);
});

test('native inline video uses its preview stream and image poster while retaining the original source',async t=>{
    const {page,errors}=await fixture(t,'smart',false),calls=[];
    await page.route('**/api/download-output?**',route=>{
        const url=new URL(route.request().url()).searchParams.get('url');calls.push(url);
        if(url.endsWith('.jpg'))return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#5a7875"/></svg>'});
        return route.fulfill({path:path.resolve('tests/fixtures/smart-preview.webm'),contentType:'video/webm'});
    });
    await page.evaluate(()=>{
        insertSmartWorkflowIntoCanvas({nodes:[{uuid:'clip',type:'BASE_VIDEO',defaultAsset:{fileType:'VIDEO',webUrl:'/static/video/original.webm',thumbnailWebUrl:'/static/video/poster.jpg',thumbnailVideoWebUrl:'/static/video/preview.webm',width:320,height:180}}]});
        nodes[0].x=650;nodes[0].y=180;render();
    });
    await page.locator('.shadoxai-inline-video').waitFor();
    const source=await page.locator('.shadoxai-inline-video').getAttribute('src'),poster=await page.locator('.shadoxai-player-mount').getAttribute('data-poster');
    assert.ok(new URL(source,page.url()).searchParams.get('url').endsWith('/static/video/preview.webm'));assert.ok(new URL(poster,page.url()).searchParams.get('url').endsWith('/static/video/poster.jpg'));
    assert.equal(await page.evaluate(()=>nodes[0].images[0].url),'https://pixmax-prod.oss-accelerate.aliyuncs.com/static/video/original.webm');
    await page.locator('.shadoxai-player-mount .play-toggle').click();await page.waitForFunction(()=>!document.querySelector('.shadoxai-inline-video').paused);
    assert.ok(calls.some(url=>url.endsWith('/static/video/poster.jpg')));assert.deepEqual(errors,[]);
});

test('video card can be selected before the runtime loads and native playback still works afterwards',async t=>{
    const {page,errors}=await fixture(t,'smart',false);let release,loading;
    const gate=new Promise(resolve=>release=resolve),requested=new Promise(resolve=>loading=resolve);
    await page.route('**/static/vendor/shadoxai/editors.js',async route=>{loading();await gate;return route.fallback();});
    await page.route('**/loading.webm',route=>route.fulfill({path:path.resolve('tests/fixtures/smart-preview.webm'),contentType:'video/webm'}));
    await page.evaluate(()=>{createNode(200,160,[{url:'/loading.webm',kind:'video',natural_w:320,natural_h:240}],{select:false});clearSelection();render();});
    await requested;await page.locator('.node-body').click();
    assert.equal(await page.evaluate(()=>smartSelection.nodeId===nodes[0].id),true);
    assert.equal(await page.locator('#imageEditModal').isVisible(),false);
    release();await page.locator('.shadoxai-inline-video').waitFor();
    await page.locator('.shadoxai-player-mount .play-toggle').click();
    await page.waitForFunction(()=>!document.querySelector('.shadoxai-inline-video').paused);assert.deepEqual(errors,[]);
});

test('assistant refuses a delayed reply after a pinned reference changes',async t=>{
    const {page,errors}=await setup(t),service=await textService(page,['失效的创意'],{held:true});
    await page.evaluate(()=>{const reference=createPromptNode(100,120,{select:false});reference.pinned=true;reference.text='参考内容';const owner=createPromptNode(440,120);owner.text='我的要求';openShadoxAIAssistant();});
    await page.getByRole('textbox',{name:'助手创作要求'}).fill('依据参考写一个故事');await page.getByRole('button',{name:'发送',exact:true}).click();await service.polling;
    await page.evaluate(()=>nodes[0].text='已修改参考');service.release();
    await page.waitForFunction(()=>!shadoxaiTextJobs.has(nodes[1]));
    assert.deepEqual(await page.evaluate(()=>nodes[1].assistantMessages.map(m=>m.role)),['user','status']);assert.equal(await page.getByRole('button',{name:'插入文本节点',exact:true}).count(),0);assert.equal(service.calls.length,1);assert.deepEqual(errors,[]);
});
test('assistant plans connected storyboard lanes and keeps paid media behind the execution gate',async t=>{
    const {page,errors}=await setup(t);
    const calls=['text','image','video'].map((type,stage_col)=>({tool:'create_node',args:{temp_id:type,type,title:'镜一 '+type,prompt:'海岸日出',stage_col,lane_row:0}}));
    calls.push({tool:'connect_nodes',args:{source_id:'text',source_port:'text_out',target_id:'image',target_port:'prompt'}},
        {tool:'connect_nodes',args:{source_id:'image',source_port:'image_out',target_id:'video',target_port:'start_frame'}},
        {tool:'batch_run_subgraph',args:{root_node_ids:['text'],target_node_ids:['video']}});
    const service=await textService(page,[JSON.stringify(calls)]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();
    await page.locator('[data-agent-mode]').click();
    await page.getByRole('textbox',{name:'助手创作要求'}).fill('生成一个海岸日出分镜');
    await page.getByRole('button',{name:'发送',exact:true}).click();
    await page.locator('[data-agent-apply]').waitFor();
    assert.equal(await page.evaluate(()=>nodes.filter(n=>n.agentOwner).length),0);
    await page.locator('[data-agent-apply]').click();
    await page.waitForFunction(()=>nodes.filter(n=>n.agentOwner).length===3);
    assert.equal(service.calls[0].agent_plan,true);
    const graph=await page.evaluate(()=>({positions:nodes.filter(n=>n.agentOwner).map(n=>[n.x,n.y,nodeRect(n).width]),edges:canvas.connections.filter(e=>e.kind==='input').length}));
    assert.equal(graph.edges,2);for(const i of [1,2])assert.equal(graph.positions[i][0]-graph.positions[i-1][0]-graph.positions[i-1][2],140);
    assert.deepEqual(errors,[]);
});
test('Agent reads the active catalog and topology, validates model settings and permits image-to-image before fan-out',async t=>{
    const {page}=await setup(t);
    const result=await page.evaluate(()=>{
        apiProviders.push({id:'media',has_key:true,enabled:true,image_models:['still'],video_models:['motion'],model_policies:{'video:motion':{duration_min:2,duration_max:5}}});
        const owner=createPromptNode(0,0),refs=[owner];
        const make=(id,type,col,row=0)=>({tool:'create_node',args:{temp_id:id,type,title:id,prompt:'product',model_id:type==='image'?'still':'motion',lane_row:row,stage_col:col}});
        const link=(a,b,port)=>({tool:'connect_nodes',args:{source_id:a,target_id:b,source_port:'image_out',target_port:port}});
        const invalid=make('bad','video',0);invalid.args.params={duration:99};
        let rejected=false;try{CanvasAgentTools.apply(owner,[invalid],refs,true);}catch{rejected=true;}
        const ops=[make('base','image',0),make('edit','image',1),...Array.from({length:3},(_,i)=>make('video'+i,'video',2,i)),link('base','edit','image_ref'),...Array.from({length:3},(_,i)=>link('edit','video'+i,'start_frame'))];
        CanvasAgentTools.apply(owner,ops,refs);
        const ctx=CanvasAgentContext.read(owner);
        const detail=CanvasAgentContext.readers.get_model_schema(owner,{kind:'video',model_id:'motion',provider_id:'media'});
        const n=nodes.find(n=>n.label==='base');n.images=[{url:'/output/base.png',kind:'image'}];
        const image=nodes.find(n=>n.label==='edit'),input=defaultReferenceImagesFor(image);
        return {rejected,models:ctx.models.flatMap(p=>p.video),edges:ctx.edges.filter(e=>e.source_port==='image_out').length,
            range:detail.policy.duration_max,input:input.map(m=>m.url),selected:image.runSettings.model,views:ctx.nodes.length};
    });
    assert.deepEqual(result,{rejected:true,models:['motion'],edges:4,range:5,input:['/output/base.png'],selected:'still',views:6});
});

test('Agent reloads a pending approval and refuses to overwrite manual edits or apply a cancelled plan',async t=>{
    const {page}=await setup(t);
    const call={tool:'create_node',args:{temp_id:'script',type:'text',title:'分镜',prompt:'晨光',lane_row:0,stage_col:0}};
    await textService(page,[JSON.stringify([call])]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();
    await page.locator('[data-agent-mode]').click();
    await page.locator('[data-assistant-input]').fill('仅创建分镜文本');
    await page.locator('[data-assistant-send]').click();
    await page.locator('[data-agent-apply]').waitFor();
    await page.evaluate(()=>saveCanvas({force:true}));await page.reload();await page.waitForFunction(()=>canvas?.id==='canvas-test');
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-agent-apply]').waitFor();await page.evaluate(()=>nodes.find(n=>n.agentDraft).text='手动改写');
    await page.locator('[data-agent-apply]').click();
    await page.locator('#shadoxaiAssistantPanel footer [role=status]').filter({hasText:'重新规划'}).waitFor();
    await page.locator('[data-task-expand]').click();
    await page.locator('[data-agent-cancel]').click();
    assert.deepEqual(await page.evaluate(()=>[nodes.length,nodes.find(n=>n.agentDraft).agentDraft.state]),[1,'CANCELLED']);
});
test('read-only model lookup returns observations without approval or generation',async t=>{
    const {page,requests}=await setup(t);
    await textService(page,[JSON.stringify([{tool:'list_models',args:{}}]),JSON.stringify([{tool:'answer_user',args:{text:'当前可使用 writer-model。'}}])]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-assistant-input]').fill('列出可用模型');await page.locator('[data-assistant-send]').click();
    await page.waitForFunction(()=>nodes.some(n=>n.agentDraft?.state==='COMPLETED'));
    const data=await page.evaluate(()=>nodes.find(n=>n.agentDraft).agentObservations.queries[0]);
    assert.equal(data.tool,'list_models');assert.ok(data.value[0].chat.includes('writer-model'));
    assert.equal(await page.locator('[data-agent-preview]').isVisible(),false);
});
test('destructive tools validate scope, preview without mutation and clean native input edges on approval',async t=>{
    const {page}=await setup(t);
    const values=await page.evaluate(()=>{
        const owner=createPromptNode(0,0),other=createPromptNode(50,50);
        const create=(id,row)=>({tool:'create_node',args:{temp_id:id,type:'text',title:id,prompt:'script',lane_row:row,stage_col:0}});
        CanvasAgentTools.apply(owner,[create('a',0),create('b',1)],[owner]);
        const [a,b]=nodes.filter(n=>n.agentOwner===owner.id);
        connectInputNode(a.id,b.id);
        const detach={tool:'disconnect_nodes',args:{source_id:a.id,target_id:b.id}};
        const move={tool:'move_node',args:{node_id:a.id,x:700,y:300}};
        CanvasAgentTools.apply(owner,[detach,move],[owner],true);const before=canvas.connections.length;
        CanvasAgentTools.apply(owner,[detach,move],[owner]);const after=canvas.connections.length;
        let denied=false;try{CanvasAgentTools.apply(owner,[{tool:'delete_node',args:{node_id:other.id}}],[owner]);}catch{denied=true;}
        CanvasAgentTools.apply(owner,[{tool:'delete_node',args:{node_id:b.id}}],[owner]);
        return [before,after,denied,b.inputNodeIds.length,a.x,nodes.includes(other),nodes.includes(b)];
    });
    assert.deepEqual(values,[1,0,true,0,700,true,false]);
});
test('video request continues from scene lookup to a video plan using the existing still',async t=>{
    const {page}=await setup(t);
    const source=await page.evaluate(()=>{
        apiProviders.push({id:'volcengine',has_key:true,video_models:['doubao-seedance-2-0-mini-260615']});
        const n=createNode(80,80,[{kind:'image',name:'镜头2.png',url:'/output/scene2.png'}],{select:false});
        n.label='镜头2 总统办公室吃汉堡';clearSelection();return n.id;
    });
    const service=await textService(page,[JSON.stringify([{tool:'get_node_detail',args:{node_id:source}}]),JSON.stringify([
        {tool:'create_node',args:{temp_id:'clip',type:'video',title:'镜头2 视频',prompt:'秘书推门而入',model_id:'doubao-seedance-2-0-mini-260615',provider_id:'volcengine',lane_row:1,stage_col:2}},
        {tool:'connect_nodes',args:{source_id:source,source_port:'image_out',target_id:'clip',target_port:'start_frame'}},
        {tool:'batch_run_subgraph',args:{root_node_ids:['clip'],target_node_ids:['clip']}}
    ])]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-assistant-input]').fill('总统办公室吃汉堡那一段，用seedancemini制作一段视频');
    await page.locator('[data-assistant-send]').click();await page.waitForFunction(()=>nodes.some(n=>n.agentDraft?.state==='WAITING_APPROVAL'));
    assert.equal(service.calls.length,2);assert.match(service.calls[1].agent_rounds[0][0].output,/scene2.png/);
    assert.equal(await page.locator('.assistant-tool-trace[open]').count(),0);
    assert.equal(await page.locator('[data-assistant-insert]').count(),0);
    await page.locator('[data-agent-apply]').click();
    await page.waitForFunction(()=>canvas.connections.some(e=>e.target_port==='image_ref'));
    assert.equal(await page.evaluate(()=>canvas.connections.find(e=>e.target_port==='image_ref').from),source);
    assert.equal(await page.evaluate(()=>nodes.find(n=>n.generationKind==='video').runSettings.videoReferenceMode),'referToVideo');
});
test('missing second planning round resumes its original ID after saved asset metadata normalization',async t=>{
    const {page}=await setup(t),id='canvas_llm_secondround0001';
    const service=await textService(page,[JSON.stringify([{tool:'answer_user',args:{text:'已读取镜头。'}}])]);
    await page.route('**/api/canvas-llm-tasks/'+id,route=>service.calls.length?route.fallback():route.fulfill({status:404,json:{detail:{code:'llm_task_not_found'}}}));
    await page.evaluate(id=>{
        const owner=createPromptNode(0,0),asset='ast_'+'a'.repeat(32);
        const img=createNode(300,0,[{url:'/assets/cloud/'+asset+'/still.png',kind:'image'}],{select:false});
        owner.agentDraft={id,state:'PLANNING',round:2,goal:'继续规划',model:{providerId:'writer',model:'writer-model'},readNodeIds:[img.id]};
        owner.agentDraft.baseline=CanvasAgentContext.baseline(owner);
        owner.agentDraft.baseline.nodes.find(n=>n.id===img.id).media[0].media_asset_id=asset;
    },id);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.getByRole('button',{name:'恢复原计划',exact:true}).click();
    await page.getByRole('button',{name:'继续原规划',exact:true}).waitFor();assert.equal(service.calls.length,0);
    await page.getByRole('button',{name:'继续原规划',exact:true}).click();
    await page.waitForFunction(()=>nodes.some(n=>n.agentDraft?.state==='COMPLETED'));
    assert.deepEqual(service.calls.map(c=>c.client_task_id),[id]);
});

for(const agent of [false,true])test('assistant locks Enter and stops an active '+(agent?'plan':'chat'),async t=>{
    const {page,errors}=await setup(t);
    const service=await textService(page,[agent?JSON.stringify([{tool:'answer_user',args:{text:'晚到回复'}}]):'晚到回复'],{held:true});
    let cancellations=0;
    await page.route('**/api/canvas-llm-tasks/*/cancel',route=>{cancellations++;return route.fulfill({json:{status:'cancelled'}});});
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();
    if(agent)await page.locator('[data-agent-mode]').click();
    const field=page.locator('[data-assistant-input]');
    await field.fill('检查参考素材');await field.press('Enter');await field.press('Enter');
    await service.polling;
    const runtime=page.locator('.assistant-runtime').last();
    assert.equal(await runtime.locator('.icon-running').count(),1);
    await page.waitForFunction(()=>parseFloat(document.querySelector('.assistant-runtime time').textContent)>0);
    await page.getByRole('button',{name:'停止',exact:true}).click();service.release();
    await page.getByText('已手动停止',{exact:true}).waitFor();
    await page.waitForFunction(()=>!shadoxaiTextJobs.has(nodes.find(n=>n.assistantMessages)));
    assert.equal(cancellations,1);assert.equal(service.calls.length,1);
    assert.equal(await page.locator('.shadoxai-assistant-user').count(),1);
    assert.equal(await page.getByText('晚到回复',{exact:true}).count(),0);
    assert.deepEqual(errors,[]);
});

test('tool traces show running, allow retry on error and focus the recovered node inline',async t=>{
    const {page,errors}=await setup(t);
    const id=await page.evaluate(()=>{
        const node=createPromptNode(100,120);node.label='参考人物';return node.id;
    });
    const read=node_id=>JSON.stringify([{tool:'get_node_detail',args:{node_id}}]);
    await textService(page,[read('missing-node'),read(id),JSON.stringify([{tool:'answer_user',args:{text:'已找到参考人物'}}])]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();
    await page.locator('[data-agent-mode]').click();
    await page.evaluate(()=>{
        window.traceStates=[];
        new MutationObserver(()=>{
            for(const el of document.querySelectorAll('.assistant-tool-trace'))traceStates.push(el.className);
        }).observe(document.querySelector('.shadoxai-assistant-messages'),{childList:true,subtree:true});
    });
    await page.locator('[data-assistant-input]').fill('读取参考人物');
    await page.locator('[data-assistant-input]').press('Enter');
    await page.locator('.assistant-tool-trace.is-error [data-trace-retry]').click();
    await page.getByText('已找到参考人物',{exact:true}).waitFor();
    const focus=page.locator('.assistant-tool-trace.is-done summary [data-agent-focus]').last();
    await page.locator('.assistant-reads > summary').last().click();
    await focus.click();assert.equal(await focus.getAttribute('data-agent-focus'),id);
    assert.deepEqual(await page.evaluate(()=>['is-running','is-error','is-done'].map(state=>traceStates.some(name=>name.includes(state)))),[true,true,true]);
    assert.deepEqual(errors,[]);
});

test('one shared image root is connected to all three requested video targets before approval',async t=>{
    const {page}=await setup(t);
    const rows=['image','video','video','video'];
    const calls=rows.map((type,i)=>({tool:'create_node',args:{temp_id:'n'+i,type,title:'镜头'+i,prompt:'机械表细节',lane_row:i,stage_col:type==='image'?1:2}}));
    calls.push({tool:'batch_run_subgraph',args:{root_node_ids:['n0'],target_node_ids:['n1','n2','n3']}});
    await textService(page,[JSON.stringify(calls)]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();
    await page.locator('[data-agent-mode]').click();
    await page.locator('[data-assistant-input]').fill('生成一张机械表主视觉，再生成三个运镜视频');
    await page.locator('[data-assistant-send]').click();
    await page.waitForFunction(()=>nodes.some(n=>n.agentDraft?.state==='WAITING_APPROVAL'));
    const edges=await page.evaluate(()=>nodes.find(n=>n.agentDraft).agentDraft.calls.filter(c=>c.tool==='connect_nodes').map(c=>[c.args.source_id,c.args.target_id,c.args.target_port]));
    assert.deepEqual(edges,['n1','n2','n3'].map(id=>['n0',id,'image_ref']));
});

test('a text-only agent answer reuses the existing assistant when nothing is selected',async t=>{
    const {page}=await setup(t);
    await page.evaluate(()=>{
        createPromptNode(0,0,{select:false}).label='创作助手';
        createPromptNode(420,0,{select:false}).label='深海遗迹';
        clearSelection();
    });
    await textService(page,[JSON.stringify([{tool:'answer_user',args:{text:'沉钟、无光之城、潮下遗迹'}}])]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-assistant-input]').fill('只用文字建议三个片名');await page.locator('[data-assistant-send]').click();
    await page.getByText('沉钟、无光之城、潮下遗迹',{exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(()=>nodes.map(n=>n.label)),['创作助手','深海遗迹']);
});

test('video plans accept adaptive aspect only when the selected model advertises it',async t=>{
    const {page}=await setup(t);
    const validation=await page.evaluate(()=>{
        const owner=createPromptNode(0,0,{select:false});
        apiProviders.push({id:'volcengine',has_key:true,video_models:['adaptive-model','fixed-model']});
        CanvasAgentContext.modelSchema=(_provider,_kind,model)=>({aspect_ratio:model==='adaptive-model'?['adaptive','16:9']:['16:9']});
        const check=model=>CanvasAgentTools.apply(owner,[{tool:'create_node',args:{temp_id:'v',type:'video',title:'测试',prompt:'机械表',lane_row:0,stage_col:2,model_id:model,provider_id:'volcengine',params:{aspect_ratio:'adaptive'}}}],[],true);
        check('adaptive-model');
        try{check('fixed-model');return '';}catch(e){return e.message;}
    });
    assert.match(validation,/画幅/);
});

test('a delivered image receipt dispatches all three video references on the original quote',async t=>{
    const {page,submissions}=await require('./helpers/shadoxai-batch.cjs').setup(t,{completed:true});
    await page.route('**/batch-preview',route=>route.fulfill({json:{prepared:route.request().postDataJSON().items.map(i=>({nodeId:i.node_id,credit_estimate:{status:'estimated',credits:10}})),skipped:[],estimated_credits:String(10*route.request().postDataJSON().items.length),unknownCount:0}}));
    await page.route('**/generation-preview',route=>route.fulfill({json:{credit_estimate:{status:'estimated',credits:'10'}}}));
    await page.route('**/api/account/credits?*',route=>route.fulfill({json:{wallet:{availableBalance:100}}}));
    const states=await page.evaluate(async()=>{
        const [owner,image,video]=nodes;owner.agentFrame=batchFrame.id;image.agentOwner=owner.id;
        const clips=[video,...['pan','tilt'].map(id=>({...structuredClone(video),id}))];nodes.push(...clips.slice(1));
        for(const n of clips){n.agentOwner=owner.id;connectInputNode(image.id,n.id);}
        render();
        CanvasDagRunner.progress=async(id,kind)=>{
            if(kind!=='image')return;
            const record=await (await CanvasApi.getCanvasImageTaskRequest(id)).json();
            image.images=record.result.images.map(url=>({url,kind:'image'}));
        };
        const quote=await CanvasDagRunner.quote(owner);
        await CanvasDagRunner.run(owner,quote,()=>true,()=>{});
        return [image,...clips].map(n=>[n.agentState,n.agentError]);
    });
    assert.ok(states.every(([state])=>state==='succeeded'),JSON.stringify(states));
    assert.equal(submissions.length,4);
    assert.ok(submissions.slice(1).every(v=>v.images[0].url==='/output/generated-image.png'));
});

test('a referenced empty image joins the approved video batch and canvas index includes text previews',async t=>{
    const {page}=await setup(t);
    const value=await page.evaluate(()=>{
        const owner=createPromptNode(0,0,{select:false}),up=createNode(0,300,[],{generationKind:'image',select:false});
        up.promptDraftText='雨夜'.repeat(80);
        const index=CanvasAgentContext.readers.get_canvas(owner).index.find(row=>row[0]===up.id);
        const calls=[
            {tool:'create_node',args:{type:'video',temp_id:'v',title:'视频',prompt:'雨夜',lane_row:0,stage_col:2}},
            {tool:'connect_nodes',args:{source_id:up.id,target_id:'v',source_port:'image_out',target_port:'image_ref'}},
            {tool:'batch_run_subgraph',args:{root_node_ids:[up.id],target_node_ids:['v']}}
        ];
        CanvasAgentTools.apply(owner,calls,[up],true);
        const previewOwner=up.agentOwner;
        CanvasAgentTools.apply(owner,calls,[up]);
        return [index[3],Boolean(previewOwner),up.frameId===owner.agentFrame,CanvasDagRunner.graph(owner).items.map(n=>n.generationKind).sort()];
    });
    assert.deepEqual(value,['雨夜'.repeat(50),false,true,['image','video']]);
});

test('a same-price prompt edit after DAG approval cannot dispatch a video',async t=>{
    const {page,submissions}=await require('./helpers/shadoxai-batch.cjs').setup(t,{completed:true});
    await page.route('**/batch-preview',route=>route.fulfill({json:{prepared:route.request().postDataJSON().items.map(i=>({nodeId:i.node_id,credit_estimate:{status:'estimated',credits:10}})),skipped:[],estimated_credits:String(10*route.request().postDataJSON().items.length),unknownCount:0}}));
    await page.route('**/api/account/credits?*',route=>route.fulfill({json:{wallet:{availableBalance:100}}}));
    const error=await page.evaluate(async()=>{
        const [owner,,video]=nodes;owner.agentFrame=batchFrame.id;video.agentOwner=owner.id;
        const quote=await CanvasDagRunner.quote(owner);
        video.promptDraftText='手动改动后的提示词';
        await CanvasDagRunner.run(owner,quote,()=>true,()=>{});
        return video.agentError;
    });
    assert.match(error,/重新预估/);assert.equal(submissions.length,0);
});

for(const outcome of ['text','empty','unavailable'])test('completed batch summary stays in the sidebar: '+outcome,async t=>{
    const {page,errors}=await setup(t);
    const service=await textService(page,[outcome==='empty'?'':'机械表主视觉已交付。']);
    if(outcome==='unavailable')await page.route('**/api/canvas-llm-tasks',route=>route.fulfill({status:503,json:{detail:'模拟服务不可用'}}));
    const before=await page.evaluate(()=>{
        const owner=createPromptNode(0,0);
        const image=createNode(420,0,[],{select:false,generationKind:'image'});
        image.label='机械表主视觉';image.agentOwner=owner.id;image.agentState='ready';
        image.images=[{url:'/output/previous.png',kind:'image'}];
        const frame=ShadoxAICanvasFrames.create([image.id],{label:'分镜',skipUndo:true,select:false,allowSingle:true});
        owner.agentFrame=frame.id;owner.assistantMessages=[];owner.agentDraft={state:'READY',goal:'生成主视觉',events:[],model:{model:'writer-model',providerId:'writer'}};
        CanvasDagRunner.quote=async()=>({prices:new Map([[image.id,10]]),total:10,frame,queue_order:[image.id]});
        CanvasDagRunner.run=async()=>{
            window.summaryTestRuns=(window.summaryTestRuns||0)+1;
            image.images.push({url:'/output/watch.png',kind:'image',run:{canvasTaskId:'watch-task'}});
            frame.agentExecution={[image.id]:{task_id:'watch-task'}};image.agentState='succeeded';
        };
        focusShadoxAINode(owner);
        return nodes.map(n=>n.id);
    });
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-estimate]').click();await page.locator('[data-run]').click();
    const text=page.locator('.shadoxai-assistant-messages article').filter({hasText:outcome==='text'?'机械表主视觉已交付。':'本次新增 1 个产物'});
    await text.waitFor();
    if(outcome!=='text')assert.match(await text.innerText(),/已完成 机械表主视觉。本次新增 1 个产物，耗时 \d+\.\d 秒/);
    if(outcome!=='unavailable'){
        assert.equal(service.calls.length,1);assert.equal(service.calls[0].agent_plan,true);
        assert.match(service.calls[0].completed_summary,/本次新增 1 个产物/);
    }
    const result=page.locator('[data-delivery]');await result.waitFor();
    const beforeClick=service.calls.length;await result.click();assert.match(await page.locator('[data-agent-overlay]').textContent(),/媒体已交付/);assert.equal(service.calls.length,beforeClick);assert.equal(await page.evaluate(()=>window.summaryTestRuns),1);
    const states=await page.evaluate(()=>{const d=nodes.find(n=>n.agentDraft).agentDraft;return [d.media_delivery_status,d.sidebar_summary_status];});
    assert.deepEqual(states,['delivered',outcome==='text'?'succeeded':'error']);
    if(outcome==='unavailable')await page.getByText('侧栏收尾异常（产物已保存）',{exact:true}).waitFor();
    const saved=await page.evaluate(()=>({ids:nodes.map(n=>n.id),state:nodes.find(n=>n.agentDraft).agentDraft.state}));
    assert.deepEqual(saved,{ids:before,state:'COMPLETED'});
    assert.equal(await page.locator('[data-assistant-insert]').count(),0);assert.deepEqual(errors,[]);
});

test('a duplicate wiring plan returns to the shot edit on its owning assistant',async t=>{
    const {page}=await setup(t);
    const ids=await page.evaluate(()=>{
        const owner=createPromptNode(0,0,{select:false}),other=createPromptNode(0,300,{select:false});
        owner.label=other.label='创作助手';other.agentDraft={state:'PLANNING',goal:'旧计划'};
        const text=createPromptNode(420,0,{select:false}),image=createNode(840,0,[],{generationKind:'image',select:false});
        for(const n of [text,image])n.agentOwner=owner.id;
        connectInputNode(text.id,image.id);
        Object.assign(canvas.connections.find(e=>e.from===text.id&&e.to===image.id),{source_port:'text_out',target_port:'prompt'});
        owner.agentFrame=ShadoxAICanvasFrames.create([text.id,image.id],{select:false}).id;
        clearSelection();return {owner:owner.id,text:text.id,image:image.id};
    });
    const service=await textService(page,[
        JSON.stringify([{tool:'connect_nodes',args:{source_id:ids.text,target_id:ids.image,source_port:'text_out',target_port:'prompt'}}]),
        JSON.stringify([{tool:'update_node',args:{node_id:ids.image,prompt:'海岸出现怪兽'}}])
    ]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-assistant-input]').fill('海岸出现怪兽');await page.locator('[data-assistant-send]').click();
    await page.waitForFunction(id=>nodes.find(n=>n.id===id).agentDraft?.state==='WAITING_APPROVAL',ids.owner);
    assert.match(service.calls[1].agent_rounds[0][0].output,/already_connected/);
    assert.deepEqual(await page.evaluate(id=>nodes.find(n=>n.id===id).agentDraft.calls.map(c=>c.tool),ids.owner),['update_node']);
});

test('two consecutive duplicate wiring rounds finish with a clarification',async t=>{
    const {page}=await setup(t);
    const args=await page.evaluate(()=>{
        const owner=createPromptNode(0,0,{select:false}),script=createPromptNode(420,0,{select:false});
        owner.label='创作助手';
        const image=createNode(840,0,[],{generationKind:'image',select:false});
        script.agentOwner=image.agentOwner=owner.id;
        connectInputNode(script.id,image.id);
        Object.assign(canvas.connections.find(e=>e.from===script.id&&e.to===image.id),{source_port:'text_out',target_port:'prompt'});
        clearSelection();
        return {source_id:script.id,source_port:'text_out',target_id:image.id,target_port:'prompt'};
    });
    const reply=JSON.stringify([{tool:'connect_nodes',args}]);
    const service=await textService(page,[reply,reply]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-assistant-input]').fill('连接画面');await page.locator('[data-assistant-send]').click();
    await page.getByText('这些连线已经存在。请指定要修改的镜头和画面内容。',{exact:true}).waitFor();
    assert.equal(service.calls.length,2);
});

test('moving the sibling video during planning preserves the image-only approval',async t=>{
    const {page}=await setup(t);
    const imageId=await page.evaluate(()=>{
        const owner=createPromptNode(0,0),image=createNode(400,0,[],{select:false,generationKind:'image'}),video=createNode(800,0,[],{select:false,generationKind:'video'});
        owner.label='创作助手';image.agentOwner=video.agentOwner=owner.id;
        clearSelection();return image.id;
    });
    const service=await textService(page,[JSON.stringify([{tool:'batch_run_subgraph',args:{root_node_ids:[imageId],target_node_ids:[imageId]}}])],{held:true});
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-assistant-input]').fill('先实现图片分镜');await page.locator('[data-assistant-send]').click();
    await service.polling;
    const moveMatches=await page.evaluate(()=>{
        const owner=nodes.find(n=>n.agentDraft),video=nodes.find(n=>n.generationKind==='video');
        video.x+=8;video.y-=31;
        return CanvasAgentContext.matchesBaseline(owner.agentDraft.baseline,owner,[{tool:'move_node',args:{node_id:video.id}}]);
    });
    assert.equal(moveMatches,false);service.release();
    await page.waitForFunction(()=>nodes.some(n=>n.agentDraft?.state==='WAITING_APPROVAL'));
    assert.equal(service.calls.length,1);
});

test('reshoot drawer reserves a clear column and fits all versions inside the shot frame',async t=>{
    const {page}=await setup(t);
    const metrics=await page.evaluate(()=>{
        const source=createNode(800,300,[],{select:false,generationKind:'video'}),still=createNode(400,300,[],{select:false,generationKind:'image'}),script=createPromptNode(0,300,{select:false});
        const frame=ShadoxAICanvasFrames.create([script.id,still.id,source.id],{select:false});
        const origin=nodeRect(source),x=source.x+origin.width+140;
        const blocker=createPromptNode(x,300,{select:false});
        const group=[1,2,3].map(i=>{const n=createNode(x,300,[],{select:false,generationKind:'video'});n.segmentReshoot={schemaVersion:1,source:{nodeId:source.id}};return n;});
        ShadoxAICanvasFrames.arrangeVersions(source);const folded=group.map(n=>({...nodeRect(n)}));
        ShadoxAICanvasFrames.arrangeVersions(source,true,group[1]);
        const expanded=group.map(n=>({...nodeRect(n)})),bounds=ShadoxAICanvasFrames.rect(frame);
        return {x,folded,expanded,bottom:blocker.y+nodeRect(blocker).height,bounds};
    });
    assert.ok(metrics.folded[0].y>=metrics.bottom+48);
    for(const [i,r] of metrics.folded.entries()){assert.equal(r.x,metrics.x);assert.equal(r.height,38);if(i)assert.equal(r.y-metrics.folded[i-1].y,38);}
    for(const [i,r] of metrics.expanded.entries()){
        if(i)assert.equal(r.y-metrics.expanded[i-1].y-metrics.expanded[i-1].height,24);
        assert.ok(r.x+r.width<=metrics.bounds.x+metrics.bounds.width-32&&r.y+r.height<=metrics.bounds.y+metrics.bounds.height-32);
    }
});

test('image-only clarification retains the sea monster and names changed reference inputs',async t=>{
    const {page}=await setup(t);
    const id=await page.evaluate(()=>{
        const owner=createPromptNode(0,0,{select:false}),other=createPromptNode(0,300,{select:false});owner.label=other.label='创作助手';
        for(let row=0;row<3;row++){
            const name=['雨巷','日出','海岸'][row],text=createPromptNode(100,row*500,{select:false});
            const img=createNode(500,row*500,[],{select:false,generationKind:'image'}),vid=createNode(900,row*500,[],{select:false,generationKind:'video'});
            for(const [i,n] of [text,img,vid].entries())Object.assign(n,{agentOwner:owner.id,agentRow:row,agentCol:i,label:'镜头'+(row+1)+'·'+name+' '+['文本','画面','视频'][i]});
            connectInputNode(text.id,img.id);connectInputNode(img.id,vid.id);
            if(row===2){window.targetImage=img;window.targetVideo=vid;window.targetInput=text;}
        }
        clearSelection();return targetImage.id;
    });
    const text='潮水退去，一只怪兽出现在海岸。';
    await textService(page,[JSON.stringify([{tool:'answer_user',args:{text:'先做图片还是视频？'}}]),JSON.stringify([{tool:'update_node',args:{node_id:id,prompt:text}},{tool:'batch_run_subgraph',args:{root_node_ids:[id],target_node_ids:[id]}}])]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    const input=page.locator('[data-assistant-input]');await input.fill('海岸出现怪兽');await input.press('Enter');await page.getByText('先做图片还是视频？',{exact:true}).waitFor();
    await input.fill('我想说先实现图片分镜');await input.press('Enter');
    await page.waitForFunction(()=>nodes.some(n=>n.agentDraft?.state==='WAITING_APPROVAL'));
    assert.match(await page.locator('[data-agent-preview]').innerText(),/怪兽/);
    assert.match(await page.locator('#shadoxaiAssistantPanel header').innerText(),/海岸.*图片/);
    await page.evaluate(()=>{targetVideo.x+=30;const o=nodes.find(n=>n.agentDraft);if(!CanvasAgentContext.matchesBaseline(o.agentDraft.baseline,o,o.agentDraft.calls))throw Error('视频移动作废了图片计划');targetInput.images=[{kind:'image',url:'/test-image.svg'}];});
    await page.locator('[data-agent-apply]').click();await page.getByRole('button',{name:'按新输入重新规划'}).waitFor();
    assert.match(await page.locator('[data-agent-preview]').innerText(),/参考素材已更换/);
});

const shortModel='ModelA',longModel='ModelB';
async function installContracts(page,id='gateway',overrides={}){
    const contract=(max)=>({output_duration:{min:4,max,default:5,allowed:null},input_video_rules:{max_count:3,min_duration:2,max_duration:15,total_max_duration:15}});
    const capabilities={ModelA:contract(15),ModelB:contract(30),...overrides};
    await page.evaluate(provider=>apiProviders.push(provider),{id,has_key:true,video_models:Object.keys(capabilities),capabilities});
}
for(const [goal,seconds,model,expected,note] of [
    ['只创建节点：用 ModelA 生成 3 秒视频',3,shortModel,4,'3s 调整为 4s'],
    ['只创建节点：生成 22 秒单镜头视频',22,longModel,22,''],
    ['只创建节点：指定 ModelA 生成 22 秒视频',22,shortModel,15,'22s 调整为 15s'],
    ['只创建节点：海岸视频',null,shortModel,5,'']
])test('duration approval and saved shot: '+goal,async t=>{
    const {page}=await setup(t);
    await installContracts(page);
    const args={temp_id:'shot',title:'海岸视频',prompt:'海浪',lane_row:0,stage_col:2,provider_id:'gateway',model_id:shortModel};
    if(seconds!=null)args.params={duration:seconds};
    await textService(page,[JSON.stringify([{tool:'create_shot_pipeline',args}])]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-assistant-input]').fill(goal);await page.locator('[data-assistant-send]').click();
    await page.waitForFunction(()=>nodes.some(n=>n.agentDraft?.state==='WAITING_APPROVAL'));
    if(note)assert.ok((await page.locator('[data-agent-preview]').innerText()).includes(note));
    await page.locator('[data-agent-apply]').click();await page.waitForFunction(()=>nodes.some(n=>n.agentOwner));
    assert.deepEqual(await page.evaluate(()=>{const s=nodes.find(n=>n.agentOwner).runSettings;return [s.videoModel,s.videoDuration];}),[model,expected]);
});

test('quote rejects a twenty second upstream video before requesting a price',async t=>{
    const {page}=await setup(t),outbound=[];
    page.on('request',r=>outbound.push(r.url()));
    await installContracts(page,'gateway',{ModelA:{output_duration:{min:4,max:15,default:5},input_video_rules:{min_duration:1,max_duration:16,total_max_duration:16}}});
    const error=await page.evaluate(async model=>{
        const owner=createPromptNode(0,0),source=createNode(200,0,[{kind:'video',name:'海岸素材',url:'/source.mp4',duration:20}],{select:false});
        const calls=CanvasAgentTools.expandShots([{tool:'branch_from_node',args:{temp_id:'shot',title:'视频',prompt:'海岸',lane_row:0,stage_col:2,model_id:model,provider_id:'gateway',source_id:source.id,source_port:'video_out'}}]);
        CanvasAgentTools.normalizeVideos(calls);
        CanvasAgentTools.apply(owner,calls,[owner,source]);
        try{await CanvasDagRunner.quote(owner);return '';}catch(e){return e.message;}
    },shortModel);
    assert.match(error,/海岸素材.*20s.*1–16s/);
    assert.equal(outbound.some(url=>/generation-preview|batch-preview|canvas-video-tasks/.test(url)),false);
});

test('reviewed video dispatch checks current combined reference duration',async t=>{
    const {page}=await setup(t),submissions=[];
    page.on('request',request=>{if(request.method()==='POST'&&request.url().includes('/canvas-video-tasks'))submissions.push(request);});
    await page.route('**/batch-preview',route=>route.fulfill({json:{prepared:route.request().postDataJSON().items.map(i=>({nodeId:i.node_id,credit_estimate:{status:'estimated',credits:10}})),skipped:[],estimated_credits:String(10*route.request().postDataJSON().items.length),unknownCount:0}}));
    await page.route('**/api/account/credits?*',route=>route.fulfill({json:{wallet:{availableBalance:100}}}));
    await installContracts(page);
    const result=await page.evaluate(async model=>{
        const provider=apiProviders.find(p=>p.id==='gateway');
        const owner=createPromptNode(0,0);
        const sources=[1,2].map(i=>createNode(0,i*250,[{kind:'video',name:'参考'+i,url:'/clip'+i+'.mp4',duration:5}],{select:false}));
        const shot={temp_id:'clip',title:'海岸',prompt:'海浪',model_id:model,provider_id:provider.id,lane_row:0,stage_col:2};
        const links=sources.map(n=>({tool:'connect_nodes',args:{source_id:n.id,target_id:'clip',source_port:'video_out',target_port:'video_ref'}}));
        CanvasAgentTools.apply(owner,[{tool:'create_shot_pipeline',args:shot},...links],[owner,...sources]);
        const estimate=await CanvasDagRunner.quote(owner);
        sources[0].images[0].duration=12;
        await CanvasDagRunner.run(owner,estimate,()=>true,()=>{});
        const schema=CanvasAgentContext.readers.get_canvas_outline(owner).models.find(p=>p.provider_id===provider.id).video_specs[model];
        return [nodes.find(n=>n.agentOwner===owner.id).agentError,schema];
    },shortModel);
    assert.match(result[0],/总时长 17s 超过 15s/);assert.equal(submissions.length,0);
    assert.deepEqual(result[1].output_duration,{min:4,max:15,default:5,allowed:null});
    assert.deepEqual(result[1].input_video_rules,{max_count:3,min_duration:2,max_duration:15,total_max_duration:15});
});

test('update_node_prompt snaps to approved gateway duration stops',async t=>{
    const {page}=await setup(t);
    await installContracts(page,'gateway',{ModelC:{output_duration:{min:4,max:12,default:8,allowed:[4,8,12]}}});
    const values=await page.evaluate(model=>{
        const provider=apiProviders.find(p=>p.id==='gateway');const owner=createPromptNode(0,0);
        CanvasAgentTools.apply(owner,[{tool:'create_shot_pipeline',args:{temp_id:'clip',title:'分镜',prompt:'海浪',stage_col:2,lane_row:0,model_id:model,provider_id:provider.id}}],[owner]);
        const video=nodes.find(n=>n.agentOwner===owner.id),calls=CanvasAgentTools.expandShots([{tool:'update_node_prompt',args:{node_id:video.id,prompt:'近景',params:{duration:7}}}]);
        const notes=CanvasAgentTools.normalizeVideos(calls);CanvasAgentTools.apply(owner,calls,[owner,video]);
        return [notes,video.runSettings.videoDuration,video.promptDraftText];
    },'ModelC');
    assert.match(values[0][0],/7s 调整为 8s/);assert.deepEqual(values.slice(1),[8,'近景']);
});

test('explicit image scope survives navigation and previews both roles without changing the graph',async t=>{
    const {page}=await setup(t);
    await page.route('**/generation-preview*',route=>route.fulfill({json:{credit_estimate:{status:'estimated',credits:8}}}));
    const ids=await page.evaluate(()=>{
        apiProviders.push({id:'img',has_key:true,image_models:['image-test']});
        const owner=createPromptNode(0,0,{select:false});owner.label='创作助手';
        const image=createNode(400,0,[],{generationKind:'image',select:false});image.agentOwner=owner.id;image.label='海岸';Object.assign(image.runSettings,{provider_id:'img',model:'image-test',count:1});
        const ref=createNode(800,0,[{url:'/monster.png',kind:'image',name:'设定'}],{select:false});ref.label='怪兽设定';
        const video=createNode(1200,0,[],{generationKind:'video',select:false});video.agentOwner=owner.id;
        clearSelection();return [image.id,ref.id,video.id];
    });
    const service=await textService(page,[JSON.stringify([{tool:'update_node',args:{node_id:ids[0],prompt:'怪兽从海岸浮现'}}])]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    for(const id of ids.slice(0,2)){
        await page.evaluate(id=>fitAllNodesViewport([nodes.find(n=>n.id===id)]),id);
        await page.locator('[data-pick-scope]').click();
        await page.locator('.image-node[data-id="'+id+'"] .node-body').click();
    }
    assert.equal(await page.locator('.assistant-ref[data-role=reference]').count(),2);
    await page.locator('.assistant-ref-toggle').first().click();
    assert.equal(await page.locator('.assistant-ref[data-role=modify]').count(),1);
    assert.equal(await page.locator('[data-scope-tags] img').count(),1);
    await page.evaluate(id=>{smartSelection.createdNode(id);fitAllNodesViewport([nodes.find(n=>n.id===id)]);},ids[2]);
    await page.locator('[data-assistant-input]').fill('先做这张图');await page.locator('[data-assistant-send]').click();
    await page.locator('[data-task-expand]').click();
    await page.locator('[data-view-plan]:visible').waitFor();const envelope=JSON.parse(service.calls[0].message);
    assert.deepEqual(envelope.reference_nodes,[{node_id:ids[0],role:'modify'},{node_id:ids[1],role:'reference',media:{url:'/monster.png',kind:'image',name:'设定'}}]);
    assert.deepEqual(envelope.viewport_nodes,[]);assert.ok(!envelope.context_nodes.some(id=>ids.slice(0,2).includes(id)));
    const plan=await page.evaluate(()=>nodes.find(n=>n.agentDraft?.scope).agentDraft);
    assert.equal(envelope.run_id,plan.run_id);assert.equal(envelope.conversation_id,plan.conversation_id);
    assert.equal(plan.node_update_confirmation.type,'node_update_confirmation');assert.deepEqual(plan.node_update_confirmation.run,[ids[0]]);
    assert.deepEqual(envelope.explicit_targets,[ids[0]]);assert.deepEqual(envelope.explicit_references,[ids[1]]);
    await page.getByText('1 次生图 · 预计 8 积分',{exact:true}).waitFor();
    const denied=await page.evaluate(id=>{
        const owner=nodes.find(n=>n.agentDraft?.scope);
        try{CanvasAgentTools.apply(owner,[{tool:'update_node',args:{node_id:id,prompt:'unexpected'}}],[],true);return false;}catch(e){return e.message.includes('超出');}
    },ids[2]);assert.equal(denied,true);
    await page.locator('[data-view-plan]').click();const overlay=await page.locator('[data-agent-overlay]').textContent();
    for(const label of ['海岸','怪兽设定','将运行','仅引用','image_out → image_ref'])assert.ok(overlay.includes(label));
    assert.equal(await page.evaluate(()=>canvas.connections.length),0);
    await page.locator('[data-agent-cancel]').click();assert.equal(await page.locator('[data-agent-overlay]').count(),0);
});

test('late tool snapshots cannot cross a canvas switch or overwrite a newer local edit',async t=>{
    const {page}=await setup(t);
    const result=await page.evaluate(async()=>{
        const owner=createPromptNode(0,0),target=createPromptNode(300,0);target.text='before';
        const token=CanvasAgentContext.startRun(owner);
        const original=canvas,realFetch=window.fetch;
        const snapshot={id:canvas.id,revision:canvas.revision,nodes:[{id:target.id,text:'server'}]};
        let release;
        window.fetch=()=>new Promise(resolve=>{release=()=>resolve({ok:true,json:async()=>({canvas:snapshot})});});
        try{
            const pending=CanvasAgentTools.readback(token,CanvasAgentTools.captureReadback([target.id],['text']));
            canvas={...original,id:'different-canvas'};CanvasAgentContext.bindCanvas();
            canvas=original;CanvasAgentContext.bindCanvas();release();
            const discarded=await pending,reason=CanvasAgentContext.bindCanvas().lastDiscard.reason;
            const next=CanvasAgentContext.startRun(owner);
            const mismatch=CanvasAgentContext.accepts(next,{canvas_id:'other'});
            const stale=CanvasAgentContext.accepts(next,{run_id:token.run_id});
            const capture=CanvasAgentTools.captureReadback([target.id],['text']);target.text='manual edit';const reading=CanvasAgentTools.readback(next,capture);release();await reading;
            return [discarded,reason,mismatch,stale,target.text,next.revision>token.revision];
        }finally{window.fetch=realFetch;}
    });
    assert.deepEqual(result,[null,'canvas_mismatch',false,false,'manual edit',true]);
});

test('reopening a delivered run restores only its existing summary receipt',async t=>{
    const {page}=await setup(t);
    const id='canvas_llm_summary_after_reopen',writes=[];
    page.on('request',req=>{if(req.method()==='POST'&&/canvas-(llm|image|video)-tasks/.test(req.url()))writes.push(req.url());});
    await page.route('**/api/canvas-llm-tasks/'+id+'*',route=>route.fulfill({json:{id,status:'succeeded',canvas_id:'canvas-test',result:{text:'已完成海岸镜头。'}}}));
    await page.evaluate(id=>{
        const owner=createPromptNode(0,0);owner.label='创作助手';owner.assistantMessages=[];
        owner.agentDraft={state:'COMPLETED',media_delivery_status:'delivered',sidebar_summary_status:'running',run_id:'restored-run',summary_task_id:id,local_summary:'生成完成'};
        focusShadoxAINode(owner);
    },id);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.getByText('已完成海岸镜头。',{exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(()=>{const d=nodes.find(n=>n.agentDraft).agentDraft;return [d.media_delivery_status,d.sidebar_summary_status];}),['delivered','succeeded']);
    assert.deepEqual(writes,[]);
});

test('mention picker filters prompt and media, attaches a deduplicated reference and consumes keyboard actions',async t=>{
    const {page}=await setup(t);
    await page.evaluate(()=>{
        const n=createNode(400,0,[{url:'/monster.png',kind:'image',name:'设定图'}],{select:false});
        n.label='海岸';n.runPrompt='雨夜海怪';
    });
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();
    await page.locator('[data-agent-mode]').click();
    const field=page.locator('[data-assistant-input]'),menu=page.locator('#assistant-mention-options');
    await field.fill('@海怪');
    assert.equal(await menu.locator('[role=option] img').count(),1);
    await field.press('ArrowDown');await field.press('Enter');
    assert.equal(await field.inputValue(),'@海岸 ');
    assert.equal(await page.locator('.assistant-ref[data-role=reference]').count(),1);
    await field.press('Backspace');
    assert.equal(await field.inputValue(),'');
    assert.equal(await page.locator('.assistant-ref').count(),0);
    await field.fill('参考 @海怪');await field.press('Enter');
    await field.press('End');await field.pressSequentially('ok');
    await page.locator('.assistant-ref-remove').click();
    assert.equal(await field.inputValue(),'参考 ok');
    assert.equal(await page.locator('.assistant-ref').count(),0);
    await field.fill('@设定');await field.press('Tab');
    assert.equal(await page.locator('.assistant-ref').count(),1);
    await field.fill('@');await field.press('Escape');
    assert.equal(await menu.isVisible(),false);
    assert.equal(await field.isVisible(),true);
    assert.equal(await page.locator('.shadoxai-assistant-user').count(),0);
});

test('reference-only planning may run a new derivative while the source stays read-only',async t=>{
    const {page}=await setup(t);
    const result=await page.evaluate(()=>{
        const owner=createPromptNode(0,0,{select:false});
        const ref=createNode(400,0,[{url:'/source.png',kind:'image'}],{select:false});
        ref.label='海岸';owner.agentDraft={scope:{reference:[ref.id],modify:[]}};
        const calls=[
            {tool:'create_node',args:{temp_id:'new-shot',type:'image',title:'新画面',prompt:'潮水',lane_row:0,stage_col:1}},
            {tool:'connect_nodes',args:{source_id:ref.id,source_port:'image_out',target_id:'new-shot',target_port:'image_ref'}},
            {tool:'batch_run_subgraph',args:{root_node_ids:['new-shot'],target_node_ids:['new-shot']}}
        ];
        const preview=CanvasAgentTools.confirmation(owner.agentDraft,calls);
        CanvasAgentTools.apply(owner,calls,[ref]);
        const scope=structuredClone(owner.agentDraft.scope);CanvasAgentContext.resolveRewrite(scope,'把海岸的提示词改为日落');
        return {preview:preview.run,run:CanvasDagRunner.graph(owner).items.map(n=>n.label),
            untouched:!ref.agentOwner,explicitRewrite:scope.modify.includes(ref.id)};
    });
    assert.deepEqual(result,{preview:['new-shot'],run:['新画面'],untouched:true,explicitRewrite:true});
});

test('episode review compiles two real inputs, spoken audio and missing slot diagnostics',async t=>{
    const {page}=await setup(t);
    const result=await page.evaluate(()=>{
        const owner=createPromptNode(0,0,{select:false});owner.label='创作助手';
        const refs=['球馆','老张'].map((name,i)=>{const n=createNode(i*400,600,[{name:name+'.png',kind:'image',url:'/assets/'+i+'.png'}],{select:false});n.label=name;return n;});
        const args={type:'video',temp_id:'shot',title:'进场',prompt:'在@图片1的球馆里，@图片2说台词：“踢馆。”',lane_row:0,stage_col:1,
            reference_slots:refs.map((n,i)=>({slot:'@图片'+(i+1),source_id:n.id,person:i===1}))};
        const calls=[{tool:'create_node',args}];CanvasAgentTools.apply(owner,calls,refs);
        const n=nodes.find(n=>n.label==='进场');smartSelection.createdNode(owner.id);render();
        return {count:canvas.connections.filter(e=>e.to===n.id).length,audio:n.runSettings.videoGenerateAudio,missing:CanvasAgentTools.segmentReview(n).missing};
    });
    assert.deepEqual(result,{count:2,audio:true,missing:[]});
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    const review=page.locator('[data-review-rows]');const text=await review.textContent();
    for(const value of ['进场','@图片1 → 球馆.png','@图片2 → 老张.png','未认证','认证素材','有声'])assert.ok(text.includes(value),text);
    await page.evaluate(()=>{const original=CanvasDagRunner.quote;window.restoreReviewQuote=()=>{CanvasDagRunner.quote=original;};CanvasDagRunner.quote=async owner=>{
        const items=CanvasDagRunner.graph(owner).items;return {prices:new Map(items.map(n=>[n.id,14])),total:14,queue_order:items.map(n=>n.id)};
    };});
    await page.locator('[data-estimate]').click();assert.match(await review.textContent(),/14 积分/);
    await page.evaluate(()=>window.restoreReviewQuote());
    const error=await page.evaluate(async()=>{const n=nodes.find(n=>n.label==='进场');n.promptDraftText+=' @视频1';try{await CanvasDagRunner.quote(nodes.find(o=>o.id===n.agentOwner))}catch(e){return e.message}});
    assert.match(error,/@视频1/);
});
test('Agent routes uncached images to vision and reuses pixel descriptions in subsequent plans',async t=>{
    const {page}=await setup(t);
    const face={assetCategory:'character',hasHumanFace:true,description:'穿黑衣的人物'},scene={assetCategory:'scene',hasHumanFace:false,description:'有台球桌的房间'};
    const reply=v=>JSON.stringify([{tool:'answer_user',args:{text:typeof v==='string'?v:JSON.stringify(v)}}]);
    const service=await textService(page,[reply(face),reply(scene),reply('已识图'),reply('缓存已读')]);
    await page.evaluate(()=>{
        apiProviders.push({id:'visual',has_key:true,chat_models:['custom-vision'],capabilities:{'custom-vision':{input_modalities:['text','image']}}});
        for(const [i,title] of ['甲','乙'].entries()){
            const n=createNode(i*400,0,[{kind:'image',url:'/input-'+i+'.png',name:title}],{select:false});n.label=title;
        }
        clearSelection();
    });
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    for(const text of ['描述画布素材','再描述一次']){
        await page.locator('[data-assistant-input]').fill(text);await page.locator('[data-assistant-send]').click();
        await page.waitForFunction(()=>!document.querySelector('[data-assistant-input]').value);
    }
    assert.deepEqual(service.calls.map(c=>c.model),['custom-vision','custom-vision','writer-model','writer-model']);
    assert.deepEqual(service.calls.slice(0,2).map(c=>c.images.length),[1,1]);
    const meta=await page.evaluate(()=>nodes.filter(n=>['甲','乙'].includes(n.label)).map(n=>n.visualMeta));
    assert.deepEqual(meta.map(m=>m.hasHumanFace),[true,false]);assert.ok(service.calls[2].message.includes('有台球桌的房间'));
});

test('mixed batch persists the failure receipt, blocks only its downstream and scopes the next retry',async t=>{
    const {page,submissions,tasks}=await require('./helpers/shadoxai-batch.cjs').setup(t,{completed:true});
    await page.route('**/batch-preview',r=>r.fulfill({json:{prepared:r.request().postDataJSON().items.map(i=>({nodeId:i.node_id,credit_estimate:{status:'estimated',credits:10}})),skipped:[],estimated_credits:String(10*r.request().postDataJSON().items.length),unknownCount:0}}));
    await page.route('**/generation-preview',r=>r.fulfill({json:{credit_estimate:{status:'estimated',credits:10}}}));
    await page.route('**/api/account/credits?*',r=>r.fulfill({json:{wallet:{availableBalance:100}}}));
    let rejectedId;
    const receipt={failure_stage:'async_failed',error_code:'RateLimit',error_message:'模拟供应商限流',provider_task_id:'up-42',request_id:'req-42',retryable:true,refunded_credits:10};
    await page.route('**/api/canvas-image-tasks/*',async r=>{
        const task=tasks.get(new URL(r.request().url()).pathname.split('/').pop());
        if(task?.canvas_binding?.target_node_id!=='image')return r.fallback();
        rejectedId||=task.id;if(task.id!==rejectedId)return r.fallback();
        return r.fulfill({json:{...task,status:'failed',canvas_edit_generation:1,error:'失败',media_failure:receipt}});
    });
    await page.evaluate(()=>{
        const [owner,image,video]=nodes;owner.label='创作助手';owner.agentFrame=batchFrame.id;owner.assistantMessages=[];
        owner.agentDraft={state:'READY',goal:'生成分镜',events:[],model:{providerId:'p',model:'test'}};
        image.label='雨巷';video.label='雨巷视频';
        const siblings=['成功甲','成功乙'].map((label,i)=>({...structuredClone(image),id:'other'+i,label}));
        nodes.push(...siblings);for(const n of [image,video,...siblings]){n.agentOwner=owner.id;n.frameId=batchFrame.id;}
        connectInputNode(image.id,video.id);render();focusShadoxAINode(owner);CanvasDagRunner.progress=async()=>{};
    });
    const open=async()=>{await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();};
    await open();await page.locator('[data-estimate]').click();await page.locator('[data-run]').click();
    await page.waitForFunction(()=>nodes.find(n=>n.lastMediaBatch));
    const rows=await page.evaluate(async()=>{await saveCanvas({force:true});return nodes.find(n=>n.lastMediaBatch).lastMediaBatch.results});
    assert.equal(rows.filter(r=>r.state==='succeeded').length,2);
    assert.equal(rows.find(r=>r.node_id==='video').state,'blocked_by_upstream');
    assert.equal(rows.find(r=>r.node_id==='image').failure.request_id,'req-42');
    assert.equal(submissions.filter(s=>s.canvas_target.target_node_id==='video').length,0);
    await page.reload();await page.waitForFunction(()=>nodes.some(n=>n.lastMediaBatch));await page.addScriptTag({url:'/static/js/canvas-task-bindings.js'});await page.addScriptTag({url:'/static/js/canvas-llm-tasks.js'});
    await page.evaluate(()=>{
        apiProviders=[{id:'p',has_key:true,chat_models:['test'],image_models:['test'],video_models:['test-video'],model_policies:{'video:test-video':{resolutions:['720p'],duration_min:1,duration_max:15}}}];
        Object.defineProperty(MemberCanvasEdit,'canSave',{get(){return this.canEdit;}});
        Object.defineProperty(MemberCanvasEdit.active.lease,'revision',{get(){return canvas.revision;}});
        focusShadoxAINode(nodes.find(n=>n.lastMediaBatch));
    });await open();
    const send=async text=>{await page.locator('[data-assistant-input]').fill(text);await page.locator('[data-assistant-send]').click();};
    await send('哪个视频失败了、为什么？');
    await page.waitForFunction(()=>!document.querySelector('[data-assistant-input]').value);
    assert.match(await page.locator('.shadoxai-assistant-messages').innerText(),/req-42/);
    const service=await textService(page,[JSON.stringify([{tool:'batch_run_subgraph',args:{root_node_ids:['image'],target_node_ids:['image','video']}}])]);
    await send('帮我修好重跑');
    await page.waitForFunction(()=>nodes.some(n=>n.agentDraft?.state==='WAITING_APPROVAL'));
    assert.deepEqual(JSON.parse(service.calls[0].message).repair_node_ids.sort(),['image','video']);
    assert.equal(submissions.length,3);
    await page.evaluate(()=>{CanvasDagRunner.progress=async(id,kind)=>{
        if(kind!=='image')return;
        const record=await (await CanvasApi.getCanvasImageTaskRequest(id)).json();
        nodes.find(n=>n.id==='image').images=record.result.images.map(url=>({url,kind:'image'}));
    };});
    await page.locator('[data-agent-apply]').click();
    await page.locator('[data-run]').click();
    await page.waitForFunction(()=>nodes.find(n=>n.id==='video')?.agentState==='succeeded',null,{timeout:15000});
    assert.deepEqual(submissions.slice(3).map(s=>s.canvas_target.target_node_id),['image','video']);
    assert.equal(submissions.filter(s=>s.canvas_target.target_node_id.startsWith('other')).length,2);
});

test('copyright repair previews a rewritten prompt for the failed shot and requires human approval',async t=>{
    const {page}=await setup(t);
    const ids=await page.evaluate(()=>{
        const owner=createPromptNode(0,0);owner.label='创作助手';owner.assistantMessages=[];
        const shots=['受限画面','已交付画面'].map((title,i)=>{
            const n=createNode(400,i*300,[],{select:false,generationKind:'image'});
            Object.assign(n,{label:title,agentOwner:owner.id,agentState:i?'succeeded':'failed',promptDraftText:'原提示词'});return n;
        });
        owner.lastMediaBatch={results:[{node_id:shots[0].id,title:shots[0].label,state:'failed',failure:{error_code:'PolicyViolation',error_message:'copyright restriction',retryable:false}},
            {node_id:shots[1].id,title:shots[1].label,state:'succeeded'}]};
        focusShadoxAINode(owner);return shots.map(n=>n.id);
    });
    const calls=[{tool:'update_node',args:{node_id:ids[0],prompt:'原创人物走在雨后的街上'}},{tool:'batch_run_subgraph',args:{root_node_ids:[ids[0]],target_node_ids:[ids[0]]}}];
    await textService(page,[JSON.stringify(calls)]);await page.getByRole('button',{name:'打开创作助手',exact:true}).click();
    await page.locator('[data-agent-mode]').click();await page.locator('[data-auto-run]').check();
    await page.locator('[data-assistant-input]').fill('修复失败画面并重跑');await page.locator('[data-assistant-send]').click();
    await page.waitForFunction(()=>nodes.some(n=>n.agentDraft?.state==='WAITING_APPROVAL'));
    assert.deepEqual(await page.evaluate(()=>nodes.find(n=>n.agentDraft).agentDraft.repairIds),[ids[0]]);
    assert.equal(await page.evaluate(id=>nodes.find(n=>n.id===id).promptDraftText,ids[0]),'原提示词');
    assert.match(await page.locator('[data-agent-preview]').innerText(),/原创人物/);
});
test('bound review receipts recover video and exclude it from DAG and batch admission',async t=>{
    const {page,submissions}=await require('./helpers/shadoxai-batch.cjs').setup(t,{completed:true});
    const id='canvas_vid_reviewed',url='/output/clip.mp4';
    await page.route('**/api/canvas-video-tasks/'+id,r=>r.fulfill({json:{id,status:'needs_review',canvas_edit_generation:1,
        canvas_binding:{canvas_id:'canvas-test',target_node_id:'video'},result:{videos:[url]}}}));
    await page.route('**/api/account/credits?*',r=>r.fulfill({json:{wallet:{availableBalance:10}}}));
    const result=await page.evaluate(async({id,url})=>{
        const [owner,,video]=nodes;owner.agentFrame=batchFrame.id;video.agentOwner=owner.id;
        video.images=[{kind:'video',url,run:{canvasTaskId:id}}];video.agentState='ready';
        const task=await pollSmartCanvasTask(id,'video',{returnRecord:true});
        const quote=await CanvasDagRunner.quote(owner);
        const batch=await ShadoxAIBatchExecution.preview(batchFrame,[video.id]);
        return [task.status,video.agentState,quote.queue_order,batch.entries.length,batch.skipped[0].reason];
    },{id,url});
    assert.deepEqual(result,['needs_review','succeeded',[],0,'already_delivered']);
    await page.evaluate(url=>{
        const [owner,,video]=nodes;
        owner.assistantMessages=[{role:'delivery',node_id:video.id,url,label:'已交付镜头'}];
        smartSelection.createdNode(owner.id);openShadoxAIAssistant();
    },url);
    const delivery=page.locator('.assistant-delivery');
    await delivery.getByText('视频已交付',{exact:true}).waitFor();
    assert.match(await delivery.innerText(),/积分待复核/);
    await delivery.getByRole('button',{name:'查看结果'}).click();
    assert.match(await page.locator('[data-agent-overlay]').textContent(),/媒体已交付/);
    assert.equal(submissions.length,0);
});
test('sidebar opens only the selected video and assembles five shots without planning or generation',async t=>{
    const {page,submissions}=await require('./helpers/shadoxai-batch.cjs').setup(t,{completed:true});
    const sources=Array.from({length:5},(_,i)=>'/clip-'+i+'.webm');
    const incoming=[];
    await page.route('**/clip-*.webm',r=>r.fulfill({path:path.resolve('tests/fixtures/smart-preview.webm'),contentType:'video/webm'}));
    await page.route('**/api/smart-canvas/timeline-concat',r=>{incoming.push(r.request().postDataJSON().urls);return r.fulfill({json:{kind:'video',url:'/clip-result.webm',name:'episode.mp4'}})});
    await page.evaluate(urls=>{
        const owner=nodes[0];owner.label='创作助手';owner.assistantMessages=[];
        for(const [i,url] of urls.entries()){
            const n=createNode(200+i*400,160,[{url,kind:'video',name:'镜头'+i}],{generationKind:'video',select:false});
            n.label='镜头'+i;n.agentOwner=owner.id;n.agentRow=i;
        }
        focusShadoxAINode(owner);
    },sources);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();
    await page.locator('[data-agent-mode]').click();
    await page.evaluate(()=>{const n=nodes.find(n=>n.label==='镜头2');smartSelection.createdNode(n.id);});
    const send=async text=>{await page.locator('[data-assistant-input]').fill(text);await page.locator('[data-assistant-send]').click();};
    await send('编辑一下');
    await page.waitForFunction(()=>nodes.some(n=>n.type==='smart-editor'&&n.studioDocument?.clips?.length===1));
    await page.frameLocator('.shadoxai-editor-overlay iframe').getByRole('button',{name:'关闭编辑器'}).click();
    await page.waitForFunction(()=>!smartStudioSession);
    assert.equal(await page.evaluate(()=>nodes.find(n=>n.type==='smart-editor').inputNodeIds[0]===nodes.find(n=>n.label==='镜头2').id),true);
    await page.evaluate(()=>clearSelection());
    await send('把这 5 条按顺序拼接成一集，不需要调用模型');
    await page.waitForFunction(()=>nodes.some(n=>n.sequenceResultId&&n.studioDocument?.clips?.length===5));
    assert.deepEqual(incoming,[sources]);assert.equal(submissions.length,0);
});
test('sidebar keeps a quoted run mutually exclusive with lease recovery and invalidates a changed shot selection',async t=>{
    const {page}=await setup(t);
    await page.evaluate(()=>{
        const editBar=document.createElement('div');editBar.dataset.state='editing';
        const edit=document.createElement('button');edit.dataset.canvasAction='edit';editBar.append(edit);document.body.append(editBar);
        const owner=createPromptNode(10,10);owner.label='创作助手';
        for(let row=0;row<2;row++){
            const shot=createNode(420,300*row,[],{generationKind:'image',select:false});
            Object.assign(shot,{agentOwner:owner.id,agentRow:row,label:'镜头 '+(row+1)});
        }
        CanvasDagRunner.quote=async(owner,excluded)=>{
            const items=CanvasDagRunner.graph(owner).items.filter(n=>!excluded.has(n.agentRow));
            return {prices:new Map(items.map(n=>[n.id,145])),total:items.length*145,queue_order:items.map(n=>n.id)};
        };
        smartSelection.createdNode(owner.id);openShadoxAIAssistant();
    });
    await page.locator('[data-agent-mode]').click();
    assert(!await page.locator('.assistant-config').isVisible());
    await page.locator('[data-model-toggle]').click();assert(await page.locator('.assistant-config').isVisible());
    await page.locator('[data-model-toggle]').click();await page.locator('[data-estimate]').click();
    const summary=page.locator('.assistant-task-summary');
    await summary.getByRole('button',{name:'确认生成 · 290 积分'}).waitFor();
    await page.locator('[data-task-expand]').click();
    await page.getByRole('checkbox',{name:'本次生成包含镜头 2'}).uncheck();
    await summary.locator('[data-estimate]').click();await summary.getByRole('button',{name:'确认生成 · 145 积分'}).waitFor();
    await page.evaluate(()=>{
        MemberCanvasEdit.active.lease.epoch++;
        const bar=document.querySelector('[data-canvas-action="edit"]').closest('[data-state]');bar.setAttribute('data-state',bar.dataset.state);
    });
    await summary.getByRole('button',{name:'重新取得编辑权'}).waitFor();
    assert(!await page.locator('[data-run]').isVisible());
    assert(!await page.locator('.assistant-task-details').isVisible());
    await summary.getByRole('button',{name:'取消',exact:true}).click();assert(!await summary.count());
});
test('full script pages and unnamed assets become a confirmed visual brief; edits stay scoped',async t=>{
    const {page,errors}=await setup(t),paid=[];
    await page.route(/\/api\/canvas-(video|image)-tasks/,r=>{paid.push(r.request().url());return r.abort();});
    const ids=await page.evaluate(()=>{
        const script=createSmartStudioNode('storyboard',{x:0,y:0});
        script.storyboardConfig={script:'第一场 老张入店\n'+'球厅里的对话。'.repeat(850)+'\n第二场 比赛开始\n最后一场 收杆'};
        script.storyboardConfig.script+='。'.repeat(200);
        const ids=Array.from({length:10},(_,i)=>{
            const url='/assets/ref'+i+'.png',description=['中年男子','旧球厅','商业球厅'][i]||'球杆';
            return createNode(i*400,500,[{kind:'image',url,name:'未命名',visualMeta:{source_url:url,description,assetCategory:i===0?'character':i<3?'scene':'prop',hasHumanFace:i===0}}],{select:false}).id;
        });
        clearSelection();return ids;
    });
    const assets=[{name:'老张',category:'character',candidates:[ids[0]]},{name:'KK 球厅',category:'scene',candidates:ids.slice(1,3)}];
    const propose=shots=>JSON.stringify([{tool:'propose_visual_story',args:{style:'横屏 16:9，暖色写实漫剧',assets,shots:shots.map(title=>({title,composition:title+'，人物半身构图',assets:['老张','KK 球厅']}))}}]);
    const service=await textService(page,[propose(['入店','开球']),propose(['收杆'])]);
    const open=async()=>{await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();};
    const send=async text=>{await page.locator('[data-assistant-input]').fill(text);await page.locator('[data-assistant-send]').click();};
    await open();await send('先看这批图和剧本，做成暖色漫剧，有拿不准的问我，先不出图');
    await page.locator('.assistant-asset-choice').first().waitFor();assert.equal(await page.locator('.assistant-asset-choice').count(),2);
    assert(service.calls.every(c=>c.visual_story&&c.agent_plan));
    assert.equal(service.calls.map(c=>JSON.parse(c.message).script_part).join(''),await page.evaluate(()=>nodes.find(n=>n.type==='smart-storyboard').storyboardConfig.script));
    await page.evaluate(()=>saveCanvas({force:true}));await page.reload();
    await page.waitForFunction(()=>nodes.some(n=>n.agentDraft?.state==='AWAITING_ASSET'));
    await page.evaluate(()=>{
        apiProviders=[{id:'writer',enabled:true,has_key:true,chat_models:['writer-model']}];
        Object.defineProperty(MemberCanvasEdit,'canSave',{get(){return this.canEdit;}});
        Object.defineProperty(MemberCanvasEdit.active.lease,'revision',{get(){return canvas.revision;}});
    });await open();
    await page.locator('.assistant-asset-choice').filter({hasText:'商业球厅'}).click();
    await page.locator('[data-agent-apply]').click();
    await page.waitForFunction(()=>nodes.filter(n=>n.visualShot).length===3);
    await page.waitForFunction(()=>!document.querySelector('[data-assistant-send].is-running'));
    await page.evaluate(()=>saveCanvas({force:true}));await page.reload();
    await page.waitForFunction(()=>nodes.some(n=>n.visualSetting));
    await page.evaluate(()=>{
        apiProviders=[{id:'writer',enabled:true,has_key:true,chat_models:['writer-model']}];
        Object.defineProperty(MemberCanvasEdit,'canSave',{get(){return this.canEdit;}});
        Object.defineProperty(MemberCanvasEdit.active.lease,'revision',{get(){return canvas.revision;}});
    });await open();
    const shots=()=>page.evaluate(()=>nodes.filter(n=>n.visualShot).map(n=>n.promptDraftText));
    const before=await shots();
    assert.equal(await page.evaluate(()=>CanvasVisualStory.settings().bindings['KK 球厅']),ids[2]);
    assert.equal(await page.evaluate(()=>canvas.connections.filter(e=>e.from===CanvasVisualStory.settings().bindings['KK 球厅']&&e.target_port==='image_ref').length),3);
    await send('第 3 镜换成夜景');await page.locator('[data-agent-apply]').waitFor();
    assert.equal(await page.evaluate(()=>nodes.find(n=>n.agentDraft).agentDraft.calls.length),1);
    await page.locator('[data-agent-apply]').click();await page.waitForFunction(()=>nodes.some(n=>n.visualShot?.exception==='夜景'));
    const after=await shots();assert.deepEqual(after.slice(0,2),before.slice(0,2));assert.match(after[2],/夜景/);
    await page.waitForFunction(()=>!document.querySelector('[data-assistant-send].is-running'));
    if(await page.locator('[data-task-expand]').isVisible())await page.locator('[data-task-expand]').click();
    await page.getByRole('checkbox',{name:'锁定本镜定调'}).first().check();
    if(await page.locator('[data-task-expand]').isVisible())await page.locator('[data-task-expand]').click();
    await send('整集改成冷色');await page.locator('[data-agent-apply]').click();
    await page.waitForFunction(()=>CanvasVisualStory.settings().style.includes('冷色'));
    const cool=await shots();assert.equal(cool[0],before[0]);assert.match(cool[1],/冷色写实漫剧/);assert.match(cool[2],/夜景/);
    assert.equal(paid.length,0);
    assert.deepEqual(errors,[]);
});

test('one instruction uses edited visual settings and confirmed IDs without another choice',async t=>{
    const {page}=await setup(t);
    const ids=await page.evaluate(()=>{
        const owner=createPromptNode(20,20);owner.label='创作助手';
        const script=createSmartStudioNode('storyboard',{x:0,y:150});script.storyboardConfig={script:'第一场 球厅。老张擦拭球杆。'};
        const add=()=>createNode(300,100,[{kind:'image',url:'/asset/'+crypto.randomUUID()+'.png',name:'未命名'}],{select:false}).id;
        const first=add(),second=add();
        CanvasVisualStory.write(owner,{style:'暖色',bindings:{球厅:first}});
        const card=CanvasVisualStory.card();card.text='横屏 16:9，柔和暖光\n球厅 → '+second;
        smartSelection.createdNode(owner.id);return [first,second];
    });
    const service=await textService(page,[JSON.stringify([{tool:'propose_visual_story',args:{style:'横屏 16:9，柔和暖光',
        assets:[{name:'球厅',category:'scene',candidates:ids}],shots:[{title:'擦杆',composition:'柜台前半身近景',assets:['球厅']}]}}])]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-auto-vision]').uncheck();
    await page.locator('[data-assistant-input]').fill('按剧本一次拆完整本分镜，沿用本片设定，先不出图');
    await page.locator('[data-assistant-send]').click();await page.locator('[data-agent-apply]').waitFor();
    assert.equal(await page.locator('.assistant-asset-choice').count(),0);
    assert.deepEqual(JSON.parse(service.calls[0].message).visual_setting,{style:'横屏 16:9，柔和暖光',bindings:{球厅:ids[1]}});
    await page.locator('[data-agent-apply]').click();await page.waitForFunction(()=>nodes.some(n=>n.visualShot));
    assert.deepEqual(await page.evaluate(()=>{const shot=nodes.find(n=>n.visualShot);return [shot.runSettings.ratio,shot.agentReferenceSlots[0].source_id];}),['wide',ids[1]]);
    await page.waitForFunction(()=>!document.querySelector('[data-assistant-send].is-running'));
    const id=await page.evaluate(()=>nodes.find(n=>n.visualShot).id);
    await page.locator('[data-assistant-input]').fill('按同一份剧本重新拆镜，保留全片风格');
    await page.locator('[data-assistant-send]').click();await page.locator('[data-agent-apply]').waitFor();
    assert.deepEqual(await page.evaluate(()=>nodes.find(n=>n.agentDraft).agentDraft.calls.filter(c=>c.tool==='create_node'||c.tool==='update_node').map(c=>[c.tool,c.args.node_id])),[['update_node',id]]);

});

test('a visual direction agreed in conversation is saved before a script exists',async t=>{
    const {page}=await setup(t);
    await page.evaluate(()=>{
        const owner=createPromptNode(100,100);owner.label='创作助手';
        owner.assistantMessages=[{role:'user',content:'球厅想要老照片的感觉'},{role:'assistant',agentReply:true,content:'建议全片画风为暖色写实漫剧，灯下保留木纹。'}];
        smartSelection.createdNode(owner.id);
    });
    const service=await textService(page,[JSON.stringify([{tool:'propose_visual_story',args:{style:'暖色写实漫剧，灯下保留木纹',assets:[],shots:[]}}])]);
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();
    await page.locator('[data-agent-mode]').click();
    await page.locator('[data-assistant-input]').fill('确认，就按刚才的方案');
    await page.locator('[data-assistant-send]').click();
    await page.waitForFunction(()=>nodes.some(n=>n.visualSetting));
    assert.match(service.calls[0].messages.at(-1).content,/灯下保留木纹/);
    const result=await page.evaluate(()=>{
        const card=CanvasVisualStory.card(),owner=nodes.find(n=>n.label==='创作助手');
        const context=JSON.parse(CanvasAgentContext.message(owner,'继续创作'));
        return [card.visualBrief.style,context.visual_setting.style,nodes.filter(n=>n.generationKind==='image').length];
    });
    assert.deepEqual(result,['暖色写实漫剧，灯下保留木纹','暖色写实漫剧，灯下保留木纹',0]);
});
for(const stop of [false,true])test('five ready image requests precede every admission reply · '+(stop?'stop and late cancellation':'per-image video cascade'),async t=>{
    const {page,tasks,submissions}=await require('./helpers/shadoxai-batch.cjs').setup(t,{completed:true});
    const posts=[],cancelled=new Set(),attempts=new Map();
    let admit,late,deliver;
    const hold=new Promise(r=>admit=r),last=new Promise(r=>late=r),rest=new Promise(r=>deliver=r);
    t.after(()=>{admit();late();deliver();});
    await page.route('**/api/canvas-image-tasks',async route=>{
        const id=route.request().postDataJSON().client_task_id;posts.push(id);
        await hold;if(stop&&posts.indexOf(id)>=2)await last;return route.fallback();
    });
    await page.route('**/api/canvas-image-tasks/*/cancel',route=>{
        const id=new URL(route.request().url()).pathname.split('/').at(-2);attempts.set(id,(attempts.get(id)||0)+1);
        if(!tasks.has(id))return route.fulfill({status:404,json:{detail:{code:'canvas_task_not_found'}}});
        cancelled.add(id);tasks.get(id).status='cancelled';return route.fulfill({json:{status:'cancelled'}});
    });
    await page.route('**/api/canvas-image-tasks/*',async route=>{
        const id=new URL(route.request().url()).pathname.split('/').at(-1);
        if(stop||tasks.get(id)?.canvas_binding.target_node_id!=='img0')await rest;
        return route.fallback();
    });
    await page.route('**/batch-preview',r=>r.fulfill({json:{prepared:r.request().postDataJSON().items.map(i=>({nodeId:i.node_id,credit_estimate:{status:'estimated',credits:2}})),skipped:[],estimated_credits:String(2*r.request().postDataJSON().items.length),unknownCount:0}}));
    await page.route('**/generation-preview',r=>r.fulfill({json:{credit_estimate:{status:'estimated',credits:'2'}}}));
    await page.route('**/api/account/credits?*',r=>r.fulfill({json:{wallet:{availableBalance:100}}}));
    await page.evaluate(()=>{
        const [owner,img,vid]=nodes;owner.label='创作助手';owner.agentFrame=batchFrame.id;owner.assistantMessages=[];
        owner.agentDraft={state:'READY',goal:'五张定妆照和对应视频',events:[],model:{providerId:'p',model:'test'}};
        for(let i=0;i<5;i++){
            const pair=[img,vid].map((n,j)=>({...structuredClone(n),id:(j?'vid':'img')+i,label:(j?'片段':'角色')+i,agentOwner:owner.id,frameId:batchFrame.id,agentState:'ready',agentRow:i}));
            nodes.push(...pair);connectInputNode(pair[0].id,pair[1].id);
        }
        render();focusShadoxAINode(owner);
        CanvasDagRunner.progress=async(id,kind,notify)=>{
            notify({status:'queued'});if(kind!=='image')return;
            const rec=await(await CanvasApi.getCanvasImageTaskRequest(id)).json();
            if(rec.status==='succeeded')nodes.find(n=>n.id===rec.canvas_binding.target_node_id).images=rec.result.images.map(url=>({kind,url}));
        };
    });
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-agent-mode]').click();
    await page.locator('[data-estimate]').click();await page.locator('[data-run]').click();
    async function until(check,description){
        const end=Date.now()+10000;
        while(!check()&&Date.now()<end)await new Promise(r=>setTimeout(r,20));
        assert(check(),description+' posts='+posts.length+' admitted='+submissions.length);
    }
    try{
        await until(()=>posts.length===5,'all five POSTs must arrive before any reply');assert.equal(submissions.length,0);
        admit();
        if(stop){
            await until(()=>submissions.length===2,'first two admissions');
            if(!await page.locator('[data-plan-list]').isVisible())await page.locator('[data-task-expand]').click();
            await page.locator('[data-plan-list] p').filter({hasText:'已提交 · 生成中'}).first().waitFor();
            assert(!(await page.locator('[data-plan-list]').innerText()).includes('排队中'));
            await page.locator('[data-assistant-send]').click();
            await until(()=>attempts.size===5,'stop targets all five client IDs');late();
            await until(()=>cancelled.size===5,'late admissions cancelled');deliver();
            assert.equal(submissions.filter(s=>s.model==='test-video').length,0);
            await page.waitForFunction(()=>!CanvasDagRunner.busy(nodes.find(n=>n.agentDraft)));
            assert.equal(await page.evaluate(()=>nodes.filter(n=>n.agentOwner&&n.agentState==='cancelled').length),10);
        }else{
            await until(()=>submissions.some(s=>s.model==='test-video'),'first image unlocks its own clip');
            assert.deepEqual(submissions.filter(s=>s.model==='test-video').map(s=>s.canvas_target.target_node_id),['vid0']);
            deliver();await page.waitForFunction(()=>nodes.filter(n=>n.agentOwner&&n.agentState==='succeeded').length===10);
            assert.equal(submissions.length,10);assert(submissions.filter(s=>s.model==='test-video').every(s=>s.images.length===1));
        }
    }finally{admit();late();deliver();}
});
