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
