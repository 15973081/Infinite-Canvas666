/* A film brief is an editable text card. Shot metadata keeps the composition
   separate from the shared style so a local exception survives a global edit. */
const CanvasVisualStory=(()=>{
    function card(){return nodes.find(n=>n.visualSetting===true);}
    function parse(text){
        const bindings=Object.create(null),lines=[];
        for(const line of (text||'').split('\n')){
            const pair=line.match(/^(.+?)\s*→\s*(\S+)\s*$/);
            if(pair)bindings[pair[1].trim()]=pair[2];else lines.push(line);
        }
        return {style:lines.join('\n').trim(),bindings};
    }
    function settings(){const n=card();return n?parse(n.text):null;}
    function write(owner,brief){
        let n=card();
        if(!n){
            const right=nodes.reduce((x,node)=>{const b=nodeRect(node);return Math.max(x,b.x+b.width);},owner.x);
            n=createPromptNode(right+140,owner.y,{select:false});n.visualSetting=true;n.visualOwner=owner.id;n.label='本片视觉设定';
        }
        n.text=[brief.style,...Object.entries(brief.bindings).map(([name,id])=>name+' → '+id)].join('\n');
        n.visualBrief=parse(n.text);refreshSmartNodes([n.id]);scheduleSave();
    }
    function scriptText(n){
        if(n.type==='smart-storyboard')return n.storyboardConfig?.script?.trim()?n.storyboardConfig.script:
            (n.shots||[]).map((s,i)=>[s.shotNo||i+1,s.description,s.dialogue,s.sound].filter(Boolean).join(' · ')).join('\n');
        if(n.type==='smart-prompt'&&/剧本|分场原文/.test(n.label||''))return n.text||'';
        return '';
    }
    function pages(text){
        const parts=[];
        for(let start=0;start<text.length;){
            let end=Math.min(text.length,start+6000);
            if(end<text.length){const line=text.lastIndexOf('\n',end-1);if(line>start)end=line+1;}
            parts.push(text.slice(start,end));start=end;
        }
        return parts;
    }
    function aspect(style){
        const match=style.match(/(?:^|[^0-9])(16:9|9:16|1:1|4:3|3:4|3:2|2:3|21:9|9:21)(?![0-9])/);
        return match?{aspect_ratio:match[1]}:{};
    }
    function prompt(shot,style){
        return [shot.composition,'全片视觉：'+style,shot.exception&&'本镜例外（优先）：'+shot.exception,
            ...shot.assets.map((name,i)=>'@图片'+(i+1)+' · '+name)].filter(Boolean).join('\n');
    }
    function resolve(project){
        const known=settings()?.bindings||{};
        const bindings={...known},questions=[];
        for(const [name,ids] of Object.entries(project.candidates)){
            const options=[...new Set(ids)];
            const replace=project.replaceNames?.includes(name);
            if(!replace&&known[name]&&nodes.some(n=>n.id===known[name]&&n.images?.some(m=>mediaKindForItem(m)==='image')))continue;
            delete bindings[name];
            if(options.length===1&&!project.uncertain.includes(name))bindings[name]=options[0];
            else if(options.length)questions.push({name,options});
        }
        return {style:project.style,bindings,questions};
    }
    function compile(owner,project){
        const members=nodes.filter(n=>n.agentOwner===owner.id),scriptId=project.scriptIds?.[0];
        const prior=new Map(members.filter(n=>scriptId&&n.visualShot?.scriptId===scriptId).map(n=>[n.visualShot.scriptIndex,n]));
        let row=Math.max(-1,...members.map(n=>n.agentRow??-1))+1;
        const calls=[],shots=[];
        for(const [i,s] of project.shots.entries()){
            const existing=prior.get(i);
            if(existing&&(existing.locked||existing.visualShot.locked||existing.promptDraftText!==existing.visualShot.lastPrompt))continue;
            const assets=[...new Set(s.assets)].filter(name=>project.bindings[name]);
            const shot={...s,assets,scriptId,scriptIndex:i,exception:existing?.visualShot.exception||''};
            const slots=assets.map((name,j)=>({source_id:project.bindings[name],slot:'@图片'+(j+1),person:project.characters.includes(name)}));
            const args={prompt:prompt(shot,project.style),params:aspect(project.style),reference_slots:slots};
            if(existing){
                for(const old of existing.agentReferenceSlots||[])if(!slots.some(r=>r.source_id===old.source_id)&&canvas.connections.some(e=>e.from===old.source_id&&e.to===existing.id))
                    calls.push({tool:'disconnect_nodes',args:{source_id:old.source_id,target_id:existing.id}});
                calls.push({tool:'update_node',args:{...args,node_id:existing.id}});
                shots.push({...shot,id:existing.id});
            }else{
                const temp='visual_shot_'+(i+1);
                calls.push({tool:'create_node',args:{...args,temp_id:temp,type:'image',title:'镜头'+(row+1)+' · '+s.title,stage_col:1,lane_row:row++}});
                shots.push({...shot,temp});
            }
        }
        return {calls:CanvasAgentTools.compileReferences(calls),shots};
    }
    function inherit(calls,scope){
        const brief=settings();if(!brief)return calls;
        return calls.map(call=>{
            const a=call.args;
            if(call.tool!=='create_node'||!['image','video'].includes(a.type))return call;
            const slots=[...(a.reference_slots||[])],lines=[a.prompt];
            if(brief.style&&!a.prompt.includes(brief.style))lines.push('全片视觉：'+brief.style);
            for(const [name,id] of Object.entries(brief.bindings)){
                if(scope&&!scope.reference.includes(id)&&!scope.modify.includes(id))continue;
                if(!(a.title+' '+a.prompt).includes(name)||slots.some(r=>r.source_id===id))continue;
                if(!nodes.some(n=>n.id===id&&n.images?.some(m=>mediaKindForItem(m)==='image')))throw Error(name+' 的参考图已移除，请更新本片视觉设定');
                let number=1;while(slots.some(r=>r.slot==='@图片'+number))number++;
                const slot='@图片'+number;
                slots.push({slot,source_id:id});lines.push(slot+' · '+name);
            }
            return {...call,args:{...a,prompt:lines.join('\n'),params:{...aspect(brief.style),...a.params},reference_slots:slots}};
        });
    }
    function shotNumber(value){
        if(/^\d+$/.test(value))return Number(value);
        const digits='零一二三四五六七八九',at=value.indexOf('十');
        if(at<0)return digits.indexOf(value);
        return (at?digits.indexOf(value[0]):1)*10+(value[at+1]?digits.indexOf(value[at+1]):0);
    }
    function revision(owner,goal,scope){
        const brief=settings();if(!brief)return;
        const local=goal.match(/第\s*(\d+|[一二三四五六七八九十]+)\s*镜(?:头)?\s*(?:换成|改成|改为|换为|调整为)(.+)/);
        const global=goal.match(/(?:全片|整集|全剧|整部)(?:的)?(?:基调|风格|色调|画风)?\s*(?:统一)?(?:换成|改成|改为|调整为)(.+)/);
        if(!local&&!global)return;
        let style=brief.style;
        if(global){
            const change=global[1].trim();
            if(/^(冷色|暖色)(调)?[。！]?$/.test(change)){
                const tone=change.startsWith('冷')?'冷色':'暖色';
                style=/[冷暖]色(调)?/.test(style)?style.replace(/[冷暖]色(调)?/g,tone):style+'，'+tone;
            }else style=change;
        }
        const shots=[],calls=[];
        for(const n of nodes.filter(n=>n.agentOwner===owner.id&&['image','video'].includes(n.generationKind))){
            if(local&&n.agentRow!==shotNumber(local[1])-1)continue;
            if(scope?.modify.length&&!scope.modify.includes(n.id))continue;
            if(global&&(n.locked||n.visualShot?.locked||(n.visualShot&&n.promptDraftText!==n.visualShot.lastPrompt)))continue;
            const current=n.promptDraftText||n.runPrompt||'';
            const base=n.visualShot||{composition:current.split('\n').filter(line=>!line.startsWith('全片视觉：')).join('\n'),assets:[],lastPrompt:current};
            const shot={...base};if(local)shot.exception=local[2].trim();
            const value=prompt(shot,style);
            const previousSlots=n.agentReferenceSlots||[];
            const slots=shot.assets.map((name,i)=>{
                const id=brief.bindings[name];
                if(!nodes.some(source=>source.id===id&&source.images?.some(m=>mediaKindForItem(m)==='image')))throw Error('请在本片视觉设定中补齐「'+name+'」的参考图');
                return {slot:'@图片'+(i+1),source_id:id,person:Boolean(previousSlots[i]?.person)};
            });
            const referencesChanged=slots.some((r,i)=>r.source_id!==previousSlots[i]?.source_id);
            if(referencesChanged){
                for(const old of previousSlots)if(!slots.some(r=>r.source_id===old.source_id)&&canvas.connections.some(e=>e.from===old.source_id&&e.to===n.id))
                    calls.push({tool:'disconnect_nodes',args:{source_id:old.source_id,target_id:n.id}});
            }
            if(local&&current!==shot.lastPrompt)throw Error('该镜头提示词已手动修改，请选中该镜头进行局部编辑');
            calls.push({tool:'update_node',args:{node_id:n.id,prompt:value,params:aspect(style),...(referencesChanged?{reference_slots:slots}:{})}});
            shots.push({...shot,id:n.id});
        }
        if(local&&!shots.length)throw Error('没有找到本助手对应的第 '+local[1]+' 镜');
        return {style,bindings:brief.bindings,shots,calls:CanvasAgentTools.compileReferences(calls),global:Boolean(global)};
    }
    return {parse,inherit,card,scriptText,settings,write,pages,prompt,resolve,compile,revision};
})();
