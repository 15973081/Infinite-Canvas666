const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {functionSource}=require('./helpers/canvas-source.cjs');
function functions(kind){
    const source=fs.readFileSync(`static/js/canvas/${kind}/${kind==='classic'?'canvas':'smart'}-results.js`,'utf8');
    const context={window:{}};vm.createContext(context);
    vm.runInContext(fs.readFileSync('static/js/canvas-core.js','utf8'),context);
    vm.runInContext(functionSource(source,'formatRunDuration'),context);
    return {duration:context.formatRunDuration};
}
for(const kind of ['classic','smart']){
    test(`${kind} duration display retains its own rounding and minute style`,()=>{
        const {duration}=functions(kind);
        assert.equal(duration(59500),kind==='classic'?'1m 00s':'59s');
        assert.equal(duration(61000),kind==='classic'?'1m 01s':'1:01');
        assert.equal(duration(-1000),'0s');
    });
}
