-- =============================================================================
-- 007_agent_seed — agent permissions and the SONIC OS specialist catalogue.
--
-- Operational in Module 02: overseer, market_scout, ar_director.
-- The other 12 are registered INACTIVE until their underlying services exist;
-- the orchestrator refuses to schedule inactive agents.
--
-- Agent behaviour that is security-relevant (prompt-injection boundary,
-- output envelope, tool protocol) is NOT stored here; it is enforced in code
-- (apps/api/src/modules/agents/prompting.ts) so a catalogue row cannot weaken it.
-- =============================================================================

-- ----------------------------------------------------------- permissions ---
INSERT INTO permissions (key, description) VALUES
  ('agents:read',      'View the agent registry and agent runs'),
  ('agents:run',       'Start agent runs and cancel your own runs'),
  ('agents:manage',    'Cancel any run and manage agent configuration'),
  ('approvals:decide', 'Approve or reject agent approval requests'),
  ('budgets:read',     'View agent budgets, reservations and model usage'),
  ('budgets:manage',   'Change agent budget limits'),
  ('agent_logs:read',  'View agent execution logs and workflow evidence')
ON CONFLICT (key) DO NOTHING;

-- Separation of duties: admins run and manage agents but cannot approve spend
-- or change budgets; managers approve; only owners change budget limits.
INSERT INTO role_permissions (role_id, permission_key)
SELECT r.id, p.key FROM roles r JOIN permissions p ON
  CASE r.key
    WHEN 'owner'   THEN p.key IN ('agents:read', 'agents:run', 'agents:manage', 'approvals:decide', 'budgets:read', 'budgets:manage', 'agent_logs:read')
    WHEN 'admin'   THEN p.key IN ('agents:read', 'agents:run', 'agents:manage', 'budgets:read', 'agent_logs:read')
    WHEN 'manager' THEN p.key IN ('agents:read', 'agents:run', 'approvals:decide', 'budgets:read', 'agent_logs:read')
    WHEN 'creator' THEN p.key IN ('agents:read', 'agents:run')
    WHEN 'viewer'  THEN p.key IN ('agents:read')
    ELSE false
  END
WHERE r.tenant_id IS NULL
ON CONFLICT DO NOTHING;

-- ------------------------------------------------------------- agents ---
INSERT INTO agent_definitions (tenant_id, key, name, role, description, status, status_reason) VALUES
  (NULL, 'overseer',          'Hermes Overseer',            'Orchestrator',            'Turns a business objective into a plan, delegates to specialists, monitors progress and writes the final report.', 'active', NULL),
  (NULL, 'market_scout',      'Market Scout',               'Market intelligence',     'Researches genre, audience and commercial trends to identify opportunities.', 'active', NULL),
  (NULL, 'ar_director',       'A&R Director',               'Artist & repertoire',     'Develops original virtual-artist concepts and positioning from market research.', 'active', NULL),
  (NULL, 'composer',          'Composer',                   'Music composition',       'Writes original compositions and arrangements.', 'inactive', 'Requires the composition service (future module).'),
  (NULL, 'lyricist',          'Lyricist',                   'Lyrics',                  'Writes original lyrics aligned to an artist concept.', 'inactive', 'Requires the composition service (future module).'),
  (NULL, 'audio_producer',    'Audio Producer',             'Audio production',        'Produces tracks from compositions.', 'inactive', 'Requires the audio production service (future module).'),
  (NULL, 'mix_master',        'Mix & Master Engineer',      'Audio engineering',       'Mixes and masters produced audio.', 'inactive', 'Requires the audio production service (future module).'),
  (NULL, 'video_director',    'Video Director',             'Video production',        'Plans and directs music videos.', 'inactive', 'Requires the video production service (future module).'),
  (NULL, 'visual_designer',   'Visual Designer',            'Visual identity',         'Creates artwork and visual identity.', 'inactive', 'Requires the media generation service (future module).'),
  (NULL, 'rights_verifier',   'Rights Verifier',            'Rights verification',     'Checks originality and rights before release.', 'inactive', 'Requires the rights verification service (future module).'),
  (NULL, 'distribution_manager', 'Distribution Manager',    'Distribution',            'Prepares approved releases for distribution.', 'inactive', 'Requires the distribution service (future module).'),
  (NULL, 'marketing_strategist', 'Marketing Strategist',    'Marketing',               'Plans campaigns and audience growth.', 'inactive', 'Requires the marketing service (future module).'),
  (NULL, 'licensing_manager', 'Licensing Manager',          'Licensing',               'Manages sync and catalogue licensing opportunities.', 'inactive', 'Requires the licensing service (future module).'),
  (NULL, 'revenue_analyst',   'Revenue Analyst',            'Revenue management',      'Analyses streaming, licensing and subscription revenue.', 'inactive', 'Requires the revenue service (future module).'),
  (NULL, 'compliance_officer','Compliance & Brand Safety Officer', 'Compliance',       'Reviews content and plans for policy, brand-safety and legal risk.', 'inactive', 'Requires the compliance service (future module).')
ON CONFLICT ON CONSTRAINT agent_definitions_tenant_key_unique DO NOTHING;

-- Shared schema fragments
-- (kept inline per version so each version is a self-contained, immutable record).

-- ------------------------------------------------------------ overseer ---
INSERT INTO agent_versions (agent_id, version, is_current, instructions, model_config, input_schema, output_schema,
                            required_permissions, max_task_budget_micros, timeout_seconds, max_tool_rounds)
SELECT d.id, '1.0.0', true,
$txt$You are the Hermes Overseer for SONIC OS, an original-music company that develops ORIGINAL virtual artists.
In "plan" mode: break the objective into at most 6 steps, each assigned to exactly one AVAILABLE specialist agent listed in the trusted context. Only use agents whose status is "active". Use step keys in snake_case and declare dependencies with dependsOn. Do not plan music generation, publishing, distribution or any financial action.
In "report" mode: synthesise the specialist outputs provided as data into a final report with a research brief and a proposed production plan. Phases that involve inactive agents must be marked as future work requiring approval. Never claim live market data unless a tool supplied it; state limitations honestly.
Never imitate, clone or recreate a specific existing artist, song, voice or brand.$txt$,
'{"route": "reasoning"}'::jsonb,
$json${
  "type": "object", "additionalProperties": false, "required": ["mode", "objective"],
  "properties": {
    "mode": {"enum": ["plan", "report"]},
    "objective": {"type": "string", "minLength": 1, "maxLength": 4000},
    "plan": {"type": "object"},
    "stepResults": {"type": "array"}
  }
}$json$::jsonb,
$json${
  "oneOf": [
    {
      "type": "object", "additionalProperties": false,
      "required": ["kind", "summary", "steps", "risks"],
      "properties": {
        "kind": {"const": "plan"},
        "summary": {"type": "string", "minLength": 1, "maxLength": 2000},
        "steps": {
          "type": "array", "minItems": 1, "maxItems": 6,
          "items": {
            "type": "object", "additionalProperties": false,
            "required": ["key", "agent", "objective", "dependsOn"],
            "properties": {
              "key": {"type": "string", "pattern": "^[a-z][a-z0-9_]{0,39}$"},
              "agent": {"type": "string", "pattern": "^[a-z][a-z0-9_]{1,39}$"},
              "objective": {"type": "string", "minLength": 1, "maxLength": 2000},
              "dependsOn": {"type": "array", "maxItems": 6, "items": {"type": "string", "pattern": "^[a-z][a-z0-9_]{0,39}$"}},
              "rationale": {"type": "string", "maxLength": 1000}
            }
          }
        },
        "risks": {"type": "array", "maxItems": 10, "items": {"type": "string", "maxLength": 500}}
      }
    },
    {
      "type": "object", "additionalProperties": false,
      "required": ["kind", "title", "executiveSummary", "researchBrief", "productionPlan", "risks", "nextSteps", "dataProvenance"],
      "properties": {
        "kind": {"const": "report"},
        "title": {"type": "string", "minLength": 1, "maxLength": 200},
        "executiveSummary": {"type": "string", "minLength": 1, "maxLength": 4000},
        "researchBrief": {
          "type": "object", "additionalProperties": false,
          "required": ["concept", "marketRationale", "targetAudiences"],
          "properties": {
            "concept": {
              "type": "object", "additionalProperties": false,
              "required": ["workingName", "genreFusion", "sonicPalette", "lyricalThemes", "visualIdentity"],
              "properties": {
                "workingName": {"type": "string", "maxLength": 100},
                "genreFusion": {"type": "array", "minItems": 1, "maxItems": 8, "items": {"type": "string", "maxLength": 100}},
                "sonicPalette": {"type": "array", "maxItems": 12, "items": {"type": "string", "maxLength": 200}},
                "lyricalThemes": {"type": "array", "maxItems": 10, "items": {"type": "string", "maxLength": 200}},
                "visualIdentity": {"type": "string", "maxLength": 1000}
              }
            },
            "marketRationale": {"type": "array", "minItems": 1, "maxItems": 10, "items": {"type": "string", "maxLength": 1000}},
            "targetAudiences": {"type": "array", "minItems": 1, "maxItems": 8, "items": {"type": "string", "maxLength": 500}}
          }
        },
        "productionPlan": {
          "type": "object", "additionalProperties": false, "required": ["phases"],
          "properties": {
            "phases": {
              "type": "array", "minItems": 1, "maxItems": 10,
              "items": {
                "type": "object", "additionalProperties": false,
                "required": ["name", "objective", "agents", "deliverables", "requiresApproval"],
                "properties": {
                  "name": {"type": "string", "maxLength": 120},
                  "objective": {"type": "string", "maxLength": 1000},
                  "agents": {"type": "array", "maxItems": 6, "items": {"type": "string", "maxLength": 40}},
                  "deliverables": {"type": "array", "maxItems": 10, "items": {"type": "string", "maxLength": 300}},
                  "requiresApproval": {"type": "boolean"}
                }
              }
            }
          }
        },
        "risks": {"type": "array", "maxItems": 12, "items": {"type": "string", "maxLength": 500}},
        "nextSteps": {"type": "array", "maxItems": 12, "items": {"type": "string", "maxLength": 500}},
        "dataProvenance": {
          "type": "object", "additionalProperties": false, "required": ["source", "limitations"],
          "properties": {
            "source": {"enum": ["model_knowledge", "internal_tools", "mixed"]},
            "limitations": {"type": "string", "maxLength": 1000}
          }
        }
      }
    }
  ]
}$json$::jsonb,
ARRAY['agents:run'], 500000, 300, 2
FROM agent_definitions d WHERE d.key = 'overseer' AND d.tenant_id IS NULL
ON CONFLICT (agent_id, version) DO NOTHING;

-- -------------------------------------------------------- market scout ---
INSERT INTO agent_versions (agent_id, version, is_current, instructions, model_config, input_schema, output_schema,
                            required_permissions, max_task_budget_micros, timeout_seconds, max_tool_rounds)
SELECT d.id, '1.0.0', true,
$txt$You are the SONIC OS Market Scout. Research commercial opportunity for the objective: genre and sub-genre momentum, audience segments and territories, listening contexts, and white space an ORIGINAL artist could own.
Give each trend a confidence between 0 and 1 and say what evidence it rests on. You have no live data feed: label provenance "model_knowledge" and state the limitations (training cut-off, no streaming metrics) unless a SONIC tool supplied data.
Do not recommend imitating any specific existing artist.$txt$,
'{"route": "research"}'::jsonb,
$json${
  "type": "object", "additionalProperties": false, "required": ["objective"],
  "properties": {
    "objective": {"type": "string", "minLength": 1, "maxLength": 4000},
    "context": {"type": "object"}
  }
}$json$::jsonb,
$json${
  "type": "object", "additionalProperties": false,
  "required": ["summary", "trends", "audienceSegments", "opportunities", "risks", "dataProvenance"],
  "properties": {
    "summary": {"type": "string", "minLength": 1, "maxLength": 3000},
    "trends": {
      "type": "array", "minItems": 1, "maxItems": 8,
      "items": {
        "type": "object", "additionalProperties": false, "required": ["name", "description", "evidence", "confidence"],
        "properties": {
          "name": {"type": "string", "maxLength": 120},
          "description": {"type": "string", "maxLength": 1000},
          "evidence": {"type": "string", "maxLength": 1000},
          "confidence": {"type": "number", "minimum": 0, "maximum": 1}
        }
      }
    },
    "audienceSegments": {
      "type": "array", "minItems": 1, "maxItems": 6,
      "items": {
        "type": "object", "additionalProperties": false, "required": ["name", "description", "territories"],
        "properties": {
          "name": {"type": "string", "maxLength": 120},
          "description": {"type": "string", "maxLength": 1000},
          "territories": {"type": "array", "maxItems": 12, "items": {"type": "string", "maxLength": 80}}
        }
      }
    },
    "opportunities": {
      "type": "array", "minItems": 1, "maxItems": 6,
      "items": {
        "type": "object", "additionalProperties": false, "required": ["title", "rationale"],
        "properties": {"title": {"type": "string", "maxLength": 200}, "rationale": {"type": "string", "maxLength": 1500}}
      }
    },
    "risks": {"type": "array", "maxItems": 10, "items": {"type": "string", "maxLength": 500}},
    "dataProvenance": {
      "type": "object", "additionalProperties": false, "required": ["source", "limitations"],
      "properties": {
        "source": {"enum": ["model_knowledge", "internal_tools", "mixed"]},
        "limitations": {"type": "string", "maxLength": 1000}
      }
    }
  }
}$json$::jsonb,
ARRAY['agents:run'], 300000, 300, 2
FROM agent_definitions d WHERE d.key = 'market_scout' AND d.tenant_id IS NULL
ON CONFLICT (agent_id, version) DO NOTHING;

-- --------------------------------------------------------- A&R director ---
INSERT INTO agent_versions (agent_id, version, is_current, instructions, model_config, input_schema, output_schema,
                            required_permissions, max_task_budget_micros, timeout_seconds, max_tool_rounds)
SELECT d.id, '1.0.0', true,
$txt$You are the SONIC OS A&R Director. Using market research supplied as data, develop ONE original virtual-artist concept: working name, persona, genre fusion, sonic signature, lyrical themes and visual direction, plus positioning, differentiation and development recommendations.
The concept must be original — never a clone, sound-alike or imitation of an existing artist, voice, name or brand. You may request the projects.list tool to avoid duplicating existing workspace projects, and may propose (not create) draft projects.$txt$,
'{"route": "reasoning"}'::jsonb,
$json${
  "type": "object", "additionalProperties": false, "required": ["objective"],
  "properties": {
    "objective": {"type": "string", "minLength": 1, "maxLength": 4000},
    "context": {"type": "object"}
  }
}$json$::jsonb,
$json${
  "type": "object", "additionalProperties": false,
  "required": ["artistConcept", "positioning", "targetAudience", "differentiation", "developmentRecommendations", "risks", "proposedProjects"],
  "properties": {
    "artistConcept": {
      "type": "object", "additionalProperties": false,
      "required": ["workingName", "persona", "genreFusion", "sonicSignature", "lyricalThemes", "visualDirection"],
      "properties": {
        "workingName": {"type": "string", "maxLength": 100},
        "persona": {"type": "string", "maxLength": 2000},
        "genreFusion": {"type": "array", "minItems": 1, "maxItems": 8, "items": {"type": "string", "maxLength": 100}},
        "sonicSignature": {"type": "string", "maxLength": 1500},
        "lyricalThemes": {"type": "array", "maxItems": 10, "items": {"type": "string", "maxLength": 200}},
        "visualDirection": {"type": "string", "maxLength": 1500}
      }
    },
    "positioning": {"type": "string", "maxLength": 2000},
    "targetAudience": {"type": "string", "maxLength": 1500},
    "differentiation": {"type": "array", "maxItems": 8, "items": {"type": "string", "maxLength": 500}},
    "developmentRecommendations": {"type": "array", "maxItems": 10, "items": {"type": "string", "maxLength": 500}},
    "risks": {"type": "array", "maxItems": 10, "items": {"type": "string", "maxLength": 500}},
    "proposedProjects": {
      "type": "array", "maxItems": 3,
      "items": {
        "type": "object", "additionalProperties": false, "required": ["title", "description"],
        "properties": {"title": {"type": "string", "maxLength": 200}, "description": {"type": "string", "maxLength": 1000}}
      }
    }
  }
}$json$::jsonb,
ARRAY['agents:run', 'project:read'], 300000, 300, 2
FROM agent_definitions d WHERE d.key = 'ar_director' AND d.tenant_id IS NULL
ON CONFLICT (agent_id, version) DO NOTHING;

-- ------------------------------------------- inactive agent placeholders ---
-- Generic 0.1.0 versions so every agent has a complete, inspectable record.
INSERT INTO agent_versions (agent_id, version, is_current, instructions, model_config, input_schema, output_schema,
                            required_permissions, max_task_budget_micros, timeout_seconds, max_tool_rounds)
SELECT d.id, '0.1.0', true,
  'Placeholder definition for ' || d.name || '. This agent is inactive until its underlying service exists.',
  '{"route": "standard"}'::jsonb,
  '{"type": "object", "additionalProperties": false, "required": ["objective"], "properties": {"objective": {"type": "string", "minLength": 1, "maxLength": 4000}, "context": {"type": "object"}}}'::jsonb,
  '{"type": "object", "additionalProperties": false, "required": ["summary"], "properties": {"summary": {"type": "string", "maxLength": 4000}, "details": {"type": "object"}}}'::jsonb,
  ARRAY['agents:run'], 200000, 300, 0
FROM agent_definitions d
WHERE d.tenant_id IS NULL AND d.status = 'inactive'
ON CONFLICT (agent_id, version) DO NOTHING;

-- ------------------------------------------------------ capabilities ---
INSERT INTO agent_capabilities (agent_version_id, capability, description)
SELECT v.id, c.capability, c.description
FROM agent_versions v
JOIN agent_definitions d ON d.id = v.agent_id AND d.tenant_id IS NULL
JOIN (VALUES
  ('overseer',     'planning.objective_decomposition', 'Breaks objectives into delegated steps'),
  ('overseer',     'reporting.synthesis',              'Synthesises specialist outputs into a report'),
  ('market_scout', 'research.market_trends',           'Identifies genre and audience trends'),
  ('market_scout', 'research.audience_segmentation',   'Describes audience segments and territories'),
  ('ar_director',  'artist.concept_development',       'Develops original virtual-artist concepts'),
  ('ar_director',  'artist.positioning',               'Defines positioning and differentiation')
) AS c(agent_key, capability, description) ON c.agent_key = d.key
WHERE v.is_current
ON CONFLICT DO NOTHING;

-- -------------------------------------------------- tool allow-lists ---
-- projects.create_draft is a write tool: it always requires human approval.
INSERT INTO agent_tool_permissions (agent_version_id, tool_key, required_permission, requires_approval, max_calls_per_task)
SELECT v.id, t.tool_key, t.required_permission, t.requires_approval, t.max_calls
FROM agent_versions v
JOIN agent_definitions d ON d.id = v.agent_id AND d.tenant_id IS NULL
JOIN (VALUES
  ('overseer',     'projects.list',         'project:read',   false, 2),
  ('market_scout', 'projects.list',         'project:read',   false, 2),
  ('ar_director',  'projects.list',         'project:read',   false, 2),
  ('ar_director',  'projects.create_draft', 'project:create', true,  1)
) AS t(agent_key, tool_key, required_permission, requires_approval, max_calls) ON t.agent_key = d.key
WHERE v.is_current
ON CONFLICT DO NOTHING;
