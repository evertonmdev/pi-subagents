---
description: "skills: exposes a named skill for lazy reading."
skills: probe-skill
expect_tools_present: "read"
expect_prompt_contains: "available_skills, probe-skill"
expect_prompt_absent: "SKILL_BODY_MARKER"
---
A skill-catalog agent. The `skills: probe-skill` entry exposes the name,
description and path; the body is read on demand.
