# Installing Coyote Bridge for Capy

Nothing here creates or changes anything by itself. Every step is one you take on purpose.

**What is verified.** Steps 1 to 3 run on your own machine and are verified for this release, including the optional Wrangler dry run and local D1 database. Steps 5, 7 and 8 were run on a live Cloudflare account with Wrangler 4.172.1, on a `workers.dev` address: the database, schema, secrets and deploy worked as written, `/health` answered ok, the sign-in page showed its notice, and `/approve` refused a request with no Access token. Step 6 was run as far as creating the Access application and its policy in the dashboard; with its settings in place `/approve` redirected to the Access login and `/health` stayed ok. On a test deployment of v0.1.0, with Claude switched on, the owner then signed in through Access, approved a pairing code and tokens were issued; that used the single-step approval page of v0.1.0, before the two-step page described below. Step 4, a tool call that reaches Capy, and everything under Connecting ChatGPT are **not yet verified on a live account**: the test deployment had no Capy key. Check each step against what you see; Cloudflare's dashboard changes.

## 1. Get the tools

- Node.js 22.13 or newer (tested with 22.23.4).
- Wrangler, Cloudflare's command-line tool. Use the pinned version through `npx`; nothing is installed globally:

```sh
npx --yes wrangler@4.172.1 --version
```

Every Wrangler command below is written as `npx wrangler@4.172.1 ...`.

## 2. Build and test

```sh
npm ci --ignore-scripts
npm run contract -- --fetch        # or: npm run contract -- --openapi /path/to/openapi.json
npm test
npm run build                      # writes dist/worker.js
```

### The contract step

The Worker's Capy tools are built from Capy's published API description. That description is Capy's, so it is not in this repository; you obtain it.

- `npm run contract -- --fetch` downloads it from `https://docs.capy.ai/openapi.json`. It runs only when you type it. No lifecycle hook of this project (install, test or build) fetches the description. That is a statement about this project's own scripts only: dependencies such as esbuild have install scripts of their own, which `npm ci --ignore-scripts` skips. The download is one request to that address, sends no key or cookie, follows no redirect, and stops at 4 MB or 30 seconds. Read Capy's terms first; this project gives you no rights in that document.
- `npm run contract -- --openapi <file>` reads a copy you already have. It must be an ordinary file. Keep it outside this folder; `.gitignore` also covers `openapi*.json` in case it lands here.
- Either way the description's SHA-256 is checked against the one this release was qualified with, before it is parsed, and the generated `contracts/contract.json` is checked too. The file stays on your machine and is ignored by git.
- **If the check fails**, Capy has published a newer description than this release knows. Nothing is written, and `npm test` and `npm run build` refuse to run, so a mismatch never produces a Worker. Do not edit the hash. Use a copy of the pinned description if you have one, or wait for a release qualified against the new one. See [contracts/PROVENANCE.md](contracts/PROVENANCE.md).

## 3. Create your configuration file

```sh
cp wrangler.example.jsonc wrangler.jsonc
```

This step is required: every later Wrangler command reads `wrangler.jsonc`. It is ignored by git. You replace its example values in steps 5 to 7.

### Try it locally (optional)

```sh
npx wrangler@4.172.1 deploy --dry-run --outdir .wrangler/dry-run
npx wrangler@4.172.1 d1 execute coyote-bridge-capy-example --local --file=schema.sql
```

The first command bundles the Worker without contacting Cloudflare. The second creates the whole schema in a local database under `.wrangler/`, using the example database name still in your `wrangler.jsonc`. Both outputs are ignored by git.

## 4. Find the agent's Capy user id (not yet verified on a live account)

`ACTOR_ID` is the Capy user id of the account the API key belongs to. List the users the key can see and pick that account's `id`:

```sh
curl -sS -H "Authorization: Bearer $CAPY_API_KEY" https://api.capy.ai/api/v1/users
```

Keep the key in an environment variable for this one command; do not paste it into a file.

## 5. Create the database

```sh
npx wrangler@4.172.1 login
npx wrangler@4.172.1 d1 create coyote-bridge-capy
```

If you have more than one Cloudflare account, Wrangler asks which to use; pick the same one every time. After creating the database, Wrangler offers to add it to your configuration file. **Answer no.** The snippet it prints uses a binding name made from the database name, and this Worker needs the binding to stay `DB`, as it is in the example.

Copy only the `database_id` it prints into `wrangler.jsonc`, with your own names for the Worker and database. Then create the schema:

```sh
npx wrangler@4.172.1 d1 execute coyote-bridge-capy --remote --file=schema.sql
```

`schema.sql` is the whole schema for a new install. The other `.sql` files and `migrations/` are for databases made by earlier builds and for features that are off; do not apply them.

## 6. Protect the approval page

Creating the application below was run on a live account. Signing in through it as the owner was done once, on a test deployment of v0.1.0 with Claude as the client.

In the Cloudflare dashboard, open **Zero Trust**, then **Access controls**, then **Applications**. (Older dashboards show this as Zero Trust, Access, Applications.)

1. Choose **Create new application**, then **Self-hosted and private**, and continue.
2. Under Public hostnames, the form offers separate subdomain, domain and path fields. If your `workers.dev` domain is awkward to pick there, choose **Switch to custom input** and type the whole address in one field: `<your worker address>/approve`, without `https://`.
3. Under Access policies, choose **Create new policy**. Give it a name, leave the action as **Allow**, set the selector to **Emails** and enter your own email address. Add nothing else, and save the policy. It is attached to the application.
4. Give the application a name and choose **Create**.
5. Open the application again. On its **Additional settings** tab, choose **AUD tag** and copy the Application Audience (AUD) Tag.

Put that tag into `ACCESS_AUD`, your team address `https://<team>.cloudflareaccess.com` into `ACCESS_TEAM_DOMAIN`, and the email from the policy into `OWNER_EMAIL`. Your team address is where the browser is sent when you open `/approve` once the application exists. Without these three the Worker refuses every approval.

The Worker does not have to be deployed before you create the application; only its address has to be known. After step 8, opening `https://<your worker address>/approve` in a browser should send you to your Access login, while `/health` still answers directly.

## 7. Fill in the settings and secrets

Replace every example value in `wrangler.jsonc` (see Settings below). Leave `CALLBACK_HOSTS` empty. Then set the two secrets; each command prompts for the value. The Worker does not exist yet, so the first command asks whether to create one with that name and add the secret to it. Answer yes; step 8 then deploys the code to it.

Check that both were stored before you go on: `npx wrangler@4.172.1 secret list` should name both. In one test run these commands failed with a Cloudflare error before the first deploy and stored nothing. If either is missing, or `/health` in step 8 answers 503 with `no_enabled_identity`, run the two `secret put` commands again after deploying.

```sh
npx wrangler@4.172.1 secret put CAPY_API_KEY
openssl rand -base64 32      # copy the output
npx wrangler@4.172.1 secret put SUBSCRIPTION_ENCRYPTION_KEY
```

## 8. Deploy and check

```sh
npx wrangler@4.172.1 deploy
curl -sS https://<your worker address>/health
```

`deploy` prints your Worker's address. The example configuration does not set `workers_dev` or `preview_urls`, so Wrangler warns that both are enabled by default: the Worker is served on its `workers.dev` address, and Cloudflare's preview addresses for its versions are on. To switch preview addresses off, add `"preview_urls": false` to `wrangler.jsonc` and deploy again.

`/health` answers `{"service":"capy-wake-bridge","status":"ok","problems":[]}`. The service name is an internal identifier and is the same for every install. With no cron trigger, nothing is scanned and nothing is sent; a tool call from an approved connection still calls Capy with the agent's key.

## Settings

| Name | Kind | Value |
|---|---|---|
| `DB` | D1 database | this agent's own database |
| `TARGET` | text | the agent's name in event subscriptions: lowercase letter first, then lowercase letters, digits, `_` or `-`, at most 32 characters. Choose once; see below |
| `ACTOR_ID` | text | the agent's Capy user id |
| `CALLBACK_HOSTS` | text | comma-separated hosts that may receive notifications; empty accepts none |
| `ACCESS_TEAM_DOMAIN` | text | your Access address, `https://<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | text | the audience tag of the Access application that covers `/approve` |
| `OWNER_EMAIL` | text | the only login that may approve a connection |
| `CAPY_API_KEY` | secret | the agent's Capy API key. Every approved connection reads and writes with it, in **every project it can reach**. The default install has no narrower project limit |
| `SUBSCRIPTION_ENCRYPTION_KEY` | secret | 32 random bytes, base64 (`openssl rand -base64 32`) |

Never put the two secrets in a configuration file.

### Choosing `TARGET`

`TARGET` is part of the identity of every notification the Worker sends, and is used to recognise one it has already sent. **Do not rename it on a running install**: the Worker would treat past events as new. A value outside the pattern disables the Worker (`/health` answers 503) rather than falling back to another name.

## Before you connect anyone

Publish a privacy notice **first**, and set `PRIVACY_NOTICE_URL` and `OPERATOR_CONTACT` before you add the connector to any client. The sign-in page and the approval form show a short notice before anything is approved, with your link once it is set. Adding the connector already stores the client app's registration and a pending sign-in request, before that page is shown, so the notice has to be available beforehand, not only there. The template lists what this release stores and logs. Read [ACCEPTABLE-USE.md](ACCEPTABLE-USE.md).

`POST /register` and `GET /authorize` are public and are capped, not rate-limited. If you serve the Worker from your own Cloudflare zone, consider a rate limiting rule for those two paths; see [SECURITY.md](SECURITY.md). This is optional and untested here.

Keep the defaults: the D1 database private, secrets only as Worker secrets, `/approve` behind Access, no schedule and no callback host. The Worker has no debug or log endpoint; do not add a public one.

## Connecting ChatGPT (not yet verified on a live account)

1. In ChatGPT, add a connector with the address `https://<your worker>/mcp`.
2. ChatGPT opens the Worker's sign-in page, which shows a pairing code.
3. Open `https://<your worker>/approve`, sign in through Access as `OWNER_EMAIL`, and approve that code. Approve only a code you just started yourself.
4. Ask the assistant to list your Capy projects.

Approving grants that connection ordinary Capy writes as well as reads, with the installed key's reach. It is not a read-only grant, whatever label the client shows.

## Optional settings, all off unless set

| Setting | Effect |
|---|---|
| `PRIVACY_NOTICE_URL` | the https address of your privacy notice, linked from the sign-in page and the approval form. Unset, those pages say no notice was published. See [PRIVACY-NOTICE-TEMPLATE.md](PRIVACY-NOTICE-TEMPLATE.md) |
| `OPERATOR_CONTACT` | a name or address shown on those pages as the operator, at most 200 characters |
| `BRIDGE_PROFILE_NAME` | the name the agent's messages are labelled with; default is `TARGET` with a capital letter |
| `CAPY_OPTIONAL_WRITES` | names of newer Capy write tools to list; default none. `capy_review_start` is one of them: see Starting a code review below |
| `CAPY_USAGE_ENABLED`, `RESOURCE_PLANNING_ENABLED`, `BRIDGE_PROFILE_ENABLED` | extra read-only tools; default off |
| `OAUTH_CLIENTS` | which built-in client apps may sign in: `chatgpt`, `claude` or both, comma-separated. Unset or blank means ChatGPT only, which is how the example ships; set `chatgpt,claude` to admit Claude. A name it does not know switches sign-in off for everyone |
| `OAUTH_REDIRECT_URIS` | further sign-in redirect addresses you admit for another MCP client; default none. See Claude and other MCP clients below |

`BRIDGE_IDENTITIES_JSON`, `DOT_ROUTING_ENABLED`, `OWNERSHIP_ENABLED`, `CONTINUITY_ENABLED`, `CONTINUITY_V2_WRITES_ENABLED`, `CREW_CONNECTION_DELEGATION_ENABLED` and `WORKSPACE_AGENTS_JSON` switch on features that are not part of v0.1. Leave them unset.

## Starting a code review

`capy_review_start` asks Capy to review one GitHub pull request. It is off unless you add it to `CAPY_OPTIONAL_WRITES`.

- **Cost.** A review can use your Capy plan's review allowance or credits. The bridge cannot see what a review costs and sets no budget. Check your Capy plan before you switch this on.
- **Nothing automatic.** No schedule or event in the bridge starts a review. A review starts only when a connected assistant calls the tool.
- **No built-in confirmation.** Once you switch the tool on, the bridge performs every valid call. The tool is marked as a consequential write, and some MCP clients ask you before running such a tool, but that is the client's choice and the bridge cannot require it. Whether ChatGPT or Claude asks has not been tested with this tool. If you need a guaranteed prompt before each review, leave the tool off.
- **One pull request, one commit.** The call names the repository, the pull request number and the full head commit, so a pull request that moved since you looked is not reviewed by surprise.
- **Capy decides.** The bridge has no access to GitHub. Whether the pull request can be reviewed (open, not a draft, at that commit, reachable with your key) and whether a round already exists for it are Capy's decisions. The bridge sends one start request and passes back Capy's answer or refusal; the answer says `started` or `adopted`. The bridge does not match earlier rounds by itself, because a round at the same commit can belong to a different base branch.
- **Never sent.** Capy's option to refresh a finished round is never sent, and neither is a model choice; the tier can be `low` or `medium` only.
- **Retries.** Each call carries a key you choose. If an answer is lost, repeat the call with the same key and the same commit. How Capy treats a repeated key is described by Capy and has not been tested here.
- **Not for limited profiles.** A profile limited to named projects does not get this tool, because a repository names no project the bridge could check.

This tool is tested against a stand-in for Capy only. It has not been run against Capy itself, so no review has been started through it.

## Claude and other MCP clients

Sign-in is accepted only from client apps whose redirect address the Worker recognises. As shipped, only ChatGPT may sign in. To admit Claude (`claude.ai`) as well, uncomment the `OAUTH_CLIENTS` line in your `wrangler.jsonc` so it reads `"OAUTH_CLIENTS": "chatgpt,claude"`, add the comma the line before it then needs, and deploy again. A Worker with no `OAUTH_CLIENTS` setting admits ChatGPT alone, so upgrading an existing install changes nothing until you add the setting. ChatGPT and, since 10 December 2026, Claude have been used with the author's own deployment of an earlier build of this code. Claude sign-in was also verified on a v0.1.0 test deployment; a Capy read was not tested. See [Verification](docs/VERIFICATION.md).

To admit another standards-following remote MCP client, list its exact OAuth redirect address in `OAUTH_REDIRECT_URIS`, comma-separated, at most eight:

- A hosted client: its full `https://` address on a named host, with no port, query or fragment. Only that exact address is accepted; there are no wildcards.
- A desktop client that listens on your own machine: `http://127.0.0.1/<path>` or `http://[::1]/<path>`, written without a port. Any port except 0 is then accepted on that address and path, because such clients pick a port when they start. The name `localhost` is not accepted; use the address. No desktop client has been tried, so treat this as untested.

Take the address from the client's documentation or from the error it shows when sign-in is refused. An entry the Worker cannot accept, or one on a built-in app's host, switches sign-in off for every client until it is corrected, so a typing mistake cannot widen access.

Removing an app from `OAUTH_CLIENTS`, or an address from `OAUTH_REDIRECT_URIS`, stops its sign-ins, codes, new tokens and tool calls while it is off. It is a pause, not a revocation: put the setting back and connections approved earlier work again without a new approval. To end connections for good, delete their rows from the `oauth_tokens` table in your D1 database. Deleting every row disconnects every client, and each then needs a new approval. That follows from how the Worker looks tokens up; it has not been run as a procedure.

Every connection, from any client, is still approved by you with a pairing code behind Access, and gets the same Capy access as any other. Claude and any client admitted by address get the Capy tools only: event subscriptions, notifications and changes to the thread watch list stay with ChatGPT. After you enter a pairing code, the approval page shows the request behind it (client app, full callback address including any ChatGPT connector id, client id, start time and how many other sign-ins are waiting) and approves nothing until you confirm on that page. Check those details against the sign-in you started. A loopback address can be claimed by any program running on the same computer, so approve a pairing code only for a sign-in you started yourself.

## Notifications (optional, and unverified in ordinary chats)

This is a separate decision. The Worker can scan Capy once a minute and post a signed notification to a host that subscribed, when an issue the agent is involved in changes or the agent is tagged in a watched thread. A notification is a prompt to re-read Capy, never an instruction.

What has been observed: a compatible host accepting the signed request with HTTP 2xx. What has not: an ordinary ChatGPT chat taking a turn because of it. Do not rely on it.

1. Set `CALLBACK_HOSTS` to the exact host that should receive notifications. For ChatGPT that is `connectors.api.openai.com`, the address its connector events call back from; it is the value used on the author's own deployments of earlier builds and has not been run with this package. Every other destination stays refused, and with the setting empty nothing is sent. From then on, accepting a subscription posts a signed verification request to that host.
2. Add the cron trigger `* * * * *`.
3. Check `/health` and read [docs/RECOVERY.md](docs/RECOVERY.md).

To turn it off again, remove the cron trigger and empty `CALLBACK_HOSTS`.
