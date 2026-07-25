# Review contracts

Choose one contract and adapt only the project-specific facts. Keep the request neutral: do not reveal Codex's preferred answer as if it were established truth.

## Shared briefing

Every prompt must contain:

- consultation mode;
- project goal and current task;
- stack, platform, and relevant entrypoints;
- observed facts and exact errors;
- constraints and files that must not change;
- Codex's hypotheses, explicitly labeled as hypotheses;
- selected files and why each is relevant;
- the exact decision Oracle must make.

Ask Oracle to cite `path:line` evidence when possible, distinguish facts from inferences, identify missing evidence, and avoid inventing APIs or repository state.

## PRE_CODE

Ask Oracle to challenge the plan before implementation and return:

1. `VERDICT`: `PROCEED`, `REVISE`, or `BLOCKED`.
2. Blocking assumptions or missing evidence.
3. Failure modes and security, compatibility, migration, concurrency, and rollback risks that apply.
4. A minimal recommended design, including dependency boundaries and files likely to change.
5. Tests and verification gates that would falsify the design.
6. Simpler alternatives and the conditions under which they are better.

Tell Oracle not to write a full patch unless the user explicitly requested one.

## POST_CODE

Provide the diff, relevant full files, tests, and test output. Ask Oracle to review only for actionable correctness, security, reliability, compatibility, and test-coverage issues.

Require:

1. `VERDICT`: `PASS`, `PASS_WITH_NOTES`, `CHANGES_REQUIRED`, or `INSUFFICIENT_EVIDENCE`.
2. Findings ordered by `P0` through `P3`.
3. For every finding: evidence, impact, triggering scenario, and smallest credible correction.
4. Missing or weak tests.
5. Residual risk after the proposed corrections.

Tell Oracle not to praise the implementation, restate the diff, or report speculative style preferences as defects. If there are no actionable findings, it must say so.

## DIAGNOSE

Provide exact reproduction steps, errors, relevant logs, already-tried approaches, and why each attempt failed. Require:

1. Ranked root-cause hypotheses.
2. Evidence for and against each hypothesis.
3. The cheapest discriminating test for the top hypotheses.
4. The recommended next action and expected observation.
5. Confidence and what would change the conclusion.

Do not ask for a broad rewrite while the cause remains unproven.

## DECISION

Describe the options without favoring one. Require:

1. Decision criteria and hidden assumptions.
2. A tradeoff comparison covering correctness, operational risk, reversibility, complexity, and maintenance.
3. A recommendation with confidence.
4. Conditions that would reverse the recommendation.
5. A small experiment or evidence-gathering step when uncertainty is material.

## Codex synthesis

After the response, classify every material recommendation as:

- `ACCEPTED_VERIFIED`;
- `REJECTED_WITH_EVIDENCE`;
- `UNRESOLVED_NEEDS_EVIDENCE`.

Oracle's verdict is advisory. Codex's final answer must be based on current repository evidence and verification results.
