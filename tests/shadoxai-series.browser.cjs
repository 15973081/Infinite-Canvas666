const test=require('node:test'),assert=require('node:assert/strict');
const {setup}=require('./helpers/shadoxai-batch.cjs');
const spec={api_providers:[{id:'p',name:'Test',enabled:true,has_key:true,image_models:['test'],video_models:['test-video'],
    capabilities:{test:{resolutions:['1k'],aspect_ratios:['16:9']},'test-video':{resolutions:['720p'],output_duration:{min:3,max:9,default:6,allowed:[3,6,9]},duration_max_by_resolution:{'720p':7}}}}]};
async function open(t,{catalog=spec}={}){
    const f=await setup(t,{completed:true}),{page}=f;
    await page.route('**/api/config',r=>r.fulfill({json:catalog}));
    await page.route('**/generation-preview',r=>r.fulfill({json:{credit_estimate:{status:'estimated',credits:r.request().postDataJSON().kind==='image'?2:3}}}));
    await page.route('**/batch-preview',r=>{
        const {items}=r.request().postDataJSON();const prepared=items.map(v=>({nodeId:v.node_id,kind:v.kind,credit_estimate:{status:'estimated',credits:v.kind==='image'?2:3}}));
        return r.fulfill({json:{prepared,skipped:[],estimated_credits:prepared.reduce((a,v)=>a+v.credit_estimate.credits,0),unknownCount:0}});
    });
    await page.route('**/api/account/credits?*',r=>r.fulfill({json:{wallet:{availableBalance:1000}}}));
    await page.getByRole('button',{name:'打开创作助手',exact:true}).click();await page.locator('[data-series-mode]').click();
    await page.waitForFunction(()=>document.querySelector('[data-video]')?.options.length);
    const root=page.locator('[data-series]');
    const file=async (name,n)=>root.locator('[data-file]').setInputFiles({name,mimeType:'text/plain',buffer:Buffer.from(Array.from({length:n},(_,i)=>'# 第'+(i+1)+'集 开球\n球馆里第'+(i+1)+'位球员入场。').join('\n'))});
    return {...f,root,file};
}
test('series imports twenty episodes, guards paid admission, builds separate frames and continues after one rejected image',async t=>{
    const {page,root,file,submissions}=await open(t);
    await file('script.docx',1);await root.getByText('狂暴出片仅支持 .md 和 .txt 文件').waitFor();
    await file('script.md',20);await root.getByRole('button',{name:'启动狂暴出片 · 100 积分'}).waitFor();
    assert.equal(submissions.length,0);await root.getByRole('button',{name:'前 10 集'}).click();
    await root.getByRole('button',{name:'启动狂暴出片 · 50 积分'}).waitFor();
    await root.locator('[data-duration]').fill('17');await root.locator('[data-duration]').press('Tab');
    await root.getByText(/17 秒调整为 6 秒/).waitFor();
    await page.locator('[data-chat-mode]').click();await page.locator('[data-series-mode]').click();assert.equal(await root.locator('[data-episodes] input:checked').count(),10);
    await root.locator('[data-outline]').click();await root.getByText('分镜拆解结束').waitFor();
    assert.equal(submissions.length,0);
    const boxes=await page.evaluate(()=>nodes.filter(n=>n.type==='smart-frame'&&n.agentFrame===n.id).map(nodeRect));assert.equal(boxes.length,10);
    for(let i=1;i<boxes.length;i++)assert(boxes[i].y>=boxes[i-1].y+boxes[i-1].height+80);
    await page.route('**/api/canvas-image-tasks',r=>{
        if(r.request().postDataJSON().prompt.includes('第3位'))return r.fulfill({status:422,json:{detail:{code:'SHOT_REJECTED',message:'模拟审核拒绝'}}});
        return r.fallback();
    });
    await root.locator('[data-launch]').click();
    await root.locator('[data-summary]').filter({hasText:/成功.*失败/}).waitFor({timeout:120000});
    assert.equal(await root.locator('[data-summary]').textContent(),'成功 9 镜，失败 1 镜',await root.locator('[data-episodes]').textContent());
    assert.equal(submissions.filter(v=>v.model==='test-video').length,9);
    assert(submissions.filter(v=>v.model==='test-video').every(v=>v.images.some(i=>i.url.includes('generated-image'))));
    assert.match(await root.locator('[data-episodes]').textContent(),/SHOT_REJECTED/);
    assert.equal(await page.evaluate(()=>nodes.filter(n=>n.seriesResult).length),9);
});
test('series stop cancels accepted queued work before later episode admission',async t=>{
    const {page,root,file,submissions,tasks}=await open(t);
    let released;const gate=new Promise(resolve=>released=resolve),cancelled=[];
    await page.route('**/api/canvas-image-tasks/*',async r=>{
        const id=new URL(r.request().url()).pathname.split('/').pop();
        if(tasks.has(id)){await gate;return r.fulfill({json:{...tasks.get(id),status:'cancelled',error:'已取消'}});}
        return r.fallback();
    });
    await page.route('**/api/canvas-image-tasks/*/cancel',r=>{cancelled.push(r.request().url());released();return r.fulfill({json:{status:'cancelled'}});});
    await file('episodes.txt',10);await root.getByRole('button',{name:'启动狂暴出片 · 50 积分'}).click();
    await page.waitForFunction(()=>nodes.some(n=>n.pendingTasks?.length));
    await root.locator('[data-stop]').click();await root.getByText('批处理已停止',{exact:true}).waitFor();
    assert.equal(cancelled.length,1);assert.equal(submissions.length,1);
});
test('multi-shot episodes preserve successful siblings, assemble in order and reject insufficient funds',async t=>{
    const {page,root,submissions}=await open(t);
    let balance=1,merged=[];
    await page.route('**/api/account/credits?*',r=>r.fulfill({json:{wallet:{availableBalance:balance}}}));
    await page.route('**/api/smart-canvas/timeline-concat',r=>{merged=r.request().postDataJSON().urls;return r.fulfill({json:{url:'/output/series.mp4',kind:'video',name:'第一集成片'}});});
    await page.route('**/api/canvas-image-tasks',r=>r.request().postDataJSON().prompt.includes('拒绝镜头')?r.fulfill({status:422,json:{detail:{code:'TEST_REJECTION',message:'拒绝'}}}):r.fallback());
    const text='# 第一集\n镜头1 入店。\n镜头2 对话。\nEpisode 2\n镜头1 拒绝镜头。\n镜头2 离场。';
    await root.locator('[data-file]').setInputFiles({name:'分镜.txt',mimeType:'text/plain',buffer:Buffer.from(text)});
    await root.getByText('余额不足',{exact:true}).waitFor();assert(await root.locator('[data-launch]').isDisabled());assert(await root.locator('[data-outline]').isDisabled());assert.equal(submissions.length,0);
    balance=100;await root.getByRole('button',{name:'全选',exact:true}).click();await root.getByRole('button',{name:'启动狂暴出片 · 20 积分'}).click();
    await root.getByText('成功 3 镜，失败 1 镜',{exact:true}).waitFor({timeout:60000});
    assert.equal(merged.length,2);assert.equal(submissions.filter(v=>v.model==='test-video').length,3);
    assert.deepEqual(await page.evaluate(()=>CanvasSeries.parse(CanvasSeries.decode(new Uint8Array([0xb5,0xda,0xd2,0xbb,0xbc,0xaf,10,0xc7,0xf2,0xcc,0xfc])))[0].shots),['球厅']);
});
test('batch visual brief resolves real shared references on every episode without paid tasks',async t=>{
    const {page,root,file,submissions}=await open(t);
    const id=await page.evaluate(()=>{
        const ref=createNode(0,0,[{kind:'image',url:'/assets/actor.png',name:'老张'}],{select:false});
        const owner=createPromptNode(320,0);CanvasVisualStory.write(owner,{style:'电影写实',bindings:{老张:ref.id}});return ref.id;
    });
    await page.locator('[data-chat-mode]').click();await page.locator('[data-series-mode]').click();
    await root.locator('[data-ref-summary]').click();await root.locator('[data-ref-search]').fill('@本片视觉设定');
    await root.locator('[data-ref-search]').press('Enter');
    await file('references.md',2);await root.locator('[data-outline]').click();await root.getByText('分镜拆解结束').waitFor();
    const result=await page.evaluate(id=>nodes.filter(n=>n.agentOwner&&n.generationKind==='image').map(n=>[n.promptDraftText.includes('电影写实'),canvas.connections.some(e=>e.from===id&&e.to===n.id&&e.target_port==='image_ref')]),id);
    assert.deepEqual(result,[[true,true],[true,true]]);assert.equal(submissions.length,0);
});
test('stop retains cancellation for an image admission whose receipt arrives late',async t=>{
    const {page,root,file,submissions}=await open(t);
    let enter,release,finish;const entered=new Promise(r=>enter=r),hold=new Promise(r=>release=r),done=new Promise(r=>finish=r);
    const cancels=[];
    await page.route('**/api/canvas-image-tasks',async r=>{enter();await hold;return r.fallback();});
    await page.route('**/api/canvas-image-tasks/*',async r=>{await done;return r.fulfill({json:{id:new URL(r.request().url()).pathname.split('/').pop(),status:'cancelled',error:'已撤销'}});});
    await page.route('**/api/canvas-image-tasks/*/cancel',r=>{cancels.push(r.request().url());finish();return r.fulfill({json:{status:'cancelled'}});});
    await file('episodes.txt',2);await root.getByRole('button',{name:'启动狂暴出片 · 10 积分'}).click();
    await entered;await root.locator('[data-stop]').click();release();
    await root.getByText('批处理已停止',{exact:true}).waitFor();assert.equal(cancels.length,1);assert.equal(submissions.length,1);
});

test('series quote errors are readable and leave the editor available for a fresh quote',async t=>{
    const {page,root,file,submissions}=await open(t);
    const buttons=root.locator('.series-actions button');
    assert.deepEqual(await buttons.evaluateAll(items=>items.map(b=>[b.disabled,getComputedStyle(b).backgroundColor])),[[true,'rgb(30, 30, 36)'],[true,'rgb(30, 30, 36)']]);
    const trigger=root.getByRole('combobox',{name:'视频模型',exact:true});
    await trigger.click();await page.keyboard.press('Escape');assert(await root.isVisible());
    assert.equal(await trigger.getAttribute('aria-expanded'),'false');
    assert.equal(await root.locator('[data-duration]').inputValue(),'6');
    await page.route('**/generation-preview',r=>r.fulfill({status:403,json:{detail:{code:'route_not_migrated'}}}),{times:2});
    await file('剧本.md',2);
    await root.getByText('工作台接口尚未热更新，请重启本地服务后刷新页面',{exact:true}).waitFor();
    assert(await root.locator('[data-outline]').isDisabled());
    await root.getByRole('button',{name:'全选',exact:true}).click();
    await root.getByRole('button',{name:'启动狂暴出片 · 10 积分'}).waitFor();
    assert(await root.locator('[data-outline]').isEnabled());assert.equal(submissions.length,0);
});

test('custom episode ranges and paragraph division update the approval total before admission',async t=>{
    const {root,file,submissions}=await open(t);
    await file('剧本.md',20);
    for(const [input,count] of [['1-6',6],['8',8],['3,5,8',3]]){
        await root.locator('[data-selection]').fill(input);
        await root.getByRole('button',{name:'启动狂暴出片 · '+count*5+' 积分'}).waitFor();
        assert.equal(await root.locator('[data-episodes] input:checked').count(),count);
    }
    await root.locator('[data-file]').setInputFiles({name:'小说.txt',mimeType:'text/plain',buffer:Buffer.from(Array.from({length:20},(_,i)=>'段落'+i+'。').join('\n'))});
    await root.locator('[data-parts]').fill('10');await root.locator('[data-apply-parts]').click();
    await root.getByText('已解析 10 集 · 已选 10 集').waitFor();assert.equal(submissions.length,0);
});
test('explicit and automatic segments use their own duration quotes and source reference nodes',async t=>{
    const catalog=structuredClone(spec),cap=catalog.api_providers[0].capabilities['test-video'];
    cap.output_duration={min:2,max:30,default:5};cap.duration_max_by_resolution={};
    const {root,page,submissions}=await open(t,{catalog});
    const ref=await page.evaluate(()=>{
        const n=createNode(0,0,[{kind:'image',url:'/assets/actor.png',name:'老张'}],{select:false});n.label='老张';return n.id;
    });
    await page.locator('[data-chat-mode]').click();await page.locator('[data-series-mode]').click();
    await root.locator('[data-ref-summary]').click();await root.locator('[data-refs]').getByText('@老张',{exact:true}).click();
    await page.route('**/generation-preview',r=>{const b=r.request().postDataJSON();return r.fulfill({json:{credit_estimate:{status:'estimated',credits:b.kind==='video'?b.request.duration:2}}});});
    const script='# 第一集\n角色：老张、小林\n【15s · 3镜】\n老张进门。\n小林回头。\n两人对视。\n【8s · 1镜】老张离开。';
    await root.locator('[data-file]').setInputFiles({name:'剧本.md',mimeType:'text/plain',buffer:Buffer.from(script.replace('角色：老张、小林\n【15s · 3镜】','【15s · 3镜】角色：老张、小林'))});
    await root.getByRole('button',{name:'启动狂暴出片 · 29 积分'}).waitFor();
    await root.getByText('仅用画布已有素材',{exact:true}).click();
    await root.getByRole('button',{name:'启动狂暴出片 · 23 积分'}).waitFor();assert(await root.locator('[data-launch]').isDisabled());
    await root.getByText('画布优先 + 模型补全',{exact:true}).click();
    await root.locator('[data-outline]').click();await root.getByText('分镜拆解结束').waitFor();
    const data=await page.evaluate(id=>{const images=nodes.filter(n=>n.agentOwner&&n.generationKind==='image'),videos=nodes.filter(n=>n.agentOwner&&n.generationKind==='video');
        const asset=images.find(n=>n.label==='小林 · 参考图');
        return {durations:videos.map(n=>n.runSettings.videoDuration),imageCount:images.length,bindings:canvas.connections.filter(e=>e.from===asset?.id||e.from===id).map(e=>e.from),asset:asset?.id,
            automatic:CanvasSeriesPlan.compile('他进门。他回头。他离开。','auto',12,{min:2,max:30})};},ref);
    assert.deepEqual(data.durations,[15,8]);assert.equal(data.imageCount,3);assert(data.bindings.includes(ref)&&data.bindings.includes(data.asset));
    assert.equal(data.automatic.length,1);assert.match(data.automatic[0].text,/\[8-12s\]/);assert.equal(submissions.length,0);
});
test('episode assets are quoted once, delivered before dependent shots and shared across episodes',async t=>{
    const {root,page,submissions}=await open(t);
    const script='# 第一集\n人物：小林\n小林推门。\n# 第二集\n人物：小林\n小林离开。';
    await root.locator('[data-file]').setInputFiles({name:'剧本.md',mimeType:'text/plain',buffer:Buffer.from(script)});
    await root.getByRole('button',{name:'启动狂暴出片 · 12 积分'}).click();
    await root.getByText('成功 2 镜，失败 0 镜',{exact:true}).waitFor({timeout:60000});
    assert.equal(submissions.length,5);
    const targets=await page.evaluate(()=>{
        const assets=nodes.filter(n=>n.agentOwner&&n.label==='小林 · 参考图');
        return {assetCount:assets.length,linked:canvas.connections.filter(e=>e.from===assets[0]?.id&&e.target_port==='image_ref').length};
    });
    assert.deepEqual(targets,{assetCount:1,linked:2});
});
test('scene boundaries, fixed timing and explicit durations respect the selected resolution',async t=>{
    const {page}=await open(t);
    const result=await page.evaluate(()=>{
        const range={min:2,max:24};
        const compile=(source,mode='auto')=>CanvasSeriesPlan.compile(source,mode,12,range).map(s=>[s.count,s.duration,s.adjustment]);
        return {
            automatic:compile('场景：球厅\n推门。\n回头。\n落座。\n场景：客厅\n起身。\n开灯。'),
            fixed:compile('镜头1 推门\n镜头2（8秒）回头','fixed'),
            bounded:compile('[30s / 4镜头] 推门。回头。落座。开灯。'),
            inferred:CanvasSeriesPlan.assets('配角小林走进旧球厅。')
        };
    });
    assert.deepEqual(result.automatic,[[3,12,''],[2,12,'']]);
    assert.deepEqual(result.fixed,[[1,12,''],[1,8,'']]);
    assert.deepEqual(result.bounded,[[4,24,'30s → 24s']]);
    assert.deepEqual(result.inferred,['小林','旧球厅']);
});
