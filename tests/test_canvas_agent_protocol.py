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
