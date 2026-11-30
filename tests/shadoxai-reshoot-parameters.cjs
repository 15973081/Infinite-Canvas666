const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');

test('reshoot form keeps range-owned timing and applies the selected model policy',()=>{
    const base=path.resolve(__dirname,'../static');
    const schema=JSON.parse(fs.readFileSync(path.join(base,'vendor/shadoxai/reshoot-schema.json'),'utf8'));
    const ctx={window:{},apiProviders:[{id:'volcengine',name:'火山引擎',has_key:true,video_models:['video-a','video-b']}],
        videoProviderPlatform:()=>'volcengine',isSeedance25VideoModel:()=>true,
        smartVideoResolutions:config=>config.videoModel==='video-a'?['720p','1080p']:['480p']};
    vm.runInNewContext(fs.readFileSync(path.join(base,'js/shadoxai-reshoot-parameters.js'),'utf8'),ctx);
    const adapter=ctx.window.ShadoxAIReshootParameters;
    const node={segmentReshoot:{startSec:1,endSec:7,prompt:'改变光照'},runSettings:{videoProvider:'volcengine',videoModel:'video-a',videoResolution:'720p'}};
    const form=adapter.formData(node,schema);
    assert.deepEqual(Array.from(form.disabledFieldNames),['aspectRatio','duration']);
    assert.equal(form.value.duration,'6');
    assert.equal(form.value.prompt,'改变光照');
    assert.equal(form.schema[0].filedConfig.find(f=>f.name==='includeAudio').type,'switch');
    const settings=adapter.applyForm(node,{...form.value,model:form.modelOptions[1].value,duration:'12',aspectRatio:'16:9',includeAudio:'false',outputFormat:'mov'});
    assert.equal(settings.videoDuration,6);
    assert.equal(settings.videoAspect,'adaptive');
    assert.equal(settings.videoTaskMode,'edit');
    assert.equal(settings.videoResolution,'480p');
    assert.equal(settings.videoGenerateAudio,false);
    assert.equal(settings.videoOutputFormat,'mov');
    assert.equal(node.runSettings.videoModel,'video-a');
});
