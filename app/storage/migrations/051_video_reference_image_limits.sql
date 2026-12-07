-- Fill missing reference-image limits on existing, identified provider contracts.
-- Administrator-supplied limits and other capability fields take precedence.
WITH limits(channel, model, maximum) AS (VALUES
    ('grsai', 'wan-3.0', 10),
    ('grsai', 'minimax-h3', 9),
    ('grsai', 'agnes-video-2.5', 5),
    ('volcengine', 'doubao-seedance-1-0-lite-t2v-250428', 0),
    ('volcengine', 'doubao-seedance-1-0-lite-i2v-250428', 4),
    ('volcengine', 'doubao-seedance-1-0-pro-250528', 2),
    ('volcengine', 'doubao-seedance-1-5-pro-251215', 2),
    ('volcengine', 'doubao-seedance-2-0-260128', 9),
    ('volcengine', 'doubao-seedance-2-0-fast-260128', 9),
    ('volcengine', 'doubao-seedance-2-0-mini-260615', 9),
    ('volcengine', 'doubao-seedance-2-5-260628', 30)
), updates AS (
    SELECT p.id, jsonb_object_agg(l.model,
        (p.config->'capabilities'->l.model) || jsonb_build_object('max_ref_images', l.maximum)) AS caps
    FROM managed_providers p JOIN limits l ON
        (l.channel='grsai' AND lower(p.config->>'base_url') ~ '^https?://(grsaiapi\.com|grsai\.dakka\.com\.cn)(/|$)')
        OR (l.channel='volcengine' AND p.id='volcengine' AND p.config->>'protocol'='volcengine')
    WHERE p.config->'video_models' ? l.model AND p.config->'capabilities' ? l.model
        AND NOT ((p.config->'capabilities'->l.model) ? 'max_ref_images')
    GROUP BY p.id
)
UPDATE managed_providers p SET config=jsonb_set(p.config,'{capabilities}',(p.config->'capabilities') || updates.caps),
    version=p.version+1, updated_at=clock_timestamp()
FROM updates WHERE updates.id=p.id;
