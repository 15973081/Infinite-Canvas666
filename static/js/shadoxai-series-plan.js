/* Script boundaries and durations are compiled before requesting a batch price. */
const CanvasSeriesPlan=(()=>{
    const chapter=/^\s*(?:#{1,6}\s*)?(?:第\s*[零〇一二三四五六七八九十百千万两\d]+\s*[集章回]|episode\s+\d+)(?=$|[\s·:：.、—-]|[^\x00-\x7f])/im;
    function selection(value,count){
        const parts=value.trim().replace(/，/g,',').split(',');
        const selected=new Set();
        for(const part of parts){
            const match=part.trim().match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
            if(!match)throw Error('请输入集数、区间或逗号分隔的集号');
            const start=parts.length===1&&!match[2]?1:Number(match[1]),end=Number(match[2]||match[1]);
            if(start<1||end<start||end>count)throw Error('集号须在 1–'+count+' 内');
            for(let i=start;i<=end;i++)selected.add(i);
        }
        return selected;
    }
    function divide(source,count){
        let paragraphs=source.split(/\r?\n/).map(p=>p.trim()).filter(Boolean);
        if(count>paragraphs.length)paragraphs=paragraphs.flatMap(p=>p.split(/(?<=[。！？；.!?])/).filter(Boolean));
        if(!Number.isSafeInteger(count)||count<1||count>paragraphs.length)throw Error('目标集数须在 1–'+paragraphs.length+' 内，每集至少保留一段正文');
        const groups=[];let index=0,remaining=paragraphs.reduce((n,p)=>n+p.length,0);
        for(let i=0;i<count;i++){
            const available=count-i,target=remaining/available,start=index;
            let length=paragraphs[index++].length;
            while(index<paragraphs.length-(available-1)&&(available===1||Math.abs(target-length-paragraphs[index].length)<Math.abs(target-length))){
                length+=paragraphs[index++].length;
            }
            groups.push(paragraphs.slice(start,index).join('\n'));remaining-=length;
        }
        return groups;
    }
    const weather=/^(?:晚上|夜晚|白天|夜间|日间|雨夜|深夜|清晨|凌晨|黄昏|傍晚|午后|上午|下午|中午|夜|日|晴天|阴天|下雨|白昼|夜色|夜景|日景|夜晚灯光|晨光|薄暮|暴雨|雪夜|黄昏时分)$/;
    const marker=/[【\[]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)\s*[·/｜|]\s*(\d+)\s*镜(?:头)?\s*[】\]]/gi;
    const shotLine=/^\s*(?:#{1,6}\s*)?(?:镜头\s*\d+|第\s*[\d一二三四五六七八九十]+\s*镜|shot\s*\d+)/i;
    const time=/[（(【\[\s：:]?(\d+(?:\.\d+)?)\s*(?:秒|s\b)/i;
    function sceneSummary(source){
        return [...new Set(source.split('\n').map(s=>s.trim()).filter(s=>/^(?:#{1,6}\s*)?(?:第[\d一二三四五六七八九十]+场|场景\s*[:：]|(?:INT|EXT)\.)/i.test(s)))].join('；');
    }
    function names(value){return (Array.isArray(value)?value:[value]).flatMap(v=>typeof v==='string'?v.split(/[、,，；;]/):[]).map(n=>n.trim().replace(/[。.]$/,'')).filter(Boolean);}
    function normalize(shots,assets){
        const entities=[],aliases=new Map();
        for(const a of assets){
            if(!a||typeof a.name!=='string')throw Error('分镜资产缺少名称');
            const label=names(a.name).filter(n=>!weather.test(n)).join('、');
            if(!label||weather.test(label)||!['character','scene','prop'].includes(a.type))continue;
            entities.push({name:label,type:a.type,lead:a.lead===true,aliases:names(a.aliases).filter(n=>!weather.test(n))});
        }
        for(const entity of entities)for(const alias of entity.aliases)aliases.set(alias,entity.name);
        for(const entity of entities){
            const longer=entities.filter(other=>other.type===entity.type&&other.name!==entity.name&&other.name.endsWith(entity.name));
            if(!aliases.has(entity.name)&&entity.type==='character'&&longer.length===1)aliases.set(entity.name,longer[0].name);
        }
        const canonical=n=>aliases.get(n)||n;
        for(const shot of shots){
            const context=names(shot.scene);
            const raw=names(shot.assets);
            shot.lighting=[...new Set([shot.lighting,...context.filter(n=>weather.test(n)),...raw.filter(n=>weather.test(n))].filter(Boolean))].join('、');
            if(!shot.raw&&context.some(n=>weather.test(n)))shot.scene=context.filter(n=>!weather.test(n)).join('、');
            shot.assets=[...new Set(raw.filter(n=>!weather.test(n)).map(canonical))];
        }
        return {shots,assets:[...new Set(shots.flatMap(s=>s.assets))],aliases:Object.fromEntries(aliases),entities};
    }
    function directed(value){
        if(!Array.isArray(value?.shots)||!value.shots.length||!Array.isArray(value.assets))throw Error('分镜稿缺少镜头或资产表');
        const shots=value.shots.map((s,index)=>{
            if(!(Number.isFinite(s.seconds)&&s.seconds>0)||!['scene','framing','subject','action'].every(k=>typeof s[k]==='string'&&s[k].trim())||!Array.isArray(s.assets))throw Error('第 '+(index+1)+' 镜缺少时长、场景、景别、主体、动作或素材引用');
            return {scene:s.scene,continuity:s.continuity_group||'',framing:s.framing,subject:s.subject,action:s.action,dialogue:s.dialogue||'',lighting:s.lighting||'',seconds:s.seconds,assets:s.assets,count:1};
        });
        return normalize(shots,value.assets);
    }
    function imported(source){
        const assets=[];
        for(const m of source.matchAll(/(?:主角|角色|人物|道具|场景|地点)\s*[:：]\s*([^\n。；;]+)/g)){
            for(const name of names(m[1]))assets.push({name,type:/^(场景|地点)/.test(m[0])?'scene':m[0].startsWith('道具')?'prop':'character',lead:m[0].startsWith('主角')});
        }
        const table=source.split('\n').map(line=>line.split('|').map(col=>col.trim()).filter(Boolean));
        const header=table.findIndex(cols=>cols.some(c=>/^(镜号|镜头号|镜头编号)$/.test(c))&&cols.some(c=>c.includes('时长')));
        if(header>=0){
            const cols=table[header],id=cols.findIndex(c=>/^(镜号|镜头号|镜头编号)$/.test(c)),duration=cols.findIndex(c=>c.includes('时长')),scene=cols.findIndex(c=>/场景|场次/.test(c));
            const rows=table.slice(header+1).filter(r=>r.length>1&&!r.every(c=>/^:?-+:?$/.test(c)));
            if(rows.length&&rows.every(r=>r.length===cols.length&&r[id]&&/^\d+(?:\.\d+)?(?:\s*(?:s|秒))?$/i.test(r[duration])&&parseFloat(r[duration])>0)){
                const light=cols.findIndex(c=>/光照|时段|光线/.test(c));
                const continuity=cols.findIndex(c=>/对白组|情绪段|衔接组/.test(c));
                const refs=cols.flatMap((c,i)=>/参考资产|参考图|角色|人物|场景|地点/.test(c)?[{i,type:/场景|地点/.test(c)?'scene':/角色|人物/.test(c)?'character':'prop'}]:[]);
                const shots=rows.map(r=>{
                    const used=refs.flatMap(({i,type})=>names(r[i]).map(name=>({name,type})));
                    assets.push(...used);
                    return {raw:r.join(' | '),scene:r[scene]||'',lighting:r[light]||'',continuity:r[continuity]||'',count:1,seconds:parseFloat(r[duration]),fixed:true,
                        assets:[...new Set([...used.map(a=>a.name),...assets.filter(a=>r.some(c=>c.includes(a.name))).map(a=>a.name)])]};
                });
                return {imported:true,...normalize(shots,assets)};
            }
        }
        let location='',cast='',lighting='',continuity='';
        const context=line=>{
            if(/^(场景|地点|场次)\s*[:：]/.test(line)){location=line;cast='';lighting='';continuity='';return true;}
            if(/^(光照|时段|光线)\s*[:：]/.test(line)){lighting=line.replace(/^[^:：]+[:：]\s*/,'');return true;}
            if(/^(对白组|情绪段|衔接组)\s*[:：]/.test(line)){continuity=line.replace(/^[^:：]+[:：]\s*/,'');return true;}
            if(/^(主角|角色|人物|道具)\s*[:：]/.test(line)){cast=line;return true;}
            return false;
        };
        const make=(raw,seconds,count)=>({raw,seconds,count,scene:location,cast,lighting,continuity,fixed:true});
        const marks=[...source.matchAll(marker)],shots=[];
        if(marks.length){
            const prefix=source.slice(0,marks[0].index).trim();
            if(prefix.split('\n').some(l=>l.trim()&&!context(l.trim())&&!l.startsWith('#')))return null;
            for(const [i,m] of marks.entries()){
                const raw=source.slice(m.index+m[0].length,marks[i+1]?.index).trim();
                if(!raw||!Number(m[1])||!Number(m[2]))return null;
                const subshots=[],locations=new Set(),lights=new Set(),body=[];
                for(const line of raw.split('\n')){
                    if(!line.trim()||context(line.trim()))continue;
                    locations.add(location);lights.add(lighting);body.push(line);
                    if(shotLine.test(line)&&time.test(line)){
                        subshots.push(make(line,Number(line.match(time)[1]),1));
                    }else if(subshots.length)subshots.at(-1).raw+='\n'+line;
                }
                if(!body.length)return null;
                if(locations.size>1||lights.size>1)throw Error('原稿第 '+(i+1)+' 组跨场，请先拆为独立分组');
                if(subshots.length===Number(m[2])&&subshots.every(s=>s.seconds>0)){
                    shots.push(...subshots.map(s=>({...s,group:i,groupSeconds:Number(m[1])})));
                }else shots.push({...make(body.join('\n'),Number(m[1]),Number(m[2])),scene:[...locations][0],group:i,groupSeconds:Number(m[1])});
            }
        }else{
            let current=null;
            for(const line of source.split('\n').map(l=>l.trim()).filter(Boolean)){
                if(context(line))continue;
                if(shotLine.test(line)){
                    const duration=line.match(time);if(!duration||!Number(duration[1]))return null;
                    current=make(line,Number(duration[1]),1);shots.push(current);
                }else if(current){current.raw+='\n'+line;}else return null;
            }
        }
        if(!shots.length)return null;
        for(const shot of shots){
            const used=assets.filter(a=>(shot.raw+shot.scene).includes(a.name));
            shot.assets=used.map(a=>a.name);
            const cast=used.filter(a=>a.type==='character').sort((a,b)=>shot.raw.indexOf(a.name)-shot.raw.indexOf(b.name));
            shot.subject=cast[0]?.name||'';
        }
        return {imported:true,...normalize(shots,assets)};
    }
    function description(s){
        return s.raw||[s.framing,s.subject,s.action,s.dialogue,s.lighting].filter(Boolean).join(' · ');
    }
    function unitsFor(shots){
        const units=[];
        let scene,lighting;
        for(const shot of shots){
            if(shot.scene!==scene){scene=shot.scene;lighting='';}
            lighting=shot.lighting||lighting;
            let unit=units.at(-1);
            if(shot.group!==undefined&&unit?.group===shot.group){
                if(unit.scene!==scene||unit.lighting!==lighting)throw Error('原稿同一组包含换场或光照变化，请先拆开该组');
            }else{
                unit={group:shot.group,scene,lighting,shots:[],seconds:0,count:0};
                units.push(unit);
            }
            unit.shots.push(shot);unit.count+=shot.count;unit.seconds=shot.groupSeconds??(unit.seconds+shot.seconds);
        }
        return units;
    }

    // Compare whole suffixes: legal narrative pacing first, then continuity,
    // target overshoot and the cost of another segment or excessive cuts.
    function better(a,b){
        if(!b)return true;
        for(let i=0;i<a.length;i++)if(Math.abs(a[i]-b[i])>1e-8)return a[i]<b[i];
        return false;
    }
    function pack(board,mode,target,range,refsFor=s=>s.assets){
        if(range.allowed){
            const stops=range.allowed.filter(n=>n>=range.min&&n<=range.max);
            if(!stops.length)throw Error('当前模型与分辨率没有合法时长档位');
            range={...range,min:Math.min(...stops),max:Math.max(...stops),allowed:stops};
        }
        const units=unitsFor(board.shots),n=units.length,best=new Array(n+1);
        best[n]={cost:[0,0,0,0,0,0]};
        for(let start=n-1;start>=0;start--){
            const first=units[start],refs=new Set();let natural=0,count=0,hasShort=false;
            for(let end=start;end<n;end++){
                const u=units[end],single=start===end;
                if(!single&&(u.scene!==first.scene||u.lighting!==first.lighting))break;
                const protectedCut=!single&&(units[end-1].group!==undefined||u.group!==undefined||mode==='fixed');
                if(protectedCut&&natural>=range.min&&u.seconds>=range.min)break;
                hasShort ||= u.seconds<range.min;
                natural+=u.seconds;count+=u.count;
                for(const shot of u.shots)for(const id of refsFor(shot))refs.add(id);
                if(natural>range.max&&!single)break;
                if(natural<range.min)continue;
                if(mode==='fixed'&&!single&&!hasShort)break;
                const next=best[end+1];if(!next)continue;
                const wanted=single&&mode==='fixed'&&!first.shots[0].fixed?target:natural;
                const duration=VideoDurationPolicy.clamp(wanted,range);
                const tail=u.shots.at(-1),following=units[end+1];
                const interrupted=following&&u.scene===following.scene&&u.lighting===following.lighting&&tail.continuity&&tail.continuity===following.shots[0].continuity;
                const cost=[next.cost[0]+Math.max(0,refs.size-(range.max_ref_images??Infinity)),next.cost[1]+Math.abs(duration-wanted),next.cost[2]+Number(Boolean(interrupted)),
                    next.cost[3]+Math.max(0,natural-target),next.cost[4]+1+Math.max(0,count-4)**2+((duration-target)/target)**2,next.cost[5]+refs.size];
                if(better(cost,best[start]?.cost))best[start]={cost,end,duration,wanted};
                if(natural>=range.max)break;
            }
        }
        if(!best[0])throw Error('同场相邻镜头无法在时长和参考图限制内组合。请调整短镜、素材或更换模型后报价。');
        const segments=[];
        for(let start=0;start<n;){
            const {end,duration,wanted}=best[start],first=units[start],last=units[end];
            const shots=units.slice(start,end+1).flatMap(u=>u.shots);
            const sum=shots.reduce((v,s)=>v+s.seconds,0);
            let elapsed=0;
            const lines=shots.map(s=>{
                const begin=Math.round(elapsed*duration/sum*100)/100;
                elapsed+=s.seconds;
                return '['+begin+'-'+Math.round(elapsed*duration/sum*100)/100+'s] '+description(s);
            });
            const next=units[end+1],reasons=[];
            if(first.group!==undefined&&start===end)reasons.push('保留原稿分组');
            if(shots.length>1&&shots.some(s=>s.seconds<range.min))reasons.push('同场吸收短镜');
            if(shots.some((s,i)=>i&&s.continuity&&s.continuity===shots[i-1].continuity))reasons.push('保留对白或情绪衔接');
            if(next&&(next.scene!==last.scene||next.lighting!==last.lighting))reasons.push('下段换场或光照变化');
            else if(next&&range.max_ref_images!=null&&new Set([...shots,...next.shots].flatMap(s=>[...refsFor(s)])).size>range.max_ref_images)reasons.push('下段参考图超限，分开生成');
            if(!reasons.length)reasons.push(shots.length>1?'同场连拍，贴近目标时长':'独立成段');
            segments.push({duration,count:shots.reduce((v,s)=>v+s.count,0),text:[first.scene,...lines].filter(Boolean).join('\n'),
                subjects:shots.map(s=>s.subject).filter(Boolean),assets:[...new Set(shots.flatMap(s=>s.assets))],reason:reasons.join('；'),adjustment:duration===wanted?'':wanted+'s → '+duration+'s'});
            start=end+1;
        }
        return segments;
    }
    return {selection,divide,chapter,sceneSummary,imported,directed,description,normalize,pack};
})();
