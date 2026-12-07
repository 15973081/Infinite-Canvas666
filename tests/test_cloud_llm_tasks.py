"""Real member admission, paid submission fencing and durable text recovery."""
import asyncio
import copy
import os
import uuid
from unittest.mock import patch

import httpx
import pytest
from test_cloud_member_gateway import operator, world, headers
from test_cloud_canvas_leases import setup_canvas, acquire, proof

pytestmark = pytest.mark.skipif(os.getenv('CLOUD_INTEGRATION_TEST') != '1', reason='Use tools/cloud_test.py')
REPLY = '已保存的回复 <script>alert(1)</script> 中文 🌱'
USAGE = {'prompt_tokens': 12, 'completion_tokens': 7, 'total_tokens': 19}


def prepared(world, kind='classic'):
    path, canvas = setup_canvas(world, kind)
    lease = acquire(world, path)
    node = {'id': 'source', 'type': 'llm' if kind == 'classic' else 'smart-prompt', 'text': 'original', 'userInput': 'original'}
    response = world['editor'].put(path, headers=proof(world, lease), json={
        'title': 'LLM acceptance', 'nodes': [node], 'connections': [], 'base_revision': canvas['revision']})
    assert response.status_code == 200, response.text
    canvas = response.json()['canvas']
    body = {'canvas_id': canvas['id'], 'client_task_id': 'canvas_llm_' + uuid.uuid4().hex,
            'provider_id': 'comfly', 'model': 'test', 'message': 'original',
            'canvas_target': {'source_node_id': 'source', 'target_node_id': 'source', 'base_revision': canvas['revision']}}
    return path, canvas, lease, body


def submit(world, body, lease):
    return world['editor'].post('/api/canvas-llm-tasks', headers=proof(world, lease, (body.get('canvas_target') or {}).get('base_revision', lease['revision'])), json=body)


def execute(world, tid):
    from app.storage import tasks, database, worker
    from app.storage.workspace import workspace_scope
    with workspace_scope(world['a']['id']):
        with database.connection() as conn:
            conn.execute("UPDATE tasks SET available_at='2000-01-01' WHERE id=%s", (tid,))
        row = tasks.claim('llm-acceptance')
        assert row and row['id'] == tid
        asyncio.run(worker.execute(row))
        return tasks.get(tid)


def supplier(calls):
    async def respond(client, url, **kwargs):
        calls.append(copy.deepcopy(kwargs['json']))
        return httpx.Response(200, request=httpx.Request('POST', url), json={
            'choices': [{'message': {'content': REPLY}}], 'usage': USAGE})
    return respond


@pytest.mark.parametrize('node_type', ['smart-prompt', 'smart-storyboard', 'smart-image'])
def test_shadoxai_creation_task_accepts_saved_nodes_and_keeps_structured_results_without_extra_cards(world, node_type):
    path, canvas, lease, body = prepared(world, 'smart')
    original = {'id': 'source', 'type': node_type, 'text': 'keep my reference',
                'shots': [{'duration': 4, 'description': 'manual shot'}],
                'assistantRequest': {'input': 'write a scene'}}
    saved = world['editor'].put(path, headers=proof(world, lease, canvas['revision']), json={
        'title': 'ShadoxAI creation', 'nodes': [original], 'connections': [], 'base_revision': canvas['revision']})
    assert saved.status_code == 200, saved.text
    canvas = saved.json()['canvas']
    body['canvas_target']['base_revision'] = canvas['revision']
    admitted = submit(world, body, lease)
    assert admitted.status_code == 200, admitted.text
    calls = []
    with patch.object(httpx.AsyncClient, 'post', supplier(calls)):
        completed = execute(world, admitted.json()['task_id'])
    assert completed['status'] == 'succeeded' and len(calls) == 1
    applied = {**original, 'creationResults': [{'taskId': completed['id'], 'text': completed['result']['text']}],
               'assistantMessages': [{'role': 'assistant', 'content': completed['result']['text']}]}
    result = world['editor'].put(path, headers=proof(world, lease, canvas['revision']), json={
        'title': 'ShadoxAI creation', 'nodes': [applied], 'connections': [], 'base_revision': canvas['revision']})
    assert result.status_code == 200, result.text
    document = result.json()['canvas']
    assert document['nodes'] == [applied]
    assert document['nodes'][0]['text'] == original['text']
    catalog = world['viewer'].get(path + '/task-results', headers=headers(world['a'])).json()['results']
    assert catalog[0]['state'] == 'in_canvas'


@pytest.mark.parametrize('kind', ['classic', 'smart'])
def test_llm_worker_retains_text_usage_and_joins_after_target_deleted(world, kind):
    from app.storage.database import connection
    from app.services import canvas_ledger
    from app.storage.workspace import workspace_scope
    path, canvas, lease, body = prepared(world, kind)
    created = submit(world, body, lease)
    assert created.status_code == 200, created.text
    tid = created.json()['task_id']
    assert created.json()['canvas_binding']['version'] == 3
    calls = []
    with patch.object(httpx.AsyncClient, 'post', supplier(calls)):
        task = execute(world, tid)
    assert task['status'] == 'succeeded', task
    assert task['result']['text'] == REPLY and task['result']['raw_usage'] == USAGE
    assert len(calls) == 1 and calls[0]['messages'][-1]['content'] == 'original'
    assert world['viewer'].get('/api/canvas-llm-tasks/' + tid, headers=headers(world['a'])).json()['result'] == task['result']
    with workspace_scope(world['a']['id']):
        page = canvas_ledger.read_page(canvas['id'])
        assert page['totals']['records'] == 1 and page['totals']['unknown'] == 1
        assert page['logs'][0]['billingKind'] == 'chat' and page['logs'][0]['raw_usage'] == USAGE
    with connection() as conn:
        before = conn.execute('SELECT * FROM tasks WHERE id=%s', (tid,)).fetchone()
        fees = conn.execute('SELECT * FROM ledger_entries WHERE canvas_id=%s', (canvas['id'],)).fetchall()
        assert conn.execute('SELECT count(*) AS n FROM task_submissions WHERE task_id=%s', (tid,)).fetchone()['n'] == 1
    kept = {'id': 'new-input', 'type': 'prompt', 'text': 'newer edits'}
    saved = world['editor'].put(path, headers=proof(world, lease, canvas['revision']), json={
        'title': 'newer title', 'nodes': [kept], 'connections': [], 'base_revision': canvas['revision']})
    assert saved.status_code == 200, saved.text
    revision = saved.json()['canvas']['revision']
    catalog = world['viewer'].get(path + '/task-results', headers=headers(world['a'])).json()['results']
    assert catalog[0]['state'] == 'in_canvas' and catalog[0]['binding']['state'] == 'missing'
    assert 'raw_usage' not in str(catalog)
    joined = world['editor'].post(path + '/task-results/' + tid + '/join', headers=proof(world, lease, revision))
    assert joined.status_code == 200, joined.text
    assert joined.json()['already_in_canvas']  # The worker, not this click, delivered the text.
    document = joined.json()['canvas']
    assert document['nodes'][0] == kept and document['nodes'][1]['text'] == REPLY
    assert document['nodes'][1]['type'] == ('smart-prompt' if kind == 'smart' else 'prompt')
    again = world['editor'].post(path + '/task-results/' + tid + '/join', headers=proof(world, lease, document['revision']))
    assert again.status_code == 200 and again.json()['already_in_canvas']
    with connection() as conn:
        assert conn.execute('SELECT * FROM tasks WHERE id=%s', (tid,)).fetchone() == before
        assert conn.execute('SELECT * FROM ledger_entries WHERE canvas_id=%s', (canvas['id'],)).fetchall() == fees


def test_llm_idempotency_and_request_binding_reject_changed_input(world):
    from app.storage.database import connection
    _, _, lease, body = prepared(world)
    first = submit(world, body, lease)
    assert first.status_code == 200, first.text
    assert submit(world, body, lease).json() == first.json()
    changed = {**body, 'message': 'different'}
    assert submit(world, changed, lease).status_code == 409
    with connection() as conn:
        row = conn.execute('SELECT * FROM tasks WHERE id=%s', (body['client_task_id'],)).fetchone()
        assert row['requested_by'] == world['people'][0]['id'] and row['provider_account_ref']
        assert row['request']['message'] == 'original' and row['canvas_edit_generation'] == lease['generation']
        assert not conn.execute('SELECT 1 FROM task_submissions WHERE task_id=%s', (body['client_task_id'],)).fetchone()


def test_llm_members_permissions_edit_proof_and_foreign_scope(world):
    path, canvas, lease, body = prepared(world)
    assert world['editor'].post('/api/canvas-llm-tasks', headers=headers(world['a']), json=body).status_code == 428
    assert world['viewer'].post('/api/canvas-llm-tasks', headers=headers(world['a']), json=body).status_code == 403
    assert world['outsider'].post('/api/canvas-llm-tasks', headers=headers(world['b']), json=body).status_code == 404
    assert submit(world, body, lease).status_code == 200
    tid = body['client_task_id']
    assert world['outsider'].get('/api/canvas-llm-tasks/' + tid, headers=headers(world['b'])).status_code == 404
    current = acquire(world, path, takeover='self', expected_generation=lease['generation'], confirm=True)
    assert submit(world, {**body, 'client_task_id': 'canvas_llm_' + uuid.uuid4().hex}, lease).status_code == 409
    # The unmigrated synchronous endpoint remains unavailable to members.
    assert world['editor'].post('/api/canvas-llm', headers=headers(world['a']), json={'message': 'bypass'}).status_code == 403


@pytest.mark.parametrize('change', [
    {'canvas_target': None}, {'messages': [{'role': 'system', 'content': 'override'}]},
    {'messages': [{'role': 'user', 'content': [{'type': 'image_url', 'image_url': {'url': 'https://foreign.test/img'}}]}]},
    {'api_key': 'browser-secret'}, {'client_task_id': 'unsafe'},
])
def test_llm_request_rejects_unbound_or_untracked_history_media(world, change):
    _, _, lease, body = prepared(world)
    assert submit(world, {**body, **change}, lease).status_code == 422


def test_llm_unknown_submission_is_not_retried(world):
    from app.storage import database, tasks
    from app.storage.workspace import workspace_scope
    _, _, lease, body = prepared(world)
    assert submit(world, body, lease).status_code == 200
    calls = []
    async def lost(*args, **kwargs):
        calls.append(1)
        raise httpx.ReadTimeout('response lost')
    with patch.object(httpx.AsyncClient, 'post', lost):
        task = execute(world, body['client_task_id'])
    assert task['status'] == 'needs_review' and len(calls) == 1
    with workspace_scope(world['a']['id']), database.connection() as conn:
        tasks.recover_expired()
        assert tasks.claim('must-not-repeat') is None
        assert conn.execute('SELECT outcome FROM task_submissions WHERE task_id=%s', (task['id'],)).fetchone()['outcome'] == 'uncertain'


def test_llm_checkpoint_restores_reply_and_ledger_without_supplier_or_account(world):
    from app.services import canvas_ledger, provider_control
    from app.storage import finalization, media, database
    from app.storage.workspace import workspace_scope
    _, canvas, lease, body = prepared(world)
    assert submit(world, body, lease).status_code == 200
    tid = body['client_task_id']
    original = canvas_ledger.record_task
    def fail(task):
        if task['status'] == 'succeeded':
            raise OSError('ledger unavailable')
        return original(task)
    calls = []
    with patch.object(httpx.AsyncClient, 'post', supplier(calls)), patch.object(canvas_ledger, 'record_task', fail):
        task = execute(world, tid)
    assert task['status'] == 'finalizing' and len(calls) == 1
    with workspace_scope(world['a']['id']):
        asset = media.get_asset(finalization.source_id(tid))
        with database.connection() as conn:
            assert not conn.execute('SELECT 1 FROM ledger_entries WHERE canvas_id=%s', (canvas['id'],)).fetchone()
            # Revoke assignment after the paid reply; the local checkpoint is sufficient.
            conn.execute('DELETE FROM workspace_provider_grants WHERE workspace_id=%s', (world['a']['id'],))
    with patch.object(httpx.AsyncClient, 'post', side_effect=AssertionError('duplicate paid submit')):
        task = execute(world, tid)
    assert task['status'] == 'succeeded' and task['result']['raw_usage'] == USAGE
    with workspace_scope(world['a']['id']):
        assert media.get_asset(asset['id'])['object_version_id'] == asset['object_version_id']
        assert canvas_ledger.read_page(canvas['id'])['totals']['records'] == 1


def test_llm_checkpoint_survives_status_commit_loss(world):
    from app.storage import tasks, finalization
    from app.storage.workspace import workspace_scope
    _, _, lease, body = prepared(world)
    assert submit(world, body, lease).status_code == 200
    real_save = tasks.save
    def interrupted(task, *args, **kwargs):
        if task.get('status') == 'finalizing':
            raise asyncio.CancelledError()
        return real_save(task, *args, **kwargs)
    calls = []
    with patch.object(httpx.AsyncClient, 'post', supplier(calls)), patch.object(tasks, 'save', interrupted):
        with pytest.raises(asyncio.CancelledError):execute(world, body['client_task_id'])
    with workspace_scope(world['a']['id']):
        assert finalization.has_source(body['client_task_id'])
        tasks.recover_expired()
    with patch.object(httpx.AsyncClient, 'post', side_effect=AssertionError('duplicate paid submit')):
        task = execute(world, body['client_task_id'])
    assert task['status'] == 'succeeded' and task['result']['text'] == REPLY and len(calls) == 1



@pytest.mark.parametrize('outcome', ['succeeded', 'failed', 'cancelled'])
def test_canvas_chat_credit_lifecycle_and_reports(world, monkeypatch, outcome):
    from app.services import account_billing, chat_credits, credit_wallet
    from test_cloud_image_credits import finish_again
    from app.storage.database import connection
    from workbench_billing_assertions import assert_credit_only

    path, canvas, lease, body = prepared(world)
    member = world['people'][0]['id']
    workspace = world['a']['id']
    tid = body['client_task_id']
    monkeypatch.setattr(chat_credits, 'bindings', lambda: {
        'providers': {'comfly': {'test': 'GEMINI_31_PRO'}}, 'models': {}})
    denied = submit(world, body, lease)
    assert denied.status_code == 402, denied.text
    with connection() as conn:
        assert not conn.execute('SELECT id FROM tasks WHERE id=%s', (tid,)).fetchone()
        tenant = conn.execute('SELECT tenant_id FROM workspaces WHERE id=%s', (workspace,)).fetchone()['tenant_id']
        credit_wallet.record_grant(conn, member, source='PLATFORM_GIFT', amount=4, reference=tid)

    def check_reports(frozen, settled):
        reports = [world['editor'].get(path+'/ledger', headers=headers(world['a'])).json(),
                   world['editor'].get('/api/account/billing').json(),
                   account_billing.tenant_report(world['operator'], tenant=tenant, member_id=member)]
        for report in reports:
            assert_credit_only(report)
            totals = report['totals']
            assert totals.get('calls', totals.get('records')) == 1
            assert (totals['credit_frozen'], totals['credit_settled']) == (frozen, settled)

    for _ in range(2):
        response = submit(world, body, lease)
        assert response.status_code == 200, response.text
    check_reports('4', '0')
    if outcome == 'succeeded':
        calls = []
        with patch.object(httpx.AsyncClient, 'post', supplier(calls)):
            assert execute(world, tid)['result']['text'] == REPLY
        assert len(calls) == 1
    elif outcome == 'cancelled':
        from app.services import task_reviews
        with connection() as conn:
            conn.execute("UPDATE credit_grants SET validity='FIXED_EXPIRY', expires_at=now()-interval '1 second' WHERE member_id=%s", (member,))
            version = conn.execute('SELECT review_version FROM tasks WHERE id=%s', (tid,)).fetchone()['review_version']
        task_reviews.review(world['operator'], workspace, tid, uuid.uuid4(), version, 'cancel_unsubmitted', '取消未提交的文本任务')
    else:
        finish_again(world, tid, status=outcome)
    check_reports('0', '4' if outcome == 'succeeded' else '0')
    with connection() as conn:
        hold = conn.execute("SELECT * FROM credit_holds WHERE source_type='canvas_task' AND source_id=%s", (tid,)).fetchone()
        if outcome == 'cancelled':
            wallet = conn.execute('SELECT gift_balance FROM credit_wallets WHERE member_id=%s', (member,)).fetchone()
            assert wallet['gift_balance'] == 0
            assert conn.execute("SELECT amount FROM credit_transactions WHERE member_id=%s AND type='EXPIRE'", (member,)).fetchone()['amount'] == 4
        assert hold['model_code'] == 'GEMINI_31_PRO'
        assert hold['released_credits'] == (0 if outcome == 'succeeded' else 4)
        spends = conn.execute("SELECT amount FROM credit_transactions WHERE type='SPEND' AND hold_id=%s", (hold['id'],)).fetchall()
        assert [row['amount'] for row in spends] == ([4] if outcome == 'succeeded' else [])

def test_canvas_agent_worker_sends_function_definitions_and_preserves_tool_arguments(world):
    import json
    _, _, lease, body = prepared(world, 'smart')
    body['agent_plan'] = True
    receipt = submit(world, body, lease)
    assert receipt.status_code == 200, receipt.text

    async def respond(client, url, **kwargs):
        request = kwargs['json']
        assert request['tool_choice'] == 'auto'
        assert {t['function']['name'] for t in request['tools']} == {
            'assemble_timeline_concat','open_timeline_editor','create_node', 'connect_nodes', 'update_node', 'batch_run_subgraph', 'inspect_node_result',
            'get_canvas_outline','branch_from_node','create_shot_pipeline','update_node_prompt',
            'list_assets','get_asset_metadata','get_generation_result','answer_user','get_canvas','get_node_detail','list_models','get_model_schema','inspect_workflow','move_node','delete_node','disconnect_nodes'}
        return httpx.Response(200, request=httpx.Request('POST', url), json={
            'choices': [{'message': {'content': None, 'tool_calls': [
                {'type': 'function', 'function': {'name': 'inspect_node_result', 'arguments': '{"node_id":"source"}'}}]}}],
            'usage': USAGE})

    with patch.object(httpx.AsyncClient, 'post', respond):
        result = execute(world, receipt.json()['task_id'])
    assert result['status'] == 'succeeded', result
    assert json.loads(result['result']['text']) == [{'tool': 'inspect_node_result', 'args': {'node_id': 'source'}}]
    assert result['result']['raw_usage'] == USAGE


def test_assistant_stop_cancels_queued_task(world):
    _, canvas, lease, body = prepared(world, 'smart')
    assert submit(world, body, lease).status_code == 200
    path = '/api/canvas-llm-tasks/' + body['client_task_id']
    response = world['editor'].post(path + '/cancel', headers=proof(world, lease, canvas['revision']))
    assert response.status_code == 200, response.text
    assert response.json()['status'] == 'cancelled'
    assert world['editor'].get(path, headers=headers(world['a'])).json()['status'] == 'cancelled'


def test_assistant_stop_interrupts_running_inference(world):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    _, canvas, lease, body = prepared(world, 'smart')
    body['agent_plan'] = True
    assert submit(world, body, lease).status_code == 200
    started, interrupted = threading.Event(), threading.Event()

    async def infer(*args, **kwargs):
        started.set()
        try:
            await asyncio.sleep(15)
        except asyncio.CancelledError:
            interrupted.set()
            raise

    tid = body['client_task_id']
    with patch('app.routers.canvas.execute_canvas_llm', infer), ThreadPoolExecutor(1) as pool:
        worker = pool.submit(execute, world, tid)
        assert started.wait(5)
        response = world['editor'].post('/api/canvas-llm-tasks/' + tid + '/cancel',
                                        headers=proof(world, lease, canvas['revision']))
        assert response.status_code == 200, response.text
        assert worker.result(timeout=5)['status'] == 'cancelled'
        assert interrupted.is_set()


def test_agent_plan_completion_preserves_approval_without_delivering_text_node(world):
    path, canvas, lease, body = prepared(world, 'smart')
    source = canvas['nodes'][0]
    source['agentDraft'] = {'state': 'WAITING_APPROVAL'}
    source['assistantMessages'] = [{'role': 'tool', 'trace': []}]
    saved = world['editor'].put(path, headers=proof(world, lease, canvas['revision']), json={
        'title': canvas['title'], 'nodes': [source], 'connections': [], 'base_revision': canvas['revision']})
    assert saved.status_code == 200, saved.text
    body['canvas_target']['base_revision'] = saved.json()['canvas']['revision']
    body['agent_plan'] = True
    admitted = submit(world, body, lease)
    assert admitted.status_code == 200, admitted.text
    reply = '[{"tool":"get_canvas","args":{}}]'
    with patch('app.routers.canvas.execute_canvas_llm', return_value={'text': reply}):
        task = execute(world, admitted.json()['task_id'])
    assert task['status'] == 'succeeded' and task['result']['text'] == reply
    document = world['editor'].get(path, headers=headers(world['a'])).json()['canvas']
    assert document['nodes'] == [source]
    assert not document.get('task_result_version')


@pytest.mark.parametrize('outcome', ['text', 'empty', 'null_content', 'timeout', 'rejected'])
def test_completed_agent_summary_is_successful_and_sidebar_only(world, outcome):
    path, canvas, lease, body = prepared(world, 'smart')
    fallback = '已完成 机械表主视觉、镜头1。本次新增 2 个产物，耗时 6.5 秒。'
    body.update(agent_plan=True, completed_summary=fallback)
    admitted = submit(world, body, lease)
    assert admitted.status_code == 200, admitted.text

    async def respond(client, url, **options):
        assert 'tools' not in options['json'] and 'tool_choice' not in options['json']
        request = httpx.Request('POST', url)
        if outcome == 'timeout':
            raise httpx.ReadTimeout('timeout', request=request)
        content = {'text': REPLY, 'empty': ' ', 'null_content': None}.get(outcome)
        return httpx.Response(429 if outcome == 'rejected' else 200, request=request, json={
            'choices': [{'message': {'content': content, 'tool_calls': []}}], 'usage': USAGE})

    with patch.object(httpx.AsyncClient, 'post', respond):
        task = execute(world, admitted.json()['task_id'])
    assert task['status'] == 'succeeded'
    assert task['result']['text'] == (REPLY if outcome == 'text' else fallback)
    if outcome == 'text':
        assert task['result']['raw_usage'] == USAGE
    document = world['editor'].get(path, headers=headers(world['a'])).json()['canvas']
    assert document['nodes'] == canvas['nodes']
    assert not document.get('task_result_version')


def test_agent_planning_accepts_text_reply(world):
    _, _, lease, body = prepared(world, 'smart')
    body['agent_plan'] = True
    admitted = submit(world, body, lease)
    calls = []
    with patch.object(httpx.AsyncClient, 'post', supplier(calls)):
        task = execute(world, admitted.json()['task_id'])
    assert calls[0]['tool_choice'] == 'auto'
    assert task['status'] == 'succeeded'
    import json
    assert json.loads(task['result']['text']) == [{'tool':'answer_user','args':{'text':REPLY}}]

def test_visual_story_worker_offers_only_draft_tool_and_keeps_all_scene_text(world):
    import json
    _, _, lease, body = prepared(world, 'smart')
    body.update(agent_plan=True, visual_story=True, message='第一场 开球\n'+'球厅。'*1500+'\n末场 收杆')
    receipt = submit(world, body, lease)
    assert receipt.status_code == 200, receipt.text
    draft = {'style': '暖色', 'assets': [], 'shots': [{'title': '收杆', 'composition': '球厅全景', 'assets': []}]}

    async def respond(client, url, **kwargs):
        request = kwargs['json']
        assert request['messages'][-1]['content'] == body['message']
        assert [t['function']['name'] for t in request['tools']] == ['propose_visual_story']
        assert request['tool_choice'] == 'required'
        return httpx.Response(200, request=httpx.Request('POST', url), json={
            'choices': [{'message': {'content': None, 'tool_calls': [{'type': 'function', 'function': {
                'name': 'propose_visual_story', 'arguments': json.dumps(draft)}}]}}], 'usage': USAGE})

    with patch.object(httpx.AsyncClient, 'post', respond):
        task = execute(world, receipt.json()['task_id'])
    assert task['status'] == 'succeeded', task
    assert json.loads(task['result']['text']) == [{'tool': 'propose_visual_story', 'args': draft}]
def test_storyboard_draft_is_one_isolated_text_call_with_full_script(world):
    import json
    path, _, lease, body = prepared(world, 'smart')
    body.update(agent_plan=True, storyboard_draft=True, message='第一场\n' + '宴会厅，晚上。' * 1000 + '\n最后一场')
    draft = {'assets': [], 'shots': [{'scene':'宴会厅','action':'经理转身','seconds':7,'assets':[],'framing':'近景','subject':'经理','dialogue':'','lighting':'晚上'}]}
    async def respond(client, url, **kwargs):
        upstream = kwargs['json']
        assert 'tools' not in upstream
        assert upstream['messages'][-1]['content'] == body['message']
        return httpx.Response(200,request=httpx.Request('POST',url),json={'choices':[{'message':{'content':json.dumps(draft)}}],'usage':USAGE})

    receipt = submit(world, body, lease)
    assert receipt.status_code == 200, receipt.text
    with patch.object(httpx.AsyncClient, 'post', respond):
        task = execute(world, receipt.json()['task_id'])
    assert task['status'] == 'succeeded'
    assert json.loads(task['result']['text']) == draft
    preview=world['editor'].post(path+'/generation-preview',headers=headers(world['a']),json={
        'kind':'llm','request':{'provider_id':body['provider_id'],'model':body['model']}})
    assert preview.status_code == 200,preview.text
    assert preview.json()['credit_estimate']['status'] == 'estimated'
def test_invalid_director_output_is_not_a_completed_storyboard(world):
    _, _, lease, body = prepared(world, 'smart')
    body.update(agent_plan=True, storyboard_draft=True)
    receipt = submit(world, body, lease)
    assert receipt.status_code == 200
    with patch.object(httpx.AsyncClient, 'post', supplier([])):
        task = execute(world, receipt.json()['task_id'])
    assert task['status'] != 'succeeded'
