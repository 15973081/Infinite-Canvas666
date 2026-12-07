import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.services.canvas_agent import decode_calls, tools


def test_registry_documents_all_executable_inputs():
    registry = json.loads((Path(__file__).resolve().parents[1] / 'docs/agent/tool-registry.json').read_text(encoding='utf8'))
    assert {f['function']['name']: f['function']['parameters'] for f in tools()} == {
        name: entry['input'] for name, entry in registry.items()}
    assert all('type' in entry['output'] for entry in registry.values())


@pytest.mark.parametrize('name,args', [
    ('http_request', {'url': 'example'}),
    ('update_node', {'node_id': 'x', 'status': 'succeeded'}),
    ('create_node', {'temp_id':'x','type':'video','title':'片段','prompt':'近景','lane_row':0,'stage_col':1,'params':{'duration':'3'}}),
])
def test_invalid_model_calls_do_not_reach_the_canvas(name, args):
    with pytest.raises((ValueError, ValidationError)):
        decode_calls([{'function': {'name': name, 'arguments': json.dumps(args)}}])


def test_tool_transcript_preserves_vendor_ids_and_result_order():
    from app.models import CanvasAgentObservation
    from app.services.canvas_agent import conversation
    calls = [{'id':ident,'function':{'name':name,'arguments':'{}'}} for ident,name in [('lookup-A','get_canvas'),('lookup-B','list_models')]]
    actions = json.loads(decode_calls(calls))
    events = [CanvasAgentObservation(**action,output=json.dumps({'step':i})) for i,action in enumerate(actions)]
    assistant, first, second = conversation([events])
    assert assistant['role'] == 'assistant'
    assert [call['id'] for call in assistant['tool_calls']] == ['lookup-A','lookup-B']
    assert [(m['role'],m['tool_call_id'],json.loads(m['content'])) for m in (first,second)] == [('tool','lookup-A',{'step':0}),('tool','lookup-B',{'step':1})]

@pytest.mark.parametrize(('error','patch'), [
    ('output duration must be one of [5, 8, 12]', {'output_duration':{'min':5,'max':12,'allowed':[5,8,12]}}),
    ('reference video duration must not exceed 13 seconds', {'input_video_rules':{'max_duration':13}}),
    ('reference video duration must be between 1 and 8 seconds', {'input_video_rules':{'min_duration':1,'max_duration':8}}),
    ('at most 2 reference videos', {'input_video_rules':{'max_count':2}}),
    ('upstream timeout after 30 seconds', {}),
    ('reference video failed to decode', {}),
])
def test_gateway_learns_only_explicit_limits(error, patch):
    from app.services.video_capabilities import rejection
    assert rejection(error) == patch


def test_new_model_contract_drives_admission():
    from fastapi import HTTPException
    from app.services.video_capabilities import discover, merge
    from app.services.model_commercial import enforce
    synced = discover({'parameters':{'properties':{'duration':{'enum':[3,7,11],'default':7}}}})
    provider = {'video_models':['ModelC'], 'capabilities':{'ModelC':synced}}
    enforce(provider, 'video', {'model':'ModelC','duration':7})
    with pytest.raises(HTTPException):
        enforce(provider, 'video', {'model':'ModelC','duration':5})
    learned = merge(synced, {'input_video_rules':{'total_max_duration':12}}, 'learned_from_gateway')
    refreshed = merge(learned, {'input_video_rules':{'total_max_duration':25,'max_count':2}}, 'synced')
    assert refreshed['input_video_rules'] == {'total_max_duration':12,'max_count':2}

def test_visual_story_planning_accepts_only_drafts_and_preserves_candidate_order():
    from app.models import CanvasLLMRequest
    args = {'style': '暖色漫剧', 'assets': [{'name': '球厅', 'category': 'scene', 'candidates': ['b', 'a'], 'needs_confirmation': True}],
            'shots': [{'title': '入店', 'composition': '门口全景', 'assets': ['球厅']}]}
    call = {'function': {'name': 'propose_visual_story', 'arguments': json.dumps(args)}}
    assert [t['function']['name'] for t in tools(True)] == ['propose_visual_story']
    assert json.loads(decode_calls([call], True))[0]['args'] == args
    with pytest.raises(ValueError):
        decode_calls([call])
    with pytest.raises(ValueError):
        decode_calls([{'function': {'name': 'batch_run_subgraph', 'arguments': '{}'}}], True)
    with pytest.raises(ValidationError):
        CanvasLLMRequest(message='分镜', visual_story=True)
