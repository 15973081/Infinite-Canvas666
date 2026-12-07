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
            entities.push({name:label,type:a.type,aliases:names(a.aliases).filter(n=>!weather.test(n))});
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
            return {scene:s.scene,framing:s.framing,subject:s.subject,action:s.action,dialogue:s.dialogue||'',lighting:s.lighting||'',seconds:s.seconds,assets:s.assets,count:1};
        });
        return normalize(shots,value.assets);
    }
    function imported(source){
        const assets=[];
        for(const m of source.matchAll(/(?:角色|人物|场景|地点)\s*[:：]\s*([^\n。；;]+)/g)){
            for(const name of names(m[1]))assets.push({name,type:/^(场景|地点)/.test(m[0])?'scene':'character'});
        }
        const table=source.split('\n').map(line=>line.split('|').map(col=>col.trim()).filter(Boolean));
        const header=table.findIndex(cols=>cols.some(c=>/^(镜号|镜头号|镜头编号)$/.test(c))&&cols.some(c=>c.includes('时长')));
        if(header>=0){
            const cols=table[header],id=cols.findIndex(c=>/^(镜号|镜头号|镜头编号)$/.test(c)),duration=cols.findIndex(c=>c.includes('时长')),scene=cols.findIndex(c=>/场景|场次/.test(c));
            const rows=table.slice(header+1).filter(r=>r.length>1&&!r.every(c=>/^:?-+:?$/.test(c)));
            if(rows.length&&rows.every(r=>r.length===cols.length&&r[id]&&/^\d+(?:\.\d+)?(?:\s*(?:s|秒))?$/i.test(r[duration])&&parseFloat(r[duration])>0)){
                return normalize(rows.map(r=>({raw:r.join(' | '),scene:r[scene]||'',count:1,seconds:parseFloat(r[duration]),fixed:true,
                    assets:assets.filter(a=>r.some(c=>c.includes(a.name))).map(a=>a.name)})),assets);
            }
        }
        const make=(raw,seconds,count,scene)=>({raw,seconds,count,scene,assets:assets.filter(a=>raw.includes(a.name)||scene.includes(a.name)).map(a=>a.name),fixed:true});
        const marks=[...source.matchAll(marker)],shots=[];
        if(marks.length){
            const prefix=source.slice(0,marks[0].index).trim();
            if(prefix.split('\n').some(l=>l&&!/^(?:#|场景|地点|角色|人物|场次)/.test(l)))return null;
            for(const [i,m] of marks.entries()){
                const raw=source.slice(m.index+m[0].length,marks[i+1]?.index).trim();
                if(!raw||!Number(m[1])||!Number(m[2]))return null;
                const lines=raw.split('\n'),subshots=[];
                for(const line of lines){
                    if(shotLine.test(line)&&time.test(line)){
                        subshots.push(make(line,Number(line.match(time)[1]),1,prefix));
                    }else if(subshots.length)subshots.at(-1).raw+='\n'+line;
                }
                if(subshots.length===Number(m[2])&&subshots.every(s=>s.seconds>0)){
                    shots.push(...subshots.map(s=>({...s,group:i,groupSeconds:Number(m[1])})));
                }else shots.push(make(raw,Number(m[1]),Number(m[2]),prefix));
            }
        }else{
            let current=null,scene='';
            for(const line of source.split('\n').map(l=>l.trim()).filter(Boolean)){
                if(/^(场景|地点|角色|人物|场次)[:：]/.test(line)){scene+='\n'+line;continue;}
                if(shotLine.test(line)){
                    const duration=line.match(time);if(!duration||!Number(duration[1]))return null;
                    current=make(line,Number(duration[1]),1,scene.trim());shots.push(current);
                }else if(current){current.raw+='\n'+line;}else return null;
            }
        }
        if(!shots.length)return null;
        for(const s of shots)s.assets=assets.filter(a=>(s.raw+s.scene).includes(a.name)).map(a=>a.name);
        return normalize(shots,assets);
    }
    function description(s){
        return s.raw||[s.framing,s.subject,s.action,s.dialogue,s.lighting].filter(Boolean).join(' · ');
    }
    function pack(board,mode,target,range){
        const segments=[];let group=[],sum=0;
        function flush(){
            if(!group.length)return;
            const wanted=group[0].groupSeconds??(mode==='fixed'&&!group[0].fixed?target:sum);
            const duration=VideoDurationPolicy.clamp(wanted,range);
            let end=0;
            const lines=group.map((s,index)=>{
                const start=end;end=index===group.length-1?duration:Math.round((end+s.seconds*duration/sum)*100)/100;
                return '['+start+'-'+end+'s] '+description(s);
            });
            segments.push({duration,count:group.reduce((n,s)=>n+s.count,0),text:[group[0].scene,...lines].filter(Boolean).join('\n'),
                assets:[...new Set(group.flatMap(s=>s.assets))],adjustment:duration===wanted?'':wanted+'s → '+duration+'s'});
            group=[];sum=0;
        }
        for(const shot of board.shots){
            if(shot.group!==undefined){
                if(group.length&&group[0].group!==shot.group)flush();
                group.push(shot);sum+=shot.seconds;continue;
            }
            if(group.length&&(group[0].group!==undefined||shot.fixed||mode==='fixed'||group[0].scene!==shot.scene||sum+shot.seconds>Math.min(target,range.max)))flush();
            group.push(shot);sum+=shot.seconds;
            if(shot.fixed||mode==='fixed')flush();
        }
        flush();return segments;
    }
    return {selection,divide,chapter,sceneSummary,imported,directed,description,normalize,pack};
})();
