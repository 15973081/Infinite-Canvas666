import hmac
import os
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from app.services import credit_recharges
from fastapi.responses import JSONResponse
from app.services.credit_wallet import report

router = APIRouter()


@router.get('/api/account/credit-policy')
def my_credit_policy(request: Request):
    from app.services.credit_policy import account_policy
    data = account_policy(request.scope.get('member_principal'))
    return JSONResponse(data, headers={'Cache-Control': 'private, no-store'})


@router.get('/api/account/credits')
def my_credits(request: Request, category: str = Query('', max_length=20),
               page: int = Query(1, ge=1, le=2147483647), page_size: int = Query(25, ge=1, le=100),
               transaction_type: str = Query('', max_length=10)):
    data = report(request.scope.get('member_principal'), category=category, page=page, page_size=page_size, transaction_type=transaction_type)
    return JSONResponse(data, headers={'Cache-Control': 'private, no-store'})

# The manual channel accepts notifications from the trusted payment reconciler.
# X-Recharge-Signature is the hex HMAC-SHA256 of the exact request bytes.
class RechargeOrder(BaseModel):
    model_config = ConfigDict(extra='forbid')
    channel: Literal['manual'] = 'manual'
    paid_amount_cents: int = Field(strict=True, gt=0, le=100_000_000)


class PaidNotification(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)
    order_id: str = Field(min_length=1, max_length=80)
    status: Literal['PAID']
    channel_trade_no: str = Field(min_length=1, max_length=160)
    paid_amount_cents: int = Field(strict=True, gt=0)
    currency: Literal['CNY']


def verify_manual(body, signature):
    key = os.environ.get('CREDIT_RECHARGE_MANUAL_SECRET')
    if not key:
        raise HTTPException(503, '人工收款回调尚未配置')
    expected = hmac.digest(key.encode(), body, 'sha256').hex()
    if not hmac.compare_digest(expected.encode(), signature.encode()):
        raise HTTPException(403, '支付回调签名无效')


CALLBACK_VERIFIERS = {'manual': verify_manual}


@router.post('/api/account/recharges', status_code=201)
def create_order(payload: RechargeOrder, request: Request):
    return credit_recharges.create_recharge_order(request.scope.get('member_principal'),
                                                  payload.paid_amount_cents, payload.channel)


@router.get('/api/account/recharges')
def orders(request: Request, response: Response, page: int = Query(1, ge=1, le=2147483647),
           page_size: int = Query(25, ge=1, le=100)):
    response.headers['Cache-Control'] = 'private, no-store'
    return {'orders': credit_recharges.list_orders(request.scope.get('member_principal'), page, page_size),
            'page': page, 'page_size': page_size}


@router.post('/api/payments/callback/{channel}')
async def paid(channel: str, payload: PaidNotification, request: Request):
    verify = CALLBACK_VERIFIERS.get(channel)
    if verify is None:
        raise HTTPException(404, '未接入此支付渠道')
    verify(await request.body(), request.headers.get('X-Recharge-Signature', ''))
    order = await run_in_threadpool(credit_recharges.fulfill_recharge_order, payload.order_id, channel,
                                    payload.channel_trade_no, payload.paid_amount_cents, payload.currency)
    return {'order_id': order['order_id'], 'status': order['status'], 'paid_at': order['paid_at'],
            'recharge_credits': order['recharge_credits'], 'gift_credits': order['gift_credits']}
