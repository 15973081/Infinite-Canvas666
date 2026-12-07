"""Video contracts carried by a managed provider's model catalogue."""
import re
from copy import deepcopy

from pydantic import AliasChoices, BaseModel, ConfigDict, Field, model_validator
from psycopg.types.json import Jsonb


def seedance_reference_limits(model, spec):
    name = model.lower().replace('_', '-').replace('.', '-')
    if 'seedance-2-5-flash' in name:
        images, videos, audios = 10, 5, 5
    elif 'seedance-2-5' in name:
        images, videos, audios = 30, 10, 10
    else:
        images, videos, audios = 9, 3, 3
    def capped(value, maximum):
        return maximum if value is None else min(value, maximum)
    return (capped(spec.get('max_ref_images'), images),
            capped((spec.get('input_video_rules') or {}).get('max_count'), videos), audios)


def seedance_catalog(provider):
    caps = dict(provider.get('capabilities') or {})
    for model in provider.get('video_models', []):
        name = model.lower().replace('_', '-').replace('.', '-')
        if 'seedance-2-5' not in name and 'seedance-2-0' not in name:
            continue
        spec = caps.get(model) or {}
        images, videos, audios = seedance_reference_limits(model, spec)
        caps[model] = {**spec, 'max_ref_images': images, 'max_ref_audios': audios,
                       'input_video_rules': {**(spec.get('input_video_rules') or {}), 'max_count': videos}}
    return caps


class ContractFields(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class OutputDuration(ContractFields):
    min: int = Field(gt=0)
    max: int = Field(gt=0)
    default: int = Field(gt=0)
    allowed: list[int] | None = Field(default=None, validation_alias=AliasChoices('allowed','allowed_durations'))

    @model_validator(mode='after')
    def check_range(self):
        if not self.min <= self.default <= self.max:
            raise ValueError('default duration outside model range')
        if self.allowed is not None and (self.default not in self.allowed or any(not self.min <= n <= self.max for n in self.allowed)):
            raise ValueError('invalid duration stops')
        return self


class VideoInputs(ContractFields):
    max_count: int | None = Field(None, ge=0)
    min_duration: float | None = Field(None, ge=0)
    max_duration: float | None = Field(None, gt=0)
    total_max_duration: float | None = Field(None, gt=0)

    @model_validator(mode='after')
    def check_range(self):
        if self.min_duration is not None and self.max_duration is not None and self.min_duration > self.max_duration:
            raise ValueError('invalid reference duration range')
        return self


class Capability(ContractFields):
    output_duration: OutputDuration | None = None
    duration_max_by_resolution: dict[str, int] | None = None
    input_video_rules: VideoInputs | None = None
    max_ref_images: int | None = Field(None, ge=0)
    supports_multi_image_reference: bool | None = None
    aspect_ratios: list[str] | None = None
    edit_input_min_duration: float | None = Field(None, gt=0)
    supports_auto_duration: bool = False
    aliases: list[str] | None = None


def merge(current, patch, source):
    """Apply only fields reported by the source; manual model contracts stay authoritative."""
    if not isinstance(patch, dict):
        raise ValueError('invalid capability fields')
    if current.get('source') == 'admin_override' and source != 'admin_override':
        return current
    def overlay(target, fields):
        for key, value in fields.items():
            if key in ('output_duration', 'input_video_rules') and isinstance(value, dict):
                target[key] = {**(target.get(key) or {}), **value}
            elif key not in ('source', 'learned'):
                target[key] = deepcopy(value)
    learned = deepcopy(current.get('learned', {}))
    spec = {}
    overlay(spec, current)
    overlay(spec, patch)
    if source == 'learned_from_gateway':
        overlay(learned, patch)
    elif source == 'synced' and learned:
        overlay(spec, learned)
        source = 'learned_from_gateway'
    elif source == 'admin_override':
        learned = {}
    output = spec.get('output_duration')
    if output and source != 'admin_override':
        if 'allowed_durations' in output:
            output['allowed'] = output.pop('allowed_durations')
        if 'min' not in output or 'max' not in output:
            raise ValueError('incomplete output duration bounds')
        if output.get('allowed'):
            output['allowed'] = [n for n in output['allowed'] if output['min'] <= n <= output['max']]
        default = max(output['min'], min(output['max'], output.get('default', output['min'])))
        output['default'] = min(output['allowed'], key=lambda n: (abs(n-default), n)) if output.get('allowed') else default
    result = {**Capability.model_validate(spec).model_dump(exclude_unset=True), 'source': source}
    if learned:
        result['learned'] = learned
    return result


def discover(item):
    if not isinstance(item, dict):
        return {}
    patch = dict(item['capabilities']) if isinstance(item.get('capabilities'), dict) else {}
    schema = item.get('parameters') or item.get('input_schema') or item.get('schema') or {}
    props = schema.get('properties', {}) if isinstance(schema, dict) else {}
    if not isinstance(props, dict):
        return {}
    duration = props.get('duration')
    if isinstance(duration, dict):
        limits = {dst: duration[src] for src, dst in [('minimum','min'),('maximum','max'),('default','default'),('enum','allowed')] if src in duration}
        if isinstance(limits.get('allowed'), list) and limits['allowed'] and all(type(v) is int and v > 0 for v in limits['allowed']):
            limits.setdefault('min', min(limits['allowed']))
            limits.setdefault('max', max(limits['allowed']))
        if limits:
            patch.setdefault('output_duration', limits)
    aspect = props.get('aspect_ratio')
    if isinstance(aspect, dict) and aspect.get('enum'):
        patch.setdefault('aspect_ratios', aspect['enum'])
    images = props.get('reference_images') or props.get('images')
    if isinstance(images, dict) and 'maxItems' in images:
        patch.setdefault('max_ref_images', images['maxItems'])
    videos = props.get('reference_videos') or props.get('videos')
    if isinstance(videos, dict):
        inputs = {dst: videos[src] for src, dst in [('maxItems','max_count'),('min_input_duration','min_duration'),
                  ('max_input_duration','max_duration'),('max_total_input_duration','total_max_duration')] if src in videos}
        items = videos.get('items')
        if isinstance(items, dict) and isinstance(items.get('properties'), dict):
            physical = items['properties'].get('duration', {})
            if isinstance(physical, dict):
                inputs.update({dst:physical[src] for src,dst in [('minimum','min_duration'),('maximum','max_duration')] if src in physical})
        if inputs:
            patch.setdefault('input_video_rules', inputs)
    if not patch:
        return {}
    try:
        return merge({}, patch, 'synced')
    except (ValueError, TypeError):
        return {}


_RANGE = r'(\d+(?:\.\d+)?)\s*(?:s(?:econds?)?|秒)?\s*(?:[-–~～至,]|to\b|and\b)\s*(\d+(?:\.\d+)?)'


def rejection(message):
    """Only explicit limits from a gateway rejection are reusable."""
    patch = {}
    for clause in re.split(r'[;；\n。]', str(message)[:4000].lower()):
        interval = re.search(_RANGE, clause)
        refs = re.search(r'(reference|input)\s+videos?|参考视频|输入视频', clause)
        if re.search(r'aspect.?ratio|画幅', clause):
            options = re.search(r'(?:allowed(?: aspect ratios?)?|supported (?:aspect )?ratios?|must be (?:one of|either)|允许(?:的画幅)?|仅支持)\s*[:：]?(.+)', clause)
            if options:
                ratios = re.findall(r'\d+:\d+|\badaptive\b', re.split(r'\b(?:got|received)\b', options[1])[0])
                if ratios:
                    patch['aspect_ratios'] = list(dict.fromkeys(ratios))
        elif refs:
            rules = patch.setdefault('input_video_rules', {})
            maximum = re.search(r'(?:at most|maximum(?: of)?|must not exceed|<=|最多|不超过|不得超过|上限)\s*[:为]?\s*(\d+(?:\.\d+)?)', clause)
            minimum = re.search(r'(?:at least|minimum(?: of)?|>=|不少于|下限)\s*[:为]?\s*(\d+(?:\.\d+)?)', clause)
            if re.search(r'total|总时长', clause):
                if maximum:
                    rules['total_max_duration'] = float(maximum[1])
            elif re.search(r'duration|seconds|时长|秒', clause):
                if interval:
                    rules.update(min_duration=float(interval[1]), max_duration=float(interval[2]))
                elif maximum:
                    rules['max_duration'] = float(maximum[1])
                elif minimum:
                    rules['min_duration'] = float(minimum[1])
            elif maximum and float(maximum[1]).is_integer():
                rules['max_count'] = int(float(maximum[1]))
            if not rules:
                del patch['input_video_rules']
        elif re.search(r'output duration|\bduration\b|输出时长', clause) and re.search(r'one of|allowed values|允许档位', clause) and (stops := re.search(r'\[([0-9, ]+)\]',clause)):
            values = [int(n.strip()) for n in stops[1].split(',') if n.strip()]
            if values and min(values)>0:
                patch['output_duration'] = {'min':min(values),'max':max(values),'allowed':sorted(set(values))}
        elif interval and re.search(r'\bduration\b|输出时长|视频时长', clause) and not re.search(r'audio|音频',clause):
            lo, hi = map(float, interval.groups())
            if lo.is_integer() and hi.is_integer() and 0 < lo <= hi:
                patch['output_duration'] = {'min': int(lo), 'max': int(hi)}
    return patch


def gateway_message(response):
    try:
        body = response.json()
    except ValueError:
        return response.text
    if isinstance(body, dict):
        detail = body.get('error') or body.get('detail') or body
        if isinstance(detail, dict):
            return detail.get('message', '')
        if isinstance(detail, str):
            return detail
    return ''


def learn(conn, task, message):
    if task['kind'] != 'video':
        return
    patch = rejection(message)
    if not patch:
        return
    row = conn.execute('SELECT * FROM managed_providers WHERE id=%s FOR UPDATE', (task['provider_id'],)).fetchone()
    if not row or task['model'] not in row['config'].get('video_models', []):
        return
    from app.services.provider_control import binding
    if task['provider_account_ref'] and task['provider_account_ref'] != binding(row):
        return
    caps = dict(row['config'].get('capabilities', {}))
    previous = caps.get(task['model'], {})
    try:
        updated = merge(previous, patch, 'learned_from_gateway')
    except (ValueError, TypeError):
        return
    if updated != previous:
        caps[task['model']] = updated
        conn.execute("UPDATE managed_providers SET config=jsonb_set(config,'{capabilities}',%s),version=version+1,updated_at=clock_timestamp() WHERE id=%s", (Jsonb(caps), row['id']))
