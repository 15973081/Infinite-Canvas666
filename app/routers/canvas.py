"""Auto-generated router."""
from app.services.workbench_data import WorkbenchJSONResponse, public_data
from app.services.video_capabilities import seedance_reference_limits
from app.services.media_failure import failure_receipt
from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect, UploadFile, File, Form, Header, Request, Query
from starlette.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response, StreamingResponse, JSONResponse
from typing import List, Dict, Any, Optional
import json, os, time, re, uuid, shutil, asyncio, httpx, urllib.parse, hashlib, base64
from app.models import *
from app.state import *
from app.config import *
from app.utils import *
from app.providers.registry import *
from app.services.canvas import *
from app.services.assets import *
from app.services.prompt import *
from app.services.media import *
from app.services.apimart_video import build_apimart_video_request, apimart_image_role
from app.services.chat import *
from app.services.canvas_tasks import (
    ACTIVE_CANVAS_TASK_STATUSES,
    get_canvas_task as load_durable_canvas_task,
    get_canvas_task_request,
    list_canvas_tasks as list_durable_canvas_tasks,
    save_canvas_task as save_durable_canvas_task,
)
from app.services.volcengine_billing import pricing_context, video_accounting
from app.services.canvas_ledger import task_billing_fields
from app.services.canvas_batch import CanvasBatchPreview, CanvasGenerationPreview
from app.services import seedance_drafts
router = APIRouter(default_response_class=WorkbenchJSONResponse)


@router.post('/api/canvases/{canvas_id}/batch-preview')
def preview_canvas_batch(canvas_id: str, payload: CanvasBatchPreview):
    from app.services.canvas_batch import preview
    return preview(canvas_id, payload)


@router.get('/api/canvases/{canvas_id}/series-models')
def series_models(canvas_id: str):
    from app.services.canvas import load_canvas
    from app.services.canvas_batch import series_catalog
    from app.providers.registry import load_api_providers
    from app.services import credit_policy
    from app.storage.database import connection
    load_canvas(canvas_id)
    providers = load_api_providers()
    with connection() as conn:
        return series_catalog(providers, credit_policy.read(conn)['config']['rules'])


@router.post('/api/canvases/{canvas_id}/generation-preview')
def preview_canvas_generation(canvas_id: str, payload: CanvasGenerationPreview):
    from app.services.canvas_batch import generation_preview
    return generation_preview(canvas_id, payload)

_canvas_video_recovery_started = False
_canvas_video_recovery_tasks = set()


@router.get('/api/canvas-generation-history')
def canvas_generation_history(canvas_id: str = '', kind: str = 'all', cursor: str = '', limit: int = 100, node_id: str = ''):
    from app.services.canvas_generation_history import page
    return page(canvas_id, kind, cursor, limit, node_id)


@router.get('/api/canvas-generation-history/{asset_id}')
def canvas_generation_history_detail(asset_id: str, canvas_id: str = '', node_id: str = ''):
    from app.services.canvas_generation_history import detail
    return detail(asset_id, canvas_id, node_id)


def _canvas_video_payload_dict(payload: CanvasVideoRequest) -> dict:
    data = payload.model_dump(mode="json") if hasattr(payload, "model_dump") else payload.dict()
    for image in data.get('images', []):
        if not image.get('asset_item_id'):
            image.pop('asset_item_id', None)
    if data.get('output_format') is None:
        data.pop('output_format', None)
    for key in ("draft", "draft_source_task_id"):
        if not data.get(key):
            data.pop(key, None)
    if not data.get('image_tool'):
        data.pop('image_tool', None)
        data.pop('image_tool_revision', None)
    return data


def _canvas_task_gate_error():
    state = canvas_task_maintenance()
    if state.get("draining"):
        raise HTTPException(
            status_code=503,
            detail=state.get("reason") or "服务正在维护准备中，暂不接受新的生成任务",
            headers={"Retry-After": "30"},
        )


def _update_video_task_record(task_id: str, **changes) -> dict:
    with CANVAS_TASK_LOCK:
        current = dict((load_durable_canvas_task(task_id) if postgres_enabled() else CANVAS_TASKS.get(task_id) or load_durable_canvas_task(task_id)) or {})
        if not current:
            return {}
        current.update(changes)
        current["updated_at"] = float(changes.get("updated_at") or time.time())
        current = save_durable_canvas_task(current)
        CANVAS_TASKS[task_id] = current
        return dict(current)

@router.post("/api/canvas-image-tasks")
async def create_canvas_image_task(payload: OnlineImageRequest):
    result, created = await run_in_threadpool(_prepare_canvas_image_task, payload)
    if created and not postgres_enabled():
        asyncio.create_task(run_canvas_image_task(result['task_id'], payload))
    return result


@router.get('/api/image-tools')
def image_tools_catalog():
    from app.services.image_tools import catalog
    return catalog()


def _prepare_canvas_image_task(payload: OnlineImageRequest):
    if payload.image_tool:
        from app.services.image_tools import apply
        apply(payload)
    if postgres_enabled():
        payload.provider_id = get_api_provider(payload.provider_id)["id"]
    if payload.canvas_id:
        load_canvas(payload.canvas_id)
    billing_fields = task_billing_fields(payload, "image")
    requested_task_id = str(payload.client_task_id or "").strip()
    if requested_task_id and not re.fullmatch(r"canvas_img_[A-Za-z0-9_-]{8,80}", requested_task_id):
        raise HTTPException(400, "无效的图片任务 ID")
    task_id = requested_task_id or f"canvas_img_{uuid.uuid4().hex}"
    payload.client_task_id = task_id
    with CANVAS_TASK_LOCK:
        existing = load_durable_canvas_task(task_id)
        if existing:
            if existing.get("type") != "online-image" or existing.get("canvas_id", "") != payload.canvas_id:
                raise HTTPException(409, "任务 ID 已被占用")
            if postgres_enabled():
                from app.storage.tasks import fingerprint
                if fingerprint(get_canvas_task_request(task_id)) != fingerprint(_canvas_video_payload_dict(payload)):
                    raise HTTPException(409, "相同任务 ID 的请求内容不同")
            elif get_canvas_task_request(task_id) != _canvas_video_payload_dict(payload):
                raise HTTPException(409, "相同任务 ID 的请求内容不同")
            return {"task_id": task_id, "status": existing.get("status") or "queued",
                    **({"canvas_binding": existing["canvas_binding"]} if existing.get("canvas_binding") else {})}, False
        if CANVAS_TASK_MAINTENANCE.get("draining"):
            raise HTTPException(
                status_code=503,
                detail=CANVAS_TASK_MAINTENANCE.get("reason") or "服务正在维护准备中，暂不接受新的生成任务",
                headers={"Retry-After": "30"},
            )
        task = {
            **billing_fields,
            "id": task_id,
            "type": "online-image",
            "status": "queued",
            "created_at": time.time(),
            "updated_at": time.time(),
            "result": None,
            "error": "",
            "provider_id": payload.provider_id,
            "model": payload.model,
        }
        stored = save_durable_canvas_task(task, _canvas_video_payload_dict(payload))
        CANVAS_TASKS[task_id] = stored
    return {"task_id": task_id, "status": stored.get("status") or "queued",
            **({"canvas_binding": stored["canvas_binding"]} if stored.get("canvas_binding") else {})}, True

def task_progress_events(task_id, first, read):
    async def events():
        record = first
        previous = None
        while True:
            event = {'status': record['status'], 'progress': record.get('progress')}
            if record.get('media_failure'):
                event['media_failure'] = record['media_failure']
            if event != previous:
                yield 'data: ' + json.dumps(event) + '\n\n'
                previous = event
            if event['status'] in {'succeeded', 'failed', 'cancelled', 'needs_review'}:
                return
            await asyncio.sleep(2)
            record = await run_in_threadpool(read, task_id)
    return StreamingResponse(events(), media_type='text/event-stream',
                             headers={'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'})


@router.get("/api/canvas-image-tasks/{task_id}")
def get_canvas_image_task(task_id: str, events: bool = False):
    with CANVAS_TASK_LOCK:
        task = dict((load_durable_canvas_task(task_id) if postgres_enabled() else CANVAS_TASKS.get(task_id) or load_durable_canvas_task(task_id)) or {})
    if not task:
        raise HTTPException(status_code=404, detail="画布任务不存在，可能服务已重启或任务已过期")
    if events:
        return task_progress_events(task_id, task, get_canvas_image_task)
    return task

@router.post("/api/canvas-video-tasks")
async def create_canvas_video_task(payload: CanvasVideoRequest):
    result, created = await run_in_threadpool(_prepare_canvas_video_task, payload)
    if created and not postgres_enabled():
        asyncio.create_task(run_canvas_video_task(result['task_id'], payload))
    return result


def _prepare_canvas_video_task(payload: CanvasVideoRequest):
    if payload.draft_source_task_id:
        source_request = get_canvas_task_request(payload.draft_source_task_id)
        payload.duration = source_request.get("duration", payload.duration)
    if postgres_enabled():
        payload.provider_id = get_api_provider(payload.provider_id)["id"]
    if payload.output_format is not None:
        _validate_video_output_format(payload, get_api_provider(payload.provider_id))
    _validate_video_input_roles(payload, get_api_provider(payload.provider_id))
    if payload.canvas_id:
        load_canvas(payload.canvas_id)
    requested_task_id = str(payload.client_task_id or "").strip()
    if requested_task_id and not re.fullmatch(r"canvas_vid_[A-Za-z0-9_-]{8,80}", requested_task_id):
        raise HTTPException(status_code=400, detail="无效的视频任务 ID")
    task_id = requested_task_id or f"canvas_vid_{uuid.uuid4().hex}"
    if not payload.client_task_id:
        payload.client_task_id = task_id
    with CANVAS_TASK_LOCK:
        if postgres_enabled():
            existing = dict(load_durable_canvas_task(task_id) or {})
        else:
            existing = dict(CANVAS_TASKS.get(task_id) or load_durable_canvas_task(task_id) or {})
        if existing:
            if postgres_enabled():
                from app.storage.tasks import fingerprint
                if fingerprint(get_canvas_task_request(task_id)) != fingerprint(_canvas_video_payload_dict(payload)):
                    raise HTTPException(409, "相同任务 ID 的请求内容不同")
            if existing.get("type") != "video":
                raise HTTPException(status_code=409, detail="任务 ID 已被占用")
            if existing.get("canvas_id", "") != payload.canvas_id:
                raise HTTPException(status_code=409, detail="任务已关联其他画布")
            CANVAS_TASKS[task_id] = existing
            return {"task_id": task_id, "status": existing.get("status") or "queued",
                    **({"canvas_binding": existing["canvas_binding"]} if existing.get("canvas_binding") else {})}, False
        if payload.draft or payload.draft_source_task_id:
            seedance_drafts.validate(payload, get_api_provider(payload.provider_id))
        if CANVAS_TASK_MAINTENANCE.get("draining"):
            raise HTTPException(
                status_code=503,
                detail=CANVAS_TASK_MAINTENANCE.get("reason") or "服务正在维护准备中，暂不接受新的视频任务",
                headers={"Retry-After": "30"},
            )
        task = {
            **task_billing_fields(payload, "video"),
            "id": task_id,
            "type": "video",
            "status": "queued",
            "created_at": time.time(),
            "updated_at": time.time(),
            "result": None,
            "error": "",
            "provider_id": payload.provider_id,
            "model": payload.model,
        }
        stored = save_durable_canvas_task(task, _canvas_video_payload_dict(payload))
        CANVAS_TASKS[task_id] = stored
    return {"task_id": task_id, "status": stored.get("status") or "queued",
            **({"canvas_binding": stored["canvas_binding"]} if stored.get("canvas_binding") else {})}, True

@router.get("/api/canvas-video-tasks/{task_id}")
def get_canvas_video_task(task_id: str, events: bool = False):
    with CANVAS_TASK_LOCK:
        task = dict((load_durable_canvas_task(task_id) if postgres_enabled() else CANVAS_TASKS.get(task_id) or load_durable_canvas_task(task_id)) or {})
        if task:
            CANVAS_TASKS[task_id] = task
    if not task or task.get("type") != "video":
        raise HTTPException(status_code=404, detail="视频任务不存在，可能服务已重启或任务已过期")
    if events:
        return task_progress_events(task_id, task, get_canvas_video_task)
    return task

def video_failure_receipt(exc, payload, upstream_task_id):
    stage = "async_failed" if upstream_task_id else "submit_rejected"
    receipt = getattr(exc, "media_failure", None) or failure_receipt(exc, stage, upstream_task_id)
    reason = f"{receipt['error_code']} {receipt['error_message']}"
    if not (getattr(exc, 'face_auth_required', False) or video_face_auth_rejection(reason)):
        return receipt
    provider = get_api_provider(payload.provider_id)
    if not is_volcengine_provider(provider):
        return receipt
    from app.storage.media import id_from_ref
    indices = payload._unverified_image_indices
    if indices is None:
        indices = [i for i, image in enumerate(payload.images) if image.url and not image.url.startswith("asset://")]
    if indices:
        ids = [payload.images[i].asset_item_id or id_from_ref(payload.images[i].url) for i in indices]
        receipt.update(provider_error_code=receipt["error_code"], error_code="FACE_AUTH_REQUIRED", retryable=False,
                       unverified_image_indices=indices, unverified_asset_ids=list(dict.fromkeys(filter(None, ids))))
    return receipt


async def run_canvas_video_task(task_id: str, payload: CanvasVideoRequest):
    payload.client_task_id = task_id
    _update_video_task_record(task_id, status="submitting", error="")

    def on_submitted(upstream_task_id: str, submit_url: str = "", poll_mode: str = "video"):
        _update_video_task_record(
            task_id,
            status="polling",
            upstream_task_id=str(upstream_task_id or ""),
            upstream_submit_url=str(submit_url or ""),
            upstream_poll_mode=str(poll_mode or "video"),
            unverified_image_indices=payload._unverified_image_indices,
            submission_unknown=False,
        )

    try:
        result = await canvas_video_impl(payload, on_submitted=on_submitted)
        upstream_task_id = result.get("task_id") if isinstance(result, dict) else ""
        current = load_durable_canvas_task(task_id)
        _update_video_task_record(
            task_id,
            status="succeeded",
            result=result,
            error="",
            upstream_task_id=upstream_task_id or current.get("upstream_task_id") or "",
            submission_unknown=False,
        )
    except Exception as exc:
        detail = getattr(exc, "detail", None) or str(exc)
        status_code = getattr(exc, "status_code", 500)
        if postgres_enabled():
            from app.storage.submission import pause_unsubmitted
            if pause_unsubmitted(task_id, exc):
                return
            from app.storage.finalization import defer
            if defer(task_id, exc):
                return
        current = load_durable_canvas_task(task_id)
        upstream_task_id = (
            getattr(exc, "upstream_task_id", "")
            or current.get("upstream_task_id")
            or extract_task_id_from_text(detail)
        )
        _update_video_task_record(
            task_id,
            status="failed",
            error=str(detail),
            media_failure=video_failure_receipt(exc, payload, upstream_task_id),
            status_code=status_code,
            upstream_task_id=upstream_task_id,
        )

@router.post("/api/canvas-video")
async def canvas_video(payload: CanvasVideoRequest):
    _canvas_task_gate_error()
    try:
        return await canvas_video_impl(payload)
    except HTTPException as exc:
        receipt = video_failure_receipt(exc, payload, getattr(exc, "upstream_task_id", ""))
        if receipt["error_code"] == "FACE_AUTH_REQUIRED":
            raise HTTPException(exc.status_code, detail={"message": str(exc.detail), **receipt}) from exc
        raise

def _validate_video_output_format(payload: CanvasVideoRequest, provider: dict):
    if payload.output_format is not None and not (is_volcengine_provider(provider) and is_volcengine_seedance25_model(payload.model)):
        raise HTTPException(400, '输出格式选项仅支持火山 Seedance 2.5 模型')


def _validate_video_input_roles(payload: CanvasVideoRequest, provider: dict, *, pending_images=0):
    if not is_volcengine_provider(provider):
        return
    roles=[str(ref.role or '').strip().lower() for ref in payload.images]
    if any(role not in {'','reference_image','first_frame','last_frame'} for role in roles):
        raise HTTPException(400,'视频图片角色无效，请重新选择首帧、尾帧或参考图')
    frames=any(role in {'first_frame','last_frame'} for role in roles)
    if frames:
        if urllib.parse.urlparse(video_api_root(provider)).path.rstrip('/'):
            raise HTTPException(400,'当前视频代理接口不支持首尾帧角色，请选择火山原生视频接口')
        if sorted(roles) not in [['first_frame'],['first_frame','last_frame']] or any(not ref.url.strip() for ref in payload.images):
            raise HTTPException(400,'首帧模式需要一张首帧图片，首尾帧模式需要各一张首帧和尾帧图片')
        if payload.videos or payload.audios or payload.task_mode not in {'','auto'}:
            raise HTTPException(400,'首帧或首尾帧不能混用参考视频、音频或视频编辑任务')
        if is_volcengine_seedance25_model(payload.model) and payload.aspect_ratio!='adaptive':
            raise HTTPException(400,'Seedance 2.5 首帧或首尾帧模式必须使用自适应比例')
        if postgres_enabled():
            from app.storage import media
            ids=[media.id_from_ref(ref.url) for ref in payload.images]
            assets=media.get_assets([asset_id for asset_id in ids if asset_id],ready=False)
            if any(asset_id and (asset_id not in assets or not str(assets[asset_id].get('content_type','')).startswith('image/')) for asset_id in ids):
                raise HTTPException(400,'首尾帧只能使用当前空间中的图像素材')
    if is_volcengine_seedance25_model(payload.model) or is_volcengine_seedance2_model(payload.model):
        image_limit, video_limit, audio_limit = seedance_reference_limits(payload.model, provider.get('capabilities', {}).get(payload.model, {}))
        if len(payload.images)+pending_images>image_limit or len(payload.videos)>video_limit or len(payload.audios)>audio_limit:
            raise HTTPException(400, f'当前模型单次最多支持 {image_limit} 张图片、{video_limit} 个视频、{audio_limit} 个音频，请减少素材后重试。')
        if is_volcengine_seedance2_model(payload.model) and payload.audios and not payload.images and not payload.videos:
            raise HTTPException(400,'Seedance 2.0 不能只使用音频参考')


async def canvas_video_impl(payload: CanvasVideoRequest, on_submitted=None):
    provider = get_api_provider(payload.provider_id)
    if provider.get('capabilities', {}).get(payload.model):
        from app.services.model_commercial import enforce
        enforce(provider, 'video', payload.model_dump())
    draft_source = seedance_drafts.validate(payload, provider)
    _validate_video_output_format(payload, provider)
    _validate_video_input_roles(payload, provider)
    base_url = video_api_root(provider)
    if not base_url:
        raise HTTPException(status_code=400, detail=f"{provider.get('name') or provider['id']} 未配置 Base URL")
    api_key = provider_env_key_value(provider["id"])
    if not api_key:
        raise HTTPException(status_code=400, detail=f"未配置 {provider.get('name') or provider['id']} 的 API Key，请在 API 平台管理中填写。")
    if is_grsai_provider(provider) and payload.model in {'wan-3.0', 'minimax-h3', 'agnes-video-2.5'}:
        resolution = (payload.resolution or '720p').lower()
        ratio = payload.aspect_ratio
        if payload.model == 'minimax-h3':
            ratio = {'16:9': 'landscape', '9:16': 'portrait'}.get(ratio)
            if not ratio or payload.videos or (resolution == '1080p' and payload.duration > 10):
                raise HTTPException(400, 'MiniMax H3 仅支持横屏或竖屏，不支持参考视频，1080p 最长 10 秒')
        body = dict(model=payload.model, prompt=payload.prompt, duration=payload.duration,
                    aspectRatio=ratio, resolution=resolution, replyType='async')
        def media_ref(value):
            if value.startswith(('/api/media/', '/assets/', '/output/')):
                return bucket_reference_url(value) or reference_to_data_url({'url': value})
            return value
        for ref in payload.images:
            if ref.role in ('first_frame', 'last_frame'):
                body['firstFrame' if ref.role == 'first_frame' else 'lastFrame'] = media_ref(ref.url)
            else:
                body.setdefault('images', []).append(media_ref(ref.url))
        if payload.audios:
            body['audios'] = [media_ref(url) for url in payload.audios]
        if payload.videos:
            body['videos'] = [{'url': media_ref(url)} for url in payload.videos]
        if payload.seed is not None:
            body['seed'] = payload.seed
        submit_url = f'{base_url}/v1/api/generate'
        async with httpx.AsyncClient(timeout=VIDEO_POLL_TIMEOUT, **httpx_provider_kwargs(provider)) as client:
            response = await client.post(submit_url, headers=api_headers(provider=provider), json=body)
            response.raise_for_status()
            raw = response.json()
            if raw.get('status') == 'failed' or not raw.get('id'):
                raise HTTPException(502, raw.get('error') or 'GrsAI 未返回视频任务 ID')
            task_id = raw['id']
            if on_submitted:
                on_submitted(task_id, submit_url, 'video')
            if raw.get('status') != 'succeeded':
                progress = (lambda value: _update_video_task_record(payload.client_task_id, progress=value)) if payload.client_task_id else None
                raw = await wait_for_video_task(client, provider, task_id, submit_url, on_progress=progress)
            return await _finish_canvas_video(payload, provider, raw, task_id)
    is_apimart = is_apimart_provider(provider)
    is_volcengine = is_volcengine_provider(provider)
    video_pricing = _volcengine_video_pricing(payload, provider) if is_volcengine else None
    is_yuli = is_yuli_provider(provider)
    is_agnes = is_agnes_provider(provider, payload.model)
    volc_is_proxy = bool(is_volcengine and urllib.parse.urlparse(base_url).path.rstrip("/"))
    submit_urls = video_submit_url_candidates(provider, base_url)
    submit_url = submit_urls[0]
    requested_model = selected_model(payload.model, "agnes-video-v2.0" if is_agnes else "veo3-fast")
    is_veo31 = is_apimart and is_apimart_veo31_model(requested_model)
    apimart_model_body = build_apimart_video_request(provider, payload)
    if is_agnes:
        try:
            async with httpx.AsyncClient(timeout=VIDEO_POLL_TIMEOUT, **httpx_provider_kwargs(provider)) as agnes_client:
                return await generate_agnes_video(
                    agnes_client, payload, provider, base_url, requested_model, on_submitted=on_submitted
                )
        except httpx.HTTPStatusError as exc:
            text = exc.response.text
            raise HTTPException(status_code=exc.response.status_code, detail=f"Agnes 视频接口错误：{text}") from exc
        except httpx.HTTPError as exc:
            log_net_error(f"视频(Agnes) 网络/TLS错误 model={requested_model}", exc)
            raise HTTPException(status_code=502, detail=f"请求 Agnes 视频接口失败：{exc}") from exc
    # 玉玉API veo3.1 走 OpenAI multipart 格式（支持 seconds 时长）；其余模型（doubao 等）
    # 沿用下方原生 /v1/video/create JSON 流程。
    if is_yuli and yuli_is_veo_openai_model(requested_model):
        try:
            async with httpx.AsyncClient(timeout=VIDEO_POLL_TIMEOUT, **httpx_provider_kwargs(provider)) as yuli_client:
                return await generate_yuli_openai_video(
                    yuli_client, payload, provider, base_url, requested_model, on_submitted=on_submitted
                )
        except httpx.HTTPStatusError as exc:
            text = exc.response.text
            raise HTTPException(status_code=exc.response.status_code, detail=f"上游视频接口错误：{text}") from exc
        except httpx.HTTPError as exc:
            log_net_error(f"视频(玉玉) 网络/TLS错误 model={requested_model}", exc)
            raise HTTPException(status_code=502, detail=f"请求上游视频接口失败：{exc}") from exc
    try:
        async with httpx.AsyncClient(timeout=VIDEO_POLL_TIMEOUT, **httpx_provider_kwargs(provider)) as client:
            # --- 构造图片载荷 ---
            if draft_source:
                body = {"model": payload.model, "content": [{"type": "draft_task", "draft_task": {"id": draft_source["task_id"]}}], "resolution": "1080p"}
            elif is_apimart:
                # APIMart 只接受 http/https 或 asset:// URL，先上传本地图片取回网络 URL
                image_with_roles = []
                invalid_images = []  # 每项为 (原始 URL, 失败原因)
                video_payload = []
                invalid_videos = []
                happywan = bool(apimart_model_body and "omni_reference_task_type" in apimart_model_body)
                media_limit = 10 if happywan else 3
                for ref_url in payload.videos[:media_limit]:
                    ref_url = str(ref_url or "").strip()
                    if not ref_url:
                        continue
                    normalized_video_url = await upload_video_for_apimart(client, provider, ref_url)
                    if (normalized_video_url.startswith(("https://", "http://")) if happywan else valid_apimart_video_image_input(normalized_video_url)):
                        video_payload.append(normalized_video_url)
                    else:
                        reason = normalized_video_url[4:] if isinstance(normalized_video_url, str) and normalized_video_url.startswith("ERR:") else apimart_video_reference_error(ref_url)
                        invalid_videos.append((ref_url, reason))
                if invalid_videos:
                    first_url, first_reason = invalid_videos[0]
                    sample = invalid_video_image_preview(first_url)
                    raise HTTPException(
                        status_code=400,
                        detail=f"输入视频无法转换为 APIMart 支持的格式：{sample}\n原因：{first_reason}"
                    )
                apimart_model = apimart_veo31_model(requested_model) if is_veo31 else ""
                if apimart_model == "veo3.1-lite" and payload.images:
                    raise HTTPException(status_code=400, detail="veo3.1-lite 不支持图片输入，请改用 veo3.1-fast 或 veo3.1-quality。")
                image_limit = 0 if apimart_model == "veo3.1-lite" else (3 if is_veo31 else 9)
                if happywan:
                    image_limit = 50
                for ref in payload.images[:image_limit]:
                    if not ref.url:
                        continue
                    role = apimart_image_role(ref.role) if apimart_model_body else str(ref.role or "").strip()
                    if not is_veo31 and role in {"first_frame", "last_frame", "reference_image"}:
                        up_url = (ref.url if happywan and ref.url.startswith("data:image/") else
                                  await upload_image_for_apimart(client, provider, ref.url))
                        if (up_url.startswith(("http://", "https://", "data:image/")) if happywan else valid_apimart_video_image_input(up_url)):
                            image_with_roles.append({"url": up_url, "role": role})
                        else:
                            reason = up_url[4:] if isinstance(up_url, str) and up_url.startswith("ERR:") else "未知错误"
                            invalid_images.append((ref.url, reason))
                image_payload = []
                if not image_with_roles:
                    for ref in payload.images[:image_limit]:
                        if not ref.url:
                            continue
                        up_url = (ref.url if happywan and ref.url.startswith("data:image/") else
                                  await upload_image_for_apimart(client, provider, ref.url))
                        if (up_url.startswith(("http://", "https://", "data:image/")) if happywan else valid_apimart_video_image_input(up_url)):
                            image_payload.append(up_url)
                        else:
                            reason = up_url[4:] if isinstance(up_url, str) and up_url.startswith("ERR:") else "未知错误"
                            invalid_images.append((ref.url, reason))
                if (apimart_model_body and invalid_images) or (payload.images and not image_with_roles and not image_payload):
                    first_url, first_reason = invalid_images[0] if invalid_images else ("", "未知错误")
                    sample = invalid_video_image_preview(first_url)
                    raise HTTPException(status_code=400, detail=f"输入图片无法转换为视频接口支持的格式：{sample}\n原因：{first_reason}\n请确认本地文件存在且不超过 10MB；VEO3.1 需要图片是 APIMart 可访问的 http/https / asset:// / data URL。")
                # --- APIMart 请求体 ---
                if is_veo31:
                    model = apimart_model
                    body = {
                        "prompt": payload.prompt,
                        "model": model,
                        "duration": apimart_veo31_duration(payload.duration),
                        "aspect_ratio": apimart_veo31_aspect(payload.aspect_ratio),
                        "resolution": apimart_veo31_resolution(payload.resolution),
                    }
                    if image_payload and model != "veo3.1-lite":
                        video_images = image_payload[:3]
                        if model == "veo3.1-quality" and len(video_images) > 2:
                            video_images = video_images[:2]
                        body["image_urls"] = video_images
                        if len(video_images) == 2:
                            body["generation_type"] = "frame"
                        elif len(video_images) >= 3 and model != "veo3.1-quality":
                            body["generation_type"] = "reference"
                    if model != "veo3.1-lite":
                        body["official_fallback"] = False
                else:
                    model = selected_model(payload.model, "doubao-seedance-2.0")
                    body = apimart_model_body or {
                        "prompt": payload.prompt,
                        "model": model,
                        "duration": apimart_video_duration(payload.duration),
                        "size": apimart_video_size(payload.aspect_ratio or payload.size),
                        "resolution": apimart_video_resolution(model, payload.resolution),
                    }
                    if not apimart_model_body and image_with_roles and video_payload:
                        raise HTTPException(status_code=400, detail="APIMart Seedance 的 image_with_roles 不能和 video_urls 同时使用，请只保留图片首尾帧或参考视频其中一种。")
                    if image_with_roles:
                        body["image_with_roles"] = image_with_roles
                    elif image_payload:
                        body["image_urls"] = image_payload[:9]
                    if video_payload:
                        body["video_urls"] = video_payload
                    audio_payload = []
                    invalid_audios = []
                    for ref_url in (payload.audios or [])[:media_limit]:
                        ref_url = str(ref_url or "").strip()
                        if not ref_url:
                            continue
                        normalized_audio_url = await upload_audio_for_apimart(client, provider, ref_url)
                        if (normalized_audio_url.startswith(("https://", "http://")) if happywan else valid_apimart_video_image_input(normalized_audio_url)):
                            audio_payload.append(normalized_audio_url)
                        else:
                            reason = normalized_audio_url[4:] if isinstance(normalized_audio_url, str) and normalized_audio_url.startswith("ERR:") else "未知错误"
                            invalid_audios.append((ref_url, reason))
                    if invalid_audios:
                        first_url, first_reason = invalid_audios[0]
                        raise HTTPException(status_code=400, detail=f"参考音频无法转换为 APIMart 支持的地址：{invalid_video_image_preview(first_url)}\n原因：{first_reason}")
                    if audio_payload:
                        body["audio_urls"] = audio_payload
                    if payload.trusted_asset:
                        img_count = len(body.get("image_urls") or []) or len(image_with_roles)
                        body["prompt"] = apply_trusted_asset_prompt_index(
                            body["prompt"], img_count, len(video_payload), len(audio_payload)
                        )
                    if not apimart_model_body and payload.seed is not None:
                        body["seed"] = payload.seed
                    if not apimart_model_body and payload.return_last_frame:
                        body["return_last_frame"] = True
                    if not apimart_model_body and payload.generate_audio:
                        body["generate_audio"] = True
            else:
                # 非 APIMart：data URL 方式（OpenAI / ComflyAI 接口）
                if is_volcengine and not volc_is_proxy:
                    text = str(payload.prompt or "").strip()
                    volc_model = selected_model(payload.model, "doubao-seedance-2-0-fast-260128")
                    is_seedance25 = is_volcengine_seedance25_model(volc_model)
                    is_seedance_multimodal = is_seedance25 or is_volcengine_seedance2_model(volc_model)
                    image_limit, video_limit, audio_limit = seedance_reference_limits(volc_model, provider.get('capabilities', {}).get(volc_model, {}))
                    if is_seedance_multimodal and (len(payload.images) > image_limit or len(payload.videos or []) > video_limit or len(payload.audios or []) > audio_limit):
                        raise HTTPException(status_code=400, detail=f"当前模型单次最多支持 {image_limit} 张图片、{video_limit} 个视频、{audio_limit} 个音频，请减少素材后重试。")
                    if is_seedance25:
                        task_mode = str(payload.task_mode or "auto").strip().lower()
                        task_type = "edit" if task_mode == "edit" else "extend" if task_mode in {"extend_forward", "extend_backward"} else ""
                        if task_type and not payload.videos:
                            raise HTTPException(status_code=400, detail="Seedance 2.5 视频编辑或延长至少需要 1 个参考视频。")
                        inferred_type = volcengine_seedance25_task_type(text, len(payload.videos or []))
                        if task_type and inferred_type not in {"reference", task_type}:
                            raise HTTPException(status_code=400, detail="任务模式与提示词意图冲突，请修改提示词后重试。")
                        if task_type and inferred_type == "reference":
                            prefix = "编辑视频@video1：" if task_type == "edit" else "向前延长@video1：" if task_mode == "extend_forward" else "向后延长@video1："
                            text = f"{prefix}{text}"
                        _, duration, ratio, resolution = volcengine_seedance25_options(
                            text, payload.duration, payload.aspect_ratio, payload.resolution, len(payload.videos or []), task_type, provider.get("capabilities", {}).get(payload.model)
                        )
                    else:
                        duration = payload.duration if provider.get("capabilities", {}).get(payload.model) else volcengine_video_duration(payload.duration)
                        ratio = payload.aspect_ratio
                        resolution = volcengine_video_resolution(payload.resolution)
                    body = {
                        "model": volc_model,
                        "content": [
                            {
                                "type": "text",
                                "text": text,
                            }
                        ],
                    }
                    # 火山方舟视频接口（含 Seedance 2.0 图生视频）均通过 body 的 duration 字段控制时长；
                    # 之前对 seedance-2.0 + 参考图的情况省略了 duration，导致接口回退到默认 5s。
                    body["duration"] = duration
                    if payload.draft:
                        body["draft"] = True
                    if ratio:
                        body["ratio"] = ratio
                    if resolution:
                        body["resolution"] = resolution
                    if payload.watermark:
                        body["watermark"] = True
                    if payload.generate_audio:
                        body["generate_audio"] = True
                    if payload.camerafixed:
                        body["camera_fixed"] = True
                    if payload.return_last_frame:
                        body["return_last_frame"] = True
                    project_name = str(provider.get("volcengine_project_name") or VOLCENGINE_DEFAULT_PROJECT_NAME).strip() or VOLCENGINE_DEFAULT_PROJECT_NAME
                    asset_library = await run_in_threadpool(load_asset_library)
                    image_like_urls = set()
                    payload._unverified_image_indices = []
                    for index, ref in enumerate(payload.images[:image_limit], start=1):
                        slot = f"@图片{index}" + (f"（{ref.name}）" if ref.name else "")
                        try:
                            url = await volcengine_video_media_reference_url(ref.url, project_name, max_image_size=1536, provider=provider, kind="image", library=asset_library)
                        except HTTPException as exc:
                            detail = exc.detail
                            if isinstance(detail, dict):
                                detail = {**detail, 'message': f"{slot}：{detail.get('message') or detail.get('code') or '参考图解析失败'}"}
                            else:
                                detail = f"{slot}：{detail}"
                            raise HTTPException(exc.status_code, detail) from exc
                        if not url:
                            raise HTTPException(400, {'code': 'reference_image_unresolved', 'message': f'{slot} 素材解析失败，请检查素材后重试'})
                        body["content"].append({
                            "type": "image_url",
                            "image_url": {"url": url},
                            "role": str(ref.role or 'reference_image').strip().lower() or 'reference_image',
                        })
                        image_like_urls.add(url)
                        if not is_private_asset_url(url):
                            payload._unverified_image_indices.append(index - 1)
                    for url in (payload.videos or [])[:video_limit]:
                        text_url = str(url or "").strip()
                        if not text_url:
                            continue
                        media_url = await volcengine_video_media_reference_url(text_url, project_name, max_image_size=1536 if looks_like_image_media_url(text_url) else None, provider=provider, kind="image" if looks_like_image_media_url(text_url) else "video", library=asset_library)
                        if not media_url:
                            continue
                        if media_url in image_like_urls or looks_like_image_media_url(media_url):
                            if is_seedance_multimodal:
                                raise HTTPException(status_code=400, detail="视频输入中包含图片，请将该素材归入图片后重试，避免提示词引用错位。")
                            body["content"].append({
                                "type": "image_url",
                                "image_url": {"url": media_url},
                                "role": "reference_image",
                            })
                            image_like_urls.add(media_url)
                            continue
                        video_items = await volcengine_video_reference_content_items(media_url, direct_video=is_seedance_multimodal)
                        body["content"].extend(video_items)
                    for url in (payload.audios or [])[:audio_limit]:
                        audio_url = await volcengine_video_media_reference_url(url, project_name, max_image_size=None, provider=provider, kind="audio", library=asset_library)
                        if not audio_url:
                            continue
                        body["content"].append({
                            "type": "audio_url",
                            "audio_url": {"url": audio_url},
                            "role": volcengine_content_role("", "audio"),
                        })
                    if payload.trusted_asset and body["content"] and body["content"][0].get("type") == "text":
                        body["content"][0]["text"] = apply_trusted_asset_prompt_index(
                            body["content"][0].get("text") or "",
                            sum(item.get("type") == "image_url" for item in body["content"]),
                            sum(item.get("type") == "video_url" for item in body["content"]),
                            sum(item.get("type") == "audio_url" for item in body["content"]),
                        )
                    if payload.seed is not None and not is_seedance25:
                        body["seed"] = payload.seed
                elif is_yuli:
                    # 玉玉API（yuli.host）视频走自有 veo 统一格式：POST /v1/video/create。
                    # 字段：model / prompt / images[]（http(s) URL）/ enhance_prompt /
                    # enable_upsample / aspect_ratio（仅 16:9、9:16）。无 duration 字段，
                    # 时长由模型本身决定，所以这里不传 duration/seconds。
                    yuli_images = []
                    for ref in payload.images[:3]:
                        ref_url = str(getattr(ref, "url", "") or "").strip()
                        if not ref_url:
                            continue
                        if ref_url.startswith("http://") or ref_url.startswith("https://"):
                            yuli_images.append(ref_url)
                        else:
                            # 本地/dataURL 图片转成 data URL 兜底传递
                            data_url = reference_to_data_url(ref.dict(), max_size=1536)
                            if data_url:
                                yuli_images.append(data_url)
                    prompt_text = str(payload.prompt or "")
                    # veo 只支持英文提示词：仅在含中文等非 ASCII 字符时才开启翻译增强，
                    # 纯英文原样传递（避免增强改写时引入人物等触发安全过滤的描述）。
                    needs_enhance = any(ord(ch) > 127 for ch in prompt_text)
                    body = {
                        "model": selected_model(payload.model, "veo3.1-fast"),
                        "prompt": prompt_text,
                        "enhance_prompt": needs_enhance,
                    }
                    if yuli_images:
                        body["images"] = yuli_images
                    ratio = str(payload.aspect_ratio or "").strip()
                    if ratio in {"16:9", "9:16"}:
                        body["aspect_ratio"] = ratio
                    if payload.enable_upsample:
                        body["enable_upsample"] = True
                else:
                    image_payload = []
                    for ref in payload.images[:4]:
                        if ref.url:
                            image_payload.append(reference_to_data_url(ref.dict(), max_size=1536))
                    body = {
                        "prompt": payload.prompt,
                        "model": selected_model(payload.model, "veo3-fast"),
                        "duration": payload.duration,
                        "watermark": payload.watermark,
                    }
                    if payload.aspect_ratio:
                        body["aspect_ratio"] = payload.aspect_ratio
                        body["ratio"] = payload.aspect_ratio
                    if payload.size:
                        body["size"] = payload.size
                    if payload.resolution:
                        body["resolution"] = payload.resolution
                    if image_payload:
                        body["images"] = image_payload
                    if payload.videos:
                        body["videos"] = [v for v in payload.videos if v]
                    if payload.enhance_prompt:
                        body["enhance_prompt"] = True
                    if payload.enable_upsample:
                        body["enable_upsample"] = True
                    if payload.seed is not None:
                        body["seed"] = payload.seed
                    if payload.camerafixed:
                        body["camerafixed"] = True
                    if payload.return_last_frame:
                        body["return_last_frame"] = True
                    if payload.generate_audio:
                        body["generate_audio"] = True
            if is_volcengine and is_volcengine_seedance25_model(requested_model) and not draft_source:
                body['generate_audio'] = payload.generate_audio
                if payload.output_format is not None:
                    body['output_format'] = payload.output_format
            # --- 发起视频生成请求 ---
            raw = None
            html_response = None
            last_response = None
            last_json_error = None
            total_candidates = len(submit_urls)
            for idx, candidate_url in enumerate(submit_urls):
                submit_url = candidate_url
                is_last = idx == total_candidates - 1
                if is_volcengine and not volc_is_proxy:
                    debug_items = []
                    for item in (body.get("content") or []):
                        item_type = item.get("type")
                        url = ""
                        if item_type == "image_url":
                            url = ((item.get("image_url") or {}).get("url") or "")
                        elif item_type == "video_url":
                            url = ((item.get("video_url") or {}).get("url") or "")
                        elif item_type == "audio_url":
                            url = ((item.get("audio_url") or {}).get("url") or "")
                        if url.startswith("asset://"):
                            url_kind = "asset"
                        elif url.startswith("/assets/") or url.startswith("/output/"):
                            url_kind = "local"
                        elif url.startswith("data:"):
                            url_kind = "data"
                        elif url.startswith("http://") or url.startswith("https://"):
                            url_kind = "http"
                        else:
                            url_kind = "none"
                        debug_items.append({
                            "type": item_type,
                            "role": item.get("role", ""),
                            "url_kind": url_kind,
                            "url_prefix": url[:32],
                        })
                    print(f"[volc-video-debug] model={body.get('model')} project={provider.get('volcengine_project_name') or VOLCENGINE_DEFAULT_PROJECT_NAME} trusted_asset={payload.trusted_asset} content={debug_items}")
                submit_headers = api_headers(provider=provider)
                if payload.client_task_id:
                    submit_headers.setdefault("Idempotency-Key", payload.client_task_id)
                response = await paid_post(client, submit_url, headers=submit_headers, json=body)
                last_response = response
                if response.status_code >= 400:
                    # 404/405（或直接返回网页 HTML）通常表示该平台不支持这个端点路径——
                    # 例如有的站点只实现了统一格式的 /v2/videos/generations，而我们先试了 /v1。
                    # 这种情况要继续尝试下一个候选端点（关键修复：以前在这里直接 raise_for_status，
                    # 第一个 /v1 报错就抛出，永远轮不到 /v2，表现为“接口错误”）。
                    # 其它错误（模型不支持/时长/额度等请求被拒）说明端点是存在的，直接抛出交给外层友好提示。
                    endpoint_missing = response.status_code in (404, 405) or looks_like_html_response(response.text)
                    if endpoint_missing and not is_last:
                        continue
                    response.raise_for_status()
                try:
                    raw = response.json()
                    break
                except Exception as exc:
                    last_json_error = exc
                    if looks_like_html_response(response.text):
                        html_response = response
                        continue
                    if not is_last:
                        continue
                    resp_text = response.text[:500]
                    raise HTTPException(status_code=502, detail=f"上游视频接口返回非 JSON 响应（状态 {response.status_code}）：{resp_text}")
            if raw is None:
                resp = html_response or last_response
                status_code = getattr(resp, "status_code", 200)
                resp_text = (getattr(resp, "text", "") or "")[:500]
                raise HTTPException(
                    status_code=502,
                    detail=(
                        f"上游视频接口返回了网页 HTML，而不是 JSON（状态 {status_code}）。\n\n"
                        f"这通常表示 API 设置里的 Base URL 指到了第三方聚合平台的管理后台/网页入口，"
                        f"或该平台不支持当前视频接口路径。请确认 Base URL 是接口地址，例如以 /v1 结尾的 OpenAI 兼容地址，"
                        f"并确认该平台实际支持视频生成端点。\n\n原始响应：{resp_text}"
                    )
                ) from last_json_error
            task_id = extract_task_id(raw) or raw.get("task_id") or raw.get("id")
            result = raw
            if task_id and callable(on_submitted):
                on_submitted(str(task_id), submit_url, "video")
            if task_id and not video_output_urls(raw):
                result = await wait_for_video_task(client, provider, task_id, submit_url)
            return await _finish_canvas_video(payload, provider, result, task_id, video_pricing)
    except httpx.HTTPStatusError as exc:
        text = exc.response.text
        try:
            requested_model = body.get("model", "") or payload.model or ""
        except NameError:
            requested_model = payload.model or ""
        provider_name = provider.get('name') or provider['id']
        # 1) 模型名不在上游支持范围 → 从错误信息里抽取合法列表展示
        valid_models_match = re.search(r"not in\s*\[([^\]]+)\]", text)
        if valid_models_match:
            valid_models = [m.strip() for m in valid_models_match.group(1).split(",") if m.strip()]
            sample = valid_models[:30]
            more = f"（共 {len(valid_models)} 个，仅显示前 {len(sample)} 个）" if len(valid_models) > len(sample) else ""
            hint = (
                f"上游「{provider_name}」不识别模型「{requested_model}」。\n\n"
                f"上游支持的视频模型清单{more}：\n  {', '.join(sample)}\n\n"
                f"请到「API 设置」里把视频模型改成上面列表中的一个。"
            )
            raise HTTPException(status_code=exc.response.status_code, detail=hint) from exc
        # 2) 模型名合法但账号没开通通道
        if "channel not found" in text or "model_not_found" in text:
            hint = (
                f"上游「{provider_name}」识别了模型「{requested_model}」，但你的 API Key 账号下**没有该模型的可用通道**。\n\n"
                f"原因：你的账号没开通这个模型的访问权限（付费/订阅相关）。\n\n"
                f"解决方法：\n"
                f"  1. 登录 {provider.get('base_url') or '上游平台'} 控制台，开通该模型 / 充值；\n"
                f"  2. 或在「API 设置」里把视频模型改成你账号已开通的型号（如 veo3-fast / veo2-fast / sora-2 等）。"
            )
            raise HTTPException(status_code=exc.response.status_code, detail=hint) from exc
        if "text.duration" in text or "specified duration is not supported" in text:
            hint = (
                f"上游「{provider_name}」模型「{requested_model}」不支持当前时长参数。\n\n"
                f"不同视频模型支持的时长不一样；如果选择了模型不支持的时长，上游可能报错，"
                f"也可能自动按平台默认时长生成，例如 5 秒。\n\n"
                f"请把视频时长切回该模型支持的值，或改用支持更长时长的视频模型。"
            )
            raise HTTPException(status_code=exc.response.status_code, detail=hint) from exc
        if is_volcengine_provider(provider) and video_face_auth_rejection(text):
            error = HTTPException(status_code=exc.response.status_code, detail=humanize_video_task_failure(text, provider))
            error.face_auth_required = True
            raise error from exc
        if "inputimagesensitivecontentdetected" in text.lower() or "privacyinformation" in text.lower() or "may contain real person" in text.lower():
            hint = (
                f"上游「{provider_name}」拦截了输入参考图，原因是图片里可能包含真人身份/隐私信息。\n\n"
                f"这不是代码协议错误，而是火山视频模型的内容安全策略。\n\n"
                f"建议你这样处理：\n"
                f"  1. 改用非真人参考图，例如插画、AI 头像、商品图、场景图；\n"
                f"  2. 先把真人脸做模糊、遮挡、裁掉，或转成明显的二次元/插画风；\n"
                f"  3. 如果只是想做文生视频，先去掉参考图只保留文字提示词测试。"
            )
            raise HTTPException(status_code=exc.response.status_code, detail=hint) from exc
        if "specified asset" in text.lower() and "is not found" in text.lower():
            hint = (
                "火山视频接口找不到当前引用的 asset:// 素材。\n\n"
                "这通常不是图片上传失败，而是项目隔离或 API Key 不一致：素材入库使用的 ProjectName / 账号，必须和视频生成 API Key 所属的 ProjectName / 推理接入点一致。\n\n"
                f"当前火山配置的 ProjectName：{provider.get('volcengine_project_name') or VOLCENGINE_DEFAULT_PROJECT_NAME}\n\n"
                "处理方式：\n"
                "  1. 在火山控制台确认这个 asset 是否在同一个项目下；\n"
                "  2. 用视频生成所用的同一个 API Key / 项目重新上传素材到资产库；\n"
                "  3. 或把 API 设置里的火山 ProjectName 改成素材所在项目，并确保视频生成 key 也属于该项目。\n\n"
                f"原始错误：{text}"
            )
            raise HTTPException(status_code=exc.response.status_code, detail=hint) from exc
        raise HTTPException(status_code=exc.response.status_code, detail=f"上游视频接口错误：{text}") from exc
    except httpx.HTTPError as exc:
        log_net_error(f"视频 网络/TLS错误 provider={provider.get('id')} model={payload.model}", exc)
        raise HTTPException(status_code=502, detail=f"请求上游视频接口失败：{exc}") from exc

def _volcengine_video_pricing(payload, provider):
    task = load_durable_canvas_task(payload.client_task_id) if payload.client_task_id else {}
    if task.get("video_pricing"):
        return task["video_pricing"]
    at = int(task["created_at"] * 1000) if task.get("created_at") else None
    context = pricing_context(provider, at)
    if task:
        _update_video_task_record(payload.client_task_id, video_pricing=context)
    return context


async def _finish_canvas_video(payload, provider, raw, upstream_task_id, context=None):
    result = {"videos": [], "task_id": upstream_task_id, "raw": raw}
    result.update(seedance_drafts.result_metadata(payload, raw, upstream_task_id, provider))
    if context is not None:
        result.update(video_accounting(raw, seedance_drafts.accounting_request(payload), provider, context))
        # Save usage and the price snapshot before any local download can fail.
        if payload.client_task_id:
            _update_video_task_record(payload.client_task_id, result=result, upstream_status="succeeded")
    urls = video_output_urls(raw)
    if not urls:
        raise HTTPException(status_code=502, detail="视频生成成功但没有返回视频下载地址")
    if postgres_enabled():
        from app.storage.tasks import lease_context
        if lease_context.get():
            from app.storage.finalization import publish_result
            return await publish_result(result, urls, "videos", provider["id"])
    result["videos"] = [await save_remote_video_to_output(url, provider=provider) for url in urls]
    return result


async def resume_canvas_video_task(task_id: str, payload: CanvasVideoRequest):
    """Resume provider polling for a durable video task after backend restart."""
    task = load_durable_canvas_task(task_id)
    upstream_task_id = str(task.get("upstream_task_id") or "").strip()
    if not upstream_task_id:
        return
    provider = get_api_provider(payload.provider_id)
    payload.client_task_id = task_id
    payload._unverified_image_indices = task.get("unverified_image_indices")
    context = _volcengine_video_pricing(payload, provider) if is_volcengine_provider(provider) else None
    submit_url = str(task.get("upstream_submit_url") or "")
    poll_mode = str(task.get("upstream_poll_mode") or "video")
    _update_video_task_record(task_id, status="polling", error="", resumed_at=time.time())
    try:
        async with httpx.AsyncClient(timeout=VIDEO_POLL_TIMEOUT, **httpx_provider_kwargs(provider)) as client:
            if context is not None and task.get("upstream_status") == "succeeded" and (task.get("result") or {}).get("raw"):
                raw = task["result"]["raw"]
            elif poll_mode == "agnes":
                requested_model = selected_model(payload.model, "agnes-video-v2.0")
                raw = await wait_for_agnes_video_task(
                    client, provider, upstream_task_id, requested_model
                )
            elif is_grsai_provider(provider):
                raw = await wait_for_video_task(client, provider, upstream_task_id, submit_url,
                    on_progress=lambda value: _update_video_task_record(task_id, progress=value))
            else:
                raw = await wait_for_video_task(
                    client, provider, upstream_task_id, submit_url
                )
            result = await _finish_canvas_video(payload, provider, raw, upstream_task_id, context)
        _update_video_task_record(
            task_id,
            status="succeeded",
            result=result,
            error="",
            status_code=200,
            submission_unknown=False,
        )
    except Exception as exc:
        detail = getattr(exc, "detail", None) or str(exc)
        if postgres_enabled():
            from app.storage.finalization import defer
            if defer(task_id, exc):
                return
        _update_video_task_record(
            task_id,
            status="failed",
            error=str(detail),
            media_failure=video_failure_receipt(exc, payload, upstream_task_id),
            status_code=getattr(exc, "status_code", 500),
            upstream_task_id=upstream_task_id,
        )


def _track_recovery_task(coro):
    task = asyncio.create_task(coro)
    _canvas_video_recovery_tasks.add(task)
    task.add_done_callback(_canvas_video_recovery_tasks.discard)
    return task


async def recover_durable_canvas_video_tasks():
    global _canvas_video_recovery_started
    if _canvas_video_recovery_started:
        return
    _canvas_video_recovery_started = True
    tasks = list_durable_canvas_tasks(
        statuses=ACTIVE_CANVAS_TASK_STATUSES,
        task_type="video",
    )
    for task in tasks:
        task_id = str(task.get("id") or "")
        if not task_id:
            continue
        with CANVAS_TASK_LOCK:
            CANVAS_TASKS[task_id] = dict(task)
        request_data = get_canvas_task_request(task_id)
        try:
            payload = CanvasVideoRequest(**request_data)
        except Exception as exc:
            _update_video_task_record(
                task_id,
                status="failed",
                error=f"重启后无法恢复视频任务参数：{exc}",
                status_code=500,
            )
            continue
        if task.get("upstream_task_id"):
            _track_recovery_task(resume_canvas_video_task(task_id, payload))
        elif task.get("status") == "queued":
            _track_recovery_task(run_canvas_video_task(task_id, payload))
        else:
            _update_video_task_record(
                task_id,
                status="failed",
                error=(
                    "后端在上游提交响应返回前中断，无法确认供应商是否已经接单。"
                    "为避免重复扣费，本任务不会自动重新提交。"
                ),
                status_code=409,
                submission_unknown=True,
            )


@router.post("/api/canvas-llm-tasks")
def create_canvas_llm_task(payload: CanvasLLMTaskRequest):
    from app.services.canvas_llm_tasks import create
    return create(payload)


@router.post('/api/canvas-model-tasks')
def create_canvas_model_task(payload: CanvasModelTaskRequest):
    from app.services.canvas_model_tasks import create
    return create(payload)


@router.post('/api/canvas-mediakit-tasks')
def create_canvas_mediakit_task(payload: CanvasMediaKitTaskRequest):
    from app.services.canvas_mediakit_tasks import create
    return create(payload)


@router.get('/api/canvas-mediakit-tasks/{task_id}')
def get_canvas_mediakit_task(task_id: str):
    from app.services.canvas_mediakit_tasks import get
    return get(task_id)


@router.get('/api/canvas-model-tasks/{task_id}')
def get_canvas_model_task(task_id: str):
    from app.services.canvas_model_tasks import get
    return get(task_id)


@router.get('/api/canvas-audio-voices')
async def canvas_audio_voices(provider_id: str = Query(min_length=1, max_length=96), model: str = Query(min_length=1, max_length=180)):
    from app.services.canvas_audio_voices import catalog
    return await catalog(provider_id, model)


@router.put('/api/canvas-audio-voices/favorite')
def canvas_audio_voice_favorite(payload: CanvasAudioVoiceFavorite):
    from app.services.canvas_audio_voices import favorite
    return favorite(payload)


@router.get('/api/canvas-audio-voices/design-tasks')
def canvas_audio_voice_design_tasks(provider_id: str = Query(min_length=1,max_length=96), model: str = Query(min_length=1,max_length=180), canvas_id: str = Query(min_length=1,max_length=96), node_id: str = Query(min_length=1,max_length=96), mode: str = Query(default='design',pattern='^(design|clone)$')):
    from app.services.canvas_audio_voices import design_tasks
    return design_tasks(provider_id, model, canvas_id, node_id, mode)


@router.put('/api/canvas-audio-voices/registration')
def canvas_audio_voice_registration(payload: CanvasAudioVoiceRegistration):
    from app.services.canvas_audio_voices import register
    return register(payload)


@router.post('/api/canvas-audio-voices/delete')
async def canvas_audio_voice_delete(payload: CanvasAudioVoiceDelete):
    from app.services.canvas_audio_voice_deletions import delete
    return await delete(payload)


@router.post('/api/canvas-audio-voices/delete-status')
async def canvas_audio_voice_delete_status(payload: CanvasAudioVoiceDelete):
    from app.services.canvas_audio_voice_deletions import status
    return await status(payload)


@router.post('/api/canvas-audio-tasks')
def create_canvas_audio_task(payload: CanvasAudioTaskRequest):
    from app.services.canvas_audio_tasks import create
    return create(payload)


@router.get('/api/canvas-audio-tasks/{task_id}')
def get_canvas_audio_task(task_id: str):
    from app.services.canvas_audio_tasks import get
    return get(task_id)


@router.post("/api/canvas-llm-tasks/{task_id}/cancel")
def cancel_canvas_llm_task(task_id: str):
    from app.services.canvas_tasks import cancel_canvas_task
    return cancel_canvas_task(task_id, 'llm')


@router.post("/api/canvas-image-tasks/{task_id}/cancel")
def cancel_canvas_image_task(task_id: str):
    from app.services.canvas_tasks import cancel_canvas_task
    return cancel_canvas_task(task_id, 'online-image')


@router.post("/api/canvas-video-tasks/{task_id}/cancel")
def cancel_canvas_video_task(task_id: str):
    from app.services.canvas_tasks import cancel_canvas_task
    return cancel_canvas_task(task_id, 'video')


@router.get("/api/canvas-llm-tasks/{task_id}")
def get_canvas_llm_task(task_id: str):
    from app.services.canvas_llm_tasks import get
    return get(task_id)


@router.post("/api/canvas-llm")
async def canvas_llm(payload: CanvasLLMRequest, request: Request):
    inference = asyncio.create_task(execute_canvas_llm(payload))
    try:
        while not (await asyncio.wait({inference}, timeout=0.5))[0]:
            if await request.is_disconnected():
                raise HTTPException(499, "客户端已停止请求")
        return inference.result()
    finally:
        if not inference.done():
            inference.cancel()
            await asyncio.gather(inference, return_exceptions=True)


async def execute_canvas_llm(payload: CanvasLLMRequest, *, durable=False):
    try:
        return await _canvas_llm_reply(payload, durable=durable)
    except HTTPException as error:
        supplier_error = isinstance(error.__cause__, httpx.HTTPError)
        if not payload.completed_summary or not (supplier_error or error.status_code >= 500 and isinstance(error.detail, str)):
            raise
        return {"text": payload.completed_summary, "model": payload.model,
                "raw_usage": None, "billing_outcome": "uncertain"}


async def _canvas_llm_reply(payload: CanvasLLMRequest, *, durable: bool):
    chat_base, chat_hdrs, model = resolve_chat_provider(payload.provider, payload.model)
    # 判断协议：APIMart 异步 vs 标准 OpenAI
    _llm_provider = get_api_provider(payload.provider)
    _is_apimart = is_apimart_provider(_llm_provider)
    system_prompt = (payload.system_prompt or "").strip()
    upstream_messages = [{"role": "system", "content": system_prompt}] if system_prompt else []
    for item in payload.messages[-MAX_HISTORY_MESSAGES:]:
        role = item.get("role")
        content = item.get("content")
        if role in {"user", "assistant"} and content:
            upstream_messages.append({"role": role, "content": content})
    # 构造用户消息：有图片/视频时用 OpenAI/Gemini 多模态格式
    image_inputs = [img for img in (payload.images or []) if is_image_reference_value(img)]
    video_inputs = ([video for video in (payload.videos or []) if isinstance(video,str) and video]
                    if payload.video_sampling == 'uniform' else [video for video in (payload.videos or []) if is_video_reference_value(video)])
    if image_inputs or video_inputs:
        content_parts = [{"type": "text", "text": payload.message}]
        ok_imgs = 0
        for img in image_inputs[:8]:
            if not img or not isinstance(img, str):
                continue
            ref_url = media_reference_to_url(img, max_image_size=1024)
            if not ref_url:
                continue
            content_parts.append({"type": "image_url", "image_url": {"url": ref_url}})
            ok_imgs += 1
        ok_videos = 0
        for video in video_inputs[:3]:
            if not video or not isinstance(video, str):
                continue
            if payload.video_sampling == 'uniform':
                from app.services.video_analysis import sample_managed_video
                samples = await sample_managed_video(video, payload.video_frames)
                ok_videos += 1
                content_parts.append({'type':'text','text':f"视频 {ok_videos} 总时长 {samples['duration']} 秒。以下是覆盖全片的按时间排序采样画面，不包含音频；不要猜测未提供的对白或声音。"})
                for sample in samples['frames']:
                    content_parts.append({'type':'text','text':f"视频 {ok_videos} 时间 {sample['time']} 秒"})
                    content_parts.append({'type':'image_url','image_url':{'url':sample['url']}})
                continue
            frame_urls = await video_reference_to_frame_data_urls(video, max_frames=6, max_size=768)
            if frame_urls:
                ok_videos += 1
                content_parts.append({"type": "text", "text": f"以下是视频 {ok_videos} 按时间顺序抽取的关键帧，请结合这些画面理解视频内容。"})
                for frame_url in frame_urls:
                    content_parts.append({"type": "image_url", "image_url": {"url": frame_url}})
            else:
                ref_url = media_reference_to_url(video)
                if not ref_url:
                    continue
                content_parts.append({"type": "video_url", "video_url": {"url": ref_url}})
                ok_videos += 1
        print(f"[canvas-llm] model={model} provider={payload.provider} text_len={len(payload.message)} images={ok_imgs}/{len(payload.images)} videos={ok_videos}/{len(payload.videos)}")
        upstream_messages.append({"role": "user", "content": content_parts})
    else:
        upstream_messages.append({"role": "user", "content": payload.message})
    raw = None
    try:
        async with httpx.AsyncClient(timeout=AI_REQUEST_TIMEOUT) as client:
            req_body = {"model": model, "messages": upstream_messages}
            if payload.agent_plan and not payload.completed_summary and not payload.storyboard_draft:
                from app.services.canvas_agent import conversation, tools
                upstream_messages.extend(conversation(payload.agent_rounds))
                req_body.update(tools=tools(payload.visual_story), tool_choice='required' if payload.visual_story else 'auto')
            if _is_apimart:
                req_body["stream"] = False   # APIMart 默认流式，强制关闭
            from app.storage.submission import paid_post
            post = (lambda *args, **kwargs: paid_post(client, *args, **kwargs)) if durable else client.post
            response = await post(
                f"{chat_base}/chat/completions",
                headers=chat_hdrs,
                json=req_body,
            )
            response.raise_for_status()
            if not response.content:
                raise HTTPException(status_code=502, detail="上游接口返回了空响应")
            raw = response.json()
    except httpx.HTTPStatusError as exc:
        body = exc.response.text or ""
        friendly = friendly_chat_error_detail(body, model, _llm_provider)
        raise HTTPException(status_code=exc.response.status_code, detail=friendly or f"上游接口错误：{body}") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"请求上游接口失败：{exc}") from exc
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"解析上游响应失败：{exc}") from exc
    try:
        text = text_from_chat_response(raw).strip() if isinstance(raw, dict) else ""
        if payload.agent_plan and not payload.completed_summary and not payload.storyboard_draft:
            data = unwrap_apimart_response(raw)
            calls = data['choices'][0]['message'].get('tool_calls') or []
            if calls:
                from app.services.canvas_agent import decode_calls
                text = decode_calls(calls, payload.visual_story)
            elif payload.visual_story:
                raise ValueError('视觉拆镜未返回结构化草案')
            else:
                from app.services.canvas_agent import text_reply
                text = text_reply(data['choices'][0], text)
        if payload.storyboard_draft:
            from app.models import DirectorStoryboard
            clean = re.sub(r'^```(?:json)?\s*|\s*```$', '', text, flags=re.I)
            try:
                text = DirectorStoryboard.model_validate_json(clean).model_dump_json(exclude_unset=True)
            except ValueError:
                raise ValueError('分镜稿缺少有效镜头、时长或资产信息') from None
        if payload.completed_summary and not (unwrap_apimart_response(raw).get('choices') or [{}])[0].get('message', {}).get('content'):
            text = ''
        billing_outcome = 'succeeded' if text else 'uncertain'
        text = text or payload.completed_summary or "接口返回了空回复。"
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"解析回复内容失败：{exc}") from exc
    raw_data = unwrap_apimart_response(raw) if isinstance(raw, dict) else {}
    return {"text": text, "model": model, "raw_usage": raw_data.get("usage"), "billing_outcome": billing_outcome}

@router.get("/api/canvases")
def canvases():
    return {"canvases": list_canvases()}

@router.get("/api/canvases/trash")
def trashed_canvases():
    return {"canvases": list_deleted_canvases(), "retention_days": 30}

@router.get("/api/canvas-folders")
def list_canvas_folders():
    if postgres_enabled():
        from app.services.canvas_directory_placement import catalog
        return catalog()
    return {"folders": canvas_folder_records()}


@router.patch('/api/canvas-folders/{folder_id}/placement')
def place_canvas_folder(folder_id: str, payload: CanvasDirectoryPlacement):
    from app.services.canvas_directory_placement import move
    return move('folder', folder_id, payload)


@router.patch('/api/canvases/{canvas_id}/placement')
def place_directory_canvas(canvas_id: str, payload: CanvasDirectoryPlacement):
    from app.services.canvas_directory_placement import move
    return move('canvas', canvas_id, payload)

@router.post("/api/canvas-folders")
def create_canvas_folder(payload: CanvasFolderCreateRequest):
    data = canvas_folders_load()
    folders = data.get("folders", [])
    parent_id = normalize_canvas_folder_id(payload.parent_id)
    if parent_id and not canvas_folder_exists(parent_id, folders):
        raise HTTPException(status_code=404, detail="文件夹不存在")
    timestamp = now_ms()
    folder = {
        "id": uuid.uuid4().hex,
        "name": (str(payload.name or "").strip() or "新建文件夹")[:80],
        "parent_id": parent_id,
        "order": canvas_folder_child_count(parent_id, folders),
        "created_at": timestamp,
    }
    folders.append(folder)
    canvas_folders_save({"folders": folders})
    return {"folder": folder, "folders": canvas_folder_records()}

@router.patch("/api/canvas-folders/{folder_id}")
def update_canvas_folder(folder_id: str, payload: CanvasFolderUpdateRequest):
    target_id = normalize_canvas_folder_id(folder_id)
    data = canvas_folders_load()
    folders = data.get("folders", [])
    folder = next((entry for entry in folders if entry.get("id") == target_id), None)
    if not folder:
        raise HTTPException(status_code=404, detail="文件夹不存在")
    if payload.name is not None:
        folder["name"] = (str(payload.name or "").strip() or folder.get("name") or "新建文件夹")[:80]
    if payload.parent_id is not None:
        parent_id = normalize_canvas_folder_id(payload.parent_id)
        if parent_id and not canvas_folder_exists(parent_id, folders):
            raise HTTPException(status_code=404, detail="父文件夹不存在")
        if canvas_folder_would_cycle(folders, target_id, parent_id):
            raise HTTPException(status_code=400, detail="不能移动到自己的子文件夹")
        folder["parent_id"] = parent_id
    if payload.order is not None:
        folder["order"] = max(0, int(payload.order))
    canvas_folders_save({"folders": folders})
    return {"folder": folder, "folders": canvas_folder_records()}

@router.delete("/api/canvas-folders/{folder_id}")
def delete_canvas_folder(folder_id: str):
    from contextlib import nullcontext
    from app.storage.database import connection
    with connection() if postgres_enabled() else nullcontext():
        target_id = normalize_canvas_folder_id(folder_id)
        data = canvas_folders_load()
        folders = data.get("folders", [])
        folder = next((entry for entry in folders if entry.get("id") == target_id), None)
        if not folder:
            raise HTTPException(status_code=404, detail="文件夹不存在")
        parent_id = normalize_canvas_folder_id(folder.get("parent_id"))
        for entry in folders:
            if normalize_canvas_folder_id(entry.get("parent_id")) == target_id:
                entry["parent_id"] = parent_id
        data["folders"] = [entry for entry in folders if entry.get("id") != target_id]
        canvas_folders_save(data)
        reassign_canvas_folder(target_id, parent_id)
        return {"ok": True, "folders": canvas_folder_records()}


@router.get('/api/canvas-folders/{folder_id}/delete-tree')
def canvas_folder_delete_plan(folder_id: str):
    from app.services.canvas_folder_deletion import prepare
    return prepare(folder_id)


@router.post('/api/canvas-folders/{folder_id}/delete-tree')
def canvas_folder_delete_tree(folder_id: str,payload: CanvasFolderTreeDelete):
    from app.services.canvas_folder_deletion import delete
    return delete(folder_id,payload)


@router.get('/api/canvas-folders/{folder_id}/delete-tree-status/{operation_id}')
def canvas_folder_delete_status(folder_id: str,operation_id: str):
    from app.services.canvas_folder_deletion import status
    return status(folder_id,operation_id)


@router.post("/api/canvases")
def create_canvas(payload: CanvasCreateRequest):
    return {"canvas": new_canvas(payload.title, payload.icon, payload.kind, payload.folder_id)}

def _load_canvas_metadata(canvas_id):
    if postgres_enabled():
        from app.storage.canvases import get
        return get(canvas_id, metadata_only=True)
    return load_canvas(canvas_id)


@router.get("/api/canvases/{canvas_id}/meta")
def get_canvas_meta(canvas_id: str):
    canvas = _load_canvas_metadata(canvas_id)
    return {
        "id": canvas.get("id"),
        "updated_at": canvas.get("updated_at", 0),
        "title": canvas.get("title", "未命名画布"),
        "icon": canvas.get("icon", "layers"),
        "kind": normalize_canvas_kind(canvas.get("kind")),
        "folder_id": normalize_canvas_folder_id(canvas.get("folder_id")),
    }

@router.post("/api/canvases/{canvas_id}/meta")
def update_canvas_meta(canvas_id: str, payload: CanvasMetaUpdate):
    """更新画布的轻量元数据（标题/图标/负责人/颜色/置顶）。
    刻意不走 save_canvas（它会刷新 updated_at），以免打标签/置顶把画布顶到列表最前。"""
    canvas = _load_canvas_metadata(canvas_id)
    if payload.cover_style is not None:
        canvas["cover_style"] = payload.cover_style
    if payload.title is not None:
        canvas["title"] = (payload.title or canvas.get("title") or "未命名画布")[:80]
    if payload.icon is not None:
        canvas["icon"] = (payload.icon or "layers")[:32]
    if payload.owner is not None:
        canvas["owner"] = str(payload.owner).strip()[:40]
    if payload.color is not None:
        canvas["color"] = normalize_canvas_color(payload.color)
    if payload.pinned is not None:
        canvas["pinned"] = bool(payload.pinned)
    save_canvas_without_touch(canvas)
    return {"canvas": {**canvas_record(canvas), "revision": canvas.get("revision")}}

@router.patch("/api/canvases/{canvas_id}/folder")
def move_canvas_to_folder(canvas_id: str, payload: CanvasMoveRequest):
    canvas = _load_canvas_metadata(canvas_id)
    folder_id = normalize_canvas_folder_id(payload.folder_id)
    if folder_id and not canvas_folder_exists(folder_id):
        raise HTTPException(status_code=404, detail="文件夹不存在")
    canvas["folder_id"] = folder_id
    save_canvas_without_touch(canvas)
    return {"canvas": {**canvas_record(canvas), "revision": canvas.get("revision")}}

@router.get("/api/canvases/{canvas_id}")
def get_canvas(canvas_id: str):
    return {"canvas": load_canvas(canvas_id), "save_protocol": "graph-delta-v2" if postgres_enabled() else None}

@router.post("/api/canvases/{canvas_id}/touch")
def touch_canvas(canvas_id: str):
    canvas = load_canvas(canvas_id)
    return {"canvas": canvas_record(canvas), "updated_at": canvas.get("updated_at", 0)}

@router.get("/api/canvas-assets")
async def list_canvas_assets(trash: bool = False, source_state: str = "active",
                             limit: Optional[int] = Query(None, ge=1, le=100),
                             offset: int = Query(0, ge=0, le=10000000),
                             category: str = 'smart', canvas_id: str = Query('', max_length=160),
                             query: str = Query('', max_length=240), sort: str = 'canvas_asc'):
    if source_state not in {"active", "deleted", "all"}:
        raise HTTPException(400, "无效的画布状态")
    if category not in {'all', 'smart', 'classic'} or sort not in {'canvas_asc','updated_desc','updated_asc','name_asc','kind'}:
        raise HTTPException(400, "无效的素材筛选或排序")
    if limit is not None:
        from app.services.canvas_asset_page import page, local_page
        return await asyncio.to_thread(page if postgres_enabled() else local_page,
            trash=trash, source_state=source_state, category=category, canvas_id=canvas_id,
            query=query, sort=sort, offset=offset, limit=limit)
    return await asyncio.to_thread(canvas_assets_index, trash=trash, source_state=source_state)

@router.get("/api/smart-canvas/prompt-templates")
def smart_canvas_prompt_templates():
    try:
        template_path = prompt_template_markdown_path()
        source = os.path.relpath(template_path, BASE_DIR).replace("\\", "/") if template_path else ""
        return {"templates": builtin_prompt_templates(), "source": source}
    except Exception as e:
        print(f"读取提示词模板失败: {e}")
        return {"templates": []}

@router.post("/api/canvas-assets/check")
def check_canvas_assets(payload: CanvasAssetCheckRequest):
    if postgres_enabled():
        from app.storage.media_presence import existing_references
        from app.storage.media import id_from_ref
        urls = {str(url or "").strip() for url in payload.urls[:3000]} - {""}
        local = {url for url in urls if url.startswith(("/output/", "/assets/")) or id_from_ref(url)}
        return {"exists": {**{url: True for url in urls - local}, **existing_references(local)}}
    result = {}
    for url in payload.urls[:3000]:
        text = str(url or "").strip()
        if not text:
            continue
        if text.startswith("/output/") or text.startswith("/assets/"):
            result[text] = bool(output_file_from_url(text))
        else:
            result[text] = True
    return {"exists": result}

@router.post("/api/canvas-assets/download")
async def download_canvas_assets(payload: CanvasAssetDownloadRequest):
    if postgres_enabled():
        from app.storage.exports import download_assets
        return await run_in_threadpool(download_assets, payload)
    buffer = BytesIO()
    used_names = set()
    count = 0
    raw_items = payload.items or [{"url": url} for url in payload.urls]
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as zf:
        for raw in raw_items[:1000]:
            if isinstance(raw, dict) and raw.get('kind') == 'text':
                content = str(raw.get('text') or '').encode('utf-8')
                if len(content) > 1024 * 1024:
                    raise HTTPException(413, '单个文本节点超过导出大小限制')
                name = canvas_workflow_unique_archive_name(sanitize_export_filename(raw.get('name') or 'text.txt', 'text.txt'), used_names)
                zf.writestr(name, content)
                count += 1
                continue
            if isinstance(raw, dict):
                text = str(raw.get("url") or "").strip()
                requested_name = str(raw.get("name") or "").strip()
            else:
                text = str(raw or "").strip()
                requested_name = ""
            if not text:
                continue
            path = output_file_from_url(text)
            content = None
            content_type = ""
            if path and os.path.isfile(path):
                base = sanitize_export_filename(requested_name or os.path.basename(path), os.path.basename(path) or f"image-{count + 1}.png")
            else:
                local_by_name = local_media_file_by_basename(filename_from_media_url(text, ""))
                if local_by_name and os.path.isfile(local_by_name):
                    path = local_by_name
                    base = sanitize_export_filename(requested_name or os.path.basename(path), os.path.basename(path) or f"image-{count + 1}.png")
                else:
                    try:
                        remote = fetch_remote_media_bytes(text)
                    except Exception:
                        remote = None
                    if not remote:
                        continue
                    content, content_type = remote
                    base = sanitize_export_filename(requested_name or filename_from_media_url(text, f"image-{count + 1}.bin"), f"image-{count + 1}.bin")
            name, ext = os.path.splitext(base)
            archive_name = base
            suffix = 2
            while archive_name in used_names:
                archive_name = f"{name}-{suffix}{ext}"
                suffix += 1
            used_names.add(archive_name)
            if path and os.path.isfile(path):
                zf.write(path, archive_name)
            else:
                zf.writestr(archive_name, content)
            count += 1
    if count <= 0:
        raise HTTPException(status_code=404, detail="没有可下载的本地图片")
    buffer.seek(0)
    filename = re.sub(r'[\\/:*?"<>|]+', "_", payload.filename or "canvas-output-images.zip")
    if not filename.lower().endswith(".zip"):
        filename += ".zip"
    encoded = urllib.parse.quote(filename)
    headers = {"Content-Disposition": f"attachment; filename*=UTF-8''{encoded}"}
    return Response(buffer.getvalue(), media_type="application/zip", headers=headers)

@router.post("/api/canvas-workflows/export")
async def export_canvas_workflow(payload: CanvasWorkflowExportRequest):
    if postgres_enabled():
        from app.storage.exports import workflow_response
        return await workflow_response(payload)
    archive, _ = build_canvas_workflow_archive(payload)
    filename = sanitize_export_filename(payload.filename or "canvas-workflow.zip", "canvas-workflow.zip")
    if not filename.lower().endswith(".zip"):
        filename += ".zip"
    encoded = urllib.parse.quote(filename)
    headers = {"Content-Disposition": f"attachment; filename*=UTF-8''{encoded}"}
    return Response(archive, media_type="application/zip", headers=headers)

@router.post("/api/canvas-workflows/export-to-library")
async def export_canvas_workflow_to_library(payload: CanvasWorkflowExportRequest):
    if postgres_enabled():
        from app.storage.exports import workflow_to_library
        return await run_in_threadpool(workflow_to_library, payload)
    archive, meta = build_canvas_workflow_archive(payload)
    filename = sanitize_export_filename(payload.filename or "canvas-workflow.zip", "canvas-workflow.zip")
    if not filename.lower().endswith(".zip"):
        filename += ".zip"
    lib = load_asset_library()
    _, cat = asset_library_workflow_category(lib, payload.library_id, payload.category_id)
    item = make_workflow_library_item_from_bytes(archive, filename, payload.name or os.path.splitext(filename)[0])
    item["node_count"] = meta.get("node_count") or len(payload.nodes or [])
    item["connection_count"] = meta.get("connection_count") or len(payload.connections or [])
    item["resource_count"] = len(meta.get("resources") or [])
    cat.setdefault("items", []).append(item)
    save_asset_library(lib)
    return {"library": lib, "item": item}

@router.post("/api/canvas-workflows/import")
async def import_canvas_workflow(file: UploadFile = File(...)):
    if postgres_enabled():
        from app.storage.exports import import_workflow
        return await run_in_threadpool(import_workflow, file)
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="文件为空")
    name = str(file.filename or "").lower()
    resource_mapping = {}
    workflow = None
    try:
        if name.endswith(".zip") or raw[:2] == b"PK":
            with zipfile.ZipFile(BytesIO(raw), "r") as zf:
                candidates = [n for n in zf.namelist() if n.lower().endswith("workflow.json")]
                workflow_name = "workflow.json" if "workflow.json" in zf.namelist() else (candidates[0] if candidates else "")
                if not workflow_name:
                    raise HTTPException(status_code=400, detail="压缩包中没有 workflow.json")
                workflow = json.loads(zf.read(workflow_name).decode("utf-8-sig"))
                stamp = time.strftime("%Y%m%d-%H%M%S")
                import_dir = os.path.join(OUTPUT_INPUT_DIR, f"workflow_import_{stamp}_{uuid.uuid4().hex[:6]}")
                os.makedirs(import_dir, exist_ok=True)
                for res in workflow.get("resources") or []:
                    archive = str(res.get("archive") or "").replace("\\", "/").lstrip("/")
                    if not archive or archive not in zf.namelist():
                        continue
                    base = sanitize_export_filename(res.get("name") or os.path.basename(archive), os.path.basename(archive) or "resource.bin")
                    target = os.path.join(import_dir, f"{uuid.uuid4().hex[:8]}_{base}")
                    with zf.open(archive) as src, open(target, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    rel = os.path.relpath(target, ASSETS_DIR).replace("\\", "/")
                    new_url = f"/assets/{rel}"
                    old_url = str(res.get("url") or "").strip()
                    if old_url:
                        resource_mapping[old_url] = new_url
                    resource_mapping[archive] = new_url
                    resource_mapping[f"./{archive}"] = new_url
                    resource_mapping[os.path.basename(archive)] = new_url
        else:
            workflow = json.loads(raw.decode("utf-8-sig"))
    except HTTPException:
        raise
    except zipfile.BadZipFile as exc:
        raise HTTPException(status_code=400, detail="无法读取压缩包") from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"无法解析工作流文件：{exc}") from exc
    if isinstance(workflow, list):
        workflow = {"nodes": workflow, "connections": []}
    if not isinstance(workflow, dict):
        raise HTTPException(status_code=400, detail="工作流格式不正确")
    nodes_payload = workflow.get("nodes")
    connections_payload = workflow.get("connections")
    if nodes_payload is None and isinstance(workflow.get("workflow"), dict):
        nodes_payload = workflow["workflow"].get("nodes")
        connections_payload = workflow["workflow"].get("connections")
    if not isinstance(nodes_payload, list):
        raise HTTPException(status_code=400, detail="工作流 JSON 缺少 nodes")
    if not isinstance(connections_payload, list):
        connections_payload = []
    if resource_mapping:
        nodes_payload = canvas_workflow_replace_strings(nodes_payload, resource_mapping)
        connections_payload = canvas_workflow_replace_strings(connections_payload, resource_mapping)
    nested = workflow.get('workflow') if isinstance(workflow.get('workflow'), dict) else {}
    tags = workflow.get('node_tags', nested.get('node_tags'))
    normalized = canvas_workflow_payload(nodes_payload, connections_payload, workflow.get('resources') or [], tags)
    return {
        "workflow": normalized,
        "nodes": nodes_payload,
        "connections": connections_payload,
        **({'node_tags': normalized['node_tags']} if 'node_tags' in normalized else {}),
        "resource_map": resource_mapping,
    }

@router.post("/api/smart-canvas/group-export")
async def export_smart_canvas_group(payload: SmartCanvasGroupExportRequest):
    if postgres_enabled():
        from app.storage.exports import export_group
        return await run_in_threadpool(export_group, payload)
    target_dir = smart_group_export_folder(payload.folder, payload.group_name)
    used_names = set()
    count = 0
    text_index = 1
    for item in payload.items[:2000]:
        kind = str(item.kind or "").lower()
        if kind == "text":
            text = str(item.text or "")
            if not text.strip():
                continue
            base = sanitize_export_filename(item.name or f"{text_index}.txt", f"{text_index}.txt")
            if not base.lower().endswith(".txt"):
                base += ".txt"
            text_index += 1
            name, ext = os.path.splitext(base)
            out_name = base
            suffix = 2
            while out_name in used_names:
                out_name = f"{name}-{suffix}{ext}"
                suffix += 1
            used_names.add(out_name)
            with open(os.path.join(target_dir, out_name), "w", encoding="utf-8") as f:
                f.write(text)
            count += 1
            continue
        src = output_file_from_url(item.url)
        if not src or not os.path.isfile(src):
            continue
        base = sanitize_export_filename(item.name or os.path.basename(src), os.path.basename(src) or f"asset-{count + 1}")
        name, ext = os.path.splitext(base)
        if not ext:
            _, src_ext = os.path.splitext(src)
            ext = src_ext or ".bin"
            base = name + ext
        out_name = base
        suffix = 2
        while out_name in used_names:
            out_name = f"{name}-{suffix}{ext}"
            suffix += 1
        used_names.add(out_name)
        shutil.copy2(src, os.path.join(target_dir, out_name))
        count += 1
    if count <= 0:
        raise HTTPException(status_code=404, detail="没有可导出的内容")
    return {"ok": True, "folder": target_dir, "count": count}


@router.post("/api/smart-canvas/timeline-concat")
def timeline_concat(payload: TimelineConcatRequest):
    from app.services.timeline_concat import assemble
    return assemble(payload.urls)


@router.post("/api/smart-canvas/video-trim")
async def trim_smart_canvas_video(payload: SmartCanvasVideoTrimRequest):
    if payload.end_seconds - payload.start_seconds < 0.1:
        raise HTTPException(status_code=400, detail="截取片段不能短于 0.1 秒")
    return await asyncio.to_thread(
        trim_local_video,
        payload.url,
        payload.start_seconds,
        payload.end_seconds,
        payload.name,
    )


@router.put("/api/canvases/{canvas_id}")
async def update_canvas(canvas_id: str, payload: CanvasSaveRequest):
    canvas = await run_in_threadpool(_save_canvas_update, canvas_id, payload)
    await manager.broadcast_canvas_updated(canvas_id, int(canvas.get("updated_at") or now_ms()), payload.client_id)
    return {"canvas": canvas, "save_protocol": "graph-delta-v2" if postgres_enabled() else None}


@router.put("/api/canvases/{canvas_id}/delta")
async def update_canvas_delta(canvas_id: str, payload: CanvasSaveRequest):
    if payload.graph_delta is None:
        raise HTTPException(400, '缺少画布增量')
    return await update_canvas(canvas_id, payload)


def _save_canvas_update(canvas_id: str, payload: CanvasSaveRequest):
    from app.storage.settings import member_auth_enabled
    if payload.graph_delta is not None and not postgres_enabled():
        raise HTTPException(400, '当前存储不支持版本化增量保存')
    if member_auth_enabled() and payload.base_revision is None:
        raise HTTPException(428, {'code': 'canvas_protocol_required'})
    canvas = load_canvas(canvas_id)
    current_updated_at = int(canvas.get("updated_at") or 0)
    if postgres_enabled():
        if payload.base_revision is None and not payload.base_updated_at:
            raise HTTPException(400, "保存画布需要 base_revision 或 base_updated_at")
        if (payload.base_revision is not None and payload.base_revision != canvas.get("revision")) or (payload.base_revision is None and payload.base_updated_at != current_updated_at):
            raise HTTPException(409, {"message": "画布版本已变化", "canvas": public_data(canvas)})
    if payload.base_updated_at and current_updated_at and int(payload.base_updated_at) < current_updated_at:
        raise HTTPException(status_code=409, detail={
            "message": "画布已被其他页面更新，已拒绝旧版本覆盖。",
            "canvas": public_data(canvas),
            "updated_at": current_updated_at,
        })
    from app.services.canvas_delta import expand_canvas_delta
    payload = expand_canvas_delta(canvas, payload)
    fields_set = payload.model_fields_set
    canvas["title"] = (payload.title or canvas.get("title") or "未命名画布")[:80]
    canvas["icon"] = (payload.icon or canvas.get("icon") or "layers")[:32]
    canvas["kind"] = normalize_canvas_kind(canvas.get("kind"))
    canvas["nodes"] = payload.nodes
    if 'node_tags' in fields_set:
        canvas['node_tags'] = [tag.model_dump() for tag in payload.node_tags or []]
    if "cover" in fields_set:
        canvas["cover"] = payload.cover.model_dump() if payload.cover else None
    canvas['task_result_version'] = payload.task_result_version
    canvas["connections"] = payload.connections
    if canvas["kind"] == "smart":
        canvas["viewport"] = payload.viewport
    else:
        canvas["viewport"] = canvas.get("viewport") or {"x": 0, "y": 0, "scale": 1}
    if "logs" in fields_set:
        canvas["logs"] = payload.logs[:5000]
    if "settings" in fields_set:
        canvas["settings"] = payload.settings or {}
    save_canvas(canvas)
    return canvas

@router.delete("/api/canvases/{canvas_id}")
def delete_canvas(canvas_id: str):
    canvas = load_canvas_any(canvas_id)
    if not canvas.get("deleted_at"):
        canvas["deleted_at"] = now_ms()
        save_canvas(canvas)
    return {"ok": True, "canvas": {key: canvas.get(key) for key in ('id', 'revision', 'deleted_at')}}

@router.post("/api/canvases/{canvas_id}/restore")
def restore_canvas(canvas_id: str):
    canvas = load_canvas_any(canvas_id)
    if canvas.get("deleted_at"):
        canvas.pop("deleted_at", None)
        if not canvas_folder_exists(canvas.get("folder_id")):
            canvas["folder_id"] = ""
        save_canvas(canvas)
    return {"canvas": canvas}

@router.delete("/api/canvases/{canvas_id}/purge")
def purge_canvas(canvas_id: str):
    if postgres_enabled():
        from app.storage.canvases import purge
        purge(canvas_id)
        return {'ok': True}
    path = canvas_path(canvas_id)
    if os.path.exists(path):
        os.remove(path)
    return {"ok": True}


def _manual_backup_timestamp_ms(filename: str) -> Optional[int]:
    match = re.fullmatch(r"(\d+)\.json", filename or "")
    if not match:
        return None
    try:
        return int(match.group(1))
    except (TypeError, ValueError):
        return None


def _backup_recency_ms(backup_dir: str, filename: str) -> int:
    manual_timestamp = _manual_backup_timestamp_ms(filename)
    if manual_timestamp is not None:
        return manual_timestamp
    try:
        return int(os.path.getmtime(os.path.join(backup_dir, filename)) * 1000)
    except OSError:
        return 0


def _prune_canvas_backups(backup_dir: str) -> None:
    filenames = [name for name in os.listdir(backup_dir) if name.endswith(".json")]
    filenames.sort(key=lambda name: _backup_recency_ms(backup_dir, name), reverse=True)
    for old in filenames[MAX_BACKUPS_PER_CANVAS:]:
        os.remove(os.path.join(backup_dir, old))


@router.post("/api/canvases/{canvas_id}/backup")
def create_canvas_backup(canvas_id: str):
    if postgres_enabled():
        from app.storage.backups import create
        return create(canvas_id)
    canvas = load_canvas(canvas_id)
    ts = now_ms()
    filename = f"{ts}.json"
    backup_dir = _backup_dir(canvas_id)
    os.makedirs(backup_dir, exist_ok=True)
    with open(_backup_path(canvas_id, filename), 'w', encoding='utf-8') as f:
        json.dump(canvas, f, ensure_ascii=False, indent=2)
    # 清理旧备份，最多保留 MAX_BACKUPS_PER_CANVAS 份
    try:
        _prune_canvas_backups(backup_dir)
    except Exception:
        pass
    return {"ok": True, "filename": filename, "updated_at": ts}

@router.get("/api/canvases/{canvas_id}/backups")
def list_canvas_backups(canvas_id: str):
    if postgres_enabled():
        from app.storage.backups import list_backups
        return list_backups(canvas_id)
    backup_dir = _backup_dir(canvas_id)
    if not os.path.isdir(backup_dir):
        return {"backups": []}
    files = []
    for name in os.listdir(backup_dir):
        timestamp = _manual_backup_timestamp_ms(name)
        if timestamp is None:
            continue
        p = _backup_path(canvas_id, name)
        try:
            stat = os.stat(p)
            with open(p, 'r', encoding='utf-8') as f:
                data = json.load(f)
            files.append({
                "filename": name,
                "timestamp": timestamp,
                "size": stat.st_size,
                "title": data.get("title", ""),
                "node_count": len(data.get("nodes") or []),
            })
        except Exception:
            continue
    files.sort(key=lambda item: item["timestamp"], reverse=True)
    return {"backups": files}

@router.post("/api/canvases/{canvas_id}/backups/{filename}/restore")
def restore_canvas_backup(canvas_id: str, filename: str):
    if postgres_enabled():
        from app.storage.backups import restore
        return restore(canvas_id, filename)
    path = _backup_path(canvas_id, filename)
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail="备份不存在")
    with open(path, 'r', encoding='utf-8') as f:
        backup = json.load(f)
    # 恢复时保留原 ID，更新 updated_at
    backup["id"] = canvas_id
    save_canvas(backup)
    return {"canvas": backup}

@router.delete("/api/canvases/{canvas_id}/backups/{filename}")
def delete_canvas_backup(canvas_id: str, filename: str):
    if postgres_enabled():
        from app.storage.documents import delete
        delete('canvas_backup', canvas_id + '/' + filename)
        return {'ok': True}
    path = _backup_path(canvas_id, filename)
    if os.path.exists(path):
        os.remove(path)
    return {"ok": True}

from app.routers.image import run_canvas_image_task
from app.services.canvas import _backup_dir, _backup_path


@router.get("/api/canvases/{canvas_id}/task-results")
def list_completed_canvas_results(canvas_id: str, after: str = '', delivered_after: int | None = None):
    from app.services.canvas_task_results import catalog, deliveries
    if delivered_after is not None:
        return deliveries(canvas_id, delivered_after)
    return catalog(canvas_id, after)


@router.post("/api/canvases/{canvas_id}/task-results/{task_id}/join")
def join_completed_canvas_result(canvas_id: str, task_id: str):
    from app.services.canvas_task_results import join
    return join(canvas_id, task_id)

from pydantic import BaseModel, Field, ConfigDict
class CatalogSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    key: str = Field(min_length=1,max_length=80)
    version: int = Field(ge=0)
class CatalogMutation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: str
    confirm_permanent: bool = False
    items: list[CatalogSelection] = Field(min_length=1,max_length=200)
    metadata: dict = Field(default_factory=dict)

@router.post("/api/canvas-assets/catalog")
async def edit_canvas_asset_catalog(payload: CatalogMutation):
    from app.services.canvas_asset_catalog import mutate
    return await asyncio.to_thread(mutate,payload.model_dump())

@router.get("/api/canvas-assets/references/{asset_key}")
async def canvas_asset_references(asset_key: str):
    if not postgres_enabled(): raise HTTPException(409,"引用检查需要 PostgreSQL 模式")
    from app.services.canvas_asset_catalog import references
    return {"references":await asyncio.to_thread(references,asset_key)}

class CatalogReferences(BaseModel):
    keys: list[str] = Field(min_length=1,max_length=200)

@router.post("/api/canvas-assets/references")
async def batch_canvas_asset_references(payload: CatalogReferences):
    if not postgres_enabled(): raise HTTPException(409,"引用检查需要 PostgreSQL 模式")
    from app.services.canvas_asset_catalog import references_many
    return {"references":await asyncio.to_thread(references_many,payload.keys)}
