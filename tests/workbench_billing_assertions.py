FORBIDDEN = set('''existing_amount incoming_amount volcengine_video_pricing model_prices model_discounts billing_price video_pricing cost _ledger_cost
    amount_micros base_amount_micros discount_amount_micros estimated_micros currency
    unit_price input_price cached_input_price output_price discount_rate discount_snapshot
    price_effective_from cost_status cost_reason'''.split())


def assert_credit_only(value, path='$'):
    if isinstance(value, dict):
        assert not (FORBIDDEN & value.keys()), (path, FORBIDDEN & value.keys())
        for key, item in value.items():
            assert_credit_only(item, f'{path}.{key}')
    elif isinstance(value, list):
        for index, item in enumerate(value):
            assert_credit_only(item, f'{path}[{index}]')
