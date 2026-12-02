/* Shared durable text task transport. Result application belongs to the input binding. */
(function () {
    'use strict';
    function wait(ms,signal){
        return new Promise((resolve,reject)=>{
            signal?.throwIfAborted();
            const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},ms);
            const abort=()=>{clearTimeout(timer);reject(signal.reason);};
            signal?.addEventListener('abort',abort,{once:true});
        });
    }
    async function run(payload, {binding, canvasId, taskId:requestedId,signal,onCancelError,onRemember,onStatus,transport=window.fetch.bind(window), sleep=wait}) {
        if(!binding || !window.CanvasSession?.enabled)throw new Error('对话任务校验尚未就绪，请保存并刷新页面。');
        const taskId=requestedId||'canvas_llm_'+crypto.randomUUID().replace(/-/g,'');
        if(!/^canvas_llm_[A-Za-z0-9_-]{8,80}$/.test(taskId))throw new Error('任务编号无效');
        const target=await binding.prepare();
        signal?.throwIfAborted();
        binding.beginSubmission();
        let accepted=false;
        const cancel=async()=>{
            try{
                const response=await window.MemberCanvasEdit.send('/api/canvas-llm-tasks/'+encodeURIComponent(taskId)+'/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({canvas_id:canvasId})},transport);
                if(!response.ok)throw Error('服务端未确认停止（HTTP '+response.status+'）');
            }catch(error){onCancelError?.(error);}
        };
        try {
            const response=await window.MemberCanvasEdit.send('/api/canvas-llm-tasks',{signal:AbortSignal.timeout(30000),method:'POST',headers:{'Content-Type':'application/json'},
                body:JSON.stringify({...payload,canvas_id:canvasId,client_task_id:taskId,canvas_target:target})},transport);
            if(!response.ok){
                const fallback='对话任务提交失败（HTTP '+response.status+'）';
                const reason=await window.CanvasCore?.responseErrorMessage(response,fallback);
                const error=new Error(reason||fallback);
                error.rejected=[400,401,403,404,410,422,423,428].includes(response.status);
                throw error;
            }
            const receipt=await response.json();
            if(receipt.task_id!==taskId)throw new Error('对话任务标识不一致，请到生成结果中核对。');
            accepted=true;
            if(signal?.aborted){await cancel();signal.throwIfAborted();}
            signal?.addEventListener('abort',cancel,{once:true});
            binding.check();binding.remember(receipt);
            await onRemember?.(receipt);
            for(let attempt=0;attempt<1200;attempt++) {
                signal?.throwIfAborted();
                binding.check();
                const response=await transport('/api/canvas-llm-tasks/'+encodeURIComponent(taskId),{cache:'no-store',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000)});
                binding.check();
                if(!response.ok)throw new Error('对话任务查询中断；任务会在服务器保留，请稍后查看生成结果。');
                const task=await response.json();
                binding.verify(task,taskId);
                await onStatus?.(task);
                if(task.status==='succeeded') {
                    if(typeof task.result?.text!=='string' || !task.result.text)throw new Error('回复内容待核对，请检查任务记录。');
                    return task;
                }
                if(['failed','cancelled','needs_review'].includes(task.status)){
                    const reason=task.error||task.error_message;
                    throw Object.assign(new Error((typeof reason==='string'?reason:reason?.message)||'对话任务未完成，请核对原任务。'),{taskStatus:task.status,taskId});
                }
                await sleep(1000,signal);
            }
            throw new Error('已停止等待，任务仍保留在服务器，请稍后查看生成结果。');
        } catch(error) {
            if(signal?.aborted)throw error;
            error.resultPending=!error.rejected;
            error.accepted=accepted;
            error.taskId=taskId;
            if(!accepted && !error.inputChanged && !error.rejected)error.message+=' 任务编号：'+taskId;
            throw error;
        }finally{signal?.removeEventListener('abort',cancel);}
    }
    window.CanvasLLMTasks={run};
})();
