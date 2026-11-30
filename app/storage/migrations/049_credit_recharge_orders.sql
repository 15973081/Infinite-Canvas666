CREATE TABLE canvas_cloud.credit_recharge_orders (
    order_id text PRIMARY KEY,
    member_id text NOT NULL REFERENCES canvas_cloud.members(id),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PAID','CLOSED')),
    channel text NOT NULL CHECK (length(channel) > 0),
    channel_trade_no text UNIQUE CHECK (length(trim(channel_trade_no)) BETWEEN 1 AND 160),
    paid_amount_cents bigint NOT NULL CHECK (paid_amount_cents > 0),
    currency text NOT NULL DEFAULT 'CNY',
    recharge_credits bigint NOT NULL CHECK (recharge_credits > 0),
    gift_credits bigint NOT NULL DEFAULT 0 CHECK (gift_credits >= 0),
    gift_valid_days integer CHECK (gift_valid_days > 0),
    policy_snapshot jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    paid_at timestamptz,
    closed_at timestamptz,
    CHECK ((status='PAID') = (paid_at IS NOT NULL)),
    CHECK ((status='PAID') = (channel_trade_no IS NOT NULL)),
    CHECK ((status='CLOSED') = (closed_at IS NOT NULL))
);
CREATE INDEX credit_recharge_orders_member_created_idx ON canvas_cloud.credit_recharge_orders
    (member_id, created_at DESC, order_id DESC);
