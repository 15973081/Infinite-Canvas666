import hmac
import json
import os
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from app.services import credit_policy
from app.storage.database import connection
from test_cloud_member_gateway import operator, world

pytestmark = pytest.mark.skipif(os.getenv('CLOUD_INTEGRATION_TEST') != '1', reason='Use tools/cloud_test.py')


def create(world, cents):
    response = world['editor'].post('/api/account/recharges', json={'paid_amount_cents': cents})
    assert response.status_code == 201, response.text
    return response.json()


def notify(client, order, trade, *, cents=None, key=b'test-secret'):
    body = json.dumps({'order_id':order['order_id'], 'channel_trade_no':trade, 'status':'PAID',
                       'currency':'CNY', 'paid_amount_cents':cents or order['paid_amount_cents']}).encode()
    return client.post('/api/payments/callback/manual', content=body, headers={
        'Content-Type':'application/json','X-Recharge-Signature':hmac.digest(key,body,'sha256').hex()})


@pytest.mark.parametrize('cents,base,gift', [(125,18,0),(6900,1035,155)])
def test_recharge_signed_concurrent_settlement_and_expiry(world, monkeypatch, cents, base, gift):
    from main import app
    config = credit_policy.defaults()
    config['giftValidDays'] = 3
    monkeypatch.setattr(credit_policy, 'read', lambda conn: {'version':7,'config':config})
    monkeypatch.setenv('CREDIT_RECHARGE_MANUAL_SECRET', 'test-secret')
    order = create(world,cents)
    assert order['status']=='PENDING' and order['policy_snapshot']['version']==7
    config.update(creditsPerCNY=50,giftValidDays=1)
    trade = uuid4().hex
    with TestClient(app) as callback:
        assert notify(callback,order,trade,key=b'invalid').status_code==403
        assert notify(callback,order,trade,cents=cents+1).status_code==409
        with ThreadPoolExecutor(max_workers=4) as pool:
            responses=list(pool.map(lambda _:notify(callback,order,trade),range(4)))
        assert all(r.status_code==200 for r in responses), [r.text for r in responses]
        assert all(r.json()==responses[0].json() for r in responses)
        assert notify(callback,order,uuid4().hex).status_code==409
        another=create(world,cents)
        assert notify(callback,another,trade).status_code==409
        with connection() as conn:
            conn.execute("UPDATE credit_recharge_orders SET status='CLOSED',closed_at=now() WHERE order_id=%s AND status='PENDING'",(another['order_id'],))
        assert notify(callback,another,uuid4().hex).status_code==409
    assert world['viewer'].get('/api/account/recharges').json()['orders']==[]
    rows=world['editor'].get('/api/account/recharges').json()['orders']
    assert [r['status'] for r in rows]==['CLOSED','PAID']
    member=world['people'][0]['id']
    with connection() as conn:
        grants=conn.execute("SELECT g.*,o.paid_at FROM credit_grants g JOIN credit_recharge_orders o ON o.order_id=%s WHERE g.member_id=%s ORDER BY g.category DESC",(order['order_id'],member)).fetchall()
        assert len(grants)==(2 if gift else 1)
        assert (grants[0]['source'],grants[0]['amount'],grants[0]['expires_at'])==('RECHARGE',base,None)
        if gift:
            assert (grants[1]['source'],grants[1]['amount'],grants[1]['expires_at'])==('RECHARGE_GIFT',gift,grants[1]['paid_at']+timedelta(days=3))
            conn.execute("UPDATE credit_grants SET expires_at=now() WHERE id=%s",(grants[1]['id'],))
    report=world['editor'].get('/api/account/credits').json()
    assert int(report['wallet']['availableBalance'])==base
    assert sorted(r['type'] for r in report['entries'])==(['ADD','ADD','EXPIRE'] if gift else ['ADD'])


def test_recharge_gift_failure_rolls_back_payment_and_principal(world, monkeypatch):
    from app.services import credit_recharges
    order = create(world,6900)
    original = credit_recharges.record_grant
    def fail_gift(conn, member_id, **kwargs):
        if kwargs['source'] == 'RECHARGE_GIFT':
            raise ValueError('gift failed')
        return original(conn, member_id, **kwargs)
    trade = uuid4().hex
    with monkeypatch.context() as change:
        change.setattr(credit_recharges, 'record_grant', fail_gift)
        with pytest.raises(ValueError, match='gift failed'):
            credit_recharges.fulfill_recharge_order(order['order_id'],'manual',trade,6900,'CNY')
    with connection() as conn:
        row = conn.execute('SELECT status,paid_at,channel_trade_no FROM credit_recharge_orders WHERE order_id=%s',(order['order_id'],)).fetchone()
        assert row == {'status':'PENDING','paid_at':None,'channel_trade_no':None}
        assert not conn.execute('SELECT id FROM credit_grants WHERE member_id=%s',(order['member_id'],)).fetchone()
    assert credit_recharges.fulfill_recharge_order(order['order_id'],'manual',trade,6900,'CNY')['status']=='PAID'
