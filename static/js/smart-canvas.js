/* Smart canvas application entry (1 of 8 task modules).
 * Owns startup order, shared legacy bindings and page lifecycle.
 * Task functions and event registration live in /static/js/canvas/smart/.
 * Keep shared state initialization here during this compatibility migration:
 * moving its initialization can change permission, save and async task behavior.
 * See docs/canvas-eight-module-refactor.md for boundaries and follow-up rules.
 */
const params = new URLSearchParams(location.search);
const canvasId = window.CanvasNavigation?.canvasId || params.get('id') || '';
const shell = document.getElementById('shell');
const world = document.getElementById('world');
const composer = document.getElementById('composer');
const createMenu = document.getElementById('createMenu');
const promptInput = document.getElementById('promptInput');
const mentionPicker = document.getElementById('mentionPicker');
const mentionPreview = document.getElementById('mentionPreview');
const engineSelect = document.getElementById('engineSelect');
const dynamicParams = document.getElementById('dynamicParams');
const runBtn = document.getElementById('runBtn');
const fileInput = document.getElementById('fileInput');
const apiKindToggle = document.getElementById('apiKindToggle');
const inputThumbsRow = document.getElementById('inputThumbsRow');
const inputPromptPreview = document.getElementById('inputPromptPreview');
const smartLogModal = document.getElementById('smartLogModal');
const smartLogList = document.getElementById('smartLogList');
const smartShortcutModal = document.getElementById('smartShortcutModal');
const smartWorkflowToggle = document.getElementById('smartWorkflowToggle');
const smartWorkflowTransferModal = document.getElementById('smartWorkflowTransferModal');
const smartWorkflowTransferSub = document.getElementById('smartWorkflowTransferSub');
const smartWorkflowExportMeta = document.getElementById('smartWorkflowExportMeta');
const smartWorkflowImportInput = document.getElementById('smartWorkflowImportInput');
const smartWorkflowImportDropZone = document.getElementById('smartWorkflowImportDropZone');
const selectionBox = document.getElementById('selectionBox');
const assetDialogBackdrop = document.getElementById('assetDialogBackdrop');
const assetDialogTitle = document.getElementById('assetDialogTitle');
const assetDialogInput = document.getElementById('assetDialogInput');
const assetDialogTarget = document.getElementById('assetDialogTarget');
const assetDialogCancel = document.getElementById('assetDialogCancel');
const assetDialogOk = document.getElementById('assetDialogOk');
let canvas = null;
let canvasUsesConnections = true;
let nodes = [];
const smartWorkspaceView = createSmartWorkspaceView();
const smartMinimap = createSmartMinimap();
const smartSelection = createSmartSelection();
const smartComposer = createSmartComposer();
let dragState = null;
let selectionState = null;
let isRKeyDown = false;
let selectionJustFinished = false;
let resizeState = null;
let thumbDragState = null;
let uploadTargetId = '';
let pendingGroupUploadPoint = null;
let mentionRange = null;
let panState = null;
let didPan = false;
let portDragState = null;
let saveTimer = null;
let smartSaveInFlight = null;
let smartSaveAgain = false;
let smartCanvasDirty = false;
let smartSaveErrorNotified = false;
let apiProviders = [];
let comfyWorkflows = [];
let comfyInstanceCount = 1;
let assetLibrary = {categories:[]};
const ASSET_SIDEBAR_BATCH_SIZE = 60;
const SMART_ASSET_PANEL_WIDTH_KEY = 'smart_asset_panel_width_v1';
const SMART_ASSET_PANEL_DEFAULT_WIDTH = 300;
const smartAssetPanel = createSmartAssetPanel();
const LOCAL_ASSET_LIBRARY_ID = '__local_assets__';
let localAssetLibrary = {items:[], tree:null};
let mentionSource = 'input';
let mentionAssetCategoryId = '';
let assetLibraryUpdatedAt = 0;
let createMenuPoint = {x:0, y:0};
let nodeClipboard = null;
let suppressImageClickUntil = 0;
let lastMouseWorld = null;
let lastConfigRefreshAt = 0;
let zoomPreviewState = null;
let runTimerInterval = null;
let smartCascadeRunning = false;
let smartCascadeActiveRunId = '';
let smartCascadeStopRequested = false;
let smartCascadeSilentSelection = false;
let smartCascadeRunPath = null;
const smartCascadeRuns = new Map();
let transientSmartCloudLinks = [];
let runBtnCooldownToken = 0;
let smartRunStateToken = 0;
const activeSmartTaskPolls = new Map();
const activeSmartNodeResumes = new WeakMap();
const smartNodeRunTokens = new Map();
let lastImagePasteAt = 0;
let lastNodePasteAt = 0;
let suppressNodeClickUntil = 0;
let textSelectionGuard = null;
const UNDO_LIMIT = 40;
const undoStack = [];
const smartRedoStack = [];
let undoSuppressed = false;
let pendingUndoSnapshot = null;

let comfyWorkflowCache = {};
const smartImageEditor = createSmartImageEditor();
const smartPreviewGestures = createSmartPreviewGestures();
const smartAudioPreview = createSmartAudioPreview();
const smartPanoramaPreview = createSmartPanoramaPreview();
let viewport = {x:0, y:0, scale:1};
let settings = {
    engine:'api',
    apiKind:'image',
    provider_id:'',
    model:'',
    ratio:'square',
    resolution:'1k',
    customRatio:'',
    customRatioWidth:'',
    customRatioHeight:'',
    customSize:'',
    customWidth:'',
    customHeight:'',
    quality:'auto',
    count:1,
    videoProvider:'',
    videoModel:'',
    videoDuration:5,
    videoAspect:'16:9',
    videoResolution:'',
    videoEnhancePrompt:false,
    videoEnableUpsample:false,
    videoWatermark:false,
    videoCameraFixed:false,
    videoGenerateAudio:false,
    videoMultimodal:false,
    videoTaskMode:'auto',
    videoUseFrameRoles:false,
    videoTrustedAsset:false,
    videoTrustedSource:'library',
    videoTempShLinks:[],
    msgenModel:'zimage',
    msCustomModel:'',
    msRatio:'square',
    msResolution:'1k',
    msCustomRatio:'',
    msCustomRatioWidth:'',
    msCustomRatioHeight:'',
    msCustomSize:'',
    msCustomWidth:'',
    msCustomHeight:'',
    comfyMode:'text',
    comfyWorkflow:'',
    comfyParams:{},
    width:1024,
    height:1024,
    enhanceStrength:0.5,
    enhanceUpscale:false,
    enhanceUpscaleRes:2048,
    editUpscale:false,
    editUpscaleRes:2048,
    promptH:124
};
const MS_GEN_MODELS = {
    zimage: { label:'ZImage', modelId:'Tongyi-MAI/Z-Image-Turbo', supportsImage:false, endpoint:'/generate' },
    qwen_edit: { label:'Qwen Edit', modelId:'Qwen/Qwen-Image-Edit-2511', supportsImage:true, endpoint:'/api/angle/generate' },
    klein_edit: { label:'Klein', modelId:'black-forest-labs/FLUX.2-klein-9B', supportsImage:true, endpoint:'/api/ms/generate' },
    custom: { label:'Custom', modelId:'', acceptsImage:true, endpoint:'/api/ms/generate' }
};
const SIZE_MAP = {
    square: {'1k':'1024x1024','2k':'2048x2048','4k':'4096x4096'},
    landscape: {'1k':'1536x1024','2k':'2048x1360','4k':'3520x2336'},
    portrait: {'1k':'1024x1536','2k':'1360x2048','4k':'2336x3520'},
    landscape43: {'1k':'1024x768','2k':'2048x1536','4k':'3312x2480'},
    portrait43: {'1k':'768x1024','2k':'1536x2048','4k':'2480x3312'},
    wide: {'1k':'1536x864','2k':'2048x1152','4k':'3840x2160'},
    story: {'1k':'864x1536','2k':'1152x2048','4k':'2160x3840'},
    ultrawide: {'1k':'1536x656','2k':'2048x880','4k':'3840x1648'},
    ultratall: {'1k':'656x1536','2k':'880x2048','4k':'1648x3840'}
};
const RES_LONG_SIDE = { '1k':1024, '2k':2048, '4k':3840 };
const RES_PIXEL_LIMIT = { '1k':2359296, '2k':4194304, '4k':8294400 };

function refreshIcons(){ if(window.lucide) lucide.createIcons(); }
function uid(prefix){ return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`; }
function escapeHtml(str){ return window.CanvasCore?.escapeHtml(str) || ''; }
const escapeAttr = escapeHtml;


const RECENT_SMART_SETTINGS_KEY = 'smart_canvas_recent_run_settings_v1';

const initialSmartSettings = cloneSmartSettings(settings);
let canvasDefaultSmartSettings = cloneSmartSettings(settings);
let recentSmartSettingsByMode = {};

async function backToCanvasList(options={}){
    if(window.CanvasNavigation)return window.CanvasNavigation.go(window.CanvasNavigation.homeUrl()+(options.create?'?create=classic':''));
    if(window.MemberCanvasEdit && !await window.MemberCanvasEdit.leave()) return;
    savePromptDraftForCurrent();
    clearTimeout(saveTimer);
    saveTimer = null;
    if(canvas && !isSmartCanvasLocked()){
        smartCanvasDirty = true;
        const saved = await saveCanvas({force:true});
        if(!saved && smartCanvasDirty){
            toast('画布保存失败，请稍后重试');
            return;
        }
    }
    await window.FrontendVersion?.checkForUpdate?.();
    let target = window.CanvasSession?.enabled ? window.CanvasSession.url('/static/canvas.html') : '/static/canvas.html';
    if(options.create === true) target += (target.includes('?') ? '&' : '?') + 'create=classic';
    window.location.replace(window.FrontendVersion?.versionedUrl(target) || target);
}

function toast(text){
    const el = document.getElementById('toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => el.classList.remove('show'), 1800);
}

const MEDIA_NODE_DEFAULT_SCALE = 2;
const MEDIA_NODE_DEFAULT_SIZE = 200;
const MEDIA_NODE_VIDEO_HEIGHT = 200;
const MEDIA_GROUP_PREVIOUS_DEFAULT_SCALE = 1.6;
const MEDIA_GROUP_DEFAULT_SCALE = 0.8;
const MEDIA_GROUP_THUMB_BASE = 224;
const MEDIA_GROUP_MAX_VISIBLE_ROWS = 3;
const EMPTY_UPLOAD_NODE_WIDTH = MEDIA_NODE_DEFAULT_SIZE;
const EMPTY_UPLOAD_NODE_HEIGHT = MEDIA_NODE_VIDEO_HEIGHT;






const DEFAULT_VIDEO_MODELS = ['veo3-fast','veo3','sora','runway','kling','pika','minimax-video','wan-v2','seedance-1.0-pro'];

async function loadConfig(){
    try {
        const cfg = await window.CanvasApi.getConfig();
        apiProviders = window.CanvasCore.availableModelProviders(Array.isArray(cfg.api_providers) ? cfg.api_providers : []);
        updateSmartCanvasCostButton();
        sanitizeSmartApiSelection(settings);
        refreshSmartModelControls();
        lastConfigRefreshAt = Date.now();
    } catch(e) {
        toast('API 设置加载失败');
    }
}
async function refreshSmartConfigFromSettings(){
    await loadConfig();
    updateSmartCanvasCostButton();
    refreshSmartModelControls();
    const node = selectedNode();
    if(node?.type === 'smart-prompt') {
        applySettingsToNode(node);
        render();
    }
}

// 多人协作同步：一个稳定的客户端 id，既用于 WS 连接，也随 saveCanvas 上报，
// 服务器广播 canvas_updated 时带回 client_id，自己发的就忽略，避免自我刷新。
const smartClientId = `canvas_smart_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
let canvasSyncInFlight = false;
let canvasSyncTimer = null;
let canvasMetaPollTimer = null;
let smartServerNodeIds = new Set();
let smartServerConnectionKeys = new Set();

const smartAssetHover = window.CanvasCore.createAssetHoverController(showAssetHoverPreviewNow, hideAssetHoverPreviewNow, positionAssetHoverPreviewNow);
bindSmartAssetPanelLifecycle();

async function loadCanvas(options={}){
    if(!canvasId) return;
    const requestedId=canvasId, entry=window.MemberCanvasEdit?.active, epoch=entry?.lease.epoch;
    if(options.observe && !window.MemberCanvasEdit?.canRefresh) return;
    const loadingState=!options.observe ? window.StudioTransferStatus?.begin({kind:'canvas'}) : null;
    try {
        const data = await window.CanvasApi.getCanvas(canvasId, {errorFallback:'读取画布失败'});
        if(!data?.canvas) throw new Error('画布数据为空');
        loadingState?.phase('正在准备 '+(data.canvas.nodes?.length||0)+' 个节点…');
        if(canvasId!==requestedId || data.canvas.id!==requestedId) return;
        if(options.observe && (entry!==window.MemberCanvasEdit?.active || epoch!==entry?.lease.epoch || !window.MemberCanvasEdit?.canRefresh ||
            !Number.isSafeInteger(data.canvas.revision) || data.canvas.revision<=Number(canvas?.revision || 0))) return canvas;
        // Acquiring a lease still fetches and validates the authoritative document.
        // Keep unchanged node identities/caches so that this check does not detach
        // every media element. Changed nodes must receive fresh event closures.
        const reusableNodes=options.preserveNodes && canvas?.id===data.canvas.id
            ? new Map(nodes.map(node=>[node.id,node])) : null;
        smartSelection.documentReplacing();
        if(!reusableNodes) smartWorkspaceView.reset();
        smartMinimap.reset();
        smartAudioPreview.reset();
        if(!options.observe || canvas?.id !== data.canvas.id){
            smartImageEditor.reset();
        }
        canvas = data.canvas;
        scheduleSave.pendingSince=null;
        smartServerNodeIds = new Set((Array.isArray(canvas.nodes) ? canvas.nodes : []).map(node => node?.id).filter(Boolean));
        smartServerConnectionKeys = new Set((Array.isArray(canvas.connections) ? canvas.connections : []).map(c => `${c?.from}->${c?.to}:${c?.kind || 'flow'}`));
        smartCanvasDirty = false;
        smartSaveAgain = false;
        smartSaveErrorNotified = false;
        clearTimeout(saveTimer);
        saveTimer = null;
        undoStack.length = 0;
        smartRedoStack.length = 0;
        pendingUndoSnapshot = null;
        canvasUsesConnections = Object.prototype.hasOwnProperty.call(canvas || {}, 'connections');
        document.title = canvas.title || '智能画布';
        updateSmartCanvasNav();
        updateSmartCanvasCostButton();
        const cleanedRetiredNodes = removeRetiredSmartLoopNodes(canvas);
        nodes = (Array.isArray(canvas.nodes) ? canvas.nodes : []).map(normalizeLegacySmartNode).filter(Boolean);
        nodes.forEach(n => {
            const pendingTasks = smartPendingTasks(n);
            if(pendingTasks.length){
                n.pending = pendingTasks.filter(task=>!task.paused).length;
                n.running = false;
            } else if(n.pending){
                n.pending = 0;
            }
        });
        canvas.connections = Array.isArray(canvas.connections) ? canvas.connections : [];
        const cleanedDetachedInputs = cleanupDetachedRunInputRefs();
        if(reusableNodes){
            const comparable=value=>JSON.stringify(value,(_key,item)=>
                item && typeof item==='object' && !Array.isArray(item)
                    ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])) : item);
            nodes=nodes.map(node=>{
                const previous=reusableNodes.get(node.id);
                return previous && comparable(previous)===comparable(node) ? previous : node;
            });
        }
        /* 不从服务端合并视野 —— 每台电脑保持各自的视角 */
        const savedViewport=smartLocalViewportForCanvas(canvasId, canvas.viewport || {});
        viewport={x:Number.isFinite(savedViewport.x)?savedViewport.x:0,y:Number.isFinite(savedViewport.y)?savedViewport.y:0,scale:Math.min(2,Math.max(.1,safeScale(savedViewport.scale||1)))};
        viewport.scale = safeScale(viewport.scale);
        if(canvas.settings) settings = {...settings, ...canvas.settings};
        canvasDefaultSmartSettings = cloneSmartSettings(settings);
        loadRecentSmartSettings();
        if(settings.comfy_workflow && !settings.comfyWorkflow) settings.comfyWorkflow = settings.comfy_workflow;
        if(settings.comfy_params && !settings.comfyParams) settings.comfyParams = settings.comfy_params;
        updateProviderModels();
        applyViewport();
        render();
        if(cleanedDetachedInputs || cleanedRetiredNodes) scheduleSave();
        resumeSmartPendingTasks();
        startCanvasMetaPoll();
        if(window.CanvasSession?.enabled){
            await window.MemberCanvasEdit.mount({id:canvasId,dirty:() => smartCanvasDirty || Boolean(smartSaveInFlight) || smartSaveAgain,
                taskRecovery:smartTaskRecovery(),
                snapshot:() => ({...canvas,nodes:JSON.parse(JSON.stringify(nodes)),settings:settingsForStorage(canvasDefaultSmartSettings || initialSmartSettings)}),
                refresh:()=>loadCanvas({observe:true}),restore:restoreSmartMemberDraft,busy:() => Boolean(smartSaveInFlight) || smartSaveAgain || smartCascadeAnyRunning() || nodes.some(smartNodeInFlight),
                openCopy:async copy => window.CanvasNavigation.go(window.CanvasNavigation.canvasUrl(copy.id)),
                reload:async () => { const loaded=await loadCanvas({preserveNodes:true}); if(!loaded) throw new Error('画布重载失败，请重试'); return loaded; },
                flush:async () => {
                    clearTimeout(saveTimer); saveTimer=null;
                    if(smartCanvasDirty || smartSaveInFlight) await saveCanvas({force:true});
                    return !smartCanvasDirty && !smartSaveInFlight && !smartSaveAgain;
                },
                changed:lease => {
                    document.body.classList.toggle('smart-canvas-readonly',!lease.canEdit);
                    updateSmartNodeToolbarAccess();
                    window.ShadoxAISegmentReshoot?.documentChanged();
                    void window.ShadoxAINativePrompt?.sync();
                    void window.ShadoxAITextGeneration?.sync();
                    world.querySelectorAll('.prompt-node-text').forEach(input => { input.readOnly = !lease.canEdit; });
                    window.ShadoxAINavigator?.documentChanged();
                    if(lease.canEdit) resumeSmartPendingTasks();
                    if(!lease.canEdit){clearTimeout(saveTimer);saveTimer=null;cancelSmartNodeGestures();}
                    if(runBtn) runBtn.disabled=!lease.canEdit || smartCascadeAnyRunning();
                }
            });
        }
        window.CanvasCover?.openRequested();
        return canvas;
    } catch(e) { loadingState?.fail(e);toast(e?.message || '智能画布加载失败'); }
    finally {loadingState?.finish();}
}

// 跨页"素材库 → 画布"剪贴板：素材库管理页把所选素材写进这个 localStorage key，
// 画布里按 Ctrl+V 读取并批量生成图片节点（网格平铺），用完即清空（一次性）。
const SMART_CANVAS_ASSET_INBOX_KEY = 'smart_canvas_asset_inbox';


let smartVideoCostBackfillRunning = false;

bindSmartLedgerUpdates();
function openSmartCanvasShortcuts(){
    if (!window.CanvasOverlays.panel(smartShortcutModal)) return;
    smartShortcutModal?.classList.add('open');
    refreshIcons();
}
function closeSmartCanvasShortcuts(){
    smartShortcutModal?.classList.remove('open');
}




let smartImageToolBusy = false;

const SMART_IMAGE_DROP_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const SMART_IMAGE_DROP_TEXT_TYPES = [
    'text/uri-list',
    'text/plain',
    'text/html',
    'DownloadURL',
    'text/x-moz-url',
    'text/x-file-url',
    'public.file-url',
    'public.url',
    'UniformResourceLocator',
    'FileName',
    'FileNameW'
];
const SMART_IMAGE_DROP_TYPE_HINT_RE = /^(?:files?|image\/.+|text\/(?:uri-list|html|plain|x-moz-url|x-file-url)|downloadurl|public\.(?:file-url|url)|uniformresourcelocator|filenamew?)$|application\/x-qt-(?:windows-mime|image)|application\/x-moz-file|com\.eagle/i;


class ImageTaskRecoverSignal extends Error {
    constructor(info){
        const data = info || {};
        super(data.message || '任务未丢失，可稍后手动查询结果');
        this.imageTaskRecover = true;
        this.taskId = data.taskId || data.task_id || '';
        this.recoverTaskId = data.recoverTaskId || data.upstream_task_id || data.task_id || '';
        this.providerId = data.providerId || data.provider_id || '';
        this.kind = data.kind || 'image';
    }
}

bindSmartWorkspaceGestures();

if(apiKindToggle){
    apiKindToggle.querySelectorAll('[data-kind]').forEach(btn => {
        btn.onclick = e => {
            e.preventDefault();
            e.stopPropagation();
            const kind = btn.dataset.kind;
            if(smartGenerationKind(selectedNode())) return;
            if(kind === settings.apiKind) return;
            settings.apiKind = kind;
            applyRecentSmartSettingsForCurrentMode();
            syncApiKindToggleVisibility();
            renderDynamicParams();
            persistActiveSmartSettings();
            scheduleSave();
        };
    });
}
let promptResizeState = null;
const promptResize = document.getElementById('promptResize');
if(promptResize){
    promptResize.addEventListener('mousedown', e => {
        if(e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        promptResizeState = {
            startY: e.clientY,
            startH: Number(settings.promptH) || promptInput.offsetHeight || 124
        };
    });
}
runBtn.onclick = runGeneration;
fileInput.onchange = () => {
    const groupPoint = pendingGroupUploadPoint;
    if(!fileInput.files?.length){
        pendingGroupUploadPoint = null;
        uploadTargetId = '';
        return;
    }
    const targetId = groupPoint ? '' : (uploadTargetId || smartSelection.nodeId);
    handleFiles(fileInput.files, targetId, groupPoint ? {point:groupPoint} : {});
    pendingGroupUploadPoint = null;
    uploadTargetId = '';
    fileInput.value = '';
};
bindSmartLibraryToggle();
bindSmartWorkflowTransferEvents();
bindSmartLibraryControls();

bindSmartLibraryDropEvents();
bindSmartComposerInputEvents();
bindSmartImageEditorControls();
bindSmartPreviewPanEvents();
bindSmartImageEditorPanEvents();
bindSmartPreviewCompareEvents();
smartAudioPreview.bind();
bindSmartDrawingControls();
bindSmartPanoramaControls();
smartSelection.bind();
smartComposer.bind();
smartWorkspaceView.bind();
bindSmartImageEditorViewport();
window.StudioFrameMessages.subscribeApi(async event => {
        if(event.data?.type === 'providers-changed' || event.data?.type === 'workflows-changed' || event.data?.type === 'comfy-instances-changed'){
            await refreshSmartConfigFromSettings();
        }
        if(event.data?.type === 'asset_library_updated') handleAssetLibraryUpdatedMessage(event.data);
        if(event.data?.type === 'canvas_updated') handleCanvasUpdatedMessage(event.data);
});
// Focus refresh is shared with the policy watcher below.
window.StudioFrameMessages.subscribe(['providers-changed','workflows-changed','comfy-instances-changed','asset_library_updated','canvas_updated'], event => {
    if(event.data?.type === 'providers-changed' || event.data?.type === 'workflows-changed' || event.data?.type === 'comfy-instances-changed') refreshSmartConfigFromSettings();
    if(event.data?.type === 'asset_library_updated') handleAssetLibraryUpdatedMessage(event.data);
    if(event.data?.type === 'canvas_updated') handleCanvasUpdatedMessage(event.data);

});

window.onload = async () => {
    if(window.CanvasSession) await window.CanvasSession.ready;
    window.CanvasNavigation?.adopt(canvasId);
    if(window.lucide) lucide.createIcons();
    connectAssetLibrarySyncSocket();
    await loadConfig();
    if(!await loadCanvas()){window.CanvasNavigation?.failure();return;}
    syncApiKindToggleVisibility();
    render();
    window.ShadoxAINavigator?.bind();
    const background = () => loadAssetLibrary();
    if(window.CanvasMediaLoader) window.CanvasMediaLoader.defer(background);
    else background();
};
window.CanvasNavigation?.setLeaveGuard(async()=>{
    if(!window.CanvasNavigation.confirmLocalWork())return false;
    savePromptDraftForCurrent();
    if(window.CanvasSession?.enabled)return await window.MemberCanvasEdit.leave();
    clearTimeout(saveTimer);saveTimer=null;
    const saved=await saveCanvas({force:true});
    return saved!==false && !smartCanvasDirty && !smartSaveInFlight && !smartSaveAgain;
});
window.addEventListener('beforeunload', event => {
    if(smartCanvasDirty || smartSaveInFlight || saveTimer){
        event.preventDefault();
        event.returnValue = '';
    }
});
window.addEventListener('frontend:before-reload', event => {
    if(typeof event.detail?.waitUntil !== 'function') return;
    event.detail.waitUntil(window.CanvasNavigation.prepareReload(async () => {
        if(window.CanvasSession?.enabled)return window.MemberCanvasEdit.prepareReload();
        clearTimeout(saveTimer);
        saveTimer = null;
        const saved = await saveCanvas({force:true});
        return saved !== false && !smartCanvasDirty && !smartSaveInFlight && !smartSaveAgain;
    }));
});
bindSmartSessionVisibility();

function refreshSmartModelControls(){
    window.ShadoxAISegmentReshoot?.configurationChanged?.();
    void window.ShadoxAINativePrompt?.sync();
    const active = document.activeElement;
    const editing = dynamicParams?.contains(active) ? dynamicParams : null;
    if(editing && active?.matches('input,textarea,select,[contenteditable="true"]')){
        if(!editing.dataset.modelRefreshPending){
            editing.dataset.modelRefreshPending = 'true';
            editing.addEventListener('focusout', () => {
                delete editing.dataset.modelRefreshPending;
                setTimeout(refreshSmartModelControls, 0);
            }, {once:true});
        }
        return;
    }
    const subject=activeComposerNode(),native=window.ShadoxAIGenerationParameters?.supported(subject),configuration=native?window.ShadoxAIGenerationParameters.configuration(subject):null;
    renderDynamicParams(!native);
    if(native){settings=cloneSmartSettings(configuration);void window.ShadoxAINativePrompt?.sync();}
    refreshSmartNodes(nodes.filter(node=>node.type === 'smart-prompt').map(node=>node.id));
}
function applySmartModelConfig(cfg){
    if(!Array.isArray(cfg.api_providers)) return;
    const providers = window.CanvasCore.availableModelProviders(cfg.api_providers);
    if(JSON.stringify(providers) === JSON.stringify(apiProviders)) return;
    apiProviders = providers;
    refreshSmartModelControls();
}
window.VideoDurationPolicy.watch({read:()=>window.CanvasApi.getConfig(),apply:applySmartModelConfig});
