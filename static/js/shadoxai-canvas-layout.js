window.ShadoxAICanvasLayout=class Layout {
    static grid(nodes,{columns=5,colGap=10,rowGap=10,anchor={x:0,y:0}}={}){
        const positions=new Map();
        if(!nodes.length)return positions;
        const count=Math.max(1,Math.min(nodes.length,Math.floor(columns)));
        const widths=Array(count).fill(0),heights=Array(Math.ceil(nodes.length/count)).fill(0);
        nodes.forEach((n,i)=>{
            widths[i%count]=Math.max(widths[i%count],n.width);
            heights[Math.floor(i/count)]=Math.max(heights[Math.floor(i/count)],n.height);
        });
        let x=anchor.x,y=anchor.y;
        nodes.forEach((n,i)=>{
            positions.set(n.id,{x,y});
            x+=widths[i%count]+colGap;
            if((i+1)%count===0){x=anchor.x;y+=heights[Math.floor(i/count)]+rowGap;}
        });
        return positions;
    }
    static flow(nodes, edges){
        const positions=new Map(), byId=new Map(nodes.map(n=>[n.id,n]));
        const inputs=new Map(nodes.map(n=>[n.id,new Set()])), outputs=new Map(nodes.map(n=>[n.id,new Set()]));
        for(const {source,target} of edges){
            if(!byId.has(source)||!byId.has(target))continue;
            inputs.get(target).add(source); outputs.get(source).add(target);
        }
        const order=(a,b)=>a.y-b.y||a.x-b.x;
        const isolated=[],visited=new Set();
        let top=0;
        for(const first of [...nodes].sort(order)){
            if(visited.has(first.id))continue;
            if(!inputs.get(first.id).size&&!outputs.get(first.id).size){isolated.push(first);continue;}
            const component=[first];visited.add(first.id);
            for(const node of component){
                for(const id of [...inputs.get(node.id),...outputs.get(node.id)]){
                    if(!visited.has(id)){visited.add(id);component.push(byId.get(id));}
                }
            }
            const degrees=new Map(component.map(n=>[n.id,inputs.get(n.id).size]));
            let layer=component.filter(n=>!degrees.get(n.id)),left=0,bottom=top;
            const upstreamY=n=>{
                const parents=[...inputs.get(n.id)];
                return parents.length?parents.reduce((sum,id)=>sum+(positions.get(id)?.y??byId.get(id).y),0)/parents.length:n.y;
            };
            const column=(items)=>{
                let y=top,width=0;
                for(const n of items){
                    positions.set(n.id,{x:left,y});bottom=Math.max(bottom,y+n.height);
                    y+=n.height+80;width=Math.max(width,n.width);
                }
                left+=width+400;
            };
            while(layer.length){
                column(layer.sort((a,b)=>upstreamY(a)-upstreamY(b)||order(a,b)));
                const next=[];
                for(const n of layer)for(const id of outputs.get(n.id)){
                    degrees.set(id,degrees.get(id)-1);if(!degrees.get(id))next.push(byId.get(id));
                }
                layer=next;
            }
            column(component.filter(n=>!positions.has(n.id)).sort((a,b)=>degrees.get(a.id)-degrees.get(b.id)||order(a,b)));
            top=bottom+160;
        }
        for(const [id,p] of this.grid(isolated,{columns:Math.ceil(Math.sqrt(isolated.length)),colGap:80,rowGap:80,anchor:{x:0,y:top}}))positions.set(id,p);
        return positions;
    }
};
