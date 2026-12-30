# Cloudflare compute (optional)

Written 2026-11-28. Status: design plus a first vertical slice (§9). It adds an optional
**Connect Cloudflare** sign-in, so a user can run extra agents and subagents on their own
Cloudflare account besides their own computers.

With the sign-in off, nothing changes: no Worker exists, no code path in the node, the control
plane or the UI runs, and the Settings card only offers **Connect**.

## 1. The idea in one paragraph

A Cloudflare machine is **a real Alethio node** (the same `alethio-node` binary, built for
linux-x64) that runs inside a Cloudflare Container in the user's account. It enrolls with the
user's control plane like any other machine, so placement, spend caps, approvals, recording and the
Machines page treat it as one more machine, with no Cloudflare branch in any of them. The control
plane stays where it is (normally local workerd on the Mac). The container cannot reach that, so a
small relay Worker in the user's account carries the node's connection: the Mac's node dials the
relay outbound, and the relay forwards the cloud node's link and its git traffic over that one
socket to the local control plane.

```
  Mac (control plane on local workerd, the user's node, the bridge)
      │  outbound wss://alethio-compute.<sub>.workers.dev/bridge  (relay secret)
      ▼
  Worker "alethio-compute" (user's account)
      BridgeDO ── forwards streams ──┐
      NodeContainer (Durable Object) │  container.interceptOutboundHttp("cp.alethio", …)
        └─ Container: alethio-node serve --cp http://cp.alethio
             harnesses (Codex, Pi), git, the node's gateway and MCP hub
             model calls → api.deepseek.com, openrouter.ai: intercepted, key added by the Worker
```

## 2. The credential

### 2.1 Options checked (2026-11-28)

| Option | What it is | Verdict |
|---|---|---|
| **Account-owned API token from a template link** | The app opens `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=…&name=…`; the dashboard pre-fills an account-owned token, the user creates it and pastes it once. | **Chosen for now.** Works for any Cloudflare user today, scoped to one account and three permission groups, not tied to a person, revocable in the dashboard, no Alethio infrastructure. |
| Cloudflare self-managed OAuth ("OAuth for all", June 2026) | Authorization code with PKCE S256 and `token_endpoint_auth: none` for desktop apps; scopes named like token permissions; consent per account; revoke under Profile › Access Management › Connected Applications. | **Preferred once possible.** A client used by people outside the creating account must be *public*, which needs a client URL on a domain verified by a DNS TXT record (`cloudflare_oauth_client_publisher=…`), and the switch to public is permanent. Alethio has no domain of its own yet (`alethio.pages.dev` cannot hold a TXT record). Same scopes as below; the code keeps the credential behind one `Credential` type so OAuth slots in. |
| Reuse wrangler's login | OAuth PKCE with wrangler's client id `54d11594-…`, callback `localhost:8976`, about 30 scopes by default (including `billing:write`, `pages:write`, `d1:write`). | **Rejected.** It is Wrangler's registered app, not ours; its default scopes are far wider than needed. |
| Global API key, or a user token for all accounts | | **Rejected:** not least privilege. |

### 2.2 Scopes

An account-owned token with exactly these permission groups (IDs from
`GET /accounts/{id}/tokens/permission_groups`; the template link uses the IDs, which the
docs call the reliable form for account tokens):

| Permission group | ID | Why |
|---|---|---|
| Workers Scripts Write | `e086da7e2179491d91ee5f35b3ca210a` | Upload the relay Worker and its Durable Objects, set its secrets, enable its `workers.dev` route, delete it. |
| Workers Containers Write | `bdbcd690c763475a985e8641dddc09f7` | Create and delete the container application and push its image to `registry.cloudflare.com`. |
| Account Settings Read | `c1fde68c7bcc44588cbb6ddbc16d6480` | Read the account's name for Settings and confirm the token's account. |

Not requested: billing, DNS, zones, KV, R2, D1, Pages, Workers Tail, memberships. With OAuth the
same set is `workers-scripts.write containers.write account-settings.read offline_access`
(names from `GET /client/v4/oauth/scopes`).

The template link:

```
https://dash.cloudflare.com/?to=/:account/api-tokens&name=Alethio%20compute&permissionGroupKeys=
  [{"key":"e086da7e2179491d91ee5f35b3ca210a","type":"edit"},
   {"key":"bdbcd690c763475a985e8641dddc09f7","type":"edit"},
   {"key":"c1fde68c7bcc44588cbb6ddbc16d6480","type":"read"}]   (URL-encoded)
```

### 2.3 Checking and storing it

- **Check on connect:** `GET /accounts/{account}/tokens/verify` must answer `active` (account
  tokens are rejected by `/user/tokens/verify`, CLAUDE.md), then `GET /accounts/{account}` for the
  name and `GET /accounts/{account}/workers/scripts` and `…/containers/applications` must answer
  200. A token that fails a check is not stored, and Settings names the missing permission.
- **Storage:** the node holds it, as it holds the ChatGPT grant (§5 of ARCHITECTURE, M5.2 §1.7).
  The token is sealed with AES-256-GCM under a 32-byte key kept in the macOS Keychain item
  `Alethio node Cloudflare key` (the ChatGPT grant's `KeyStore`, with its own item so signing out
  of one never touches the other); the sealed blob and the account id live in `node.sqlite`. The
  associated data binds the blob to the account id and a generation. The token is never in a
  file in the clear, an environment the user's agents see, argv or a log. It reaches `wrangler`
  only as `CLOUDFLARE_API_TOKEN` in that one child's environment (wrangler reads nothing else).
  Off macOS there is no Keychain item, so connect is refused (as ChatGPT sign-in is).
- **Disconnect** forgets the sealed blob and deletes the Keychain item. It offers to remove what
  Alethio deployed first (§6); it cannot revoke an API token (Cloudflare has no self-revoke for
  account tokens through these permissions), so Settings links to the token page to delete it.
- Relay and machine secrets (the relay secret, the cloud node's control plane token) are sealed
  the same way in `node.sqlite` and set as Worker secrets; they never touch the container's disk
  as files the agents can read except the node token, which the cloud node needs and keeps in its
  own `node.sqlite`, as every node does.

## 3. What runs where

| Piece | Where | Holds |
|---|---|---|
| Control plane | Unchanged: local workerd (or wherever the user runs it). | Placement, caps, approvals, the event log. |
| The user's node | The Mac. New: the **bridge** task inside `serve`, on only while a Cloudflare machine is on. | The Cloudflare token (sealed), the relay secret (sealed). |
| `alethio-compute` Worker | The user's account. `BridgeDO` (one per account), `NodeContainer` (one per machine), the egress handler. | Worker secrets: relay secret, each machine's node token, the model keys the user chose to send. |
| Cloudflare machine | A container from the image `alethio-node` (linux-x64 node, Node.js, Codex and Pi harness trees, git). | Its own `node.sqlite` on the container's disk; model keys are a placeholder. |

**Model keys.** The cloud node's gateway prices and caps every call exactly as on the Mac, but
the real key never enters the container: the node stores the placeholder `proxy-injected`, its
gateway (started with the `cloudflare_compute` feature) calls each provider host over plain HTTP,
and the Worker intercepts that host (`interceptOutboundHttp`, the documented "securely inject
credentials" pattern), puts the key from its secret in the credential header and sends the request
on over HTTPS. The plain-HTTP hop never leaves the machine the container runs on. (Live run 4
showed the HTTPS-intercept variant failing in the container's TLS before any request reached the
Worker, so the design avoids TLS interception altogether.) Which keys go to Cloudflare is the user's choice per provider at setup
("Send my DeepSeek key to my Cloudflare account"); a provider not sent shows as
`provider_key_missing` on that machine and placement skips it for that model.

**Workspaces.** A Cloudflare machine has no copy of the user's folders. It runs work whose
workspace is a `repo` fork (the M4 path): the spawner's node pushes a snapshot to the control
plane's `RepoDO`, the cloud node clones it through its `/git` proxy (over the relay), and pushes
its result back. `share` and `git-worktree` stay on the user's machine (placement already refuses
them elsewhere).

**Logins.** Subscription logins (ChatGPT, and Claude from the parallel work) stay on the user's
machine. A Cloudflare machine offers API-key routes only.

## 4. Placement

No new rule in `placement.ts`. A Cloudflare machine is a node row like any other, so:

- A new task runs where the user picks (default: this computer). The machine picker lists the
  Cloudflare machine when it is on; picking it requires a `repo` workspace.
- A tree's machine allow-list (`nodes`) decides whether children may go there. The New task and
  High-level flows' existing choice "Let agents use my other machines" (`nodes: "any"`, off by
  default) is what lets them; with a Cloudflare machine set up, it says so and that Cloudflare
  bills hours past the included usage.
- A spawn with `node: "any"` goes to the spawner's node while it has room
  (`max_live_sessions`), then to the least busy allowed machine: this is how extra agents
  overflow to Cloudflare. A spawn may also name the machine (`node: "Cloudflare 1"`).
- An off machine is offline: work for it queues and, with `on_offline: move`, moves (M4).
- Every placement writes the usual `placement` event with each machine and why it was or was not
  eligible, so the agent tree shows where each agent ran.

The node advertises the feature `cloudflare_compute`, which the UI uses only for the machine's
"Cloudflare" label on the Machines page and that note. `apps/control-plane/test/cloudflare-placement.test.ts`
pins these rows down.

## 5. Cost and limits

Containers need **Workers Paid** ($5/month). Included per month (2026-11, Cloudflare pricing):
25 GiB-hours memory, 375 vCPU-minutes, 200 GB-hours disk; then $0.0000025/GiB-s, $0.000020/vCPU-s,
$0.00000007/GB-s, billed per 10 ms while running (CPU by active use). Durable Object and Worker
requests bill on top and are small here.

| Instance | vCPU | Memory | Disk | Included hours a month (memory bound) |
|---|---|---|---|---|
| `basic` (default) | 1/4 | 1 GiB | 4 GB | 25 |
| `standard-1` | 1/2 | 4 GiB | 8 GB | 6.25 |

Guards, all enforced on the user's node (the bridge), which is the only thing that starts a
machine:

1. **Off by default; on only while used.** A machine starts when the user turns it on or when work
   is placed on it, and stops after `idle_stop_min` (default 10) without a live session.
2. **Dead-man stop.** The `NodeContainer` stops its container when the bridge has not renewed it
   for 10 minutes (its alarm), so a crashed or asleep Mac never leaves a container running.
3. **Monthly hour budget.** The bridge counts machine-minutes per calendar month in `node.sqlite`
   and refuses to start, or stops, at `monthly_hours` (default 20, inside the included memory
   hours for `basic`). Settings shows the hours used.
4. **Machine count.** At most `max_machines` (default 1, hard limit 4 in this version); the
   container app's `max_instances` matches.
5. Model spend is the existing spend caps: the cloud node's gateway takes leases from the control
   plane like every node, so tree budgets, helper ceilings and `required_api_lease` hold.

Asking before money: Settings says that containers need Workers Paid and that hours past the
included allowance are billed by Cloudflare, before the first setup.

## 6. Lifecycle and cleanup

- **Set up** (`alethio-node cloudflare setup`): needs the token, Docker (to build the image) and
  wrangler. Claims a node pairing code minted by the desktop for each machine, generates the relay
  secret, writes a temporary wrangler project (the prebuilt relay `worker.js`, `wrangler.jsonc`,
  the Dockerfile and the staged linux bundle), runs `wrangler deploy`, then sets the Worker
  secrets from stdin (`wrangler secret bulk`).
- **On / off** (`cloudflare machine on|off`): the bridge's `/machine/start` and `/machine/stop`.
- **Remove** (`cloudflare teardown`): deletes the Worker (its Durable Objects with it), the
  container application and its images, and forgets the relay secret. Disconnect offers it first.
  The desktop then removes each machine's node from the control plane (`DELETE /api/nodes/<id>`),
  also when the teardown failed, and names the ones it could not remove. After `teardown` run by
  hand, remove them in Machines. A machine removed there is turned off as `removed`.

Names are fixed (`alethio-compute`, image `alethio-node`) and listed in Settings, so the user can
find and delete them in the dashboard too.

## 7. Security

- The relay only forwards to the control plane's node routes (`/node/connect`, `/git/…`); the
  bridge refuses any other path. A forwarded request still needs the cloud node's own token, so a
  leaked relay secret gives a bridge-shaped socket, not control-plane access.
- The bridge endpoint needs the relay secret (32 random bytes) as a bearer; the container reaches
  the relay only through the intercepted host `cp.alethio`, which is not on the Internet.
- The cloud node is a separate node with its own token, revocable from Machines; it never sees
  the Cloudflare token or the user's device credential.
- Agents in the container can read the container's own `node.sqlite` (as on any machine, §10
  M5 decision), which holds the node token and placeholder keys, never real model keys.
- Approvals: unchanged. The cloud node's harnesses send permission requests over ACP to the node,
  which forwards them to the control plane, so they appear on the desktop and phone. A tree's
  approval floor binds its children wherever they run.

## 8. Tests

- Hermetic: the credential store with a fake key store and a fake Cloudflare API (connect, wrong
  account, missing permission, disconnect, sealed-blob tamper), the bridge's frame codec and path
  allowlist, the budget and idle-stop decisions, placement table rows with a Cloudflare machine
  (overflow on `any`, allow-list off by default, `share` refused), the relay Worker's routing with
  a fake bridge, and the Settings card in all three Rótulo presets.
- Live, opt-in (`scripts/e2e/live-cloudflare.mjs`, needs `CLOUDFLARE_API_TOKEN`,
  `CLOUDFLARE_ACCOUNT_ID`, a model key and Docker): deploys `alethio-compute-test`, brings one
  machine up, runs a tree on this computer whose child is placed on the Cloudflare machine, checks
  the child's events, its spend and its placement event, then tears everything down.

## 9. The first slice and what is left

In this slice: §2 (API token), §3 with one machine, §4 as stated, §5 guards 1 to 5, §6, §8.

**Verified live (2026-11-28, `scripts/e2e/live-cloudflare.mjs`, run 5: 7 of 7).** The token is
checked against the real API; setup deploys `alethio-compute-test` in about a minute; the container's
node says hello through the relay 45 s after start, with Codex and Pi ready; a tree on this computer
spawns a child that is placed on the Cloudflare machine, clones the repo over the relay's git path,
and makes a DeepSeek call that the Worker signs (status 200, priced by the gateway); teardown leaves
no Worker, container application or image. What the earlier runs taught, now in the code: a start
right after a deploy is refused ("no container instance … try again later") while the application
rolls out, so the bridge retries; Docker's credential helper must not be wrangler's (a scratch Docker
config); a failed deploy removes what it left; and TLS interception inside the container failed, so
model calls use the plain-HTTP intercept (§3). `wrangler dev` could not start any container in the
environments available (even Cloudflare's minimal example), so `scripts/e2e/cloudflare-dev-start.sh`
is kept for an environment where local containers work.

Left for later:

1. OAuth with a public client once Alethio owns a domain (same scopes; the Settings card swaps
   paste for a browser sign-in).
2. A prebuilt image published per release and pushed to the user's registry over the registry
   API, so setup needs neither Docker nor wrangler on the user's computer.
3. Wake on queued work: today work placed on an off machine waits until the machine is on.
4. Several machines from one container application, and sizes per machine.
5. A control plane on Cloudflare (ARCHITECTURE §3) would let cloud machines run while the Mac
   sleeps; the relay is then not needed.

## Sources

- OAuth on Cloudflare: https://developers.cloudflare.com/fundamentals/oauth/ ,
  https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/ ,
  https://developers.cloudflare.com/fundamentals/oauth/integrate-with-cloudflare/ ,
  https://developers.cloudflare.com/changelog/post/2026-06-03-public-oauth-clients/ ,
  https://developers.cloudflare.com/changelog/post/2026-04-14-oauth-consent-and-revoke/ ,
  https://dash.cloudflare.com/.well-known/openid-configuration , `GET /client/v4/oauth/scopes`.
- Token template links: https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/ ;
  permissions: https://developers.cloudflare.com/fundamentals/api/reference/permissions/ ;
  permission group IDs from `GET /accounts/{id}/tokens/permission_groups` (read 2026-11-28).
- Wrangler login: https://developers.cloudflare.com/workers/wrangler/commands/general/ and
  `packages/workers-auth/src/` in https://github.com/cloudflare/workers-sdk (client id, callback,
  default scopes).
- Containers: https://developers.cloudflare.com/containers/platform/limits/ ,
  https://developers.cloudflare.com/containers/platform/pricing/ ,
  https://developers.cloudflare.com/containers/configuration/outbound-traffic/ ,
  https://developers.cloudflare.com/changelog/post/2026-04-13-containers-sandbox-ga/ .
- Sandbox SDK (considered; the node already does what it offers):
  https://developers.cloudflare.com/sandbox/ .
