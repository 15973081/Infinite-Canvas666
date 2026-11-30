from app.services.canvas_batch import estimate


def test_unmapped_model_with_supplier_price_has_no_credit_estimate():
    provider = {'id': 'unmapped', 'model_prices': [{'model': 'm', 'unit_price': '.5'}]}
    for kind in ('image', 'video', 'audio', 'llm', 'model'):
        assert estimate(None, {}, kind, {'provider_id':provider['id'], 'model':'m'}) == {'status': 'unknown'}
