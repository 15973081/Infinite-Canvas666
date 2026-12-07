const test=require('node:test'),assert=require('node:assert/strict');
const {setup}=require('./helpers/shadoxai-batch.cjs');
const spec={api_providers:[{id:'p',name:'Test',enabled:true,has_key:true,chat_models:['test'],image_models:['test'],video_models:['test-video'],
    capabilities:{test:{resolutions:['1k'],aspect_ratios:['16:9']},'test-video':{max_ref_images:8,resolutions:['720p'],output_duration:{min:3,max:9,default:6,allowed:[3,6,9]},duration_max_by_resolution:{'720p':7}}}}]};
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
    const file=async (name,n)=>root.locator('[data-file]').setInputFiles({name,mimeType:'text/plain',buffer:Buffer.from(Array.from({length:n},(_,i)=>'# 第'+(i+1)+'集 开球\n人物：第'+(i+1)+'位球员\n镜头1（6秒）球馆里第'+(i+1)+'位球员入场。').join('\n'))});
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
    await page.route('**/api/canvas-video-tasks',r=>r.request().postDataJSON().prompt.includes('拒绝镜头')?r.fulfill({status:422,json:{detail:{code:'TEST_REJECTION',message:'拒绝'}}}):r.fallback());
    const text='# 第一集\n镜头1（6秒）入店。\n镜头2（6秒）对话。\nEpisode 2\n镜头1（6秒）拒绝镜头。\n镜头2（6秒）离场。';
    await root.locator('[data-file]').setInputFiles({name:'分镜.txt',mimeType:'text/plain',buffer:Buffer.from(text)});
    await root.getByText('余额不足',{exact:true}).waitFor();assert(await root.locator('[data-launch]').isDisabled());assert(await root.locator('[data-outline]').isDisabled());assert.equal(submissions.length,0);
    balance=100;await root.getByRole('button',{name:'全选',exact:true}).click();await root.getByRole('button',{name:'启动狂暴出片 · 12 积分'}).click();
    await root.getByText('成功 3 镜，失败 1 镜',{exact:true}).waitFor({timeout:60000});
    assert.equal(merged.length,2);assert.equal(submissions.filter(v=>v.model==='test-video').length,3);
    assert.deepEqual(await page.evaluate(()=>CanvasSeries.parse(CanvasSeries.decode(new Uint8Array([0xb5,0xda,0xd2,0xbb,0xbc,0xaf,10,0xc7,0xf2,0xcc,0xfc])))[0].source),'球厅');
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
    await root.locator('[data-file]').setInputFiles({name:'references.md',mimeType:'text/plain',buffer:Buffer.from('# 第一集\n人物：老张\n镜头1（6秒）老张入场。\n# 第二集\n人物：老张\n镜头1（6秒）老张离开。')});await root.locator('[data-outline]').click();await root.getByText('分镜拆解结束').waitFor();
    const result=await page.evaluate(id=>nodes.filter(n=>n.agentOwner&&n.generationKind==='video').map(n=>[n.promptDraftText.includes('电影写实'),canvas.connections.some(e=>e.from===id&&e.to===n.id&&e.target_port==='image_ref')]),id);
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
    await root.getByRole('button',{name:'启动狂暴出片 · 25 积分'}).waitFor();
    await root.getByText('仅用画布已有素材',{exact:true}).click();
    await root.getByRole('button',{name:'启动狂暴出片 · 23 积分'}).waitFor();assert(await root.locator('[data-launch]').isDisabled());
    await root.getByText('画布优先 + 模型补全',{exact:true}).click();
    await root.locator('[data-outline]').click();await root.getByText('分镜拆解结束').waitFor();
    const data=await page.evaluate(id=>{const images=nodes.filter(n=>n.agentOwner&&n.generationKind==='image'),videos=nodes.filter(n=>n.agentOwner&&n.generationKind==='video');
        const asset=images.find(n=>n.label==='小林 · 参考图');
        return {durations:videos.map(n=>n.runSettings.videoDuration),imageCount:images.length,bindings:canvas.connections.filter(e=>e.from===asset?.id||e.from===id).map(e=>e.from),asset:asset?.id,
            automatic:CanvasSeriesPlan.pack({shots:['他进门','他回头','他离开'].map(raw=>({raw,count:1,assets:[],seconds:4}))},'auto',12,{min:2,max:30})};},ref);
    assert.deepEqual(data.durations,[15,8]);assert.equal(data.imageCount,1);assert(data.bindings.includes(ref)&&data.bindings.includes(data.asset));
    assert.equal(data.automatic.length,1);assert.match(data.automatic[0].text,/\[8-12s\]/);assert.equal(submissions.length,0);
});
test('episode assets are quoted once, delivered before dependent shots and shared across episodes',async t=>{
    const {root,page,submissions}=await open(t);
    const script='# 第一集\n人物：小林\n镜头1（6秒）小林推门。\n# 第二集\n人物：小林\n镜头1（6秒）小林离开。';
    await root.locator('[data-file]').setInputFiles({name:'剧本.md',mimeType:'text/plain',buffer:Buffer.from(script)});
    await root.getByRole('button',{name:'启动狂暴出片 · 8 积分'}).click();
    await root.getByText('成功 2 镜，失败 0 镜',{exact:true}).waitFor({timeout:60000});
    assert.equal(submissions.length,3);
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
        const pack=(board,mode='auto')=>CanvasSeriesPlan.pack(board,mode,12,range).map(s=>[s.count,s.duration,s.adjustment]);
        const board=CanvasSeriesPlan.directed({assets:[],shots:['进门','回头','落座','起身','开灯'].map((action,i)=>({action,subject:'老张',framing:'中景',scene:i<3?'球厅':'客厅',seconds:i<3?4:6,assets:[]}))});
        return {automatic:pack(board),fixed:pack(CanvasSeriesPlan.imported('镜头1（12秒）推门\n镜头2（8秒）回头'),'fixed'),
            bounded:pack(CanvasSeriesPlan.imported('[30s / 4镜头] 推门。回头。落座。开灯。'))};
    });
    assert.deepEqual(result.automatic,[[3,12,''],[2,12,'']]);
    assert.deepEqual(result.fixed,[[1,12,''],[1,8,'']]);
    assert.deepEqual(result.bounded,[[4,24,'30s → 24s']]);
});
test('ordinary drama needs a quoted director task and confirmed shots before media packaging',async t=>{
    const catalog=structuredClone(spec);catalog.api_providers[0].capabilities['test-video']={max_ref_images:8,resolutions:['720p'],output_duration:{min:2,max:30,default:5}};
    const {root,page,submissions}=await open(t,{catalog});
    await page.addScriptTag({url:'/static/js/canvas-llm-tasks.js'});
    const calls=[],quotes=[],records=new Map();
    await page.route('**/generation-preview',r=>{const kind=r.request().postDataJSON().kind;quotes.push(kind);return r.fulfill({json:{credit_estimate:{status:'estimated',credits:kind==='llm'?7:2}}});});
    const board={assets:[{name:'酒店经理',type:'character',aliases:['经理']},{name:'经理',type:'character'},{name:'晚上',type:'scene'}],
        shots:[2,7,3].map((seconds,i)=>({scene:'宴会厅',subject:'酒店经理',framing:['特写','中景','近景'][i],action:['银行卡落下','经理停下，观察两人','视线转向门口'][i],dialogue:i===1?'苏倩：分手吧。':'',seconds,assets:['经理','酒店经理','晚上']}))};
    await page.route('**/api/canvas-llm-tasks**',async r=>{
        if(r.request().method()==='POST'){
            const body=r.request().postDataJSON(),target=body.canvas_target;calls.push(body);
            const rec={id:body.client_task_id,status:'succeeded',result:{text:JSON.stringify(board)},canvas_binding:{version:3,canvas_id:body.canvas_id,canvas_kind:'smart',source_node_id:target.source_node_id,target_node_id:target.target_node_id,submitted_revision:target.base_revision,graph_sha256:target.input_sha256,request_sha256:'a'.repeat(64)}};
            records.set(rec.id,rec);return r.fulfill({json:{...rec,task_id:rec.id}});
        }
        return r.fulfill({json:records.get(new URL(r.request().url()).pathname.split('/').pop())});
    });
    const source='场景：宴会厅，晚上\n酒店经理在场。苏倩拿出银行卡：“分手吧。”经理转头。';
    await root.locator('[data-file]').setInputFiles({name:'普通剧本.md',mimeType:'text/plain',buffer:Buffer.from('# 第一集\n'+source)});
    await root.getByText(/待生成分镜/).first().waitFor();assert.deepEqual(quotes,[]);
    await root.locator('[data-write-board]').click();await root.getByRole('button',{name:'确认生成分镜稿 · 7 积分'}).click();
    await root.locator('[data-confirm-board]').waitFor();assert.equal(calls.length,1);
    assert.equal(calls[0].storyboard_draft,true);assert.equal(JSON.parse(calls[0].message).script,source);assert(quotes.every(k=>k==='llm'));
    await root.locator('[data-episodes] summary').first().click();
    await root.getByText('参考资产：酒店经理',{exact:true}).waitFor();
    await root.locator('[data-confirm-board]').click();
    await root.getByText(/3 镜 \/ 1 段 · 补图 1 张/).waitFor();assert.match(await root.locator('[data-episodes]').textContent(),/\[2-9s\]/);
    await root.locator('[data-duration]').fill('7');await root.locator('[data-duration]').press('Tab');
    await root.getByText(/3 镜 \/ 3 段 · 补图 1 张/).waitFor();assert.equal(calls.length,1);assert.equal(submissions.length,0);
    await root.getByRole('button',{name:'修改第 2 镜'}).click();
    await root.getByRole('textbox',{name:'镜头内容'}).fill('近景，酒店经理看向门口，留出反应停顿。');
    await root.getByRole('spinbutton',{name:'镜头秒数'}).fill('8');
    await root.getByRole('button',{name:'保存本镜'}).click();
    await root.locator('[data-confirm-board]').waitFor();assert(await root.locator('[data-launch]').isDisabled());
    assert.equal(calls.length,1);
    await root.locator('[data-confirm-board]').click();
    const saved=await page.evaluate(()=>nodes.find(n=>n.seriesBoards)?.seriesBoards[0]);
    assert.deepEqual(saved.board.shots.map(s=>s.seconds),[2,8,3]);assert.equal(saved.confirmed,true);
    await root.getByRole('button',{name:'重写本集分镜'}).click();
    await root.getByRole('button',{name:'确认生成分镜稿 · 7 积分'}).click();
    await root.locator('[data-confirm-board]').waitFor();assert.equal(calls.length,2);assert.equal(submissions.length,0);
});
test('numbered imported shot tables and explicit groups keep their authored order and seconds',async t=>{
    const {page}=await open(t);
    const data=await page.evaluate(()=>{
        const range={min:2,max:30};
        const original='【12s · 3镜】\n镜头1（2秒）全景\n镜头2（7秒）反应镜头\n镜头3（3秒）回视';
        const board=CanvasSeriesPlan.imported(original);
        const table='| 镜号 | 画面 | 时长 |\n| --- | --- | --- |\n| 01 | 入场 | 2秒 |\n| 02 | 停顿 | 7秒 |';
        return {times:board.shots.map(s=>s.seconds),group:CanvasSeriesPlan.pack(board,'auto',5,range),table:CanvasSeriesPlan.imported(table).shots.map(s=>s.seconds)};
    });
    assert.deepEqual(data.times,[2,7,3]);assert.deepEqual(data.table,[2,7]);assert.equal(data.group.length,1);assert.match(data.group[0].text,/\[2-9s\].*反应镜头/);
});
test('workspace model changes repackage the same six authored shots and refresh the approval total',async t=>{
    const catalog=structuredClone(spec),p=catalog.api_providers[0];
    p.video_models=['wide','narrow','steps'];
    for(const [i,name] of p.video_models.entries()){
        p.capabilities[name]={resolutions:['720p'],max_ref_images:3,output_duration:{min:4,max:[30,15,12][i],default:12,...(i===2?{allowed:[4,8,12]}:{})}};
    }
    const {root,page,submissions}=await open(t,{catalog});
    const quoted=[],textCalls=[];
    await page.route('**/api/canvas-llm-tasks**',r=>{textCalls.push(r.request().url());return r.abort();});
    await page.route('**/generation-preview',r=>{const b=r.request().postDataJSON();quoted.push(b);
        return r.fulfill({json:{credit_estimate:{status:'estimated',credits:b.kind==='image'?2:b.request.duration*(1+p.video_models.indexOf(b.request.model))}}});});
    const source='场景：宴会厅\n镜头1（3秒）建立全景\n镜头2（2秒）手部特写\n镜头3（4秒）反应\n镜头4（6秒）对白\n场景：街口\n镜头5（5秒）出门\n镜头6（4秒）回头';
    await root.locator('[data-file]').setInputFiles({name:'已定稿.md',mimeType:'text/plain',buffer:Buffer.from(source)});
    await root.locator('[data-duration]').fill('30');await root.locator('[data-duration]').press('Tab');
    for(const [i,expected] of [[0,'2 段'],[1,'2 段'],[2,'3 段']]){
        await root.locator('[data-video]').selectOption(String(i));
        await page.waitForFunction(()=>!document.querySelector('[data-launch]').disabled);
        const bill=await root.locator('[data-bill]').innerText();assert(bill.includes('6 镜 / '+expected),bill);
        const durations=quoted.filter(b=>b.kind==='video'&&b.request.model===p.video_models[i]).map(b=>b.request.duration);
        const detail=await root.locator('[data-episodes] details').first().locator('p').first().textContent();
        const street=detail.slice(detail.indexOf('场景：街口'));assert(!street.includes('宴会厅'),street);
        if(i<2){assert(detail.includes('[3-5s] 镜头2（2秒）手部特写'),detail);assert(detail.includes('15s · 4镜连拍')&&detail.includes('9s · 2镜连拍'),detail);}
        assert(durations.length);assert(durations.every(s=>s>=4&&s<=p.capabilities[p.video_models[i]].output_duration.max));
        if(i===2)assert(durations.every(s=>[4,8,12].includes(s)));
        if(i===0)assert(bill.includes('视频 24'));if(i===1)assert(bill.includes('视频 48'));
    }
    assert.equal(textCalls.length,0);assert.equal(submissions.length,0);
});
test('packing looks ahead past a short tail and honours lighting, conversation and unique image inputs',async t=>{
    const {page}=await open(t);
    const result=await page.evaluate(()=>{
        const base={scene:'厅内',lighting:'晚',count:1,raw:'动作',assets:[]};
        const pack=(shots,max,limit=4,target=max)=>CanvasSeriesPlan.pack({shots:shots.map(s=>({...base,...s}))},'auto',target,{min:4,max,max_ref_images:limit});
        return {
            tail:pack([6,2,4,2].map(seconds=>({seconds})),10).map(s=>s.duration),
            beat:pack([3,2,4,6].map((seconds,i)=>({seconds,continuity:i<3?'问答':''})),15,4,8).map(s=>s.count),
            lighting:pack([{seconds:4},{seconds:5,lighting:'清晨'}],30).map(s=>s.duration),
            refs:pack([{seconds:5,assets:['甲','乙']},{seconds:4,assets:['乙']},{seconds:5,assets:['丙']}],30,2).map(s=>s.count),
            impossible:(()=>{try{pack([{seconds:2},{seconds:6,scene:'街口'}],30);}catch(e){return e.message;}})()
        };
    });
    assert(result.tail.every(s=>s>=4)&&result.tail.reduce((a,b)=>a+b,0)===14);
    assert.deepEqual(result.beat,[3,1]);assert.deepEqual(result.lighting,[4,5]);assert.deepEqual(result.refs,[2,1]);
    assert.match(result.impossible,/短镜/);
});
test('one episode submits five independent videos before any provider admission returns',async t=>{
    const {page,root,submissions}=await open(t);
    const firstWave=[];let release,allIssued;
    const held=new Promise(r=>release=r),started=new Promise(r=>allIssued=r);
    await page.route('**/api/canvas-video-tasks',async r=>{firstWave.push(r.request().postDataJSON().client_task_id);if(firstWave.length===5)allIssued();await held;return r.fallback();});
    const script='# 第一集\n'+Array.from({length:5},(_,i)=>'【6s · 1镜】镜头'+(i+1)+'（6秒）球员入场').join('\n');
    await root.locator('[data-file]').setInputFiles({name:'五镜.md',mimeType:'text/plain',buffer:Buffer.from(script)});
    await root.getByRole('button',{name:'启动狂暴出片 · 15 积分'}).click();
    let timer;
    try{
        await Promise.race([started,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('并发请求数 '+firstWave.length)),10000);})]);
        assert.equal(submissions.length,0);
    }finally{clearTimeout(timer);release();}
    await root.getByText('成功 5 镜，失败 0 镜',{exact:true}).waitFor({timeout:60000});
    assert.equal(submissions.length,5);
});
test('existing-only submits each segment with exactly its cast and location in slot order',async t=>{
    const {page,root,submissions}=await open(t);
    const names=['林辰','苏倩','酒店经理','宴会厅'];
    await page.evaluate(names=>names.forEach((label,i)=>{
        const node=createNode(i*300,0,[{kind:'image',url:'/assets/ref-'+i+'.png',name:label}],{select:false});
        node.label=label;
    }),names);
    await root.locator('[data-ref-summary]').click();
    await root.getByText('仅用画布已有素材',{exact:true}).click();
    const source='# 第一集\n场景：宴会厅\n角色：林辰、苏倩、酒店经理\n镜头1（6秒）林辰与苏倩进门。\n镜头2（6秒）酒店经理关门。';
    await root.locator('[data-file]').setInputFiles({name:'已有素材.md',mimeType:'text/plain',buffer:Buffer.from(source)});
    await root.getByRole('button',{name:'启动狂暴出片 · 6 积分'}).click();
    await root.getByText('成功 2 镜，失败 0 镜',{exact:true}).waitFor();
    assert.equal(submissions.length,2);
    for(const request of submissions){
        assert.equal(request.model,'test-video');
        const expected=request.prompt.includes('关门')?['酒店经理','宴会厅']:['林辰','苏倩','宴会厅'];
        assert.deepEqual(request.images.map(item=>item.name).sort(),expected.sort());
        request.images.forEach((item,i)=>assert(request.prompt.includes('@图片'+(i+1)+' → '+item.name),request.prompt));
    }
    assert.equal(await page.evaluate(()=>nodes.filter(n=>n.agentOwner&&n.generationKind==='image').length),0);
});
test('only segments referencing a missing actor wait for the shared base image',async t=>{
    const {page,root,submissions}=await open(t);
    let release,early;
    const hold=new Promise(r=>release=r),independent=new Promise(r=>early=r);
    await page.route('**/api/canvas-image-tasks',async r=>{await hold;return r.fallback();});
    await page.route('**/api/canvas-video-tasks',r=>{
        if(r.request().postDataJSON().prompt.includes('空镜'))early();
        return r.fallback();
    });
    const source='# 第一集\n角色：小林\n镜头1（6秒）小林推门。\n镜头2（6秒）街景空镜。\n镜头3（6秒）小林坐下。';
    await root.locator('[data-file]').setInputFiles({name:'补图.md',mimeType:'text/plain',buffer:Buffer.from(source)});
    await root.getByRole('button',{name:'启动狂暴出片 · 11 积分'}).click();
    let timer;
    try{
        await Promise.race([independent,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('独立视频仍等待无关补图')),5000);})]);
        assert(submissions.every(v=>!v.prompt.includes('小林')));
    }finally{clearTimeout(timer);release();}
    await root.getByText('成功 3 镜，失败 0 镜',{exact:true}).waitFor();
    assert.equal(submissions.length,4);
    const dependent=submissions.filter(v=>v.model==='test-video'&&v.prompt.includes('小林'));
    assert.equal(dependent.length,2);
    assert.equal(dependent[0].images[0].url,dependent[1].images[0].url);
});
test('an indivisible group keeps its lead and scene at the reference limit and lists the omitted prop',async t=>{
    const catalog=structuredClone(spec);
    catalog.api_providers[0].capabilities['test-video'].max_ref_images=2;
    const {root,page,submissions}=await open(t,{catalog});
    const names=['钥匙','门卫','林辰','宴会厅'];
    await page.evaluate(names=>names.forEach((label,i)=>{
        const node=createNode(i*300,0,[{kind:'image',url:'/assets/cast-'+i+'.png',name:label}],{select:false});
        node.label=label;
    }),names);
    const source='# 第一集\n主角：林辰\n人物：门卫\n道具：钥匙\n场景：宴会厅\n【6s · 1镜】门卫将钥匙交给林辰。';
    await root.locator('[data-file]').setInputFiles({name:'限额.md',mimeType:'text/plain',buffer:Buffer.from(source)});
    await root.getByRole('button',{name:'启动狂暴出片 · 3 积分'}).waitFor();
    assert.match(await root.locator('[data-episodes]').textContent(),/未接入：.*钥匙/);
    await root.locator('[data-launch]').click();
    await root.getByText('成功 1 镜，失败 0 镜',{exact:true}).waitFor();
    assert.deepEqual(submissions[0].images.map(r=>r.name),['林辰','宴会厅']);
});
test('a text-only capability quotes videos without an image model or base image tasks',async t=>{
    const catalog=structuredClone(spec),provider=catalog.api_providers[0];
    provider.capabilities['test-video'].max_ref_images=0;
    provider.image_models=[];
    const {root,file,submissions}=await open(t,{catalog});
    await file('文生视频.md',1);
    await root.getByRole('button',{name:'启动狂暴出片 · 3 积分'}).waitFor();
    assert.match(await root.locator('[data-range]').textContent(),/仅文生视频/);
    await root.locator('[data-launch]').click();
    await root.getByText('成功 1 镜，失败 0 镜',{exact:true}).waitFor();
    assert.equal(submissions.length,1);
    assert.equal(submissions[0].images.length,0);
});
