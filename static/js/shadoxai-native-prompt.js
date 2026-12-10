/* A single native N1 form owns the composer; promptInput is a host projection. */
(() => {
    'use strict';
    let active,loading;
    const scope=()=>window.CanvasSession?.enabled?CanvasSession.context?.member?.id+':'+CanvasSession.context?.workspace?.id:'local';
    const runtime=()=>loading||=import('/static/vendor/shadoxai/editors.js').then(value=>value.canvasSegmentReshoot).catch(error=>{loading=null;throw error;});
    const readable=session=>!session.closed&&!window.ShadoxAISegmentReshoot?.editingPrompt(session.node)&&active===session&&canvas===session.canvas&&scope()===session.scope&&nodes.includes(session.node)&&activeComposerNode()===session.node&&composer.classList.contains('open');
    const editable=session=>readable(session)&&session.guard.valid()&&!isSmartCanvasLocked();
    const supported=node=>node?.segmentReshoot?.schemaVersion===1||window.ShadoxAIGenerationParameters?.supported(node);
    function captureInput(node){
        const draft=node.segmentReshoot?.schemaVersion===1
            ? {...node,segmentReshoot:{...node.segmentReshoot}}
            : {...node,nativePrompt:{schemaVersion:1,prompt:'',subjects:[]}};
        ShadoxAIReshootReferences.captureComposer(draft);
        return (draft.segmentReshoot||draft.nativePrompt).prompt;
    }
    function raw(node){
        return node.segmentReshoot?.prompt??node.nativePrompt?.prompt??captureInput(node);
    }
    function mentionModel(node){
        const current=ShadoxAIReshootReferences.plan(node),cited=new Set(current.resources.map(entry=>entry.nodeId)),categories=smartSettingsForNode(node).apiKind==='video'?['text','image','audio','video']:['text','image'];
        return {cited:current.mentions,allowedCategories:categories,canvasItems:nodes.filter(source=>source!==node&&!source.hidden&&!cited.has(source.id)).map(source=>({id:source.id,category:source.type==='smart-prompt'?'text':mediaKindForItem(source.images?.[0]),label:source.label||source.text?.slice(0,40)||'素材'})).filter(source=>categories.includes(source.category))};
    }
    function dispose(){
        const session=active;if(!session)return;session.closed=true;active=null;session.observer?.disconnect();promptInput.removeEventListener('input',session.onFallbackInput);session.form?.destroy();for(const root of session.roots)root.remove();session.roots.clear();promptInput.style.display='';promptInput.removeAttribute('aria-hidden');
    }
    function project(session,value){
        if(!editable(session))return;
        if(!session.edited){pushUndo();session.edited=true;}
        if(!session.node.segmentReshoot&&!session.node.nativePrompt)session.node.nativePrompt={schemaVersion:1,prompt:value,subjects:[]};ShadoxAIReshootReferences.setPrompt(session.node,value);session.value=value;session.fallbackHtml=promptInput.innerHTML;promptInput.dataset.preserveDraftOnce='1';scheduleSave();
    }
    function value(session){
        if(!session.form&&editable(session)&&promptInput.innerHTML!==session.fallbackHtml){
            session.value=captureInput(session.node);
            session.fallbackHtml=promptInput.innerHTML;
        }
        return session.node.segmentReshoot?.prompt??session.node.nativePrompt?.prompt??session.value;
    }
    async function sync(){
        const node=activeComposerNode();if(!supported(node)||window.ShadoxAISegmentReshoot?.editingPrompt(node)||!composer.classList.contains('open')){dispose();return;}
        const epoch=MemberCanvasEdit.active?.lease?.epoch,kind=smartSettingsForNode(node).apiKind;
        if(active&&active.node===node&&active.canvas===canvas&&active.scope===scope()&&active.epoch===epoch&&active.kind===kind){if(readable(active))active.form?.refresh();return;}
        dispose();const session={node,canvas,scope:scope(),epoch,kind,guard:canvasTaskWriteGuard(node),closed:false,value:raw(node),fallbackHtml:promptInput.innerHTML,edited:false,roots:new Set()};active=session;session.onFallbackInput=()=>{if(editable(session)&&!session.form)project(session,captureInput(node));};promptInput.addEventListener('input',session.onFallbackInput);
        try{
            const api=await runtime();if(!readable(session))return;
            const form=await ShadoxAIGenerationForm.mount({node,api,valid:()=>readable(session),editable:()=>editable(session),raw:()=>value(session),project:next=>project(session,next),onRoot:(root,added)=>added?session.roots.add(root):session.roots.delete(root),mentionModel:()=>mentionModel(node)});
            if(!readable(session)){form?.destroy();return;}session.form=form;promptInput.style.display='none';promptInput.setAttribute('aria-hidden','true');form.refresh();
            session.observer=new MutationObserver(()=>{if(readable(session)&&!composer.querySelector('.shadoxai-native-generation-form'))dispose();});session.observer.observe(composer,{childList:true});
        }catch(error){if(readable(session)){dispose();toast(error.message||'原生生成表单加载失败');}}
    }
    function flush(node){
        if(active?.node!==node||!editable(active))return;
        const saved=node.segmentReshoot?.prompt??node.nativePrompt?.prompt;
        if(saved!==undefined&&saved!==active.value){
            active.value=saved;
            active.form?.refresh();
            return;
        }
        active.form?.flush();
    }
    function remap(node,idMap){if(node.nativePrompt?.schemaVersion===1)ShadoxAIReshootReferences.remap(node,idMap);}
    window.ShadoxAINativePrompt=Object.freeze({sync,dispose,flush,remap,updateViewport:()=>active?.form?.updateViewport()});
    window.addEventListener('pagehide',dispose);
})();
