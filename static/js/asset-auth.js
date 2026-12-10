/* Shared readiness policy for cached canvas bindings and current library records. */
(function(root){
    const indexes = new WeakMap();
    function registrationPlatform(provider){
        if(provider?.avatar_registration) return provider.avatar_registration.platform === 'volcengine' ? 'volcengine' : '';
        return String(provider?.protocol || '').toLowerCase() === 'volcengine' || provider?.id === 'volcengine' ? 'volcengine' : '';
    }
    function registrationReady(provider){
        if(!provider || provider.enabled === false || !registrationPlatform(provider)) return false;
        if(provider.avatar_registration) return provider.avatar_registration.supported === true && provider.avatar_registration.credentials_configured === true;
        // Older local configuration may omit readiness flags; the server still
        // validates AK/SK. A generation API Key is not an asset credential.
        return provider.has_volcengine_access_key !== false && provider.has_volcengine_secret_key !== false;
    }
    function registrationProvider(providers){
        const candidates = (providers || []).filter(p => p && p.enabled !== false && registrationPlatform(p));
        return candidates.find(registrationReady) || candidates[0];
    }
    function findItem(libraries, ref={}){
        const cached = ref.asset_uris?.volcengine;
        let byUri, byUrl;
        for(const library of libraries || []){
            let index = indexes.get(library);
            if(!index){
                index = {ids:new Map(), uris:new Map(), urls:new Map()};
                for(const category of library.categories || []) for(const item of category.items || []){
                    if(item.id) index.ids.set(item.id, item);
                    const reg = item.registrations?.volcengine;
                    const uri = reg?.asset_uri || (reg?.asset_id || reg?.task_id ? `asset://${reg.asset_id || reg.task_id}` : '');
                    if(uri) index.uris.set(uri, item);
                    if(item.url && !index.urls.has(item.url)) index.urls.set(item.url, item);
                }
                indexes.set(library,index);
            }
            if(ref.asset_item_id && index.ids.has(ref.asset_item_id)) return index.ids.get(ref.asset_item_id);
            if(cached && index.uris.has(cached)) byUri = index.uris.get(cached);
            if(!byUrl && index.urls.has(ref.originalLocalUrl || ref.url)) byUrl = index.urls.get(ref.originalLocalUrl || ref.url);
        }
        return byUri || (!cached && !ref.asset_item_id ? byUrl : null);
    }
    function resolve(ref={}, item=null, provider=null){
        const cached = ref.asset_uris || {};
        const reg = item?.registrations?.volcengine;
        let status = reg ? String(reg.status || 'Missing') : String(ref.face_auth_status || (cached.volcengine ? 'Active' : ''));
        if(item && !reg && cached.volcengine) status = 'Missing';
        // A local in-flight/failed operation must not reuse a previous Active record.
        if(ref.face_auth_status && ref.face_auth_status !== 'Active' && status === 'Active') status = ref.face_auth_status;
        const uri = String(reg ? reg.asset_uri || '' : cached.volcengine || '').trim();
        const providerId = String(reg?.provider_id || cached.volcengine_provider_id || 'volcengine');
        const project = String(reg?.project_name || cached.volcengine_project_name || 'default').trim();
        if(status === 'Active' && !uri.startsWith('asset://')) status = 'Missing';
        if(status && provider && (providerId !== provider.id || project !== String(provider.volcengine_project_name || 'default').trim())){
            status = 'ScopeMismatch';
        }
        const uris = status === 'Active' ? {volcengine:uri,volcengine_provider_id:providerId,volcengine_project_name:project} : {};
        return {status,uris,ready:status === 'Active',blocked:Boolean(status && status !== 'Active')};
    }
    function error(status){
        if(status === 'ScopeMismatch') return '认证素材属于其他供应商或项目，请切回对应配置，或为目标项目新建素材后认证。';
        if(['Queued','Uploading','Processing'].includes(status)) return '素材仍在认证中，请等待认证通过后再生成。';
        if(status === 'Failed' || status === 'Cancelled') return '素材认证已失败或取消，请重新认证后再生成。';
        return '素材认证绑定已失效，请重新认证后再生成。';
    }
    function presentation(status){
        if(status === 'Active') return {label:'已生效',kind:'active'};
        if(['Queued','Uploading','Processing'].includes(status)) return {label:'审核中',kind:'pending'};
        if(status) return {label:'失败',kind:'failed'};
        return {label:'未认证',kind:'missing'};
    }
    async function certify({item,libraryId,provider,request,apply,current,refreshOnly=false}){
        const path='/api/asset-library/items/'+encodeURIComponent(item.id)+'/';
        let state=resolve({},item,provider);
        if(state.status==='ScopeMismatch') throw Error(error(state.status));
        if(!current())throw Error('素材或画布已更改');
        if(state.ready){apply(item);return state.uris.volcengine;}
        let action=presentation(state.status).kind==='pending'||refreshOnly?'avatar-status':'register-avatar';
        for(let attempt=0;attempt<101;attempt++){
            if(!current())throw Error('素材或画布已更改');
            const data=await request(path+action,libraryId,provider.id);
            if(!current())throw Error('素材或画布已更改');
            apply(data.item,data);
            state=resolve({},data.item,provider);
            if(state.ready)return state.uris.volcengine;
            if(presentation(state.status).kind!=='pending')throw Error(data.item?.registrations?.volcengine?.detail||error(state.status));
            if(refreshOnly)return '';
            action='avatar-status';
            await new Promise(resolve=>setTimeout(resolve,3000));
        }
        throw Error('素材仍在审核，请稍后刷新状态');
    }
    function offerRetry(receipt,run,current){
        if(receipt?.error_code!=='FACE_AUTH_REQUIRED'||!receipt.unverified_image_indices?.length)return;
        const panel=document.createElement('aside');
        panel.className='canvas-auth-recovery';
        const message=document.createElement('span'),button=document.createElement('button'),close=document.createElement('button');
        message.setAttribute('role','status');
        message.textContent='待认证参考图：'+receipt.unverified_image_indices.map(index=>'图片 '+(index+1)).join('、');
        button.textContent='一键认证并重试';close.textContent='关闭';
        close.onclick=()=>panel.remove();
        button.onclick=async()=>{
            button.disabled=true;message.textContent='正在认证参考图…';
            try{
                if(!current())throw Error('原任务的画布已更改');
                await run(receipt.unverified_image_indices,()=>panel.isConnected&&current());
                panel.remove();
            }catch(e){message.textContent=e.message;}
        };
        panel.append(message,button,close);document.body.append(panel);
    }
    const api = {presentation,certify,offerRetry,findItem,resolve,error,registrationPlatform,registrationReady,registrationProvider};
    root.CanvasAssetAuth = api;
    if(typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window === 'undefined' ? globalThis : window);
