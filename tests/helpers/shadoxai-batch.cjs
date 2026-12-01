const {fixture}=require('./canvas-browser.cjs');
const results=require('../../static/js/canvas-task-results.js'),clone=value=>JSON.parse(JSON.stringify(value));
async function setup(t,{reject,uncertain,completed=false}={}){
    const tasks=new Map(),submissions=[],deliveries=[];let document,version=0;
    const result=await fixture(t,'smart',true,{secureOrigin:true,apiHandler:request=>{
        const path=new URL(request.url()).pathname;
        if(completed&&path==='/api/canvases/canvas-test'&&request.method()==='PUT'&&document){
            const body=request.postDataJSON(),revision=document.revision;Object.assign(document,clone(body),{revision:revision+1});document.updated_at++;
            results.mergeDeliveries(document,{canvas_id:document.id,result_version:version,deliveries:clone(deliveries.filter(item=>item.version>(body.task_result_version||0)))});
            return {status:200,body:{canvas:document}};
        }
        if(completed&&path.endsWith('/task-results'))return {status:200,body:{canvas_id:document.id,result_version:version,deliveries:clone(deliveries.filter(item=>item.version>Number(new URL(request.url()).searchParams.get('delivered_after')||0)))}};
        if(path.endsWith('/batch-preview')){
            const body=request.postDataJSON();return {status:200,body:{prepared:body.items.map(item=>({nodeId:item.node_id,kind:item.kind,credit_estimate:{status:'unknown'}})),skipped:[],estimated_credits:'20',unknownCount:2}};
        }
        if(/^\/api\/canvas-(image|video|llm|audio|model)-tasks$/.test(path)&&request.method()==='POST'){
            const body=request.postDataJSON();submissions.push(body);
            if(path.includes(reject+'-tasks'))return {status:422,body:{detail:'Invalid fixture parameters'}};
            const binding={version:3,canvas_id:body.canvas_id,canvas_kind:'smart',source_node_id:body.canvas_target.source_node_id,target_node_id:body.canvas_target.target_node_id,
                submitted_revision:body.canvas_target.base_revision,graph_sha256:body.canvas_target.input_sha256,request_sha256:'b'.repeat(64)};
            tasks.set(body.client_task_id,{id:body.client_task_id,status:'queued',canvas_binding:binding});
            if(path.includes(uncertain+'-tasks'))return {status:503,body:{detail:'Uncertain fixture response'}};
            return {status:200,body:{task_id:body.client_task_id,status:'queued',canvas_binding:binding}};
        }
        if(/^\/api\/canvas-(image|video|llm|audio|model)-tasks\//.test(path)){
            const task=tasks.get(path.split('/').pop());
            if(completed&&task.status==='queued'){
                const kind=path.match(/canvas-(\w+)-tasks/)[1],url='/output/generated-'+kind+'.'+({image:'png',video:'mp4',audio:'mp3',model:'glb'}[kind]||'txt');
                task.status='succeeded';task.canvas_edit_generation=1;task.result=kind==='llm'?{text:'新生成的文本'}:{[{image:'images',video:'videos',audio:'audios',model:'models'}[kind]]:[url]};
                const node=kind==='llm'?{id:'result_'+task.id,type:'smart-prompt',text:task.result.text}:{id:'result_'+task.id,type:kind==='image'||kind==='video'?'smart-image':'smart-'+kind,images:[{url,kind}]};
                deliveries.push({task_id:task.id,version:++version,target_id:task.canvas_binding.target_node_id,node});
                results.mergeDeliveries(document,{canvas_id:document.id,result_version:version,deliveries:clone(deliveries)});
            }
            return {status:200,body:task};
        }
    }});
    document=result.record;
    await result.page.addScriptTag({url:'/static/js/canvas-task-bindings.js'});
    await result.page.evaluate(()=>{
        Object.defineProperty(MemberCanvasEdit,'canSave',{get(){return this.canEdit;}});Object.defineProperty(MemberCanvasEdit.active.lease,'revision',{get(){return canvas.revision;}});
        apiProviders=[{id:'p',name:'测试供应商',has_key:true,image_models:['test'],video_models:['test-video'],chat_models:['test'],audio_models:['speech-2.8-hd'],model_models:['3.0'],model_policies:{'video:test-video':{resolutions:['720p'],duration_min:1,duration_max:15}}}];
        nodes=[{id:'text',type:'smart-prompt',text:'旧文本',textGeneration:{providerId:'p',model:'test',input:'写故事'}},
            {id:'image',type:'smart-image',generationKind:'image',promptDraftText:'雨夜',runSettings:{engine:'api',apiKind:'image',provider_id:'p',model:'test',resolution:'1k',ratio:'square',count:1}},
            {id:'video',type:'smart-image',generationKind:'video',promptDraftText:'雨夜镜头',runSettings:{engine:'api',apiKind:'video',videoProvider:'p',videoModel:'test-video',videoResolution:'720p',videoDuration:5,videoAspect:'16:9'}},
            {id:'audio',type:'smart-audio',audioGeneration:{provider_id:'p',model:'speech-2.8-hd',mode:'speech',prompt:'你好',timbre_id:'male-qn-qingse'}},
            {id:'model',type:'smart-model',modelGeneration:{provider_id:'p',model:'3.0',mode:'text',prompt:'陶瓷猫',generate_type:'Normal',face_count:300000}}];
        nodes.forEach((node,index)=>Object.assign(node,{x:260+(index%3)*260,y:200+Math.floor(index/3)*280,images:[]}));canvas.connections=[];
        window.batchFrame=ShadoxAICanvasFrames.create(nodes.map(node=>node.id));
    });
    return {...result,tasks,submissions};
}
module.exports={setup};
