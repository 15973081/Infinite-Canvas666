/* Shared duration policy; provider-specific limits belong to their adapters. */
(function(root){
    const apimart=typeof module==='object'&&module.exports ? require('./apimart-video-policy.js') : root.ApimartVideoPolicy;
    function bounds(provider,model,defaults={min:1,max:60,auto:false},resolution){
        const contract=provider?.capabilities?.[model],output=contract?.output_duration;
        if(output)return {...output,max:Math.min(output.max,contract.duration_max_by_resolution?.[String(resolution).toLowerCase()]??output.max),configured:true,auto:contract.supports_auto_duration===true};
        // Older manual composer configurations can carry administrator range restrictions.
        const rule=provider?.model_policies?.['video:'+model];
        const configured=Number.isSafeInteger(rule?.duration_min)&&Number.isSafeInteger(rule?.duration_max);
        const capability=apimart?.capabilities(provider,model);
        if(rule?.allowed_durations?.length){
            const min=Math.max(configured?rule.duration_min:defaults.min,capability?.min??1);
            const max=Math.min(configured?rule.duration_max:defaults.max,capability?.max??Infinity);
            return {min,max,allowed:rule.allowed_durations,configured:true,auto:false};
        }
        if(capability)return {min:Math.max(capability.min,configured?rule.duration_min:capability.min),max:Math.min(capability.max,configured?rule.duration_max:capability.max),auto:!!capability.auto,configured};
        return configured ? {min:rule.duration_min,max:rule.duration_max,auto:false,configured:true} : {...defaults,configured:false};
    }
    function clamp(value,range){
        const n=Number(value);
        if(range.auto && n===-1)return -1;
        const target=Math.max(range.min,Math.min(range.max,Math.round(Number.isFinite(n)&&n>0?n:(range.default??5))));
        if(range.allowed){
            const choices=range.allowed.filter(v=>v>=range.min&&v<=range.max);
            if(!choices.length)throw Error('此模型没有可用的时长档位');
            return choices.reduce((best,v)=>Math.abs(v-target)<Math.abs(best-target)?v:best);
        }
        return target;
    }
    function choices(range,values){
        if(range.allowed?.length)return range.allowed.filter(v=>v>=range.min&&v<=range.max);
        return [...new Set([range.min,...values,range.max])].filter(n=>n===-1?range.auto:n>=range.min&&n<=range.max).sort((a,b)=>a-b);
    }
    function watch({read,apply,win=window}){
        let pending=false,last=0;
        async function refresh(){
            if(pending || win.document.hidden || Date.now()-last<1000)return;
            pending=true;
            try{apply(await read());last=Date.now();}catch(e){/* Keep the last valid rules during a temporary network failure. */}
            finally{pending=false;}
        }
        const visible=()=>{if(!win.document.hidden)void refresh();};
        const open=event=>{if(event.target.closest?.('.generation-settings-disclosure>summary,.duration-control>.smart-pill'))void refresh();};
        win.addEventListener('focus',visible);
        win.addEventListener('pageshow',visible);
        win.document.addEventListener('visibilitychange',visible);
        win.document.addEventListener('click',open,true);
        return ()=>{win.removeEventListener('focus',visible);win.removeEventListener('pageshow',visible);win.document.removeEventListener('visibilitychange',visible);win.document.removeEventListener('click',open,true);};
    }
    const api={bounds,clamp,choices,watch};
    if(typeof module==='object'&&module.exports)module.exports=api;else root.VideoDurationPolicy=api;
})(typeof window==='undefined'?globalThis:window);
