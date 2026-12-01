/* Native prompt resources use the host graph and keep the crop as video 1. */
(() => {
    'use strict';
    const token=/%%@\[([^\]]*)\]\[(text|image|audio|video)\]\[(\d+)\]\(([^)]+)\)%%/g;
    const identity=media=>String(media?.url||'').match(/(?:assets\/cloud|api\/media)\/(ast_[a-f0-9]{32})(?:\/|$)/)?.[1]||media?.url;
    const label={image:'图片',audio:'音频',video:'视频',text:'文本'};
    const data=node=>node.segmentReshoot?.schemaVersion===1?node.segmentReshoot:node.nativePrompt||{prompt:node.promptDraftText||node.runPrompt||'',subjects:[]};
    function generalPlan(node,{base,ctx,configuration}={}){
        const config=configuration||smartSettingsForNode(node),extra=upstreamNodesForKinds(node,['input','flow']).filter(source=>source.subjectReference).flatMap(source=>imagesForNode(source).map((media,imageIndex)=>({...media,nodeId:source.id,imageIndex})));
        const legacy=smartMediaReferencePlan(node,[...(base||defaultReferenceImagesFor(node,false,ctx,config)),...extra],[],config);
        const entries=[];
        for(const source of promptInputNodesFor(node)){
            const text=textForNode(source,ctx);if(text?.trim())entries.push({id:source.id,nodeId:source.id,kind:'text',name:source.label||'文本',text,alias:'文本'+(entries.length+1)});
        }
        for(const media of legacy.refs){
            if(config.apiKind!=='video'&&media.kind!=='image')continue;
            const index=media.imageIndex||0,id=media.nodeId?(index?media.nodeId+'::'+index:media.nodeId):'native-'+media.kind+':'+encodeURIComponent(identity(media)).replace(/[()]/g,value=>'%'+value.charCodeAt(0).toString(16));
            entries.push({id,nodeId:media.nodeId||'',imageIndex:index,kind:media.kind,name:media.name||label[media.kind],media,alias:media.referenceLabel});
        }
        return decorate(entries);
    }
    function plan(node,options){
        if(node.segmentReshoot?.schemaVersion!==1)return generalPlan(node,options);
        const state=node.segmentReshoot,entries=[],seen=new Set(),blocked=blockedInputRefKeys(node),counts={image:0,audio:0,video:1,text:0};
        const crop={id:state.source.nodeId||node.id+'::source',nodeId:state.source.nodeId,kind:'video',alias:'视频1',name:'重拍片段',crop:true,media:state.source.media||{url:state.source.url,kind:'video'}};
        for(const source of upstreamNodesForKinds(node,['input','flow'])){
            if(source.type==='smart-prompt'){
                if(source.text?.trim())entries.push({id:source.id,nodeId:source.id,kind:'text',name:source.label||'文本',text:source.text,alias:'文本'+(++counts.text)});
                continue;
            }
            for(const [index,media] of (source.images||[]).entries()){
                const kind=mediaKindForItem(media);if(!media.url||!['image','audio','video'].includes(kind))continue;
                if(kind==='video'&&identity(media)===state.source.identity&&!source.subjectReference)continue;
                const ref={...media,kind,nodeId:source.id,imageIndex:index},key=kind+':'+identity(media);
                if(blocked.has(inputRefKey(ref))||seen.has(key))continue;seen.add(key);
                entries.push({id:index?source.id+'::'+index:source.id,nodeId:source.id,imageIndex:index,kind,name:source.label||media.name||label[kind],media:ref,alias:label[kind]+(++counts[kind])});
            }
        }
        const order=new Map((node.mediaReferenceOrder||[]).map((key,index)=>[key,index]));
        for(const kind of ['image','audio','video']){
            const group=entries.filter(entry=>entry.kind===kind).sort((a,b)=>(order.get(smartMediaRefKey(a.media))??Infinity)-(order.get(smartMediaRefKey(b.media))??Infinity));
            let index=kind==='video'?1:0;for(const entry of group)entry.alias=label[kind]+(++index);
            const slots=entries.flatMap((entry,index)=>entry.kind===kind?[index]:[]);slots.forEach((slot,index)=>entries[slot]=group[index]);
        }
        return decorate(entries,crop);
    }
    function decorate(entries,crop){
        const resources=[...(crop?[crop]:[]),...entries],byId=new Map(resources.map(entry=>[entry.id,entry]));
        const mentions=resources.map(entry=>({id:entry.id,type:entry.kind,index:Number(entry.alias.replace(/\D/g,''))-1,tokenTitle:entry.name.replace(/[\[\]\r\n]/g,' '),displayTitle:entry.alias+' ('+entry.name+')',thumbnailUrl:entry.kind==='image'?smartMediaPreviewUrl(entry.media,256):entry.kind==='video'?shadoxaiMediaPoster(entry.media):undefined}));
        const incomingNodes=resources.map(entry=>({id:entry.id,type:entry.kind,data:{label:entry.name,text:entry.text,duration:entry.media?.duration,url:entry.media?.url,thumbnailUrl:entry.kind==='image'?smartMediaPreviewUrl(entry.media,256):undefined,poster:entry.kind==='video'?shadoxaiMediaPoster(entry.media):undefined}}));
        return {entries,resources,byId,mentions,incomingNodes};
    }
    function imageReferenceMode(node,config=smartSettingsForNode(node)){
        const mode=ShadoxAIVideoModes.selected(config);
        return node.generationKind==='video'&&!node.segmentReshoot&&(mode==='referToVideo'||mode==='auto'&&!config.videoUseFrameRoles);
    }
    function referencePrompt(value,mentions,{defaultReferences=false,format=m=>`%%@[${m.tokenTitle}][image][${m.index}](${m.id})%%`}={}){
        const images=mentions.filter(m=>m.type==='image');
        if(!images.length)return value;
        const prefix=/^\s*(?:以|将|把)?(?:这张|该)?(?:参考图(?:片)?|输入图(?:片)?|图片)(?:作为|用作|为|作)首帧\s*[:：，,。]?\s*/;
        const legacy=prefix.test(value);
        const inline=/%%@\[([^\]]*)\]\[(text|image|audio|video)\]\[(\d+)\]\(([^)]+)\)%%|@图片(\d+)/g;
        const bound=match=>match[5]?images.find(m=>m.index===Number(match[5])-1):match[2]==='image'&&images.find(m=>m.id===match[4]);
        let body=value.replace(prefix,'');
        const split=body.lastIndexOf('\n');
        if(split>=0){
            const line=body.slice(split+1).trim(),content=body.slice(0,split);
            const tail=[...line.matchAll(inline)].map(bound),used=[...content.matchAll(inline)].map(bound);
            if(tail.length&&!line.replace(inline,'').trim()&&tail.every(m=>m&&(legacy||defaultReferences&&!used.length||used.includes(m))))body=content.trimEnd();
        }
        const prefixReferences=legacy||(defaultReferences&&body.trim()&&![...body.matchAll(inline)].some(bound));
        body=body.replace(inline,(raw,...args)=>{
            const image=bound([raw,...args]);
            return image?format(image):raw;
        });
        return prefixReferences?'参考'+images.map(format).join('、')+'，'+body:body;
    }
    function validate(node,current=plan(node)){
        const invalid=[];
        const referenceMode=imageReferenceMode(node);
        const raw=window.ShadoxAISubjects?ShadoxAISubjects.compile(node,current):String(data(node).prompt||'');
        let prompt=ShadoxAIPromptTokens.compile(referenceMode?referencePrompt(raw,current.mentions,{defaultReferences:!!node.agentOwner&&!node.nativePrompt}):raw).replace(token,(_value,_title,kind,_index,id)=>{
            const entry=current.byId.get(id);if(!entry||entry.kind!==kind){invalid.push(id);return '';}
            return referenceMode&&kind==='image'?'@'+entry.alias:entry.alias;
        });
        if(invalid.length||/%%@\[/.test(prompt))throw new Error('提示词中存在失效参考，请重新选择或移除引用');
        return [...current.entries.filter(entry=>entry.kind==='text').map(entry=>entry.alias+'：'+entry.text),prompt.trim()||(node.segmentReshoot?'保留原画面、人物、声音及镜头运动，不改变内容。':'')].filter(Boolean).join('\n\n');
    }
    function request(node,config){
        const current=plan(node),prompt=validate(node,current);
        const refs=current.entries.filter(entry=>entry.media).map(entry=>({...entry.media,referenceLabel:entry.alias}));
        if(node.segmentReshoot?.schemaVersion!==1)return {prompt,displayPrompt:ShadoxAIPromptTokens.text(data(node).prompt.replace(token,(_value,_title,_kind,_index,id)=>'@'+(current.byId.get(id)?.alias||'失效参考'))),refs,settings:config,mentioned:/%%@\[|%%subject-ref\(/.test(data(node).prompt)};
        const provider=(apiProviders||[]).find(item=>item.id===config.videoProvider);
        const extraVideos=refs.filter(ref=>ref.kind==='video').map(ref=>({manual:true,url:smartVolcengineAssetUrisForRef(smartCurrentFaceAuthRef(ref),provider).volcengine||ref.url}));
        return {prompt,refs,settings:{...config,videoTempShLinks:[{manual:true,url:node.segmentReshoot.cache.clipAssetUuid},...extraVideos]}};
    }
    function signature(node){
        const current=plan(node),config=settingsForStorage(node.runSettings);delete config.videoTempShLinks;
        return JSON.stringify([data(node).prompt,config,current.resources.map(entry=>[entry.id,entry.kind,entry.text,identity(entry.media),entry.media?.asset_uris]),window.ShadoxAISubjects?.signature(node)]);
    }
    function setPrompt(node,value){
        const current=plan(node);let position=0,html='';
        for(const match of value.matchAll(token)){
            html+=ShadoxAIPromptTokens.html(value.slice(position,match.index));position=match.index+match[0].length;
            const entry=current.byId.get(match[4]);
            html+=entry?.media?mentionTokenHtml({...entry.media,nodeId:entry.nodeId||'',imageIndex:entry.imageIndex||0,name:entry.name,referenceLabel:entry.alias}):entry?`<span class="shadoxai-reshoot-text-token" contenteditable="false" data-reshoot-reference-id="${escapeAttr(entry.id)}">@${escapeHtml(entry.alias)}</span>`:escapeHtml(match[0]);
        }
        data(node).prompt=value;window.ShadoxAISubjects?.prune(node);node.promptDraftText=ShadoxAIPromptTokens.text(value.replace(token,(_match,_title,_kind,_index,id)=>'@'+(current.byId.get(id)?.alias||'失效参考')));
        node.promptDraftHtml=html+ShadoxAIPromptTokens.html(value.slice(position));
        if(typeof activeComposerNode==='function'&&activeComposerNode()===node&&promptInput)promptInput.innerHTML=node.promptDraftHtml;
    }
    function captureComposer(node){
        const current=plan(node);
        const parts=[];
        const walk=element=>{
            if(element.nodeType===Node.TEXT_NODE){parts.push({type:'text',text:element.textContent||''});return;}
            if(element.nodeType!==Node.ELEMENT_NODE)return;
            if(element.dataset.shadoxaiPromptToken){parts.push({type:'literal',token:element.dataset.shadoxaiPromptToken});return;}
            if(element.dataset.reshootReferenceId){parts.push({type:'reference',id:element.dataset.reshootReferenceId});return;}
            if(element.classList.contains('mention-image-token')){parts.push({type:'image',kind:element.dataset.kind,url:element.dataset.url,nodeId:element.dataset.nodeId,imageIndex:Number(element.dataset.imageIndex||0)});return;}
            if(element.tagName==='BR')parts.push({type:'text',text:'\n'});element.childNodes.forEach(walk);if(element!==promptInput&&['DIV','P'].includes(element.tagName))parts.push({type:'text',text:'\n'});
        };promptInput.childNodes.forEach(walk);
        data(node).prompt=parts.map(part=>{
            if(part.type==='text')return part.text;
            if(part.type==='literal')return part.token;
            const entry=part.id?current.byId.get(part.id):current.resources.find(entry=>entry.media&&entry.kind===mediaKindForItem(part)&&((entry.nodeId===part.nodeId&&entry.imageIndex===part.imageIndex)||(entry.crop&&identity(entry.media)===identity(part))));
            const mention=current.mentions.find(item=>item.id===entry?.id);
            return mention?`%%@[${mention.tokenTitle}][${mention.type}][${mention.index}](${mention.id})%%`:`%%@[失效参考][${part.id?'text':mediaKindForItem(part)}][0](${part.id||part.nodeId||'missing'})%%`;
        }).join('');window.ShadoxAISubjects?.prune(node);
    }
    function remap(node,idMap,previousSource){
        const currentSource=node.segmentReshoot?.source?.nodeId||node.id+'::source';
        setPrompt(node,String(data(node).prompt||'').replace(token,(value,title,kind,index,id)=>{
            const split=id.lastIndexOf('::'),base=split<0?id:id.slice(0,split),suffix=split<0?'':id.slice(split);
            const next=kind==='video'&&id===previousSource?currentSource:idMap.has(base)?idMap.get(base)+suffix:id;
            return `%%@[${title}][${kind}][${index}](${next})%%`;
        }));
        if(node.blockedInputRefs)node.blockedInputRefs=node.blockedInputRefs.map(key=>{const [id,index]=key.split('|');return idMap.has(id)?idMap.get(id)+'|'+index:key;});
    }
    function connect(node,id){
        const source=nodes.find(item=>item.id===id);if(!source||source===node||source.hidden)return false;
        const unblocked=(node.blockedInputRefs||[]).filter(key=>!key.startsWith(id+'|')),changed=unblocked.length!==(node.blockedInputRefs||[]).length;
        if(!canvas.connections.some(edge=>edge.from===id&&edge.to===node.id)){
            const visited=new Set(),stack=[node.id];while(stack.length){const next=stack.pop();if(next===id)return false;if(visited.has(next))continue;visited.add(next);for(const edge of canvas.connections)if(edge.from===next)stack.push(edge.to);}
            pushUndo();canvas.connections.push({from:id,to:node.id,kind:'input'});node.blockedInputRefs=unblocked;render();scheduleSave();
        }else if(changed){pushUndo();node.blockedInputRefs=unblocked;render();scheduleSave();
        }
        return true;
    }
    function addAsset(node,item){
        const kind=assetMediaKind(item);if(!item.url||!['image','audio','video'].includes(kind))return;
        const existing=plan(node).resources.find(entry=>entry.kind===kind&&identity(entry.media)===identity(item));if(existing)return existing.id;
        for(const source of upstreamNodesForKinds(node,['input','flow'])){
            const index=(source.images||[]).findIndex(media=>mediaKindForItem(media)===kind&&identity(media)===identity(item));if(index<0)continue;
            const key=inputRefKey({...source.images[index],nodeId:source.id,imageIndex:index});if(!(node.blockedInputRefs||[]).includes(key))continue;
            pushUndo();node.blockedInputRefs=node.blockedInputRefs.filter(value=>value!==key);render();scheduleSave();return index?source.id+'::'+index:source.id;
        }
        pushUndo();const source=createNode(node.x-56,node.y,[{...item,kind,asset_item_id:item.id,asset_uris:assetRegisteredUris(item)}],{select:false,skipUndo:true,deferRender:true});source.hidden=true;source.label=item.name||label[kind];
        canvas.connections.push({from:source.id,to:node.id,kind:'input'});render();scheduleSave();return source.id;
    }
    function remove(node,entry){
        if(entry.crop)return;
        const source=nodes.find(source=>source.id===entry.nodeId);if(source?.subjectReference){ShadoxAISubjects.remove(node,source.subjectReference.groupId);return;}
        pushUndo();
        if(entry.media)node.blockedInputRefs=[...new Set([...(node.blockedInputRefs||[]),inputRefKey(entry.media)])];
        else canvas.connections=canvas.connections.filter(edge=>!(edge.from===entry.nodeId&&edge.to===node.id));
        render();scheduleSave();
    }
    function expandHidden(ids){
        const selected=new Set(ids),byId=new Map(nodes.map(node=>[node.id,node])),stack=[...ids];
        while(stack.length){const target=stack.pop();for(const edge of canvas.connections||[])if(edge.to===target&&byId.get(edge.from)?.hidden&&!selected.has(edge.from)){selected.add(edge.from);stack.push(edge.from);}}
        return [...selected];
    }
    function project(documentNodes){for(const node of documentNodes)if(node.segmentReshoot?.schemaVersion===1||node.nativePrompt?.schemaVersion===1)setPrompt(node,data(node).prompt||'');}
    window.ShadoxAIReshootReferences=Object.freeze({data,plan,imageReferenceMode,referencePrompt,validate,request,signature,setPrompt,captureComposer,remap,connect,addAsset,remove,expandHidden,project});
})();
