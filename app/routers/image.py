"""Auto-generated router."""
from app.services.media_failure import failure_receipt
from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect, UploadFile, File, Form, Header, Request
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
from app.services.chat import *
from app.services.canvas_tasks import save_canvas_task as save_durable_canvas_task
from app.services.workbench_data import WorkbenchJSONResponse

router = APIRouter(default_response_class=WorkbenchJSONResponse)

@router.post("/api/online-image")
async def online_image(payload: OnlineImageRequest):
    return await build_online_image_result(payload)

@router.post("/api/image-task-query")
async def query_image_task(payload: ImageTaskQueryRequest):
    provider = get_api_provider(payload.provider_id)
    task_id = str(payload.task_id or "").strip()
    timeout = httpx.Timeout(connect=20.0, read=300.0, write=60.0, pool=20.0)
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True, **httpx_provider_kwargs(provider)) as client:
            raw = await fetch_image_task_payload(client, task_id, provider)
    except httpx.HTTPStatusError as exc:
        log_net_error(f"查询生图任务 HTTP状态错误 provider={provider.get('id')} task_id={task_id}", exc)
        text = exc.response.text or ""
        raise HTTPException(status_code=exc.response.status_code, detail=f"查询上游生图任务失败：{text[:300]}") from exc
    except httpx.HTTPError as exc:
        log_net_error(f"查询生图任务 网络/TLS错误 provider={provider.get('id')} task_id={task_id}", exc)
        raise HTTPException(status_code=502, detail=f"查询上游生图任务失败：{exc}") from exc

    status = image_task_status(raw)
    image_data = None
    try:
        image_data = extract_image(raw)
    except HTTPException:
        image_data = None
    if image_data:
        local_url = await save_ai_image_to_output(image_data, prefix="online_", provider=provider)
        result = {
            "status": "succeeded",
            "prompt": "",
            "images": [local_url],
            "timestamp": time.time(),
            "type": "online",
            "model": "",
            "provider_id": provider["id"],
            "provider_name": provider.get("name") or provider["id"],
            "task_id": task_id,
            "request_id": raw.get("id") if isinstance(raw, dict) else "",
            "params": {"provider_id": provider["id"]},
            "raw": raw,
        }
        save_to_history(result)
        if GLOBAL_LOOP:
            asyncio.run_coroutine_threadsafe(manager.broadcast_new_image(result), GLOBAL_LOOP)
        return result
    if status in IMAGE_TASK_FAILED_STATUSES:
        return {
            "status": "failed",
            "task_id": task_id,
            "provider_id": provider["id"],
            "provider_name": provider.get("name") or provider["id"],
            "error": image_task_fail_reason(raw),
            "media_failure": failure_receipt(ValueError(image_task_fail_reason(raw)), "async_failed", task_id, raw),
            "raw": raw,
        }
    return {
        "status": "running",
        "task_id": task_id,
        "provider_id": provider["id"],
        "provider_name": provider.get("name") or provider["id"],
        "message": "任务仍在生成中",
        "raw": raw,
    }

async def run_canvas_image_task(task_id: str, payload: OnlineImageRequest, *, resume=False):
    with CANVAS_TASK_LOCK:
        if task_id in CANVAS_TASKS:
            CANVAS_TASKS[task_id]["status"] = "polling" if resume else "submitting" if postgres_enabled() else "running"
            CANVAS_TASKS[task_id]["updated_at"] = time.time()
            save_durable_canvas_task(CANVAS_TASKS[task_id])
    try:
        result = await build_online_image_result(payload, recover=True) if resume else await build_online_image_result(payload)
        with CANVAS_TASK_LOCK:
            CANVAS_TASKS[task_id].update({
                "status": "succeeded",
                "result": result,
                "error": "",
                "updated_at": time.time(),
            })
            save_durable_canvas_task(CANVAS_TASKS[task_id])
    except Exception as exc:
        if postgres_enabled():
            from app.storage.submission import pause_unsubmitted
            if pause_unsubmitted(task_id, exc):
                return
            from app.storage.finalization import defer
            if defer(task_id, exc):
                return
        detail = getattr(exc, "detail", None) or str(exc)
        status_code = getattr(exc, "status_code", 500)
        upstream_task_id = getattr(exc, "upstream_task_id", "") or extract_task_id_from_text(detail)
        with CANVAS_TASK_LOCK:
            upstream_task_id = upstream_task_id or CANVAS_TASKS[task_id].get("upstream_task_id")
            CANVAS_TASKS[task_id].update({
                "media_failure": getattr(exc,"media_failure",None) or failure_receipt(exc,"async_failed" if upstream_task_id else "submit_rejected",upstream_task_id),
                "status": "failed",
                "error": str(detail),
                "status_code": status_code,
                "upstream_task_id": upstream_task_id or CANVAS_TASKS[task_id].get("upstream_task_id", ""),
                "updated_at": time.time(),
            })
            save_durable_canvas_task(CANVAS_TASKS[task_id])

# ── Cross-router imports (at bottom to avoid circular imports) ──
from app.routers.providers import build_online_image_result

