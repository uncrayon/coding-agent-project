# Ideas for later

Ideas the user wants kept but not scheduled yet. Each one says what it is,
why it matters, what it builds on, and what is still open. When an idea is
scheduled, it moves into a milestone in `ARCHITECTURE.md` §12 and its plan.

## 1. A drift model that steers agents back to the task

Added 2026-11-08. **Status: idea only. The user will define the
architecture; nothing below is a design decision.**

**What.** Train a small decision model that watches a running agent and
decides whether it is drifting away from its objective, that is, the current
task. When it decides the agent is off track, the orchestrator steers the
agent back.

**Why.** Long runs and big swarms drift: an agent solves a different problem,
rabbit-holes on a side issue, or keeps retrying something that no longer
serves the goal. Today that is caught only by budgets, stuck detection and a
human reading the stream. A small, cheap model could catch it early, on every
agent, without spending a human's attention or a large model's tokens.

**What it can build on (already in the product):**

- The event stream (§4): every prompt, message, tool call and result of every
  session, with the task's objective in the session and its brief (§8).
- Steering already exists as `ping` (§8): an attributed soft nudge into an
  agent's inbox, never sent as the human. A drift verdict would become one
  of its triggers.
- SwarmDO's stuck detection and the validators (§8) are where such a check
  would sit in the message path.
- Training data: our own logs, where human stops, corrections and rejected
  approvals are natural labels for "this went off track".
- Hardware to run or train it locally: the user's AMD Evo X2 with 128 GB.

**User's direction (2026-11-08).** Fine-tune a small model (for example one
of Liquid AI's small models; the user named "Liquid D1", to be checked) on
traces of agents behaving and misbehaving, and aim for a binary verdict (on
task or drifting), because it must be very light and fast.

**First assessment (not decisions).**

- Model and training are the small part. A binary classifier of a few hundred
  million to about 1B parameters answers in tens of milliseconds on a GPU; a
  LoRA fine-tune takes hours. AMD GPU training tooling (the Evo X2) is less
  mature than CUDA, so expect setup cost.
- Data and evaluation are the large part:
  - A written definition of drift: exploring before editing, or sensible
    retries, must not count.
  - Labels from three sources. Human stops and corrections are true but rare.
    Swapped objectives (one task's objective with another task's trace) give
    unlimited easy negatives. A large model as judge gives many labels fast,
    but the small model inherits its errors.
  - An input window that fits a small context: the objective plus a compact
    view of recent steps.
  - False positives cost the most. Measure precision at a low false-alarm
    rate, and steer only after several consecutive drift votes.
- Suggested shape: a cascade. The tiny binary model gates every step; only
  when it fires, a larger model confirms and writes the steering message,
  sent as an attributed `ping`.
- Rough size: a first useful version in a few weeks of focused work
  (definition, trace export from the event log, labels, fine-tune, an
  evaluation set, a validator hook); robustness across harnesses and long
  swarms takes longer, mostly in evaluation and tuning.

**Open (for the user's architecture):** model type and size; what it sees
(the objective plus a window of recent events, or a summary); labels and how
to collect them; when it runs (every turn, every N tool calls, on demand);
how strong the steering is (a ping, a pause for the human, a stop); how to
keep false positives from nagging agents; how to evaluate it; and where it
runs (on the node, in the gateway, or as a service).
