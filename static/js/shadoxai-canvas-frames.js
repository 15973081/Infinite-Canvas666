/* Visual groups preserve absolute member positions and never become task inputs. */
(() => {
    'use strict';
    const isFrame=node=>node?.type==='smart-frame';
    function index(){
        const build=()=>{const byId=new Map(nodes.map(node=>[node.id,node])),children=new Map();for(const node of nodes){if(!node.frameId||!isFrame(byId.get(node.frameId)))continue;if(!children.has(node.frameId))children.set(node.frameId,[]);children.get(node.frameId).push(node);}return {byId,children};};
        return smartWorkspaceView.frameIndex(build);
    }
    function expand(ids,graph=index()){const result=new Set(),visit=id=>{if(result.has(id)||!graph.byId.has(id))return;result.add(id);if(isFrame(graph.byId.get(id)))for(const node of graph.children.get(id)||[])visit(node.id);};ids.forEach(visit);return [...result];}
    function rect(node,seen=new Set(),graph=null,unfrozen=false){
        const saved=!unfrozen&&typeof dragState!=='undefined'&&dragState?.frameRects?.get(node.id);
        if(saved){const moved=dragState.group?.find(item=>item.id===node.id);return moved?{...saved,x:saved.x+(node.x||0)-moved.ox,y:saved.y+(node.y||0)-moved.oy}:{...saved};}
        if(seen.has(node.id))return {x:Number(node.x)||0,y:Number(node.y)||0,width:Number(node.w)||240,height:Number(node.h)||160};
        graph||=index();const children=graph.children.get(node.id)||[];if(!children.length)return {x:Number(node.x)||0,y:Number(node.y)||0,width:Number(node.w)||240,height:Number(node.h)||160};
        seen.add(node.id);const boxes=children.map(child=>isFrame(child)?rect(child,seen,graph,unfrozen):nodeRect(child));seen.delete(node.id);
        const padding=node.framePadding||20,x=Math.min(...boxes.map(box=>box.x))-padding,y=Math.min(...boxes.map(box=>box.y))-(node.framePadding||Number(node.framePaddingTop)||20);
        return {x,y,width:Math.max(...boxes.map(box=>box.x+box.width))+padding-x,height:Math.max(...boxes.map(box=>box.y+box.height))+padding-y};
    }
    function place(box,obstacles){
        for(const other of obstacles.map(nodeRect).sort((a,b)=>a.y-b.y)){
            if(box.x<other.x+other.width+40&&box.x+box.width+40>other.x&&box.y<other.y+other.height+40&&box.y+box.height+40>other.y)box.y=other.y+other.height+48;
        }
        return box;
    }
    function placeNew(node){
        const box=place({...nodeRect(node)},nodes);
        node.x=box.x;node.y=box.y;
    }
    function arrange(ids){
        const graph=index(),included=new Set(expand(ids,graph)),owner=new Map();
        const roots=[...included].map(id=>graph.byId.get(id)).filter(n=>!included.has(n.frameId));
        const edges=canvas.connections||[];
        function layout(items){
            if(!items.length)return;
            const boxes=items.map(n=>({id:n.id,...nodeRect(n)}));
            const x=Math.min(...boxes.map(b=>b.x)),y=Math.min(...boxes.map(b=>b.y));
            for(const n of items){
                const children=graph.children.get(n.id);
                if(children?.length)layout(children);
            }
            owner.clear();
            for(const n of items)for(const id of expand([n.id],graph))owner.set(id,n.id);
            const links=[];
            for(const {from,to} of edges){
                const source=owner.get(from),target=owner.get(to);
                if(source&&target&&(source!==target||from===to&&from===source))links.push({source,target});
            }
            const sizes=items.map((n,i)=>{
                const {width,height}=nodeRect(n);
                return {...boxes[i],width,height};
            });
            const result=window.ShadoxAICanvasLayout.flow(sizes,links);
            for(const n of items){
                const box=nodeRect(n),p=result.get(n.id);
                const dx=x+p.x-box.x,dy=y+p.y-box.y;
                for(const id of expand([n.id],graph)){
                    const member=graph.byId.get(id);
                    member.x=(member.x||0)+dx;member.y=(member.y||0)+dy;
                }
                if(isFrame(n))Object.assign(n,{x:x+p.x,y:y+p.y,w:box.width,h:box.height});
            }
        }
        layout(roots);
    }
    function versions(source){return nodes.filter(n=>n.segmentReshoot?.source?.nodeId===source.id||n.agentVersionOf===source.id);}
    function arrangeVersions(source,expanded=false,active=null){
        const group=versions(source),origin=nodeRect(source);
        const folded=group.length>1&&!expanded;
        const heights=group.map(n=>folded?38:imageLayout(n.images||[],nodeScale(n),n).height);
        const gap=folded?0:24;
        const below=group.every(n=>n.agentVersionOf===source.id);
        const box=place({x:below?origin.x:origin.x+origin.width+140,y:below?origin.y+origin.height+48:origin.y,width:Math.max(...group.map(n=>nodeRect(n).width)),height:heights.reduce((a,b)=>a+b,0)+gap*(group.length-1)},
            nodes.filter(n=>!isFrame(n)&&!group.includes(n)));
        let y=box.y;
        group.forEach((n,i)=>{n.x=box.x;n.y=y;n.drawerFolded=folded;n.drawerVersion=group.length>1;n.drawerActive=expanded&&n===active;n.frameId=source.frameId;y+=heights[i]+gap;});
        if(active)smartSelection.createdNode(active.id);
        const frame=nodes.find(n=>n.id===source.frameId);if(frame)fitStoryboard(frame);
    }
    document.addEventListener('click',event=>{
        const button=event.target.closest?.('[data-reshoot-version]');if(!button||isSmartCanvasLocked())return;
        const node=nodes.find(n=>n.id===button.dataset.reshootVersion),source=nodes.find(n=>n.id===(node?.agentVersionOf||node?.segmentReshoot?.source?.nodeId));
        if(source){event.stopPropagation();pushUndo();arrangeVersions(source,node.drawerFolded||!node.drawerActive,node);render();scheduleSave();}
    },true);
    function fitStoryboard(frame){
        frame.framePadding=32;
        const bounds=rect(frame,new Set(),null,true);
        Object.assign(frame,{x:bounds.x,y:bounds.y,w:bounds.width,h:bounds.height});
    }
    function selectionRoots(ids,graph){
        const selected=new Set(ids);
        return ids.filter(id=>!ancestors([id],graph).some(parent=>selected.has(parent)));
    }
    function create(ids,{label='组节点',skipUndo=false,select=true,deferRender=false,paddingTop=20,allowGrouped=false,allowSingle=false,retainFrames=false}={}){
        if(isSmartCanvasLocked())return null;
        const graph=index(),selectedFrames=new Set(ids.filter(id=>isFrame(graph.byId.get(id))));
        const expanded=expand(ids,graph);
        const members=retainFrames
            ? selectionRoots(ids,graph).map(id=>graph.byId.get(id)).filter(Boolean)
            : expanded.map(id=>graph.byId.get(id)).filter(node=>node&&!isFrame(node)&&(allowGrouped||!node.frameId||selectedFrames.has(node.frameId)));
        if(members.length<(allowSingle?1:2))return null;
        if(!canvasTaskWriteGuard(...members).valid())return null;
        if(!skipUndo)pushUndo();
        const oldFrames=new Set(retainFrames?[]:expanded.filter(id=>isFrame(graph.byId.get(id)))),memberIds=new Set(members.map(node=>node.id)),frame={id:uid('frame'),type:'smart-frame',label:String(label||'分组'),x:0,y:0,w:240,h:160,framePaddingTop:paddingTop,images:[],created_at:Date.now()};
        for(const parentId of new Set(members.map(node=>node.frameId).filter(Boolean)))if(nodes.filter(node=>node.frameId===parentId).every(node=>memberIds.has(node.id)))oldFrames.add(parentId);
        nodes=nodes.filter(node=>!oldFrames.has(node.id));nodes.forEach(node=>{if(oldFrames.has(node.frameId))delete node.frameId;});
        nodes.push(frame);members.forEach(node=>node.frameId=frame.id);Object.assign(frame,(()=>{const box=rect(frame);return {x:box.x,y:box.y,w:box.width,h:box.height};})());
        if(select)smartSelection.insertedNodes([frame.id]);if(!deferRender){render();scheduleSave();}return frame;
    }
    function ungroup(ids){
        if(isSmartCanvasLocked())return false;
        const frames=new Set(ids.map(id=>{const node=nodes.find(node=>node.id===id);return isFrame(node)?node.id:node?.frameId;}).filter(id=>isFrame(nodes.find(node=>node.id===id))));if(!frames.size)return false;
        if(!canvasTaskWriteGuard(...[...frames].map(id=>nodes.find(node=>node.id===id))).valid())return false;
        pushUndo();const members=nodes.filter(node=>frames.has(node.frameId));members.forEach(node=>delete node.frameId);nodes=nodes.filter(node=>!frames.has(node.id));smartSelection.insertedNodes(members.map(node=>node.id));render();scheduleSave();return true;
    }
    function deletionIds(ids){
        const result=new Set(expand(ids));let changed=true;
        while(changed){changed=false;for(const frame of nodes.filter(isFrame)){const children=nodes.filter(node=>node.frameId===frame.id);if(!result.has(frame.id)&&children.length&&children.every(node=>result.has(node.id))){result.add(frame.id);changed=true;}}}
        return [...result];
    }
    function remapReferences(node,map){if(node.frameId){const id=map.get(node.frameId);if(id)node.frameId=id;else delete node.frameId;}}
    const actionIcons={
        "arrange": "<rect width=\"7\" height=\"7\" x=\"3\" y=\"3\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"14\" y=\"3\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"14\" y=\"14\" rx=\"1\"/><rect width=\"7\" height=\"7\" x=\"3\" y=\"14\" rx=\"1\"/>",
        "download": "<path d=\"M12 15V3\"/><path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\"/><path d=\"m7 10 5 5 5-5\"/>",
        "save": "<path d=\"M12 10v6\"/><path d=\"M9 13h6\"/><path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/>",
        "group": "<path d=\"M3 7V5c0-1.1.9-2 2-2h2\"/><path d=\"M17 3h2c1.1 0 2 .9 2 2v2\"/><path d=\"M21 17v2c0 1.1-.9 2-2 2h-2\"/><path d=\"M7 21H5c-1.1 0-2-.9-2-2v-2\"/><rect width=\"7\" height=\"5\" x=\"7\" y=\"7\" rx=\"1\"/><rect width=\"7\" height=\"5\" x=\"10\" y=\"12\" rx=\"1\"/>",
        "ungroup": "<rect width=\"8\" height=\"6\" x=\"5\" y=\"4\" rx=\"1\"/><rect width=\"8\" height=\"6\" x=\"11\" y=\"14\" rx=\"1\"/>",
        "run": "<path d=\"M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z\"/>"
};
    let outline,toolbar;
    function selectionState(){
        const ids=selectedNodeIds();
        if(!ids.length||ids.length===1&&!isFrame(nodes.find(n=>n.id===ids[0])))return null;
        const graph=index(),selected=ids.map(id=>graph.byId.get(id)).filter(Boolean);
        const frame=selected.length===1&&isFrame(selected[0])?selected[0]:null;
        if(!frame&&selected.length<2)return null;
        const members=expand(ids,graph).map(id=>graph.byId.get(id)).filter(n=>!isFrame(n));
        const boxes=selected.map(n=>nodeRect(n));
        const pad=frame?0:20,x=Math.min(...boxes.map(b=>b.x))-pad,y=Math.min(...boxes.map(b=>b.y))-pad;
        const width=Math.max(...boxes.map(b=>b.x+b.width))+pad-x,height=Math.max(...boxes.map(b=>b.y+b.height))+pad-y;
        return {ids,frame,members,x,y,width,height,canGroup:!frame&&selectionRoots(ids,graph).length>=2};
    }
    const exportable=media=>media?.url&&!/^(asset|blob):/i.test(media.url);
    function mediaItems(members){
        return members.flatMap(n=>(n.images||[]).filter(exportable).map(m=>({url:m.url,name:m.name||n.label||'素材'})));
    }
    async function act(action){
        const state=selectionState();if(!state)return;
        const {ids,frame,members}=state,origin=canvas;
        try{
            if(action==='download'){
                const filename=(frame?.label||'选区素材')+'.zip';
                const response=await CanvasApi.downloadCanvasAssets({items:mediaItems(members),filename});
                if(!response.ok)throw Error(await responseErrorMessage(response,'下载失败'));
                const blob=await response.blob();if(canvas===origin)downloadBlob(blob,filename);
                return;
            }
            if(isSmartCanvasLocked())return;
            if(action==='group')create(ids,{allowGrouped:true,retainFrames:true});
            if(action==='ungroup')ungroup(ids);
            if(action==='arrange'){pushUndo();arrange(ids);render();scheduleSave();}
            if(action==='run')await ShadoxAIBatchExecution.open(frame);
            if(action==='save'){
                const items=mediaItems(members),target=await chooseSmartAssetTarget();
                if(!target||canvas!==origin||isSmartCanvasLocked())return;
                const result=await smartAssetPanel.mutate(()=>CanvasApi.createAssetItemsBatch({library_id:target.libraryId,category_id:target.categoryId,items}));
                if(canvas===origin){setAssetLibraryFromResponse(result);toast('已保存到素材库','success');}
            }
        }catch(error){toast(error.message);}
    }
    function selectionOverlay(){
        const state=selectionState();
        if(!state){outline?.remove();toolbar?.remove();return;}
        if(!toolbar){
            outline=document.createElement('div');outline.className='smart-selection-outline';outline.setAttribute('aria-hidden','true');
            toolbar=document.createElement('div');toolbar.className='shadoxai-frame-toolbar';toolbar.setAttribute('role','toolbar');
            for(const type of ['pointerdown','mousedown','dblclick'])toolbar.addEventListener(type,e=>e.stopPropagation());
            toolbar.onclick=e=>{e.stopPropagation();const button=e.target.closest('button');if(button&&!button.disabled)void act(button.dataset.action);};
        }
        const {x,y,width,height,frame,members}=state;
        if(frame)outline.remove();else{
            if(!outline.isConnected)world.prepend(outline);
            Object.assign(outline.style,{left:x+'px',top:y+'px',width:width+'px',height:height+'px'});
        }
        if(!toolbar.isConnected)world.append(toolbar);
        toolbar.style.left=(x+width/2)+'px';toolbar.style.top=y+'px';
        toolbar.setAttribute('aria-label',frame?'分组操作':'选区操作');
        const locked=isSmartCanvasLocked(),media=members.some(n=>n.images?.some(exportable));
        const actions=[['arrange','整理',locked]];
        if(media)actions.push(['download','批量下载',false],['save','保存',locked]);
        if(window.CanvasSession?.enabled&&members.some(n=>window.ShadoxAIBatchExecution?.kind(n)))actions.push(['run','批量执行',locked]);
        actions.push(frame?['ungroup','解组',locked]:['group','建组',locked||!state.canGroup]);
        const signature=JSON.stringify(actions);
        if(toolbar.dataset.buttons!==signature){
            toolbar.dataset.buttons=signature;
            toolbar.innerHTML=actions.map(([key,label,disabled])=>`<button type="button" data-action="${key}" data-frame-${key} ${disabled?'disabled':''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${actionIcons[key]}</svg><span>${label}</span></button>`).join('');
        }
    }
    function renderFrame(node){const box=rect(node);return `<div class="image-node shadoxai-frame-node ${isNodeSelected(node.id)?'selected':''}" data-id="${escapeAttr(node.id)}" style="left:${box.x}px;top:${box.y}px;width:${box.width}px;height:${box.height}px"><header class="shadoxai-frame-header"><span data-frame-title role="button" tabindex="0" aria-label="分组 ${escapeAttr(node.label||'分组')}">${escapeHtml(node.label||'分组')}</span></header></div>`;}
    function bind(element,node){
        const title=element.querySelector('[data-frame-title]');
        element.onclick=event=>{event.stopPropagation();if(Date.now()>=suppressNodeClickUntil)smartSelection.clickNode(node.id,element);};
        element.oncontextmenu=event=>{event.preventDefault();event.stopPropagation();openSmartCanvasContext(event,node);};
        title.onkeydown=event=>{if(['Enter',' '].includes(event.key)){event.preventDefault();event.stopPropagation();smartSelection.clickNode(node.id,element);}if(event.key==='F2'){event.preventDefault();event.stopPropagation();rename();}};
        function rename(){
            if(isSmartCanvasLocked()||title.querySelector('input'))return;
            const guard=canvasTaskWriteGuard(node),original=node.label||'分组',input=document.createElement('input');input.value=original;input.maxLength=180;input.setAttribute('aria-label','分组名称');title.replaceChildren(input);input.focus();input.select();let cancel=false;
            input.onmousedown=event=>event.stopPropagation();input.onclick=event=>event.stopPropagation();input.onkeydown=event=>{event.stopPropagation();if(event.key==='Escape'){cancel=true;input.blur();}else if(event.key==='Enter')input.blur();};
            input.onblur=()=>{const value=input.value.trim();if(!cancel&&value&&value!==original&&guard.valid()&&!isSmartCanvasLocked()){pushUndo();node.label=value;scheduleSave();}if(nodes.includes(node))render();};
        }
        title.ondblclick=event=>{event.preventDefault();event.stopPropagation();rename();};
        const beginDrag=event=>{
            if(event.button!==0||event.detail>=2||event.target.closest('input,button')||isSmartCanvasLocked()||shell.dataset.tool==='pan'||shadoxaiSpacePanning)return;
            event.preventDefault();event.stopPropagation();document.activeElement?.blur?.();let frame=node;if(event.altKey)frame=duplicateForAltDrag(node);
            const ids=expand(isNodeSelected(frame.id)?selectedNodeIds():[frame.id]);capturePendingUndo();
            for(const id of ids){const item=nodes.find(node=>node.id===id);if(isFrame(item)){const box=rect(item);item.x=box.x;item.y=box.y;item.w=box.width;item.h=box.height;}}
            dragState={id:frame.id,startX:event.clientX,startY:event.clientY,ox:frame.x,oy:frame.y,originCanvas:canvas,frameGuard:canvasTaskWriteGuard(...ids.map(id=>nodes.find(node=>node.id===id))),group:ids.map(id=>{const item=nodes.find(node=>node.id===id);return {id,node:item,ox:item.x||0,oy:item.y||0};}),groupIds:ids,ctrlGroup:false};document.body.classList.add('smart-node-drag');
            prepareDrag(dragState);
        };
        title.onmousedown=beginDrag;element.onmousedown=beginDrag;element.ondblclick=event=>event.stopPropagation();
    }
    function ancestors(ids,graph=index()){const result=new Set();for(const id of ids){let node=graph.byId.get(id);const seen=new Set();while(node?.frameId&&!seen.has(node.frameId)){seen.add(node.frameId);const parent=graph.byId.get(node.frameId);if(!isFrame(parent))break;result.add(parent.id);node=parent;}}return [...result];}
    function updateElements(ids){for(const id of new Set([...ids.filter(id=>isFrame(nodes.find(node=>node.id===id))),...ancestors(ids)])){const node=nodes.find(node=>node.id===id),element=world.querySelector(`.shadoxai-frame-node[data-id="${CSS.escape(id)}"]`);if(!node||!element)continue;const box=rect(node);Object.assign(element.style,{left:box.x+'px',top:box.y+'px',width:box.width+'px',height:box.height+'px'});}}
    function layoutAndGroup(ids,{label,anchor,columns=Math.ceil(Math.sqrt(ids.length)),colGap=80,rowGap=80,side,owner}={}){
        const members=ids.map(id=>nodes.find(node=>node.id===id)).filter(Boolean);if(!members.length)return null;
        if(isSmartCanvasLocked()||!canvasTaskWriteGuard(...members).valid())return null;
        const layouts=members.map(node=>({id:node.id,width:nodeRect(node).width,height:nodeRect(node).height})),positions=window.ShadoxAICanvasLayout.grid(layouts,{columns,colGap,rowGap,anchor:anchor||{x:0,y:0}});
        let dx=0,dy=0;if(side==='left'&&owner){const boxes=layouts.map(item=>({...positions.get(item.id),width:item.width,height:item.height})),right=Math.max(...boxes.map(box=>box.x+box.width)),minY=Math.min(...boxes.map(box=>box.y)),maxY=Math.max(...boxes.map(box=>box.y+box.height)),target=nodeRect(owner);dx=target.x-80-right;dy=target.y+target.height/2-(minY+maxY)/2;}
        members.forEach(node=>{const point=positions.get(node.id);node.x=point.x+dx;node.y=point.y+dy;});return members.length>1?create(ids,{label,skipUndo:true,select:false,deferRender:true,paddingTop:44,allowGrouped:true}):null;
    }
    const intersects=(frame,node)=>!(frame.x+frame.width<node.x||node.x+node.width<frame.x||frame.y+frame.height<node.y||node.y+node.height<frame.y);
    const contains=(frame,node)=>node.x>=frame.x&&node.y>=frame.y&&node.x+node.width<=frame.x+frame.width&&node.y+node.height<=frame.y+frame.height;
    function prepareDrag(state){
        const frames=nodes.filter(isFrame);if(!frames.length)return;
        state.frameRects=withSmartComputation(()=>new Map(frames.map(frame=>[frame.id,rect(frame)])));state.originCanvas=canvas;
        for(const item of state.group||[])item.node||=nodes.find(node=>node.id===item.id);
        state.frameGuard=canvasTaskWriteGuard(...(state.group||[]).map(item=>item.node));
    }
    function candidate(node,state){
        const box=nodeRect(node),moved=new Set(state.groupIds||[]);
        // Native newly-created groups precede older groups in the node array.
        return [...nodes].reverse().find(frame=>isFrame(frame)&&frame.id!==node.id&&!moved.has(frame.id)&&contains(rect(frame),box));
    }
    function previewDrag(state){
        if(!state?.frameRects)return;const targets=new Set();
        for(const item of state.group||[]){const node=nodes.find(node=>node.id===item.id);if(!node||isFrame(node)||state.groupIds?.includes(node.frameId))continue;const target=candidate(node,state);if(target&&target.id!==node.frameId)targets.add(target.id);}
        world.querySelectorAll('.shadoxai-frame-node').forEach(element=>element.classList.toggle('frame-drop-target',targets.has(element.dataset.id)));
    }
    function reconcileDrag(state){
        if(!state?.frameRects||!state.frameGuard?.valid()||canvas!==state.originCanvas)return;
        const moved=new Set(state.groupIds||[]),touched=new Set();
        for(const item of state.group||[]){const node=nodes.find(node=>node.id===item.id);if(!node||isFrame(node)||!node.frameId||moved.has(node.frameId))continue;const parent=nodes.find(frame=>frame.id===node.frameId&&isFrame(frame)),target=candidate(node,state);if(!parent||!intersects(rect(parent),nodeRect(node))||target&&target.id!==parent.id){touched.add(node.frameId);delete node.frameId;}}
        for(const item of state.group||[]){const node=nodes.find(node=>node.id===item.id);if(!node||isFrame(node)||moved.has(node.frameId))continue;if(!node.frameId){const target=candidate(node,state);if(target){node.frameId=target.id;touched.add(target.id);}}if(node.frameId)touched.add(node.frameId);}
        for(const id of touched){const frame=nodes.find(node=>node.id===id&&isFrame(node));if(!frame)continue;frame.framePaddingTop=20;const box=nodes.some(node=>node.frameId===id)?rect(frame,new Set(),index(),true):state.frameRects.get(id)||rect(frame);Object.assign(frame,{x:box.x,y:box.y,w:box.width,h:box.height});}
        world.querySelectorAll('.frame-drop-target').forEach(element=>element.classList.remove('frame-drop-target'));
    }
    function cancelFrameGesture(force=false){
        if(typeof dragState==='undefined'||!dragState?.frameGuard||!force&&dragState.frameGuard.valid())return;
        const previous=dragState;dragState=null;
        if(canvas===previous.originCanvas)for(const item of previous.group||[]){if(nodes.includes(item.node)){item.node.x=item.ox;item.node.y=item.oy;}}
        discardPendingUndo();clearDropHighlight();document.body.classList.remove('smart-node-drag');if(canvas===previous.originCanvas)render();
    }
    window.addEventListener('mousemove',()=>cancelFrameGesture(),true);window.addEventListener('mouseup',()=>cancelFrameGesture(),true);window.addEventListener('pagehide',()=>cancelFrameGesture(true));
    window.ShadoxAICanvasFrames=Object.freeze({isFrame,rect,place,placeNew,selectionOverlay,arrange,fitStoryboard,arrangeVersions,expand,create,ungroup,deletionIds,remapReferences,render:renderFrame,bind,ancestors,updateElements,layoutAndGroup,prepareDrag,previewDrag,reconcileDrag});
})();
