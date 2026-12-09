"""APIMart gateway video adapters. These are not MiniMax official API rules.

Select the provider before its gateway model ID. Unknown providers/models are
left to their existing adapters, even when they use the same model name.
"""
from dataclasses import dataclass
from fastapi import HTTPException
from app.providers.registry import is_apimart_provider


@dataclass(frozen=True)
class GatewayVideoModel:
    model_id: str
    duration_min: int
    resolutions: tuple[str, ...]
    default_resolution: str
    duration_max: int = 15
    omit_watermark_at: tuple[str, ...] = ()


# Sourced from the supplied APIMart generation docs, not MiniMax documentation.
APIMART_VIDEO_MODELS = {
    **{name: GatewayVideoModel(name, 2, ("1080P", "720P", "480P"), "1080P", 45)
       for name in ("happywan", "happywan-prime")},
    "minimax-h3": GatewayVideoModel("MiniMax-H3", 4, ("2K", "768P"), "2K"),
    "minimax-h3-max": GatewayVideoModel("MiniMax-H3-Max", 5, ("768P", "480P", "1080P"), "768P", omit_watermark_at=("1080P",)),
}


def apimart_video_model(provider, model):
    if not is_apimart_provider(provider):
        return None
    return APIMART_VIDEO_MODELS.get(str(model or "").strip().lower())


def apimart_image_role(role):
    value = str(role or "").strip().lower() or "reference_image"
    return {"first": "first_frame", "start": "first_frame", "last": "last_frame",
            "end_frame": "last_frame", "tail": "last_frame", "reference": "reference_image"}.get(value, value)


def build_apimart_video_request(provider, payload):
    rule = apimart_video_model(provider, payload.model)
    if rule is None:
        return None
    if rule.model_id.startswith("happywan"):
        return _build_happywan_request(payload, rule)
    return _build_h3_request(payload, rule)


def _build_happywan_request(payload, rule):
    def reject(message):
        raise HTTPException(400, f"APIMart {rule.model_id}：{message}")

    roles = [apimart_image_role(ref.role) for ref in payload.images]
    if not (payload.prompt.strip() or roles or payload.videos or payload.audios):
        reject("请提供提示词或参考素材。")
    if any(not url.strip() for url in [*(ref.url for ref in payload.images), *payload.videos, *payload.audios]):
        reject("素材地址不能为空。")
    if len(roles) > 50 or len(payload.videos) > 10 or len(payload.audios) > 10:
        reject("最多支持 50 张参考图、10 段视频和 10 段音频。")
    if any(role not in {"first_frame", "last_frame", "reference_image"} for role in roles):
        reject("图片角色无效。")
    mode = payload.task_mode or "auto"
    prompt = payload.prompt
    if mode in {"extend_forward", "extend_backward"}:
        prompt = ("向前延长：" if mode == "extend_forward" else "向后延长：") + prompt
        mode = "extend"
    if mode not in {"auto", "reference", "edit", "extend"}:
        reject("视频任务类型无效。")
    frames = "first_frame" in roles or "last_frame" in roles
    if frames and (mode != "auto" or "reference_image" in roles or payload.videos or payload.audios
                   or roles.count("first_frame") > 1 or roles.count("last_frame") > 1):
        reject("首尾帧各限一张，且不能与参考素材或其他任务模式混用。")
    if mode in {"edit", "extend"} and not payload.videos:
        reject("编辑和延长需要原视频。")
    if mode == "extend" and payload.audios:
        reject("视频延长不支持参考音频。")
    if mode == "reference" and not (roles or payload.videos or payload.audios):
        reject("参考模式需要至少一份素材。")
    if mode == "auto" and not frames and (roles or payload.audios) and not payload.videos:
        mode = "reference"
    resolution = (payload.resolution or rule.default_resolution).upper()
    if resolution not in rule.resolutions:
        reject("分辨率仅支持 480P、720P 或 1080P。")
    duration = -1 if mode == "edit" else payload.duration
    if duration != -1 and not rule.duration_min <= duration <= rule.duration_max:
        reject("时长须为 2～45 秒或自动。")
    aspect = payload.aspect_ratio or "adaptive"
    if mode in {"edit", "extend"} or aspect == "keep_ratio" or "aspect_ratio" not in payload.model_fields_set:
        aspect = "adaptive"
    if aspect not in {"adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"}:
        reject("不支持当前宽高比。")
    body = {"model": rule.model_id, "prompt": prompt[:20000], "resolution": resolution,
            "duration": duration, "aspect_ratio": aspect, "omni_reference_task_type": mode,
            "watermark": payload.watermark, "return_last_frame": payload.return_last_frame,
            "nsfw_check": payload.nsfw_check}
    if "generate_audio" in payload.model_fields_set:
        body["audio"] = payload.generate_audio
    return body


def _build_h3_request(payload, rule):
    def reject(message):
        raise HTTPException(400, f"APIMart {rule.model_id}：{message}")
    if not payload.prompt.strip() or len(payload.prompt) > 7000:
        reject("提示词不能为空，且不能超过 7000 个字符。")
    if not rule.duration_min <= payload.duration <= rule.duration_max:
        reject(f"视频时长须为 {rule.duration_min}～{rule.duration_max} 秒的整数。")
    resolution = str(payload.resolution or rule.default_resolution).strip().upper()
    if resolution not in rule.resolutions:
        reject("分辨率仅支持 " + " / ".join(rule.resolutions) + "，请重新选择。")
    if len(payload.images) > 9 or len(payload.videos) > 3 or len(payload.audios) > 3:
        reject("最多支持 9 张参考图、3 段参考视频和 3 段参考音频。")
    roles = [apimart_image_role(ref.role) for ref in payload.images]
    if any(not str(ref.url or "").strip() for ref in payload.images) or any(not str(url or "").strip() for url in [*payload.videos, *payload.audios]):
        reject("输入素材地址不能为空。")
    if any(role not in {"first_frame", "last_frame", "reference_image"} for role in roles):
        reject("图片角色仅支持首帧、尾帧或参考图。")
    frames = "first_frame" in roles or "last_frame" in roles
    if roles.count("first_frame") > 1 or roles.count("last_frame") > 1:
        reject("首帧和尾帧各最多一张。")
    if frames and ("reference_image" in roles or payload.videos or payload.audios):
        reject("首尾帧不能与参考图、参考视频或参考音频混用。")
    if payload.audios and not (payload.images or payload.videos):
        reject("参考音频必须搭配参考图或参考视频。")
    aspect = str(payload.aspect_ratio or payload.size or "adaptive").strip()
    if aspect == "keep_ratio":
        aspect = "adaptive"
    if not frames and aspect not in {"adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"}:
        reject("不支持当前宽高比，请重新选择。")
    if frames:
        aspect = "adaptive"
    elif not (payload.images or payload.videos or payload.audios) and aspect == "adaptive":
        aspect = "16:9"
    body = {"model": rule.model_id, "prompt": payload.prompt, "duration": payload.duration,
            "resolution": resolution, "aspect_ratio": aspect}
    # 1080P forbids even watermark:false. Keep this field absent in that mode.
    if resolution not in rule.omit_watermark_at:
        body["watermark"] = bool(payload.watermark)
    return body
