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
    frame_id: str | None = Field(default=None, min_length=1, max_length=96)
    base_revision: int = Field(ge=1)
    items: list[BatchPreviewItem] = Field(min_length=1, max_length=20000)


class CanvasGenerationPreview(BaseModel):
    model_config = ConfigDict(extra='forbid')
    kind: Literal['image', 'video', 'llm']
    request: dict[str, Any]
    pending_image_count: int = Field(default=0, ge=0)


def series_catalog(providers, rules):
    """Expose purchasable resolution tiers together with workspace capability limits."""
    prices = {rule['modelCode']: rule['pricingConfig'] for rule in rules if rule['enabled']}
    bindings = {'image': image_credits.bindings(), 'video': media_credits.bindings()}
    result = {'image': [], 'video': []}
    for provider in providers:
        if not provider.get('has_key') or not provider.get('enabled', True):
            continue
        for kind, mapping in bindings.items():
            if kind == 'video' and provider.get('protocol') == 'mediakit':
                continue
            for model in provider.get(kind + '_models', []):
                rule = provider.get('model_policies', {}).get(kind + ':' + model, {})
                if not rule.get('visible', True) or not rule.get('enabled', True):
                    continue
                code = mapping.get(provider['id'], {}).get(model)
                pricing = prices.get(code.get('default') if isinstance(code, dict) else code)
                if pricing is None:
                    continue
                cap = provider.get('capabilities', {}).get(model, {})
                limits = [set(str(tier).lower() for tier in values) for values in
                          (rule.get('resolutions'), cap.get('resolutions')) if values is not None]
                permitted = set.intersection(*limits) if limits else None
                tiers = sorted(permitted or ())
                params = pricing.get('selectedParams', [])
                if 'resolution' in params:
                    index = params.index('resolution')
                    priced = sorted({key.split('||')[index].lower() for key in pricing['combinationPrices']
                                     if len(key.split('||')) > index})
                    tiers = [tier for tier in priced if permitted is None or tier in permitted]
                duration = dict(cap.get('output_duration') or {})
                if kind == 'video':
                    if 'duration_min' in rule:
                        duration['min'] = max(duration.get('min', rule['duration_min']), rule['duration_min'])
                        duration['max'] = min(duration.get('max', rule['duration_max']), rule['duration_max'])
                    if 'allowed_durations' in rule:
                        duration['allowed'] = [v for v in rule['allowed_durations'] if not duration.get('allowed') or v in duration['allowed']]
                    if not duration.get('min') or duration.get('max', 0) < duration['min'] or duration.get('allowed') == []:
                        continue
                if tiers:
                    result[kind].append(dict(provider=provider['id'], provider_name=provider.get('name', provider['id']), name=model, resolutions=tiers,
                        ratios=cap.get('aspect_ratios', []), duration=duration, maxima=cap.get('duration_max_by_resolution', {})))
    return result


class DirectorTextQuote(BaseModel):
    model_config = ConfigDict(extra='forbid')
    provider_id: str = Field(min_length=1)
    model: str = Field(min_length=1)


def generation_preview(canvas_id, payload):
    from app.services.canvas import load_canvas
    from app.providers.registry import get_api_provider_exact
    from app.services.model_commercial import enforce
    load_canvas(canvas_id)
    model = {'image': OnlineImageRequest, 'video': CanvasVideoRequest, 'llm': DirectorTextQuote}[payload.kind]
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
    enforce(provider, 'chat' if payload.kind == 'llm' else payload.kind, values)
    if payload.kind == 'video':
        from app.routers.canvas import _validate_video_output_format, _validate_video_input_roles
        _validate_video_output_format(request, provider)
        _validate_video_input_roles(request, provider, pending_images=payload.pending_image_count)
    if not postgres_enabled():
        return {'credit_estimate': {'status': 'unknown'}}
    if payload.kind == 'llm' and not media_credits.task_model_code('llm', values):
        # Unmapped chat models create no canvas-task credit hold.
        return {'credit_estimate': {'status': 'estimated', 'credits': '0'}}
    with connection() as conn:
        return {'credit_estimate': estimate(conn, credit_policy.read(conn)['config'], payload.kind, values, pending_image_count=payload.pending_image_count)}


def estimate(conn, config, kind, request, *, pending_image_count=0):
    if kind == 'image':
        code = image_credits.bindings().get(request['provider_id'], {}).get(request['model'])
        if code:
            quote = image_credits.prepare_quote(config, code, request)
            return {'status': 'estimated', 'credits': str(quote['quote']['credits'])}
    elif code := media_credits.task_model_code(kind, request):
        quote = media_credits.task_quote(conn, config, request, kind, current_workspace(), code, pending_image_count=pending_image_count)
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
    if payload.frame_id is None and canvas.get('kind') != 'smart':
        raise HTTPException(422, '选区批量执行仅适用于智能画布')
    if payload.frame_id is not None and (not frame or frame.get('type') != 'smart-frame'):
        raise HTTPException(409, '分组已变化，请重新预览')
    members = set()
    if frame:
        children = {}
        for node in by_id.values():
            children.setdefault(node.get('frameId'), []).append(node)
        pending = [frame['id']]
        while pending:
            for child in children.get(pending.pop(), []):
                if child['id'] not in members:
                    members.add(child['id'])
                    if child.get('type') == 'smart-frame':
                        pending.append(child['id'])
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
            if not node or (frame and item.node_id not in members) or graph_fingerprint(canvas, item.node_id, item.node_id) != item.input_sha256:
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
