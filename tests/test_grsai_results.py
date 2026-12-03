import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import HTTPException

from app.services import media


@pytest.mark.parametrize("http_status", [200, 400])
@pytest.mark.parametrize("state", ["failed", "violation"])
def test_grsai_terminal_error(monkeypatch, http_status, state):
    monkeypatch.setattr(media, "api_headers", lambda **_: {"Authorization": "Bearer test"})
    task_id = "14-test"
    def handler(request):
        assert request.headers["authorization"] == "Bearer test"
        assert request.method == "GET" and request.url.path == "/v1/api/result"
        assert request.url.params["id"] == task_id
        return httpx.Response(http_status, json={"id": task_id, "status": state, "error": "upstream reason"})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            with pytest.raises(HTTPException) as error:
                await media.fetch_image_task_payload(client, task_id, {"base_url": "https://grsaiapi.com/v1"})
            receipt = error.value.media_failure
            assert (receipt["error_code"], receipt["error_message"], receipt["provider_task_id"]) == (state, "upstream reason", task_id)
            assert receipt["failure_stage"] == "async_failed"
    asyncio.run(run())


def test_grsai_running_waits_for_final_results(monkeypatch):
    provider = {"base_url": "https://grsai.dakka.com.cn"}
    monkeypatch.setattr(media, "api_headers", lambda **_: {})
    monkeypatch.setattr(media.asyncio, "sleep", AsyncMock())
    replies = iter([{"status": "running", "progress": 75, "results": [{"url": "https://example.test/preview.mp4"}]},
                    {"status": "succeeded", "results": [{"url": "https://example.test/final.mp4"}]}])
    progress = []
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(
                lambda _: httpx.Response(200, json={"id": "14-test", **next(replies)}))) as client:
            raw = await media.wait_for_video_task(client, provider, "14-test", on_progress=progress.append)
            assert media.video_output_urls(raw) == ["https://example.test/final.mp4"]
            assert progress == [75]
    asyncio.run(run())


def test_settlement_uses_reported_seconds_instead_of_container_ceiling(monkeypatch):
    from app.services import credit_wallet, media_credits
    from unittest.mock import Mock
    rule = dict(modelCode='GRSAI_WAN_3_0', enabled=True, billingType='TASK_PARAMS',
                discountType='NONE', pricingConfig=dict(isPerSecond=True, selectedParams=['resolution'],
                combinationPrices={'480P': 2.475}))
    snapshot = dict(rule=rule, input=dict(model_code=rule['modelCode'], params={'resolution':'480P','duration':12}), quoted_at=1)
    result = dict(videos=['/output/v.mp4'], duration_seconds=13, raw={'usage':{'duration':12}})
    row = dict(kind='video', status='succeeded', id='task', result=result)
    conn = Mock()
    conn.execute.return_value.fetchone.side_effect = [dict(id='hold', frozen_credits=30, quote_snapshot=snapshot), row]
    settle = Mock()
    monkeypatch.setattr(credit_wallet, 'settle_credits', settle)
    assert media_credits.settle(conn, row)['status'] == 'succeeded'
    assert settle.call_args.args == (conn, 'hold', 30)
    assert result['duration_seconds'] == 13
    assert media_credits.settlement_duration(snapshot, dict(duration_seconds=13)) is None
