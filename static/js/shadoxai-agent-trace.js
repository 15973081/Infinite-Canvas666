/* Compact observations keep the model protocol and the visible conversation separate. */
const CanvasAgentTrace=(()=>{
    const MAX_AGENT_STEPS=8;
    function compact(value,limit=5000){
        function trim(v){
            if(typeof v==='string')return v.length>1600?v.slice(0,1600)+'…':v;
            if(Array.isArray(v))return v.slice(0,60).map(trim);
            if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,trim(x)]));
            return v;
        }
        const result=trim(value);
        if(JSON.stringify(result).length<=limit)return result;
        // Group identical video contracts before trimming a large model catalogue.
        const providers=Array.isArray(value)?value:value?.models;
        if(Array.isArray(providers)&&providers.some(p=>p?.video_specs)){
            const models=providers.map(p=>{
                const groups=new Map();
                for(const [model,spec] of Object.entries(p.video_specs||{})){
                    const key=JSON.stringify(spec);
                    if(!groups.has(key))groups.set(key,{...spec,models:[]});
                    groups.get(key).models.push(model);
                }
                return {provider_id:p.provider_id,video_groups:[...groups.values()],image:p.image,chat:p.chat,defaults:p.defaults};
            });
            const summary={models,...(value.index?{index:value.index.slice(0,8),total_nodes:value.index.length}:{})};
            if(JSON.stringify(summary).length<=16000)return summary;
        }
        if(result.models?.every?.(p=>p.video_groups)&&JSON.stringify(result).length<=16000)return result;
        if(Array.isArray(result))return {total:value.length,items:result.slice(0,6).map(x=>compact(x,1200))};
        const small={truncated:true};
        for(const k of ['id','node_id','title','type','state','status','model','position','lane_row','stage_col','media','duration','output_duration','input_video_rules','edit_input_video_rules','video_specs','models','aspect_ratio','prompt','index','nodes','edges','inputConstraints']){
            if(result[k]!==undefined){const next=trim(result[k]);if(JSON.stringify(next).length<limit/2)small[k]=next;else if(Array.isArray(next))small[k]=next.slice(0,4).map(x=>compact(x,600));}
        }
        return small;
    }
    function round(calls,values,number){
        return calls.map((call,i)=>({tool:call.tool,tool_call_id:call.tool_call_id||'call_'+number+'_'+i,args:call.args,output:JSON.stringify(compact(values[i]??{}))}));
    }
    function legacy(text){
        if(typeof text!=='string'||!text.startsWith('{'))return null;
        try{
            const rows=text.split('\n').map(JSON.parse);
            if(!rows.every(v=>v&&(v.canvas_id&&Array.isArray(v.index)||v.model&&v.provider_id||v.id&&v.position&&v.type)))return null;
            return rows.map(v=>({tool:v.canvas_id?'get_canvas':v.model?'get_model_schema':'get_node_detail',args:{},output:JSON.stringify(compact(v))}));
        }catch{return null;}
    }
    const labels={get_model_schema:'查询模型',get_canvas:'读取画布',get_canvas_outline:'读取画布与模型规格',get_node_detail:'读取节点',inspect_node_result:'检查节点',list_assets:'读取素材',create_node:'创建节点',connect_nodes:'连接节点',batch_run_subgraph:'安排生成'};
    function icon(kind,size=13){
        const paths={running:'<circle class="spin-track" cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 9 9"/>',done:'<path d="m5 12 4 4L19 6"/>',error:'<path d="m12 3 10 18H2zM12 9v4m0 4h.01"/>',focus:'<circle cx="12" cy="12" r="8"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>',stop:'<rect x="5" y="5" width="14" height="14" rx="2"/>',send:'<path d="m22 2-7 20-4-9-9-4zM22 2 11 13"/>'};
        if(!Object.hasOwn(paths,kind))return '';
        return '<svg class="assistant-icon icon-'+kind+'" width="'+size+'" height="'+size+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+paths[kind]+'</svg>';
    }
    function render(item){
        return (item.trace||[]).map(e=>{
            const result=JSON.parse(e.output||'{}'),state=['running','error'].includes(item.state)?item.state:'done';
            const id=result.node_id||result.id||e.args?.node_id;
            const focus=id&&nodes.some(n=>n.id===id)?'<button type="button" data-agent-focus="'+escapeAttr(id)+'">'+icon('focus')+'聚焦</button>':'';
            const retry=state==='error'?'<button type="button" data-trace-retry="'+item.index+'">重试</button>':'';
            return '<details class="assistant-tool-trace is-'+state+'"><summary>'+icon(state)+'<span>'+escapeHtml((labels[e.tool]||e.tool)+' '+(result.title||result.model||e.args?.title||''))+'</span>'+focus+retry+'</summary><pre>'+escapeHtml(JSON.stringify({参数:e.args,结果:result},null,2))+'</pre></details>';
        }).join('');
    }
    return {MAX_AGENT_STEPS,round,legacy,render,compact,icon,labels};
})();
