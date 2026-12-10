const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const read=name=>fs.readFileSync('static/js/'+name+'.js','utf8');
function fixture(nodes,edges=[],selection=[]){
    const c={nodes,canvas:{connections:edges.map(([from,to])=>({from,to}))},document:{addEventListener(){}},
        addEventListener(){},smartWorkspaceView:{frameIndex:build=>build()},selectedNodeIds:()=>selection,
        isSmartCanvasLocked:()=>false,isHistoryGroupNode:()=>false,pushUndo(){},render(){},scheduleSave(){}};
    c.window=c;vm.createContext(c);
    vm.runInContext(read('shadoxai-canvas-layout')+read('shadoxai-canvas-frames'),c);
    c.nodeRect=n=>n.type==='smart-frame'?c.ShadoxAICanvasFrames.rect(n):{x:n.x,y:n.y,width:n.w,height:n.h};
    vm.runInContext(read('smart-shadoxai').match(/function tidyShadoxAICanvas\(\)\{[\s\S]*?\n\}/)[0],c);
    return c;
}
const node=(id,x,y,w=100,h=70)=>({id,x,y,w,h});
test('weak components retain lane order, same layer stays a column, isolates follow all lanes',()=>{
    const ns=[node('q',4,800),node('r',0,60),node('a',0,100),node('b',0,200),node('s',0,420),node('t',0,500),node('p',0,700)];
    fixture(ns,[['r','a'],['r','b'],['s','t']]).tidyShadoxAICanvas();
    const [q,r,a,b,s,t,p]=ns;
    assert.equal(a.x,b.x);assert.ok(a.x>r.x+r.w&&b.y>=a.y+a.h);
    assert.ok(s.y>b.y+b.h&&t.x>s.x);assert.ok(q.y>s.y+s.h&&p.x<q.x);
});
test('nested frames move as single targets and cross-frame edges order the outer boxes',()=>{
    const outer={...node('f',0,0),type:'smart-frame'},inner={...node('g',10,10),type:'smart-frame',frameId:'f'};
    const a={...node('a',70,100,320),frameId:'g'},b={...node('b',10,10),frameId:'g'},out=node('out',20,70);
    const c=fixture([outer,inner,a,b,out],[['a','b'],['b','out']]);c.tidyShadoxAICanvas();
    assert.ok(b.x>=a.x+a.w);assert.equal(inner.x,a.x-20);assert.equal(outer.x,inner.x-20);
    assert.ok(out.x>=outer.x+outer.w);assert.equal(inner.frameId,'f');assert.equal(a.frameId,'g');
});
test('selection and frame-only commands preserve outside coordinates and selection anchor',()=>{
    const f={...node('f',0,0),type:'smart-frame'},a={...node('a',60,200),frameId:'f'},b={...node('b',160,70),frameId:'f'},outside=node('other',500,600);
    const c=fixture([f,a,b,outside],[['a','b']],['a','b']);c.tidyShadoxAICanvas();
    assert.equal(a.x,60);assert.equal(a.y,70);c.ShadoxAICanvasFrames.arrange(['f']);
    assert.equal(outside.x,500);assert.equal(outside.y,600);assert.equal(f.x,a.x-20);
});
test('spawn placement clears successive unrelated obstacles with unequal dimensions',()=>{
    const obstacles=[node('a',10,0,200,90),node('b',10,140,200,400)];
    const c=fixture(obstacles);const first=node('n',10,10);c.ShadoxAICanvasFrames.placeNew(first);obstacles.push(first);
    const second=node('m',10,10);c.ShadoxAICanvasFrames.placeNew(second);
    assert.ok(first.y>=540);assert.ok(second.y>=first.y+first.h);
});
test('a cyclic remainder terminates in one column and upstream ordering crosses no siblings',()=>{
    const ns=[node('lo',0,300),node('hi',0,0),node('a',20,0),node('b',20,200),node('join',30,9),node('loop',40,40)];
    fixture(ns,[['hi','b'],['lo','a'],['a','join'],['b','join'],['join','loop'],['loop','join']]).tidyShadoxAICanvas();
    const [lo,hi,a,b,join,loop]=ns;
    assert.ok(hi.y<lo.y&&b.y<a.y);assert.equal(a.x,b.x);
    assert.equal(join.x,loop.x);assert.ok(join.x>a.x);assert.notEqual(join.y,loop.y);
});
