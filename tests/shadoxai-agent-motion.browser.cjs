const test=require('node:test'),assert=require('node:assert/strict');
const {fixture}=require('./helpers/canvas-browser.cjs');

test('canvas-only motion follows references, accepted edges, loaded media and cancellation',async t=>{
    const {page}=await fixture(t,'smart',true,{secureOrigin:true});
    await page.evaluate(()=>{
        const a=createPromptNode(40,100),b=createNode(480,100,[],{generationKind:'image',select:false});
        connectInputNode(a.id,b.id);render();
        window.motionTest={a,b,viewport:{...viewport}};
        AgentCanvasMotion.read([a.id]);
        AgentCanvasMotion.plan([{...b,x:800,y:100}]);
    });
    await page.locator('.node-agent-reading').waitFor();assert.equal(await page.locator('.agent-ghost').count(),1);
    await page.evaluate(()=>{const {a,b}=motionTest;AgentCanvasMotion.built([b],[{from:a.id,to:b.id}]);});
    await page.locator('.node-agent-enter').waitFor();await page.locator('.edge-agent-drawing').waitFor();
    assert.equal(await page.locator('.agent-ghost').count(),0);
    await page.evaluate(()=>AgentCanvasMotion.state(motionTest.b,'running'));await page.locator('.node-agent-generating').waitFor();await page.locator('.edge-agent-flowing').waitFor();
    await page.evaluate(()=>{const {b}=motionTest;b.images=[{kind:'image',url:'/test-image.svg'}];refreshSmartNodes([b.id]);AgentCanvasMotion.state(b,'succeeded');});
    await page.locator('.node-agent-delivered').waitFor();assert.equal(await page.locator('.edge-agent-flowing').count(),0);
    await page.evaluate(()=>AgentCanvasMotion.state(motionTest.b,'blocked_by_upstream'));await page.locator('.node-agent-failed').waitFor();
    await page.evaluate(()=>{AgentCanvasMotion.plan([motionTest.b]);clearAllAgentCanvasAnimations();});
    assert.equal(await page.locator('.agent-ghost,.agent-motion-overlay,.edge-agent-flowing,.node-agent-failed').count(),0);
    assert(await page.evaluate(()=>JSON.stringify(viewport)===JSON.stringify(motionTest.viewport)));
});
test('reduced motion and canvas mismatches stop active presentation without updating the document',async t=>{
    const {page}=await fixture(t,'smart',true,{secureOrigin:true});
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.evaluate(()=>{
        const n=createPromptNode(40,100);window.token=CanvasAgentContext.startRun(n,'reading');
        AgentCanvasMotion.read([n.id]);AgentCanvasMotion.plan([{...n,x:400}]);
    });
    const node=page.locator('.node-agent-reading');await node.waitFor();
    assert.equal(await node.locator('.agent-motion-overlay').evaluate(el=>getComputedStyle(el,'::before').animationName),'none');
    assert(await page.evaluate(()=>!CanvasAgentContext.accepts(token,{canvas_id:'another-canvas'})));
    assert.equal(await page.locator('.agent-ghost,.agent-motion-overlay').count(),0);
    assert.equal(await page.evaluate(()=>nodes.length),1);
});
