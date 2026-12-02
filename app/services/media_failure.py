"""Failure receipts for canvas image and video tasks."""
import re

import httpx
from fastapi import HTTPException


def failure_receipt(exc, stage, upstream_id=None, payload=None):
    detail = getattr(exc, "detail", None) or str(exc)
    response = None
    cause = exc
    network_error = False
    visited = set()
    while cause and id(cause) not in visited:
        visited.add(id(cause))
        network_error |= isinstance(cause, httpx.TransportError)
        if isinstance(cause, httpx.HTTPStatusError):
            response = cause.response
            break
        parent = cause.__cause__ or cause.__context__
        if parent is cause:
            break
        cause = parent
    if response is not None and payload is None:
        try:
            payload = response.json()
        except ValueError:
            pass
    data = payload if isinstance(payload, dict) else detail if isinstance(detail, dict) else {}
    nested = data.get("data")
    body = nested if isinstance(nested, dict) else data
    meta = data.get("ResponseMetadata") or {}
    if not isinstance(meta, dict):
        meta = {}
    error = body.get("error") or meta.get("Error") or body
    fields = error if isinstance(error, dict) else {}
    message = str(fields.get("message") or fields.get("Message") or body.get("fail_reason") or body.get("error_message") or
                  (error if isinstance(error, str) else None) or detail)
    status = response.status_code if response is not None else getattr(exc, "status_code", None)
    code = fields.get("code") or fields.get("Code") or body.get("error_code") or data.get("error_code")
    request_id = fields.get("request_id") or body.get("request_id") or data.get("request_id") or meta.get("RequestId")
    if response is not None:
        request_id = request_id or response.headers.get("x-request-id") or response.headers.get("x-tt-logid")
    if not request_id:
        match = re.search(r"request[ _-]?id\s*[:=]\s*([\w.-]+)", message, re.I)
        request_id = match.group(1) if match else None
    transient = status in {408, 429, 503, 504} or bool(re.search(r"timeout|timed.out|throttl|ratelimit|rate.limit|超时|限流", str(code or "")+" "+message,re.I)) or network_error
    if re.search(r"policyviolation|sensitivecontent|invalidparameter|copyright", str(code or ""), re.I):
        transient = False
    return {"error_code": str(code or (f"HTTP_{status}" if status else stage.upper())),
            "error_message": message, "failure_stage": stage, "provider_task_id": upstream_id or None,
            "request_id": request_id, "retryable": transient, "refunded_credits": None}


def polling_error(raw, task_id, reason, headers=None):
    exc = HTTPException(502, detail=reason)
    exc.media_failure = failure_receipt(exc, "async_failed", task_id, raw)
    if not exc.media_failure["request_id"] and headers:
        exc.media_failure["request_id"] = headers.get("x-request-id") or headers.get("x-tt-logid")
    return exc
