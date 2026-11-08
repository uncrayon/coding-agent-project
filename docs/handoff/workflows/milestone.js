export const meta = {
  name: 'milestone',
  description: 'Run one product milestone with pstack poteto-mode: plan, critique, foundation, parallel build, integrate, independent verify, fix loop',
  phases: [
    { title: 'Plan', detail: 'plan doc with data shapes, units, evidence, builder ownership; adversarial critique; revise' },
    { title: 'Foundation', detail: 'shared protocol/root changes and carried-over fixes' },
    { title: 'Build', detail: 'parallel builders, one directory set each' },
    { title: 'Integrate', detail: 'end-to-end acceptance, fixes, local commits' },
    { title: 'Verify', detail: 'independent verifiers on a different model, fix loop' },
  ],
}

const REPO = '/home/user/coding-agent-project'
const POTETO = '/root/.claude/plugins/cache/cursor-plugins/pstack/0.15.36/skills/poteto-mode/SKILL.md'
const M = args.id
const PLAN = `${REPO}/docs/${M}-PLAN.md`
const GOAL = `User's goal: build "Alethio" (working name), a product that orchestrates AI coding-agent harnesses on the user's own machines, with a Durable Objects control plane (workerd locally, Celld, or Cloudflare), a Rust execution node, a desktop app and a phone PWA. The user asked to run each milestone with pstack poteto-mode and to push to main only when a milestone is done and tested. This run is milestone ${M}.
${M} definition: ${args.definition}
Carried over from earlier milestones (fix these too): ${args.carryover}
Read first: ${REPO}/CLAUDE.md, ${REPO}/README.md, ${REPO}/docs/ARCHITECTURE.md (esp. ${args.sections}), the previous plan(s) ${args.prevPlans}, and the relevant spike READMEs in ${REPO}/spikes/. The existing code in apps/ and packages/ is the base: extend it, keep its conventions, keep all existing tests green.
Environment facts: Linux container; node 22, pnpm 10, bun, cargo 1.97, docker; Chromium + Playwright preinstalled. Credentials (see CLAUDE.md): DeepSeek works through the proxy for both its Anthropic-format (https://api.deepseek.com/anthropic) and OpenAI-format (https://api.deepseek.com) APIs with any key value set to proxy-injected; model deepseek-flash. Cloudflare API works through the proxy (account-scoped token). OpenRouter works through the OPENROUTER_API_KEY env var (never print it). No OpenAI or Anthropic API keys exist: test Codex, Pi and others against DeepSeek's OpenAI-compatible API. Keep model spend tiny.
${args.extra || ''}
${args.pushRule || 'Never push to GitHub; never force anything;'} never touch spikes/; edit docs/ARCHITECTURE.md only to record decisions the milestone made (append to the relevant section, short).`
const POTETO_NOTE = `First read ${POTETO} in full and follow it (Feature playbook for building; name the data shape first; Build the Lever; Prove It Works; Sequence Work into Verifiable Units).`
const PLAN_SCHEMA = { type: 'object', properties: {
  summary: { type: 'string' },
  builders: { type: 'array', items: { type: 'object', properties: {
    key: { type: 'string' }, writes: { type: 'string' }, units: { type: 'string' },
  }, required: ['key', 'writes', 'units'] } },
  foundation: { type: 'string' },
  acceptance: { type: 'string' },
}, required: ['summary', 'builders', 'foundation', 'acceptance'] }

phase('Plan')
await agent(`${POTETO_NOTE}\n${GOAL}\n\nWrite ${PLAN}, in the same shape as the previous plan: threat model delta, data shapes first (named, typed; protocol additions in packages/protocol with the TS/Rust drift check), repo layout delta, ordered units each ending in a check command with expected output, builder directory ownership (2 to 4 parallel builders, disjoint write sets, a coordinator that owns root manifests, lockfiles and packages/protocol), and ONE rerunnable acceptance script scripts/e2e-${M.toLowerCase()}.sh whose checks cannot pass while the feature is broken (no proxy checks; real harness processes, real model calls, real workerd, real browser where UI is in scope). Pin every new dependency in the foundation unit so builders never edit lockfiles. Keep scope to the definition. Return a 10-line summary.`, { label: 'plan', phase: 'Plan' })
const critique = await agent(`${GOAL}\n\nAdversarially review ${PLAN} (written by another model). Do not edit it. Attack: missing data-shape decisions, unverifiable units, acceptance checks that could pass while broken, scope creep, contradictions with docs/ARCHITECTURE.md, earlier plans or spike findings, risky dependencies and pins, security holes (an agent must never approve itself or read another harness's credentials; secrets never logged or committed; harness env allowlisted), and choices that force a rewrite in later milestones. Return a numbered list of required changes, most important first.`, { label: 'critique', phase: 'Plan', model: 'sonnet' })
const plan = await agent(`${POTETO_NOTE}\n${GOAL}\n\nRevise ${PLAN} for this critique where it is right; for rejected points add a one-line reason in a Decisions section. Critique:\n${critique}\nThen return the plan as structured data: summary, foundation (what the coordinator does first, with checks), builders (key, the exact paths each may write, its units with checks), acceptance (the e2e script and what it proves).`, { label: 'plan-revise', phase: 'Plan', schema: PLAN_SCHEMA })
log(`${M}: ${plan.builders.length} builders: ${plan.builders.map(b => b.key).join(', ')}`)

phase('Foundation')
const foundation = await agent(`${POTETO_NOTE}\n${GOAL}\n\nYou are the coordinator. Plan: ${PLAN}. Do ONLY the foundation:\n${plan.foundation}\nRun its checks and paste their real output. Do not commit.`, { label: 'foundation', phase: 'Foundation' })

phase('Build')
const built = await parallel(plan.builders.map(b => () => agent(`${POTETO_NOTE}\n${GOAL}\n\nYou are the ${b.key} builder. Plan: ${PLAN}. Foundation is done; the coordinator reported:\n${foundation}\nWrite ONLY: ${b.writes}. Other builders write other paths at the same time; never touch root manifests, lockfiles or packages/protocol (describe needed changes in your report instead). Your units:\n${b.units}\nRun each unit's check before the next; fakes of other sides only inside your tests. Do not commit. Report each unit with the real output of its check, anything BLOCKED with the exact error, and contract questions for the integrator.`, { label: `build:${b.key}`, phase: 'Build' })))

phase('Integrate')
let integ = await agent(`${POTETO_NOTE}\n${GOAL}\n\nYou are the integrator and the only one who commits. Plan: ${PLAN}. Builder reports:\n${built.map((r, i) => `--- ${plan.builders[i].key} ---\n${r}`).join('\n')}\n\nWire everything together, write the acceptance script as planned (${plan.acceptance}), and run it until it passes for real twice in a row. Fix root causes wherever they are. Run scripts/test-all.sh (all suites, old and new) until ALL GREEN. Update README.md for anything a user runs differently. Save screenshots/DOM dumps of the acceptance run under .e2e (gitignored) even on success. Commit to local main in a few logical commits (no push), each message ending with:\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_01JB4TWkCRqrP9P82N4BeNYi\nNever commit node_modules, target, .wrangler, .e2e, data dirs or secrets (check git show --stat). Report: final acceptance output, test-all output, commit SHAs, and anything BLOCKED.${args.resumeNote ? '\n\nRESUME NOTE: ' + args.resumeNote : ''}`, { label: 'integrate', phase: 'Integrate' })

phase('Verify')
const VERDICT = { type: 'object', properties: { pass: { type: 'boolean' }, head_sha: { type: 'string' }, evidence: { type: 'string' }, problems: { type: 'array', items: { type: 'object', properties: { severity: { type: 'string' }, problem: { type: 'string' }, where: { type: 'string' } }, required: ['severity', 'problem'] } } }, required: ['pass', 'head_sha', 'evidence', 'problems'] }
const verify = (round) => parallel([
  () => agent(`${GOAL}\n\nYou are an independent verifier (not the author). Do not edit ${REPO}. rm -rf /tmp/${M}-verify-${round} && git clone ${REPO} /tmp/${M}-verify-${round}, then from that clean clone follow README.md, run scripts/test-all.sh and the acceptance script for ${M}. Disk discipline: the container has a fixed disk allowance (about 20 GB free); check df -h / first, build once, and delete /tmp/${M}-verify-${round} entirely when you finish, pass or fail. Record HEAD. Pass only if all pass from clean AND the evidence shows the real thing (real harness processes and ACP traffic, real model calls, real browser rendering where UI is in scope); inspect the saved logs/screenshots under .e2e yourself.${args.verifyNote ? ' ' + args.verifyNote : ''}`, { label: `verify:run:${round}`, phase: 'Verify', model: 'sonnet', schema: VERDICT }),
  () => agent(`${GOAL}\n\nYou are an independent code reviewer (not the author). Do not edit anything. Review the unpushed commits on main in ${REPO} (base: git rev-parse origin/main if it exists, else the last commit before the ${M} commits) against ${PLAN} and docs/ARCHITECTURE.md. Look for correctness bugs, security holes (self-approval, credential leakage between harnesses, secrets in logs or commits, unallowlisted harness env, injection into commits/trailers/shell), event loss or duplication, TS/Rust protocol drift, scope creep, dead code, tests that test implementation. Record HEAD. pass=false if any high-severity problem exists.${args.verifyNote ? ' ' + args.verifyNote : ''}`, { label: `verify:review:${round}`, phase: 'Verify', model: 'sonnet', schema: VERDICT }),
])
let verdicts = (await verify(1)).filter(Boolean)
let round = 1
while (verdicts.some(v => !v.pass || v.problems.some(p => /high|medium/i.test(p.severity))) && round < 3) {
  round++
  const issues = verdicts.flatMap(v => v.problems).filter(p => /high|medium/i.test(p.severity))
  log(`${M}: fix round ${round}: ${issues.length} high/medium problems`)
  integ = await agent(`${POTETO_NOTE}\n${GOAL}\n\nVerifiers found problems at HEAD ${verdicts.map(v => v.head_sha).join('/')}. Fix every high and medium one at the root cause, re-run scripts/test-all.sh and the ${M} acceptance script until green, and commit fixes to local main (same trailer lines as before, no push). Problems:\n${JSON.stringify(issues)}\nFull verdicts:\n${JSON.stringify(verdicts)}\nReport what you changed with the real test output.${args.verifyNote ? ' ' + args.verifyNote : ''}`, { label: `fix:${round}`, phase: 'Verify' })
  verdicts = (await verify(round)).filter(Boolean)
}
return { plan, critique, foundation, built, integ, verdicts, rounds: round }
