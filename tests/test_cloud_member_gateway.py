"""Member-mode admission against the real ASGI app and isolated PostgreSQL."""
import os
import uuid
import asyncio
from unittest.mock import patch

import pytest

pytestmark = pytest.mark.skipif(os.getenv('CLOUD_INTEGRATION_TEST') != '1', reason='Use tools/cloud_test.py')
PASSWORD = 'test-only-password-12345'


@pytest.fixture(scope='module')
def operator():
    from app.services import members
    from app.storage.database import connection
    with connection() as conn:
        row = conn.execute("SELECT m.username FROM members m JOIN platform_member_roles g ON g.member_id=m.id JOIN roles r ON r.id=g.role_id WHERE r.builtin_key='superadmin' AND m.status='active' LIMIT 1").fetchone()
    if not row:
        row = members.bootstrap('gateway-' + uuid.uuid4().hex, '管理员', PASSWORD)
    token = members.login(row['username'], PASSWORD, audience='management', source='gateway-operator')['token']
    return members.resolve_session(token, 'management')


@pytest.fixture
def world(operator, monkeypatch):
    from app.services import members
    from fastapi.testclient import TestClient
    from main import app
    monkeypatch.setenv('AUTH_MODE', 'members')
    people = []
    for _ in range(3):
        invited = members.create_member(operator, 'browser-' + uuid.uuid4().hex, '同名成员')
        people.append(members.activate(invited['activation_token'], PASSWORD))
    a = members.create_workspace(operator, '浏览器空间 A', operator.member_id)
    b = members.create_workspace(operator, '浏览器空间 B', operator.member_id)
    from app.services import provider_control
    if not any(p['id'] == 'comfly' for p in provider_control.catalog(operator)['providers']):
        provider_control.save(operator, 'comfly', {'name': '测试供应商', 'base_url': 'https://provider.test',
                              'image_models': ['test'], 'video_models': ['test'], 'chat_models': ['test'],
                              'model_prices': [{'kind': 'image', 'model': 'test', 'billing_type': 'per_image',
                                                'unit_price': '0.05', 'currency': 'CNY'}]}, 0,
                              secrets={'api_key': 'test-only-provider-key'}, reason='隔离成员验收夹具')
    for space in (a, b):
        provider_control.assign(operator, space['id'], ['comfly'], 'comfly', 0, reason='隔离成员验收夹具')
    members.assign_roles(operator, people[0]['id'], [a['roles']['editor']], a['id'])
    members.assign_roles(operator, people[1]['id'], [a['roles']['viewer']], a['id'])
    members.assign_roles(operator, people[2]['id'], [b['roles']['editor']], b['id'])
    # Isolate login-rate budgets between scenarios; all three members within
    # one scenario still share the same source address, as behind a NAT.
    source = uuid.uuid4().bytes
    peer = (f'198.18.{source[0]}.{source[1]}', 50000)
    with TestClient(app, client=peer) as editor, TestClient(app, client=peer) as viewer, TestClient(app, client=peer) as outsider:
        for client, person in zip((editor, viewer, outsider), people):
            response = client.post('/api/auth/login', json={'username': person['username'], 'password': PASSWORD})
            assert response.status_code == 200, response.text
            assert 'HttpOnly' in response.headers['set-cookie']
        yield {'a': a, 'b': b, 'people': people, 'editor': editor, 'viewer': viewer, 'outsider': outsider, 'operator': operator}


def headers(space):
    return {'X-Workspace-ID': space['id']}


def test_native_stats_module_uses_authenticated_static_admission(world):
    from fastapi.testclient import TestClient
    from main import app
    path = '/static/js/studio-stats-codec.mjs'
    with TestClient(app) as anonymous:
        assert anonymous.get(path).status_code == 401
    response = world['viewer'].get(path)
    assert response.status_code == 200
    assert 'javascript' in response.headers['content-type']
    assert 'export function parseMessage' in response.text
    assert world['viewer'].get('/static/private.env').status_code == 403
    assert world['viewer'].get('/static/api-settings.html').status_code == 403


def test_shadoxai_stage_library_uses_authenticated_scoped_static_admission(world):
    import json
    from pathlib import Path
    from fastapi.testclient import TestClient
    from main import app
    root = Path(__file__).resolve().parents[1] / 'static/vendor/shadoxai/previs'
    catalog = json.loads((root / 'animations/catalog.runtime.v1.json').read_text(encoding='utf8'))
    clip = next((root / 'animations/clips').glob('*.anim')).name
    paths = ['/static/vendor/shadoxai/previs/animations/catalog.runtime.v1.json',
             '/static/vendor/shadoxai/previs/characters/x-bot.fbx',
             '/static/vendor/shadoxai/previs/animations/clips/' + clip]
    with TestClient(app) as anonymous:
        for path in paths:
            assert anonymous.get(path).status_code == 401
    for path in paths:
        response = world['viewer'].get(path)
        assert response.status_code == 200, response.text[:200]
        assert response.content
    assert len(catalog['entries']) > 2000
    for path in ['/static/private.json', '/static/vendor/shadoxai/previs/private.json',
                 '/static/vendor/shadoxai/previs/characters/private.env', '/static/private.fbx']:
        assert world['viewer'].get(path).status_code == 403


def test_avatar_member_routes_use_workspace_catalog_and_permissions(world, monkeypatch):
    from unittest.mock import AsyncMock
    from app.services import provider_control, assets
    from app.storage.workspace import workspace_scope
    from app.routers import assets as routes
    a, b, operator = world['a'], world['b'], world['operator']
    provider_id = 'cert-' + uuid.uuid4().hex[:12]
    provider_control.save(operator, provider_id, {'name': '认证测试', 'protocol': 'volcengine',
        'base_url': 'https://ark.cn-beijing.volces.com/api/v3', 'enabled': True}, 0,
        secrets={'volcengine_access_key_id': 'fake-ak', 'volcengine_secret_access_key': 'fake-sk'}, reason='隔离认证测试')
    assigned = provider_control.assignments(operator, a['id'])
    provider_control.assign(operator, a['id'], ['comfly', provider_id], 'comfly', assigned['version'], reason='隔离认证测试')
    for space in [a, b]:
        with workspace_scope(space['id']):
            library = assets.default_asset_library()
            library['libraries'][0]['categories'][0]['items'] = [{'id': 'same-item', 'kind': 'image', 'name': 'test', 'url': 'https://example.invalid/image.png'}]
            assets.save_asset_library(library)
    submit = AsyncMock(return_value='test-upstream-id')
    monkeypatch.setattr(routes, 'submit_volcengine_avatar_asset', submit)
    monkeypatch.setattr(routes, 'check_volcengine_avatar_task', AsyncMock(return_value={'status': 'Active', 'asset_uri': 'asset://test-upstream-id'}))
    payload = {'provider_id': provider_id, 'library_id': 'default'}
    path = '/api/asset-library/items/same-item/'
    for suffix in ['register-avatar', 'avatar-status', 'cancel-avatar']:
        assert world['viewer'].post(path+suffix, headers=headers(a), json=payload).status_code == 403
        assert world['outsider'].post(path+suffix, headers=headers(a), json=payload).status_code == 403
    assert submit.await_count == 0
    # A valid editor in another space cannot access A's assigned provider.
    assert world['outsider'].post(path+'register-avatar', headers=headers(b), json=payload).status_code == 400
    assert world['editor'].post(path+'register-avatar', headers=headers(a), json={**payload,'provider_id':'comfly'}).status_code == 400
    response = world['editor'].post(path+'register-avatar', headers=headers(a), json=payload)
    assert response.status_code == 200, response.text
    assert submit.await_count == 1
    repeated = world['editor'].post(path+'register-avatar', headers=headers(a), json=payload)
    assert repeated.status_code == 200 and repeated.json()['skipped']
    assert submit.await_count == 1
    status = world['editor'].post(path+'avatar-status', headers=headers(a), json=payload)
    assert status.status_code == 200, status.text
    batch = world['editor'].post('/api/asset-library/items/batch-register-avatar', headers=headers(a), json={**payload,'ids':['same-item']})
    assert batch.status_code == 200 and batch.json()['skipped'] == 1, batch.text
    assert submit.await_count == 1
    with workspace_scope(b['id']):
        item = assets.load_asset_library()['libraries'][0]['categories'][0]['items'][0]
        assert not item.get('registrations')
        other_key = routes.avatar_registration_key('default','same-item','volcengine')
    with workspace_scope(a['id']):
        assert routes.avatar_registration_key('default','same-item','volcengine') != other_key


def test_canvas_touch_reads_without_lease_or_revision_changes(world):
    a = world['a']
    created = world['editor'].post('/api/canvases', headers=headers(a), json={'title':'touch read', 'kind':'classic'})
    assert created.status_code == 200, created.text
    canvas = created.json()['canvas']
    path = '/api/canvases/' + canvas['id']
    response = world['viewer'].post(path+'/touch', headers=headers(a))
    assert response.status_code == 200, response.text
    assert response.json()['canvas']['id'] == canvas['id']
    current = world['editor'].get(path, headers=headers(a)).json()['canvas']
    assert current['revision'] == canvas['revision']
    assert world['outsider'].post(path+'/touch', headers=headers(world['b'])).status_code == 404


def test_page_member_binding_rejects_account_switch_for_reads_writes_logout_and_socket(world):
    from starlette.websockets import WebSocketDisconnect
    client, space = world['editor'], world['a']
    bound = {**headers(space), 'X-Member-ID': world['people'][0]['id']}
    assert client.get('/api/canvases', headers=bound).status_code == 200
    assert client.post('/api/auth/login', json={'username': world['people'][1]['username'], 'password': PASSWORD}).status_code == 200
    for method, path, payload in [('GET', '/api/canvases', None), ('POST', '/api/canvases', {'title': 'old page'}),
                                  ('POST', '/api/auth/logout', None), ('PATCH', '/api/auth/profile', {'display_name': 'wrong account'})]:
        result = client.request(method, path, headers=bound, json=payload)
        assert result.status_code == 409 and result.json()['detail']['code'] == 'member_identity_changed'
    assert client.get('/api/auth/status').json()['member']['id'] == world['people'][1]['id']
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect('/ws/stats?workspace=' + space['id'] + '&member=' + world['people'][0]['id']):
            pass


def test_member_pages_install_workspace_gate_before_other_scripts(world):
    for path in ('/', '/static/canvas.html', '/static/smart-canvas.html'):
        page = world['editor'].get(path)
        assert page.status_code == 200, page.text[:200]
        script = page.text.index('/static/js/member-session.js')
        assert script < page.text.index('/static/js/auth-session.js')
        assert 'defer' not in page.text[page.text.rfind('<script', 0, script):page.text.index('</script>', script)]
    login = world['editor'].get('/login')
    assert 'activation-token' in login.text and '/static/js/member-session.js' not in login.text


def test_member_mode_drops_shared_cookie_basic_and_public_setup(world):
    from fastapi.testclient import TestClient
    from main import app
    from app.services.member_gateway import COOKIE
    from app.services import members
    with TestClient(app) as client:
        assert client.get('/api/canvases', headers=headers(world['a']), auth=(os.environ['CLOUD_ACCESS_USER'], os.environ['CLOUD_ACCESS_PASSWORD'])).status_code == 401
        client.cookies.set('canvas_session', world['editor'].cookies.get(COOKIE))
        assert client.get('/api/canvases', headers=headers(world['a'])).status_code == 401
        assert client.post('/api/auth/login', json={'username': os.environ['CLOUD_ACCESS_USER'], 'password': os.environ['CLOUD_ACCESS_PASSWORD']}).status_code == 401
        management = members.login(world['people'][0]['username'], PASSWORD, audience='management')['token']
        client.cookies.set(COOKIE, management)
        assert client.get('/api/canvases', headers=headers(world['a'])).status_code == 401
    assert world['editor'].post('/api/auth/setup', json={'username': 'rogue', 'password': PASSWORD}).status_code == 403
    assert world['editor'].post('/api/auth/logout').status_code == 200
    assert world['editor'].get('/api/canvases', headers=headers(world['a'])).status_code == 401


def test_workspace_selector_and_viewer_write_permissions(world):
    editor, viewer, outsider = (world[k] for k in ('editor', 'viewer', 'outsider'))
    a, b = world['a'], world['b']
    assert [w['id'] for w in editor.get('/api/auth/workspaces').json()['workspaces']] == [a['id']]
    assert editor.get('/api/canvases').status_code == 400
    assert editor.get('/api/canvases?workspace=' + b['id'], headers=headers(a)).status_code == 400
    assert outsider.get('/api/canvases', headers=headers(a)).status_code == 403
    created = editor.post('/api/canvases', headers=headers(a), json={'title': 'A only', 'kind': 'classic'})
    assert created.status_code == 200, created.text
    canvas = created.json()['canvas']
    path = '/api/canvases/' + canvas['id']
    assert viewer.get(path, headers=headers(a)).status_code == 200
    assert viewer.put(path, headers=headers(a), json={'nodes': [], 'connections': [], 'base_revision': canvas['revision']}).status_code == 403
    assert outsider.get(path, headers=headers(b)).status_code == 404
    assert outsider.delete(path, headers=headers(b)).status_code == 404
    assert viewer.post('/api/canvases', headers=headers(a), json={'title': 'denied'}).status_code == 403


def test_standalone_canvas_pages_select_editor_and_enforce_workspace_access(world):
    from fastapi.testclient import TestClient
    from main import app
    from urllib.parse import parse_qs, urlsplit
    a, b = world['a'], world['b']
    home = '/workspaces/' + a['id']
    assert world['viewer'].get(home).status_code == 200
    assert world['outsider'].get(home).status_code == 403
    for kind, script in [('classic', '/static/js/canvas.js'), ('smart', '/static/js/smart-canvas.js')]:
        created = world['editor'].post('/api/canvases', headers=headers(a), json={'title': 'Private canvas', 'kind': kind}).json()['canvas']
        path = home + '/canvases/' + created['id']
        with TestClient(app) as anonymous:
            response = anonymous.get(path + '?cover=1', follow_redirects=False)
            assert response.status_code == 303
            assert parse_qs(urlsplit(response.headers['location']).query)['next'] == [path + '?cover=1']
        response = world['viewer'].get(path)
        assert response.status_code == 200 and script in response.text
        assert 'no-store' in response.headers['cache-control']
        assert '/static/js/member-session.js' in response.text
        assert world['viewer'].get(path + '?workspace=' + b['id']).status_code == 400
        assert world['viewer'].get(path, headers=headers(b)).status_code == 400
        forbidden = world['outsider'].get(path)
        assert forbidden.status_code == 403 and '返回画布首页' in forbidden.text
        hidden = world['outsider'].get('/workspaces/' + b['id'] + '/canvases/' + created['id'])
        assert hidden.status_code == 404 and 'Private canvas' not in hidden.text
    missing = world['editor'].get(home + '/canvases/not-found')
    assert missing.status_code == 404 and '返回画布首页' in missing.text


def test_conversation_identity_ignores_claimed_user_and_is_scoped(world):
    a = world['a']
    forged = {**headers(a), 'X-User-ID': world['people'][1]['id']}
    result = world['editor'].post('/api/conversations', headers=forged, json={'title': 'private A'})
    assert result.status_code == 200, result.text
    body = result.json()
    cid = body.get('id') or body.get('conversation', {}).get('id')
    assert cid, body
    path = '/api/conversations/' + cid
    assert world['editor'].get(path, headers=headers(a)).status_code == 200
    assert world['viewer'].get(path, headers={**headers(a), 'X-User-ID': world['people'][0]['id']}).status_code == 404
    assert world['outsider'].get(path, headers=headers(world['b'])).status_code == 404
    assert cid in str(world['editor'].get('/api/conversations', headers=headers(a)).json())
    assert cid not in str(world['viewer'].get('/api/conversations', headers=headers(a)).json())


def test_management_secrets_legacy_tools_and_unknown_routes_are_not_opened(world):
    editor = world['editor']
    for path in ('/api/config/token', '/api/shared-folders', '/api/comfyui/instances', '/api/workflows', '/api/unclassified-operation', '/static/runninghub/api_providers.json', '/static/api-settings.html'):
        assert editor.get(path, headers=headers(world['a'])).status_code == 403, path
    assert editor.post('/api/maintenance/start', headers=headers(world['a']), json={}).status_code == 403
    assert editor.get('/api/local-assets', headers=headers(world['a'])).status_code == 503
    assert editor.post('/api/local-assets/delete', headers=headers(world['a']), json={'names': ['original.png']}).status_code == 503
    result = editor.get('/api/config', headers=headers(world['a']))
    assert result.status_code == 200, result.text
    assert not {'base_url', 'comfy_instances', 'has_api_key'} & result.json().keys()
    assert 'api_key' not in result.text and 'key_env' not in result.text
    assert editor.post('/api/canvases', headers={**headers(world['a']), 'Origin': 'https://untrusted.invalid'}, json={}).status_code == 403


def test_space_revocation_invalidates_http_and_connected_socket(world):
    from app.services import members
    from starlette.websockets import WebSocketDisconnect
    editor = world['editor']
    a = world['a']
    with editor.websocket_connect('/ws/stats?workspace=' + a['id'], headers={'Origin': os.environ['PUBLIC_BASE_URL']}) as ws:
        first = ws.receive_json()
        assert first['workspace_id'] == a['id'] and first['member']['id'] == world['people'][0]['id']
        assert 'ip' not in first and 'client_id' not in first
        members.remove_workspace_member(world['operator'], world['people'][0]['id'], a['id'])
        ws.send_text('ping')
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()
    assert editor.get('/api/canvases', headers=headers(a)).status_code == 403
    assert editor.get('/api/auth/workspaces').json()['workspaces'] == []
    with pytest.raises(WebSocketDisconnect):
        with editor.websocket_connect('/ws/stats?workspace=' + world['b']['id']):
            pass


def test_transaction_rechecks_revocation_after_request_admission(world):
    from app.services import members
    from app.services.member_gateway import preflight
    from app.services.member_context import access_scope
    from app.storage import documents
    from app.storage.workspace import workspace_scope
    from fastapi import HTTPException
    from app.services.member_gateway import COOKIE
    actor = members.resolve_session(world['editor'].cookies.get(COOKIE))
    wid = world['a']['id']
    preflight(actor, wid, ('canvas.edit',))
    members.remove_workspace_member(world['operator'], actor.member_id, wid)
    with workspace_scope(wid), access_scope(actor, wid, ('canvas.edit',)):
        with pytest.raises(HTTPException):
            documents.put('test-revocation', 'write', {'must_not': 'commit'})
    with workspace_scope(wid):
        assert documents.get('test-revocation', 'write') is None


def test_queued_task_captures_trusted_member_and_rechecks_before_paid_submit(world):
    from app.storage import tasks, worker, database
    from app.storage.workspace import workspace_scope
    from app.services import members
    from app.routers import providers
    client, a = world['editor'], world['a']
    response = client.post('/api/canvas-image-tasks', headers={**headers(a), 'X-User-ID': world['people'][2]['id']},
                           json={'prompt': 'test only', 'model': 'test', 'provider_id': 'comfly', 'n': 1})
    assert response.status_code == 200, response.text
    tid = response.json()['task_id']
    with workspace_scope(a['id']):
        assert tasks.get(tid)['requested_by'] == world['people'][0]['id']
    members.set_member_status(world['operator'], world['people'][0]['id'], 'disabled')
    with workspace_scope(a['id']):
        with database.connection() as conn:
            conn.execute("UPDATE tasks SET available_at='1900-01-01' WHERE id=%s", (tid,))
        row = tasks.claim('gateway-test')
        assert row['id'] == tid
        with patch.object(providers, 'generate_ai_image', side_effect=AssertionError('must not submit paid generation')) as generate:
            asyncio.run(worker.execute(row))
            generate.assert_not_called()
        assert tasks.get(tid)['status'] == 'needs_review'


def test_activation_profile_and_internal_checkpoint_are_not_identity_or_media_shortcuts(world, tmp_path):
    from app.services import members
    from app.storage import media
    from app.storage.workspace import workspace_scope
    from fastapi.testclient import TestClient
    from main import app
    from fastapi import HTTPException
    import time
    created = members.create_member(world['operator'], 'activate-http-' + uuid.uuid4().hex, '待激活')
    with TestClient(app) as client:
        result = client.post('/api/auth/activate', json={'token': created['activation_token'], 'password': PASSWORD})
        assert result.status_code == 200, result.text
        assert client.post('/api/auth/activate', json={'token': created['activation_token'], 'password': PASSWORD}).status_code == 400
        assert client.post('/api/auth/login', json={'username': created['member']['username'], 'password': PASSWORD}).status_code == 200
        assert client.get('/api/auth/workspaces').json()['workspaces'] == []
        changed = client.patch('/api/auth/profile', json={'display_name': '新昵称', 'avatar': 'purple'})
        assert changed.json()['member']['id'] == created['member']['id']
        assert client.get('/api/auth/status').json()['member']['display_name'] == '新昵称'
    source = tmp_path / 'supplier-result.json'
    source.write_text('{"private_source":"internal-only"}', encoding='utf-8')
    a = world['a']
    with workspace_scope(a['id']):
        asset = media.publish(source, role='task-result-source')
        with pytest.raises(HTTPException):
            media.browser_url(asset)
        expires = int(time.time()) + 300
        signed = f"/api/media/{asset['id']}/signed?workspace={a['id']}&expires={expires}&signature={media.signature(asset['id'], asset['object_version_id'], expires)}"
    assert world['editor'].get(media.stable_url(asset), headers=headers(a)).status_code == 404
    assert world['editor'].get(signed).status_code == 404
    assert world['editor'].get('/api/media-preview', params={'url': media.stable_url(asset)}, headers=headers(a)).status_code == 404


@pytest.mark.parametrize('kind', ['image', 'webp', 'short-video'])
def test_member_preview_long_paths_concurrency_and_original_integrity(world, tmp_path, monkeypatch, kind):
    import hashlib
    import io
    import shutil
    import subprocess
    from concurrent.futures import ThreadPoolExecutor
    from pathlib import Path
    from PIL import Image
    from app.storage import database, media
    from app.storage.workspace import workspace_scope

    # Match the long, space-qualified keys used by the actual local preview.
    object_root = tmp_path / ('member-preview-objects-' + 'r' * 80)
    monkeypatch.setenv('OBJECT_STORE_ROOT', str(object_root))
    if kind in {'image', 'webp'}:
        buffer = io.BytesIO()
        Image.new('RGB', (480, 270), 'blue').save(buffer, 'WEBP' if kind == 'webp' else 'PNG')
        raw, name, mime = buffer.getvalue(), '原始图片.' + ('webp' if kind == 'webp' else 'png'), 'image/webp' if kind == 'webp' else 'image/png'
    else:
        ffmpeg = shutil.which('ffmpeg')
        assert ffmpeg, 'FFmpeg is required for cloud preview acceptance'
        source = tmp_path / 'short.mp4'
        subprocess.run([ffmpeg, '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
                        'color=c=blue:s=480x270:d=0.1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', str(source)],
                       check=True, capture_output=True, timeout=20)
        raw, name, mime = source.read_bytes(), '短视频.mp4', 'video/mp4'
    editor, viewer, outsider = (world[k] for k in ('editor', 'viewer', 'outsider'))
    space = world['a']['id']
    try:
        uploaded = editor.post('/api/ai/upload', files={'files': (name, raw, mime)}, headers=headers(world['a']))
        assert uploaded.status_code == 200, uploaded.text
        item = uploaded.json()['files'][0]
        with workspace_scope(space):
            original = media.get_asset(item['media_asset_id'])
            assert len(str(object_root / original['object_key'] / original['object_version_id'])) > 260
        params = {'url': item['url'], 'w': 160, 'workspace': space, 'member': world['people'][1]['id']}
        def preview(_):
            response = viewer.get('/api/media-preview', params=params)
            assert response.status_code == 200, response.text[:300]
            assert response.headers['content-type'].startswith('image/')
            with Image.open(io.BytesIO(response.content)) as thumbnail:
                assert thumbnail.size == (160, 90)
                red, green, blue = thumbnail.convert('RGB').getpixel((40, 40))
                assert blue > 220 and red < 30 and green < 30
            return response.content
        with ThreadPoolExecutor(4) as pool:
            previews = list(pool.map(preview, range(8)))
        assert all(value == previews[0] for value in previews)
        with database.connection() as conn:
            rows = conn.execute("SELECT * FROM assets WHERE workspace_id=%s AND parent_asset_id=%s AND role='preview'", (space, original['id'])).fetchall()
        assert len(rows) == 1 and rows[0]['status'] == 'ready'
        assert rows[0]['object_version_id'] and rows[0]['sha256'] == hashlib.sha256(previews[0]).hexdigest()
        with workspace_scope(space):
            assert media.get_asset(original['id']) == original
            assert media.store().path(original['object_key'], original['object_version_id']).read_bytes() == raw
        redirect = viewer.get('/api/media-preview', params=params, follow_redirects=False)
        assert redirect.status_code == 307
        assert viewer.get(redirect.headers['location']).content == previews[0]
        assert editor.get(redirect.headers['location']).status_code in {401, 409}
        assert outsider.get('/api/media-preview', params={**params, 'member': world['people'][2]['id']}).status_code == 403
        assert viewer.get(item['url'], params={'workspace': space, 'member': world['people'][1]['id']}).content == raw
        # Old previews already stored with the missing Windows MIME mapping also render.
        with database.connection() as conn:
            conn.execute("UPDATE assets SET content_type='application/octet-stream' WHERE id=%s", (rows[0]['id'],))
        legacy = viewer.get(redirect.headers['location'])
        assert legacy.status_code == 200 and legacy.content == previews[0]
        assert legacy.headers['content-type'] == 'image/webp'
        assert not list(media.temp_root().iterdir())
    finally:
        # This test alone changes the local store root; don't leave DB rows that
        # later backup tests would try to read from the suite's normal root.
        with database.connection() as conn:
            conn.execute('DELETE FROM assets WHERE workspace_id=%s', (space,))

def test_new_http_request_authenticates_without_previous_canvas_write_proof(world, operator):
    from app.services.member_context import access_scope, current_access
    from app.storage.workspace import workspace_scope
    space = world['a']
    with workspace_scope(space['id']), access_scope(operator, space['id'], ('canvas.edit',), 'canvas.write', 'previous-canvas'):
        previous = current_access.get()
        response = world['editor'].get('/api/config', headers=headers(space))
        assert response.status_code == 200, response.text
        assert world['editor'].get('/api/config', headers=headers(world['b'])).status_code == 403
        assert current_access.get() is previous
