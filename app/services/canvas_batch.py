"""Read-only batch validation and estimates from current server pricing."""
from typing import Any, Literal
from app.services import credit_policy, image_credits, media_credits
from app.storage.database import connection
from app.storage.settings import postgres_enabled
from app.storage.workspace import current_workspace

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from app.models import OnlineImageRequest, CanvasVideoRequest, CanvasLLMTaskRequest, CanvasAudioTaskRequest, CanvasModelTaskRequest


class BatchPreviewItem(BaseModel):
    model_config = ConfigDict(extra='forbid')
    node_id: str = Field(min_length=1, max_length=96)
    kind: Literal['image', 'video', 'llm', 'audio', 'model']
    input_sha256: str = Field(pattern=r'^[a-f0-9]{64}$')
    request: dict[str, Any]


class CanvasBatchPreview(BaseModel):
    model_config = ConfigDict(extra='forbid')
    frame_id: str = Field(min_length=1, max_length=96)
    base_revision: int = Field(ge=1)
    items: list[BatchPreviewItem] = Field(min_length=1, max_length=20000)


class CanvasGenerationPreview(BaseModel):
    model_config = ConfigDict(extra='forbid')
    kind: Literal['image', 'video']
    request: dict[str, Any]


def generation_preview(canvas_id, payload):
    from app.services.canvas import load_canvas
    from app.providers.registry import get_api_provider_exact
    from app.services.model_commercial import enforce
    load_canvas(canvas_id)
    model = OnlineImageRequest if payload.kind == 'image' else CanvasVideoRequest
    try:
        request = model(**payload.request)
    except ValidationError:
        raise HTTPException(422, '生成参数无效') from None
    if payload.kind == 'image' and request.image_tool:
        from app.services.image_tools import apply
        request.canvas_id = canvas_id
        apply(request)
    provider = get_api_provider_exact(request.provider_id)
    values = request.model_dump(mode='json')
    enforce(provider, payload.kind, values)
    if payload.kind == 'video':
        from app.routers.canvas import _validate_video_output_format, _validate_video_input_roles
        _validate_video_output_format(request, provider)
        _validate_video_input_roles(request, provider)
    if not postgres_enabled():
        return {'credit_estimate': {'status': 'unknown'}}
    with connection() as conn:
        return {'credit_estimate': estimate(conn, credit_policy.read(conn)['config'], payload.kind, values)}


def estimate(conn, config, kind, request):
    if kind == 'image':
        code = image_credits.bindings().get(request['provider_id'], {}).get(request['model'])
        if code:
            quote = image_credits.prepare_quote(config, code, request)
            return {'status': 'estimated', 'credits': str(quote['quote']['credits'])}
    elif code := media_credits.task_model_code(kind, request):
        quote = media_credits.task_quote(conn, config, request, kind, current_workspace(), code)
        return {'status': 'estimated', 'credits': str(quote['quote']['credits'])}
    return {'status': 'unknown'}


def preview(canvas_id, payload):
    from app.services.canvas import load_canvas
    from app.providers.registry import get_api_provider_exact
    from app.services.model_commercial import enforce
    from app.storage.task_canvas_bindings import graph_fingerprint
    canvas = load_canvas(canvas_id)
    if canvas.get('revision') != payload.base_revision:
        raise HTTPException(409, '画布已变化，请重新预览批量执行')
    by_id = {node['id']: node for node in canvas.get('nodes', [])}
    frame = by_id.get(payload.frame_id)
    if not frame or frame.get('type') != 'smart-frame':
        raise HTTPException(409, '分组已变化，请重新预览')
    ids = [item.node_id for item in payload.items]
    if len(set(ids)) != len(ids):
        raise HTTPException(422, '批量节点不可重复')
    models = {'image': OnlineImageRequest, 'video': CanvasVideoRequest, 'llm': CanvasLLMTaskRequest,
              'audio': CanvasAudioTaskRequest, 'model': CanvasModelTaskRequest}
    with connection() as conn:
        rows = conn.execute("SELECT request->'_canvas_binding'->>'target_node_id' AS node_id FROM tasks WHERE workspace_id=%s AND canvas_id=%s AND status=ANY(%s)",
                            (current_workspace(), canvas_id, ['queued', 'running', 'submitting', 'polling', 'finalizing', 'needs_review'])).fetchall()
        config = credit_policy.read(conn)['config']
        busy_ids = {row['node_id'] for row in rows if row['node_id']}
        prepared, skipped, totals, unknown, providers = [], [], 0, 0, {}
        for item in payload.items:
            node = by_id.get(item.node_id)
            if not node or node.get('frameId') != frame['id'] or graph_fingerprint(canvas, item.node_id, item.node_id) != item.input_sha256:
                raise HTTPException(409, '节点、分组或生成输入已变化，请重新预览')
            if item.node_id in busy_ids:
                skipped.append({'nodeId': item.node_id, 'reason': 'busy'})
                continue
            try:
                request = models[item.kind](**{**item.request, 'canvas_id': canvas_id,
                    'client_task_id': 'canvas_' + ('img' if item.kind == 'image' else 'vid' if item.kind == 'video' else item.kind) + '_preview00000000',
                    'canvas_target': {'source_node_id': item.node_id, 'target_node_id': item.node_id, 'base_revision': payload.base_revision, 'input_sha256': item.input_sha256}})
                if item.kind == 'image' and request.image_tool:
                    from app.services.image_tools import apply
                    apply(request)
                if request.provider_id not in providers:
                    providers[request.provider_id] = get_api_provider_exact(request.provider_id)
                provider = providers[request.provider_id]
                values = request.model_dump(mode='json')
                enforce(provider, 'chat' if item.kind == 'llm' else item.kind, values)
                if item.kind == 'video':
                    from app.routers.canvas import _validate_video_output_format, _validate_video_input_roles
                    _validate_video_output_format(request, provider)
                    _validate_video_input_roles(request, provider)
                if item.kind == 'audio':
                    from app.services.canvas_audio_tasks import validate_provider
                    validate_provider(provider, request)
                elif item.kind == 'model':
                    from app.services.canvas_model_tasks import validate_provider, image_data
                    from app.storage import media
                    validate_provider(provider, request)
                    with media.operation_scope():
                        image_data(request)
                cost = estimate(conn, config, item.kind, values)
            except (ValidationError, HTTPException) as error:
                message = '生成参数无效' if isinstance(error, ValidationError) else error.detail
                skipped.append({'nodeId': item.node_id, 'reason': 'invalid', 'message': message})
                continue
            prepared.append({'nodeId': item.node_id, 'kind': item.kind, 'credit_estimate': cost})
            if cost['status'] == 'unknown':
                unknown += 1
            else:
                totals += int(cost['credits'])
    return {'prepared': prepared, 'skipped': skipped, 'estimated_credits': str(totals), 'unknownCount': unknown}
