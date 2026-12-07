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
    const marker=/[【\[]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)\s*[·/｜|]\s*(\d+)\s*镜(?:头)?\s*[】\]]/ig;
    const scene=/^(?:#{1,6}\s*)?(?:第[\d一二三四五六七八九十]+场|场景\s*[:：]|场次\s*[:：]|(?:INT|EXT)\.)/i;
    const shot=/(?=(?:镜头\s*\d+|第\s*[\d一二三四五六七八九十]+\s*镜|shot\s+\d+)\s*[:：、.\s])/i;
    const seconds=/(?:^|[\s(（【\[:：·])(?:时长\s*[:：]?\s*)?(\d+(?:\.\d+)?)\s*(?:秒|s\b)/i;
    function compile(source,mode,target,range){
        const segments=[];let pending=[],heading='',cast='';
        function add(lines,wanted,number=lines.length){
            const duration=VideoDurationPolicy.clamp(wanted,range);
            const pieces=lines.map((text,i)=>'['+Number((duration*i/lines.length).toFixed(2))+'-'+Number((duration*(i+1)/lines.length).toFixed(2))+'s] '+text);
            segments.push({count:number,duration,adjustment:duration===wanted?'':wanted+'s → '+duration+'s',text:[heading,cast,...pieces].filter(Boolean).join('\n')});
        }
        function flush(){
            const limit=mode==='auto'&&target>=10?Math.min(4,Math.max(2,Math.round(target/4))):1;
            while(pending.length){let n=Math.min(limit,pending.length);if(n>=3&&pending.length===n+1)n--;add(pending.splice(0,n),target);}
        }
        function parseBody(body,explicit){
            const lines=body.trim().split(/\n+/).flatMap(l=>l.split(shot)).map(l=>l.trim()).filter(Boolean);
            const actionsOnly=[];
            for(const line of lines){
                if(scene.test(line)){flush();heading=line;cast='';continue;}
                if(/^(?:角色|人物)\s*[:：]/.test(line)){flush();cast=line;continue;}
                if(explicit){actionsOnly.push(line);continue;}
                const timing=line.match(seconds);
                if(timing){flush();add([line],Number(timing[1]));continue;}
                const actions=mode==='auto'&&!shot.test(line)?line.split(/(?<=[。！？；;])/).filter(Boolean):[line];
                pending.push(...actions);
            }
            if(explicit){
                if(!actionsOnly.length)throw Error('分组标注后缺少分镜正文');
                const actions=actionsOnly.length===1?actionsOnly[0].split(/(?<=[。！？；;])/).filter(Boolean):actionsOnly;
                add(actions,explicit.seconds,explicit.count);
            }
            flush();
        }
        const marks=[...source.matchAll(marker)];
        parseBody(source.slice(0,marks[0]?.index),null);
        for(const [i,m] of marks.entries())parseBody(source.slice(m.index+m[0].length,marks[i+1]?.index),{seconds:Number(m[1]),count:Number(m[2])});
        if(!segments.length&&heading)add([heading],target);
        return segments;
    }
    function assets(text){
        const names=new Set();
        for(const m of text.matchAll(/(?:角色|人物|场景|地点)\s*[:：]\s*([^\n。；;]+)/g)){
            for(const name of m[1].split(/[、,，/]/).map(s=>s.trim()).filter(Boolean))names.add(name);
        }
        for(const m of text.matchAll(/(?:^|\n|\]\s)([\u4e00-\u9fff]{2,8})(?:[（(][^）)]+[）)])?[:：]\s*(?=\S)/g)){
            if(!/^(?:场景|场次|人物|角色|镜头|画面|旁白|台词|音效|地点|对白|时长|环境音|字幕)$/.test(m[1]))names.add(m[1]);
        }
        for(const match of text.matchAll(/(?:新角色|配角|名叫|名为)\s*[“「]?([\u4e00-\u9fff]{2,6}?)(?=[”」\s，。；：]|走|说|推|拿|站|来|登场|出现|$)/g))names.add(match[1]);
        for(const match of text.matchAll(/(?:走进|来到|进入|回到|转至|切到)\s*([^，。；、：\n]{1,12}?(?:球厅|球馆|医院|病房|车站|办公室|客厅|卧室|餐厅|教室|街口|商场|酒吧|咖啡馆))(?=[，。；\s里内门]|$)/g))names.add(match[1]);
        return [...names];
    }
    return {selection,divide,compile,assets,chapter};
})();
