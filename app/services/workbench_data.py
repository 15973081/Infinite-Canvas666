"""Public representation of generated artifacts, including historical price snapshots."""
from starlette.responses import JSONResponse


PRIVATE_FIELDS = frozenset({
    'existing_amount','incoming_amount','volcengine_video_pricing','billing_price','video_pricing','billing_basis_at','model_prices','model_discounts','cost','_ledger_cost',
    'amount_micros','base_amount_micros','discount_amount_micros','estimated_micros','currency',
    'input_price','output_price','cached_input_price','unit_price','discount_rate','discount_snapshot',
    'commercial_discount','list_price','discount','discounts','price_basis_at','price_snapshot','price_effective_from','price_effective_to','price_version','price_source',
    'cost_status','cost_reason','upstream_inference_cost','cost_details','billing_type','billing_source',
    'official_prices','custom_prices','cost_json'
})


def public_data(value):
    if isinstance(value, dict):
        result = {key: public_data(item) for key, item in value.items() if key not in PRIVATE_FIELDS}
        if value.get('role') == 'assistant' and 'raw_usage' in result:
            result['token_usage'] = token_usage(result.pop('raw_usage'))
        return result
    if isinstance(value, list):
        return [public_data(item) for item in value]
    return value


def token_usage(raw):
    from app.services.chat_billing import usage_counts
    counts = usage_counts(raw)
    if counts is None and isinstance(raw, dict) and type(raw.get('total_tokens')) is int:
        return {'total_tokens': raw['total_tokens']}
    return counts


class WorkbenchJSONResponse(JSONResponse):
    def render(self, content):
        return super().render(public_data(content))
