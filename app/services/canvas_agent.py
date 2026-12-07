"""Public function contracts for the native canvas director."""
import json
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, create_model


class Arguments(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class ReferenceSlot(Arguments):
    slot: Annotated[str, Field(pattern=r"^@(图片|视频)[1-9][0-9]*$")]
    source_id: Annotated[str, Field(min_length=1)]
    person: bool = False


class Parameters(Arguments):
    generate_audio: bool | None = None
    aspect_ratio: str | None = None
    duration: int | None = Field(default=None, gt=0)


Index = Annotated[int, Field(ge=0)]
Name = Annotated[str, Field(min_length=1)]
Kind = Literal['image', 'video', 'chat']


def fields(**spec):
    return create_model('ToolArguments', __base__=Arguments, **spec)


NODE = fields(node_id=(Name, ...))
class VisualAsset(Arguments):
    name: Name
    category: Literal['character','scene','prop','storyboard_frame']
    candidates: list[Name]
    needs_confirmation: bool = False


class VisualShot(Arguments):
    title: Name
    composition: Name
    assets: list[Name]


REGISTRY = {
    'propose_visual_story': ('按剧本原文提出视觉基调、素材候选和分镜草案，仅供核对。', fields(
        style=(Name, ...), assets=(list[VisualAsset], ...), shots=(list[VisualShot], ...))),
    'assemble_timeline_concat': ('将已有视频按 node_ids 顺序无损顺片，打开剪辑台并回写成片。单独调用。', fields(node_ids=(list[Name], ...))),
    'open_timeline_editor': ('携带选中视频打开原生剪辑台供用户编辑。单独调用。', fields(node_ids=(list[Name], ...))),
    'answer_user': ('仅在用户只需查询结果或需要澄清时，以自然语言回答。用户要求制作且有足够信息时应规划节点。', fields(text=(Name, ...))),
    'get_canvas_outline': ('读取画布索引及视频模型的输入与输出时长规则。', Arguments),
    'get_canvas': ('读取当前画布、版本和节点索引。', Arguments),
    'get_node_detail': ('读取当前画布节点的信息与任务。', NODE),
    'inspect_node_result': ('查看节点状态与产物。', NODE),
    'list_assets': ('列出当前画布节点引用的素材。', Arguments),
    'get_asset_metadata': ('读取节点某项素材的属性。', fields(node_id=(Name, ...), index=(Index, ...))),
    'get_generation_result': ('读取已交付到节点的结果。', NODE),
    'list_models': ('读取已授权模型、默认模型及策略。', Arguments),
    'get_model_schema': ('读取指定模型在当前空间的参数策略。', fields(provider_id=(Name, ...), kind=(Kind, ...), model_id=(Name, ...))),
    'inspect_workflow': ('读取当前分镜工作流及其节点状态。', Arguments),
    'delete_node': ('删除当前分镜节点，需要用户确认。', NODE),
    'disconnect_nodes': ('移除现有分镜输入连线。', fields(source_id=(Name, ...),target_id=(Name, ...))),
    'move_node': ('移动当前工作流节点。', fields(node_id=(Name, ...), x=(float, ...), y=(float, ...))),
    'create_node': ('创建文本、图片生成或视频生成节点。', fields(temp_id=(Name, ...), type=(Literal['text','image','video'], ...),
        title=(Name, ...), prompt=(Name, ...), lane_row=(Index, ...), stage_col=(Index, ...), provider_id=(Name | None, None), model_id=(Name | None, None), reference_slots=(list[ReferenceSlot] | None, None), params=(Parameters | None, None))),
    'update_node': ('修改现有分镜的提示词或参数。', fields(node_id=(Name, ...), prompt=(str | None, None),
        reference_slots=(list[ReferenceSlot] | None, None), params=(Parameters | None, None), reset_status=(bool | None, None))),
    'connect_nodes': ('连接两个兼容的节点端口。', fields(source_id=(Name, ...), target_id=(Name, ...),
        source_port=(Literal['text_out','image_out','video_out'], ...), target_port=(Literal['prompt','image_ref','video_ref','start_frame','end_frame'], ...))),
    'batch_run_subgraph': ('安排从根到目标的生成任务，执行权限由用户决定。', fields(root_node_ids=(list[Name], ...),
        target_node_ids=(list[Name], ...), auto_confirm=(bool | None, None))),
}


# Both shot shortcuts compile into the same reviewed create/connect operations.
shot_fields = dict(temp_id=(Name, ...), title=(Name, ...), prompt=(Name, ...),
                  lane_row=(Index, ...), stage_col=(Index, ...), provider_id=(Name | None, None),
                  model_id=(Name | None, None), reference_slots=(list[ReferenceSlot] | None, None), params=(Parameters | None, None),
                  source_port=(Literal['image_out', 'video_out'] | None, None))
REGISTRY.update({
    'create_shot_pipeline': ('创建单镜视频节点，可连接已有参考节点；运行仍需批次审批。', fields(**shot_fields, source_id=(Name | None, None))),
    'branch_from_node': ('从指定参考节点创建一个下游视频分支。', fields(**shot_fields, source_id=(Name, ...))),
    'update_node_prompt': ('更新已有节点的提示词和生成参数。', REGISTRY['update_node'][1]),
})


def tools(visual_story=False):
    result = []
    for name, (description, args) in REGISTRY.items():
        if (name == 'propose_visual_story') != visual_story:
            continue
        schema = args.model_json_schema()
        definitions = schema.pop('$defs', {})

        def inline(value):
            if isinstance(value, list):
                return [inline(item) for item in value]
            if isinstance(value, dict):
                if '$ref' in value:
                    return inline(definitions[value['$ref'].split('/')[-1]])
                return {k: inline(v) for k, v in value.items()}
            return value

        result.append({'type':'function','function':{'name':name,'description':description,'parameters':inline(schema)}})
    return result


def decode_calls(calls, visual_story=False):
    actions = []
    for call in calls:
        name = call['function']['name']
        if name not in REGISTRY or (name == 'propose_visual_story') != visual_story:
            raise ValueError('模型请求了未开放的画布工具')
        args = REGISTRY[name][1].model_validate_json(call['function']['arguments'])
        actions.append({'tool': name, 'args': args.model_dump(exclude_none=True), **({'tool_call_id':call['id']} if call.get('id') else {})})
    return json.dumps(actions, ensure_ascii=False)

def conversation(rounds):
    messages = []
    for group in rounds:
        calls = []
        results = []
        for event in group:
            args = REGISTRY[event.tool][1].model_validate(event.args)
            calls.append({'id':event.tool_call_id,'type':'function','function':{
                'name':event.tool,'arguments':args.model_dump_json(exclude_none=True)}})
            results.append({'role':'tool','tool_call_id':event.tool_call_id,'content':event.output})
        if calls:
            messages.append({'role':'assistant','content':None,'tool_calls':calls})
            messages.extend(results)
    return messages


def text_reply(choice, text):
    message = choice.get('message') or {}
    if (not message.get('content') or choice.get('finish_reason') in {'length', 'tool_calls', 'content_filter'}
            or message.get('function_call') or not any(ch.isalnum() for ch in text)
            or '\ufffd' in text or any(ord(ch)<32 and ch not in '\t\r\n' for ch in text)
            or text.lstrip().startswith(('[{', '{"tool"', '```json'))):
        raise ValueError('规划回复为空、无效或未完整返回')
    return json.dumps([{'tool':'answer_user','args':{'text':text}}], ensure_ascii=False)
