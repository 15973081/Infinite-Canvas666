-- Seed the existing catalogue. Future models acquire contracts through discovery or administration.
WITH seeds AS (
    SELECT key AS model, value AS spec FROM jsonb_each($seed$
{
  "doubao-seedance-1-0-lite-i2v-250428": {
    "output_duration": {
      "min": 2,
      "max": 12,
      "default": 5,
      "allowed": null
    },
    "input_video_rules": {
      "max_count": 0,
      "min_duration": null,
      "max_duration": null,
      "total_max_duration": null
    },
    "supports_auto_duration": false,
    "edit_input_min_duration": null,
    "source": "migration"
  },
  "doubao-seedance-1-0-lite-t2v-250428": {
    "output_duration": {
      "min": 2,
      "max": 12,
      "default": 5,
      "allowed": null
    },
    "input_video_rules": {
      "max_count": 0,
      "min_duration": null,
      "max_duration": null,
      "total_max_duration": null
    },
    "supports_auto_duration": false,
    "edit_input_min_duration": null,
    "source": "migration"
  },
  "doubao-seedance-1-0-pro-250528": {
    "output_duration": {
      "min": 2,
      "max": 12,
      "default": 5,
      "allowed": null
    },
    "input_video_rules": {
      "max_count": 0,
      "min_duration": null,
      "max_duration": null,
      "total_max_duration": null
    },
    "supports_auto_duration": false,
    "edit_input_min_duration": null,
    "source": "migration"
  },
  "doubao-seedance-1-5-pro-251215": {
    "output_duration": {
      "min": 4,
      "max": 12,
      "default": 5,
      "allowed": null
    },
    "input_video_rules": {
      "max_count": 0,
      "min_duration": null,
      "max_duration": null,
      "total_max_duration": null
    },
    "supports_auto_duration": true,
    "edit_input_min_duration": null,
    "source": "migration"
  },
  "doubao-seedance-2-0-260128": {
    "output_duration": {
      "min": 4,
      "max": 15,
      "default": 5,
      "allowed": null
    },
    "input_video_rules": {
      "max_count": 3,
      "min_duration": 2,
      "max_duration": 15,
      "total_max_duration": 15
    },
    "supports_auto_duration": true,
    "edit_input_min_duration": null,
    "source": "migration"
  },
  "doubao-seedance-2-0-fast-260128": {
    "output_duration": {
      "min": 4,
      "max": 15,
      "default": 5,
      "allowed": null
    },
    "input_video_rules": {
      "max_count": 3,
      "min_duration": 2,
      "max_duration": 15,
      "total_max_duration": 15
    },
    "supports_auto_duration": true,
    "edit_input_min_duration": null,
    "source": "migration"
  },
  "doubao-seedance-2-0-mini-260615": {
    "output_duration": {
      "min": 4,
      "max": 15,
      "default": 5,
      "allowed": null
    },
    "input_video_rules": {
      "max_count": 3,
      "min_duration": 2,
      "max_duration": 15,
      "total_max_duration": 15
    },
    "supports_auto_duration": true,
    "edit_input_min_duration": null,
    "source": "migration"
  },
  "doubao-seedance-2-5-260628": {
    "output_duration": {
      "min": 4,
      "max": 30,
      "default": 5,
      "allowed": null
    },
    "input_video_rules": {
      "max_count": 10,
      "min_duration": 2,
      "max_duration": 30,
      "total_max_duration": 30
    },
    "supports_auto_duration": true,
    "edit_input_min_duration": 4,
    "source": "migration"
  }
}
$seed$::jsonb)
), models AS (
    SELECT p.id, m.model, s.spec, p.config->'model_policies'->('video:' || m.model) AS policy
    FROM managed_providers p CROSS JOIN LATERAL jsonb_array_elements_text(p.config->'video_models') m(model)
    LEFT JOIN seeds s ON s.model=m.model
), additions AS (
    SELECT id, jsonb_object_agg(model, CASE WHEN policy ? 'duration_min' THEN
        coalesce(spec,'{}'::jsonb) || jsonb_build_object('source','admin_override','output_duration',
          jsonb_build_object('min',policy->'duration_min','max',policy->'duration_max','default',
          greatest((policy->>'duration_min')::int, least(5,(policy->>'duration_max')::int)), 'allowed',policy->'allowed_durations'))
        ELSE spec END) AS caps FROM models WHERE spec IS NOT NULL OR policy ? 'duration_min' GROUP BY id
)
UPDATE managed_providers p SET config=jsonb_set(p.config,'{capabilities}',a.caps || coalesce(p.config->'capabilities','{}'::jsonb)),version=version+1
FROM additions a WHERE p.id=a.id;
