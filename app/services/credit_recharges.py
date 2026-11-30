"""Member recharge orders and atomic settlement of confirmed payments."""
from datetime import timedelta
from decimal import Decimal
from uuid import uuid4

from fastapi import HTTPException
from psycopg.errors import UniqueViolation
from psycopg.types.json import Jsonb

from app.services import authorization as az, credit_policy
from app.services.credit_wallet import record_grant
from app.storage.database import connection


def require_member(conn, actor):
    az.active_member(conn, actor)
    if actor.audience != 'workbench':
        az.fail('workbench_entry_required')


def create_recharge_order(actor, paid_amount_cents, channel):
    with az.policy_transaction() as conn:
        require_member(conn, actor)
        if type(paid_amount_cents) is not int or paid_amount_cents <= 0:
            raise HTTPException(400, '实付分数必须为正整数')
        policy = credit_policy.read(conn)
        config = policy['config']
        quote = credit_policy.topup_quote(config, Decimal(paid_amount_cents) / 100)
        if quote['base'] < 1:
            raise HTTPException(400, '金额不足以兑换一个积分')
        days = config.get('giftValidDays')
        snapshot = {key: config[key] for key in ('creditsPerCNY', 'tiers', 'validity')}
        snapshot.update(version=policy['version'], giftValidDays=days, quote=quote)
        return conn.execute("""INSERT INTO credit_recharge_orders
            (order_id,member_id,channel,paid_amount_cents,recharge_credits,gift_credits,gift_valid_days,policy_snapshot)
            VALUES(%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *""",
            ('rco_'+uuid4().hex,actor.member_id,channel,paid_amount_cents,quote['base'],quote['gift'],days,Jsonb(snapshot))).fetchone()


def list_orders(actor, page, page_size):
    with az.policy_transaction() as conn:
        require_member(conn, actor)
        return conn.execute("""SELECT * FROM credit_recharge_orders WHERE member_id=%s
            ORDER BY created_at DESC,order_id DESC LIMIT %s OFFSET %s""",
            (actor.member_id,page_size,(page-1)*page_size)).fetchall()


def fulfill_recharge_order(order_id, channel, channel_trade_no, paid_amount_cents, currency):
    with connection() as conn:
        order = conn.execute('SELECT * FROM credit_recharge_orders WHERE order_id=%s FOR UPDATE', (order_id,)).fetchone()
        if not order:
            raise HTTPException(404, '充值订单不存在')
        if order['status'] == 'CLOSED':
            raise HTTPException(409, '充值订单已关闭')
        if (order['channel'],order['paid_amount_cents'],order['currency']) != (channel,paid_amount_cents,currency):
            raise HTTPException(409, '渠道、实付金额或币种与订单不符')
        if order['status'] == 'PAID':
            if order['channel_trade_no'] != channel_trade_no:
                raise HTTPException(409, '订单已由其他交易支付')
            return order
        try:
            order = conn.execute("""UPDATE credit_recharge_orders SET status='PAID',
                channel_trade_no=%s,paid_at=clock_timestamp() WHERE order_id=%s RETURNING *""",
                (channel_trade_no,order_id)).fetchone()
        except UniqueViolation as error:
            raise HTTPException(409, '交易号已用于其他订单') from error
        record_grant(conn, order['member_id'], source='RECHARGE', category='recharge',
                     amount=order['recharge_credits'], reference=f'order:{order_id}:recharge')
        if order['gift_credits']:
            days = order['gift_valid_days']
            record_grant(conn, order['member_id'], source='RECHARGE_GIFT', category='gift',
                         amount=order['gift_credits'], reference=f'order:{order_id}:gift',
                         expires_at=order['paid_at'] + timedelta(days=days) if days else None)
        return order
