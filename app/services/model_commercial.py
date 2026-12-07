"""Model availability and independent, time-bounded provider discounts."""
from copy import deepcopy
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import re
from fastapi import HTTPException

RESOLUTIONS = {'1k', '2k', '4k', '480p', '720p', '768p', '1080p'}


def image_resolution(request):
    # Same tier boundaries used by APIMART/Gemini adapters; never trust a cheaper client label.
    size = str(request.get('size') or '').strip().lower()
    if size in {'1k', '2k', '4k'}:
        return size
    match = re.fullmatch(r'(\d+)\s*[x×]\s*(\d+)', size)
    if match:
        w, h = map(int, match.groups())
        if min(w, h) <= 0: return ''
        return '4k' if max(w,h)>=3000 or w*h>4500000 else '2k' if max(w,h)>=1800 or w*h>1800000 else '1k'
    if size == 'auto' or re.fullmatch(r'\d+\s*:\s*\d+', size): return '1k'
    return ''


def specification(kind, request):
    return image_resolution(request) if kind == 'image' else str(request.get('resolution') or '').lower()


def policies(value):
    if not isinstance(value, dict) or len(value)>1500: raise ValueError('invalid model policies')
    out = {}
    for key, rule in value.items():
        if not isinstance(key,str) or not re.fullmatch(r'(image|video|chat|audio|model):.{1,180}',key) or not isinstance(rule,dict): raise ValueError('invalid model policy')
        if set(rule)-{'visible','enabled','resolutions','duration_min','duration_max','allowed_durations','input_video_rules'}: raise ValueError('invalid model policy field')
        duration = {}
        if 'duration_min' in rule or 'duration_max' in rule:
            lo, hi = rule.get('duration_min'), rule.get('duration_max')
            if not key.startswith('video:') or type(lo) is not int or type(hi) is not int or not 1 <= lo <= hi:
                raise ValueError('invalid video duration range')
            duration = {'duration_min': lo, 'duration_max': hi}
        if 'allowed_durations' in rule:
            values = rule['allowed_durations']
            if not key.startswith('video:') or not isinstance(values, list) or not values or any(type(n) is not int or n < 1 for n in values):
                raise ValueError('invalid duration choices')
            duration['allowed_durations'] = sorted(set(values))
        if 'input_video_rules' in rule:
            inputs = rule['input_video_rules']
            if not key.startswith('video:') or not isinstance(inputs, dict) or set(inputs) - {'max_count','min_duration','max_duration','total_max_duration'}:
                raise ValueError('invalid input video rules')
            if any(type(n) is not int or n < 0 for n in inputs.values()) or inputs.get('max_duration', float('inf')) < inputs.get('min_duration', 0):
                raise ValueError('invalid input video limits')
            duration['input_video_rules'] = dict(inputs)
        if any(k in rule and not isinstance(rule[k],bool) for k in ('visible','enabled')): raise ValueError('invalid model switch')
        sizes=rule.get('resolutions')
        allowed={'1k','2k','4k'} if key.startswith('image:') else RESOLUTIONS
        if sizes is not None and (not isinstance(sizes,list) or not sizes or any(s not in allowed for s in sizes) or key.startswith(('chat:','audio:','model:'))): raise ValueError('invalid resolutions')
        out[key]={'visible':rule.get('visible',True),'enabled':rule.get('enabled',True),**duration,**({'resolutions':sorted(set(sizes))} if sizes is not None else {})}
    return out


def _discount_scope(row):
    return {key: row[key] for key in ('resolution', 'has_video_input')
            if key in row and row[key] is not None and row[key] != ''}


def _more_specific(a, b):
    a, b = _discount_scope(a), _discount_scope(b)
    return len(a) > len(b) and all(a.get(k) == v for k, v in b.items())


def discounts(value):
    if not isinstance(value,list) or len(value)>1000: raise ValueError('invalid discounts')
    result=[]
    for row in value:
        if not isinstance(row,dict) or set(row)-{'kind','model','rate','effective_from','effective_to','label','resolution','has_video_input'}: raise ValueError('invalid discount')
        kind,model=row.get('kind'),row.get('model')
        if kind not in {'image','video','audio','model'} or not isinstance(model,str) or not model.strip() or len(model)>180: raise ValueError('invalid discount model')
        try:
            rate=Decimal(str(row.get('rate')))
            start,end=int(row.get('effective_from') or 0),int(row.get('effective_to') or 0)
        except (InvalidOperation,TypeError,ValueError): raise ValueError('invalid discount value')
        if not rate.is_finite() or not 0<=rate<=1 or rate.as_tuple().exponent < -6 or start<0 or end<0 or (end and end<=start): raise ValueError('invalid discount range')
        item={'kind':kind,'model':model.strip(),'rate':format(rate,'f'),'effective_from':start,'effective_to':end,'label':str(row.get('label') or '')[:120]}
        resolution = row.get('resolution')
        allowed = {'1k', '2k', '4k'} if kind == 'image' else {'480p', '720p', '768p', '1080p', '2k', '4k'}
        if resolution not in (None, ''):
            if kind in {'audio','model'} or not isinstance(resolution, str) or resolution.lower() not in allowed:
                raise ValueError('invalid discount resolution')
            item['resolution'] = resolution.lower()
        if row.get('has_video_input') is not None:
            if kind != 'video' or not isinstance(row['has_video_input'], bool):
                raise ValueError('invalid discount video input')
            item['has_video_input'] = row['has_video_input']
        for old in result:
            if (old['kind'],old['model']) != (kind,model.strip()): continue
            if start >= (old['effective_to'] or float('inf')) or old['effective_from'] >= (end or float('inf')): continue
            a, b = _discount_scope(old), _discount_scope(item)
            if any(k in b and b[k] != v for k, v in a.items()): continue
            if not (_more_specific(old, item) or _more_specific(item, old)):
                raise ValueError('overlapping discount scopes')
        result.append(item)
    return result


def attach_discount(price, provider, kind, model, at, specification=None):
    if not price: return price
    result=deepcopy(price)
    matches=[r for r in provider.get('model_discounts',[]) if r['kind']==kind and r['model']==model and r['effective_from']<=at and (not r['effective_to'] or at<r['effective_to'])]
    spec = specification if specification is not None else price
    matches = [r for r in matches if all(spec.get(k) == v for k, v in _discount_scope(r).items())]
    winners = [r for r in matches if all(r is other or _more_specific(r, other) for other in matches)]
    if matches and len(winners) != 1: raise ValueError('overlapping discount scopes')
    matches = winners
    # Independent discount is applied on the existing base billing rate, once.
    if matches: result['commercial_discount']=deepcopy(matches[0])
    return result


def amounts(base_micros, price):
    base=Decimal(base_micros)
    rate=Decimal(str((price.get('commercial_discount') or {}).get('rate','1')))
    gross=int(base.quantize(Decimal('1'),rounding=ROUND_HALF_UP))
    net=int((Decimal(gross)*rate).quantize(Decimal('1'),rounding=ROUND_HALF_UP))
    return {'base_amount_micros':gross,'discount_rate':str(rate),'discount_amount_micros':gross-net,'amount_micros':net,
            'discount_snapshot':deepcopy(price.get('commercial_discount'))}


def enforce(provider, kind, request):
    model=str(request.get('model') or '').strip()
    if kind+'_models' in provider and model not in provider[kind+'_models']:
        raise HTTPException(403,{'code':'model_not_available','message':'该模型未在管理员开放的模型列表中。'})
    rule=provider.get('model_policies',{}).get(kind+':'+model,{})
    if rule.get('enabled') is False or rule.get('visible') is False:
        raise HTTPException(403,{'code':'model_not_available','message':'该模型已隐藏或停用，不能提交新任务；历史记录保留。'})
    if 'resolutions' in rule and specification(kind,request) not in rule['resolutions']:
        raise HTTPException(403,{'code':'model_resolution_not_allowed','message':'该模型未开放所选规格，请选择：'+', '.join(rule['resolutions'])})
    spec = provider.get('capabilities', {}).get(model, {}) if kind == 'video' else {}
    image_limit = spec.get('max_ref_images')
    if image_limit is not None and len(request.get('images') or []) > image_limit:
        raise HTTPException(400, f'此视频模型单段最多支持 {image_limit} 张参考图')
    if spec.get('aspect_ratios') and request.get('aspect_ratio') and request['aspect_ratio'] not in spec['aspect_ratios']:
        raise HTTPException(400, '画幅不在模型允许范围：' + ', '.join(spec['aspect_ratios']))
    inputs = spec.get('input_video_rules') or {}
    if inputs.get('max_count') is not None and len(request.get('videos') or []) > inputs['max_count']:
        raise HTTPException(400, '参考视频数量超过模型上限')
    output = spec.get('output_duration')
    if output:
        if request.get('duration') == -1 and spec.get('supports_auto_duration'):
            return
        rule = {**rule, 'duration_min':output['min'], 'duration_max':min(output['max'], (spec.get('duration_max_by_resolution') or {}).get(specification(kind, request), output['max'])), 'allowed_durations':output.get('allowed')}
    if kind == 'video' and rule.get('allowed_durations') and request.get('duration') not in rule['allowed_durations']:
        raise HTTPException(400, '视频时长不在模型允许的档位中')
    if kind == 'video' and 'duration_min' in rule:
        try:
            duration = Decimal(str(request.get('duration', (output or {}).get('default', 5))))
            valid = duration.is_finite() and duration == duration.to_integral_value() and rule['duration_min'] <= duration <= rule['duration_max']
        except (InvalidOperation, ValueError, TypeError):
            valid = False
        if not valid:
            raise HTTPException(400, f"该模型的视频时长须为 {rule['duration_min']}–{rule['duration_max']} 秒的整数，请调整后重试。")


def public_models(provider):
    value=deepcopy(provider)
    for kind in ('image','video','chat','audio','model'):
        value[kind+'_models']=[m for m in value.get(kind+'_models',[]) if all(value.get('model_policies',{}).get(kind+':'+m,{}).get(k,True) for k in ('visible','enabled'))]
    value['capabilities'] = {model: spec for model, spec in value.get('capabilities', {}).items() if model in value['video_models']}
    return value
