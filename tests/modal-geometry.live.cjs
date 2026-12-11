/* Use supplied member routes, or start the repository's isolated local acceptance service. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {chromium} = require('playwright');

async function verify(env) {
    const {STUDIO_TEST_ORIGIN:origin, STUDIO_TEST_USER:username, STUDIO_TEST_PASSWORD:password,
        CLASSIC_CANVAS_PATH:classic, SMART_CANVAS_PATH:smart} = env;
    assert.ok(origin && username && password && classic && smart, 'Set the local member service, test credentials and both canvas paths');
    const output=path.resolve('.local/modal-geometry');
    await fs.mkdir(output,{recursive:true});
    const browser=await chromium.launch({channel:'chrome'});
    try {
        const context=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:'reduce'});
        const login=await context.request.post(origin+'/api/auth/login',{data:{username,password}});
        assert.ok(login.ok(),'Member login failed');
        const page=await context.newPage(),rows=[];
        page.setDefaultTimeout(7000);
        async function openRoute(route){
            const response=await page.goto(new URL(route,origin).href);
            assert.ok(response.ok());
            await page.waitForFunction(()=>window.MemberCanvasEdit?.active?.lease.status);
        }
        async function measure(name,selector) {
            const panel=page.locator(selector).last();
            await panel.waitFor();await page.waitForLoadState('networkidle');
            await page.waitForFunction(()=>[...document.querySelectorAll('link[rel=stylesheet]')].every(link=>link.sheet||link.disabled));
            await panel.evaluate(async el=>{
                await document.fonts.ready;
                await Promise.all(el.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{})));
            });
            const rect=await panel.evaluate(el=>{
                const {x,y,width,height}=el.getBoundingClientRect();
                return {left:x,top:y,width,height,dx:x+width/2-innerWidth/2,dy:y+height/2-innerHeight/2};
            });
            console.log(name,JSON.stringify(rect));
            assert.ok(rect.left>40 && rect.top>24 && Math.abs(rect.dx)<2 && Math.abs(rect.dy)<2,name+' '+JSON.stringify(rect));
            rows.push({name,...rect});
        }
        for (const [title,cls,file,width] of [['个人数据','account-data-dialog','personal-data',540],['邮箱与企业邀请','account-email-dialog','email-invites',460]]) {
            await openRoute(smart);
            await page.locator('.member-session-account > summary').click();
            await page.getByRole('button',{name:title,exact:true}).click();
            const panel=page.locator('dialog.'+cls);
            if(file==='personal-data')await panel.getByRole('button',{name:/导出本人数据/}).waitFor();
            else await panel.getByRole('button',{name:'接受企业邀请'}).waitFor();
            await measure(title,'dialog.'+cls);
            assert.equal(rows.at(-1).width,width);
            await page.screenshot({path:path.join(output,file+'.png')});
            if(file==='email-invites'){
                const token=panel.locator('[name=token]');
                assert.equal(await token.evaluate(el=>el.validity.valueMissing),true);
                assert.equal((await token.boundingBox()).height,36);
            }
            if(file==='personal-data'){
                assert.equal(await panel.locator('form:has(input[type=password])').evaluate(el=>el.checkValidity()),false);
                assert.equal(await panel.locator('form[action="/api/account/data/export"]').getAttribute('method'),'POST');
                const header=panel.locator('header'),before=await header.boundingBox();
                await page.setViewportSize({width:1280,height:650});
                await measure('个人数据 · 矮视口','dialog.'+cls);
                const top=(await header.boundingBox()).y;
                assert.ok(await panel.locator('.account-utility-scroll').evaluate(el=>{el.scrollTop=el.scrollHeight;return el.scrollTop>0}));
                assert.equal((await header.boundingBox()).y,top);
                assert.equal((await header.boundingBox()).height,before.height);
                await page.setViewportSize({width:1440,height:900});
            }
        }
        for(const [kind,route] of [['经典',classic],['智能',smart]]) {
            const isSmart=kind==='智能';
            const cases=[
                ['生成日志',()=>page.evaluate(k=>k?openSmartCanvasLog():openCanvasLog(),isSmart),'.log-modal.open .log-panel'],
                ['费用中心',()=>page.evaluate(k=>k?openSmartCanvasCost():openCanvasCost(),isSmart),'.log-modal.open .cost-mode'],
                ['画布备份',()=>page.evaluate(k=>k?showSmartCanvasBackups():showBackupList(),isSmart),isSmart?'#smartBackupModal .backup-panel':'#backupModal .log-modal-panel'],
                ['导入导出工作流',()=>page.locator(isSmart?'#smartWorkflowToggle':'#workflowTransferToggle').click(),'.workflow-transfer-panel.open'],
                ['画布封面',()=>page.evaluate(()=>editCanvasCover()),'.canvas-cover-dialog:modal'],
                ['偏好管理',()=>page.evaluate(async()=>{await import('/static/js/canvas-preferences.js');await CanvasPreferences.show()}),'.canvas-preferences:modal']
            ];
            if(isSmart)cases.push(
                ['生成结果',()=>page.evaluate(()=>MemberCanvasEdit.openTaskResults()),'.member-canvas-results:modal'],
                ['深度图',()=>page.evaluate(()=>{LocalDepthImage.open({url:'/static/images/project-placeholder.svg'})}),'.local-depth-dialog'],
                ['音色选择',()=>page.evaluate(()=>{ShadoxAIAudioVoices.open({parent:document.body,provider:'',model:'',value:'',valid:()=>true,onSelect(){}})}),'.shadoxai-voice-modal>section'],
                ['3D 模型预览',()=>page.evaluate(()=>{ShadoxAIModelPreview.openAsset({url:'/static/images/project-placeholder.svg',kind:'model',name:'预览'},()=>true)}),'.shadoxai-model-preview>section'],
                ['生成历史',()=>page.evaluate(()=>{ShadoxAIGenerationHistory.open()}),'.history-panel'],
                ['素材命名',()=>page.evaluate(()=>{void openAssetNameDialog({title:'素材命名'})}),'.asset-dialog'],
                ['生成模型',()=>page.evaluate(()=>{CanvasCore.openModelPicker({providers:()=>apiProviders,kind:'video',value:'',onSelect(){}})}),'.canvas-model-picker:modal'],
                ['我的积分',()=>page.evaluate(async()=>{await import('/static/js/credit-wallet.js');await CanvasCreditWallet.show()}),'.billing-personal-dialog:modal'],
                ['画布命名',()=>page.evaluate(()=>{void CanvasNameDialog.open({title:'画布命名',value:'验收画布',onConfirm(){}})}),'.canvas-name-dialog:modal'],
                ['生成工具',()=>page.evaluate(()=>{shadoxaiCreationModal('生成工具')}),'.shadoxai-creation-modal>section'],
                ['控制中心',()=>page.evaluate(()=>LocalDepthVideo.openSettings()),'.local-depth-settings'],
                ['账户管理',()=>page.evaluate(async()=>{await import('/static/js/account-panel.js');await CanvasAccountPanel.show('profile')}),'.account-panel:modal'],
                ['我的费用',()=>page.evaluate(async()=>{await import('/static/js/billing-view.js');await CanvasBillingUI.showPersonal()}),'.billing-personal-dialog:modal'],
                ['日志恢复',()=>page.evaluate(()=>{openSmartCanvasLog();return CanvasLedger.recover(canvas.id)}),'.ledger-dialog:modal']
            );
            else cases.push(['资产库管理',()=>page.evaluate(()=>openAssetManager()),'.asset-manager-panel']);
            for(const [title,open,selector] of cases){await openRoute(route);await open();await measure(kind+' · '+title,selector);}
        }
        const workspace=new URL(smart,origin).pathname.split('/')[2];
        async function appPage(filename) {
            const url=new URL('/static/'+filename,origin);url.searchParams.set('workspace',workspace);
            const response=await page.goto(url.href);assert.ok(response.ok());
            await page.evaluate(()=>window.CanvasSession?.ready);
        }
        await appPage('canvas-home.html');
        await page.evaluate(()=>CanvasFolderPicker.open({title:'移动到文件夹',currentFolder:'',folders:[],canvases:[],onMove(){}}));
        await measure('画布目录 · 移动到文件夹','.canvas-folder-picker:modal');
        await appPage('skill-library.html');
        await page.locator('#skillImport').click();await measure('技能库 · 导入','.skill-dialog:modal');
        await appPage('asset-manager.html');
        await page.evaluate(()=>openAssetAudioPreview({name:'音频预览'},'/static/images/project-placeholder.svg'));
        await measure('素材库 · 音频预览','.asset-audio-dialog:modal');
        await appPage('gpt-chat.html');
        await page.locator('#chatAttachmentManager').click();
        await measure('聊天 · 附件管理','.chat-attachment-manager:modal');
        await page.getByRole('button',{name:'共享与删除记录'}).click();
        await measure('聊天 · 共享与删除记录','.chat-attachment-dialog:modal');
        await appPage('gpt-chat.html');
        await page.evaluate(()=>ChatAttachmentPreview.open({name:'附件预览',id:'geometry-example'}));
        await measure('聊天 · 附件解析预览','.chat-document-preview:modal');
        await appPage('online.html');
        await page.evaluate(()=>openLightbox({images:['/static/images/project-placeholder.svg'],prompt:'预览'}));
        await measure('在线生成 · 图片预览','.gallery-preview');
        await page.evaluate(()=>{closeLightbox();return OnlineImports.open({images:['/static/images/project-placeholder.svg'],prompt:'预览'},'canvas')});
        await measure('在线生成 · 导入画布','.online-import-dialog:modal');
        if(process.env.MANAGEMENT_TEST_ORIGIN){
            const management=process.env.MANAGEMENT_TEST_ORIGIN;
            const signed=await context.request.post(management+'/api/auth/login',{headers:{Origin:management},data:{username,password}});
            assert.ok(signed.ok(),'Management login failed');
            await page.goto(management);
            await page.getByRole('button',{name:'成员与分配',exact:true}).click();
            await page.getByRole('button',{name:'创建成员',exact:true}).click();
            await measure('管理平台 · 创建成员','#dialog:modal');
        }
        await fs.writeFile(path.join(output,'geometry.json'),JSON.stringify(rows,null,2)+'\n');
    } finally {await browser.close();}
}
async function main() {
    if (['STUDIO_TEST_ORIGIN','STUDIO_TEST_USER','STUDIO_TEST_PASSWORD','CLASSIC_CANVAS_PATH','SMART_CANVAS_PATH'].some(key=>process.env[key])) {
        return verify(process.env);
    }
    const net=require('node:net'), {spawn}=require('node:child_process'), {once}=require('node:events');
    const listener=net.createServer();
    listener.listen(0,'127.0.0.1');
    await once(listener,'listening');
    const port=listener.address().port;
    await new Promise(resolve=>listener.close(resolve));
    const python=path.resolve(process.platform==='win32'?'.venv/Scripts/python.exe':'.venv/bin/python');
    const service=spawn(python,['-u','tools/workbench_preview.py','--port',String(port)],{stdio:['ignore','pipe','inherit']});
    const stopped=once(service,'close');
    const lines=require('node:readline').createInterface({input:service.stdout});
    let preview;
    try {
        for await (const line of lines) {
            if (line.startsWith('{')) { preview=JSON.parse(line); break; }
        }
        if (!preview) throw new Error('Local member preview did not start');
        const workspace=preview.spaces[0], base='/workspaces/'+workspace+'/canvases/';
        await verify({STUDIO_TEST_ORIGIN:preview.url, STUDIO_TEST_USER:'preview-admin', STUDIO_TEST_PASSWORD:'preview-only-password-12345',
            CLASSIC_CANVAS_PATH:base+'canvas_'+workspace, SMART_CANVAS_PATH:base+'smart_'+workspace});
    } finally {
        if (preview) await fs.writeFile(preview.stop_file,'');
        const [code]=await stopped;
        assert.equal(code,0,'Member preview shutdown');
    }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});


