import httpx
from fastapi import HTTPException
from app.services.media_failure import failure_receipt, polling_error


def test_image_submit_rejection_keeps_provider_reason_after_translation():
    request = httpx.Request("POST", "https://mock.invalid/images")
    response = httpx.Response(400, request=request, headers={"x-request-id":"req-img"},
                              json={"error":{"code":"InvalidParameter.DownloadFailed","message":"Reference unavailable"}})
    try:
        response.raise_for_status()
    except httpx.HTTPStatusError as error:
        exc = HTTPException(400, "图片请求被拒绝")
        exc.__cause__ = error
    f = failure_receipt(exc, "submit_rejected")
    assert (f["error_code"], f["error_message"], f["request_id"], f["retryable"]) == (
        "InvalidParameter.DownloadFailed","Reference unavailable","req-img",False)


def test_async_video_failure_keeps_both_ids_and_does_not_retry_policy():
    f = polling_error({"data":{"error":{"code":"PolicyViolation","message":"copyright restriction",
                                        "request_id":"req-video"}}},"up-video","审核失败").media_failure
    assert (f["failure_stage"],f["provider_task_id"],f["request_id"],f["retryable"]) == (
        "async_failed","up-video","req-video",False)


def test_persist_failure_keeps_checkpoint_stage():
    f = failure_receipt(httpx.ReadTimeout("download timed out"), "persist_failed","up-1")
    assert f["failure_stage"] == "persist_failed" and f["retryable"] and f["provider_task_id"] == "up-1"


def test_video_poll_rejected_response_preserves_header_trace(monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from app.services import media
    async def check():
        def respond(request):
            return httpx.Response(200, headers={"x-request-id": "req-v"}, json={
                "status":"rejected", "error":{"code":"PolicyViolation","message":"审核拒绝"}})
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            try:
                await media.wait_for_video_task(client, {}, "provider-job")
            except HTTPException as exc:
                return exc.media_failure
    monkeypatch.setattr(media, "video_api_root", lambda provider:"https://mock.invalid")
    monkeypatch.setattr(media, "video_task_url_candidates", lambda *args:["https://mock.invalid/status"])
    monkeypatch.setattr(media, "api_headers", lambda **kwargs:{})
    monkeypatch.setattr(media.asyncio, "sleep", AsyncMock())
    failure = asyncio.run(check())
    assert (failure["error_code"], failure["error_message"], failure["request_id"], failure["provider_task_id"]) == (
        "PolicyViolation", "审核拒绝", "req-v", "provider-job")
