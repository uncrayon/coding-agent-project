# Milestone runner scripts

Copies of the Claude Code `Workflow` scripts the cloud session used to run
milestones. They are reference, not part of the product.

- `milestone.js`: one milestone end to end. Plan with poteto-mode, an
  adversarial critique on a different model, revise, foundation, 2 to 4
  parallel builders with disjoint write sets, an integrator (the only one who
  commits), then two independent verifiers on a different model (a clean-clone
  run and a code review) and a fix loop of up to 3 rounds. Args: `id`,
  `definition`, `carryover`, `sections`, `prevPlans`, `extra`, `resumeNote`,
  `verifyNote`, `pushRule`.
- `m5.1-finish.js`: the resume script for M5.1 after a container restart
  (integrate, verify with an attacker pass, one fix round).

Before using them on another machine, change the constants at the top:

- `REPO`: your checkout.
- `POTETO`: the poteto-mode skill, usually
  `~/.claude/plugins/cache/cursor-plugins/pstack/<version>/skills/poteto-mode/SKILL.md`.
- `SCR`, `TRANSCRIPT`: cloud-session paths; point `SCR` at a scratch dir and
  drop `TRANSCRIPT`.
- The prompts' "Environment facts" and "Credentials" lines describe the cloud
  container (proxy-injected keys, tight disk). Rewrite them for your machine.

If `Workflow` is not available, run the same loop by hand with
`/pstack:poteto-mode` and subagents: plan, critique, build, integrate, then an
independent verifier on a different model before anything reaches `main`.
