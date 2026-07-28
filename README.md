# Nexus AI OS

An AI operating system kernel that runs at the edge on Cloudflare Workers.

Nexus models AI work the way an operating system models computation: **capabilities** are
the syscall table, **processes** are the unit of scheduled work, a **scheduler** enforces
admission control and deadlines, and an **event bus** produces an auditable trail of every
state transition. The entire kernel is dependency-free TypeScript that compiles to an
18 KiB gzipped Worker bundle.

---

## Architecture

```
                      ┌─────────────────────────────┐
   HTTP request  ───► │  Worker entrypoint (index)  │
                      │  request id · CORS · auth   │
                      └──────────────┬──────────────┘
                                     │
                      ┌──────────────▼──────────────┐
                      │           Router            │  exact + :param matching
                      │      404 vs 405 accuracy    │
                      └──────────────┬──────────────┘
                                     │
                      ┌──────────────▼──────────────┐
                      │           Kernel            │
                      │  resolve → authorize →      │
                      │  validate → schedule → run  │
                      └───┬───────────┬───────────┬─┘
                          │           │           │
             ┌────────────▼──┐  ┌─────▼──────┐  ┌─▼────────────┐
             │  Capability   │  │ Scheduler  │  │  Event bus   │
             │   registry    │  │ priority + │  │  audit trail │
             │ (syscalls)    │  │ deadlines  │  │              │
             └───────────────┘  └────────────┘  └──────┬───────┘
                                                        │
                                            ┌───────────▼───────────┐
                                            │  Store: KV │ memory   │
                                            └───────────────────────┘
```

### Design decisions

| Decision | Rationale |
| --- | --- |
| No web framework | Keeps the bundle tiny and cold starts fast; routing semantics stay owned by the project. |
| Capabilities declare schemas | Validation and authorisation happen once in the kernel, so handlers receive trusted input. |
| Scheduler is admission control, not pre-emption | Workers are single-threaded per isolate; bounding concurrency and enforcing deadlines is what actually protects latency. |
| Store behind a narrow interface | Identical behaviour on Cloudflare KV and in-memory, so tests and local dev exercise the real code paths. |
| Failures become records, not exceptions | A failed capability yields a terminal `failed` process with a structured error, preserving the audit trail. |

---

## Quick start

```bash
npm install
npm test          # 58 unit + integration tests
npm run build     # typecheck + Worker bundle
npm run dev       # local workerd runtime on :8787
node scripts/smoke.mjs   # 23-check end-to-end suite
```

---

## HTTP API

All responses use a uniform envelope.

```jsonc
// success
{ "ok": true,  "data": { }, "meta": { "requestId": "req_...", "durationMs": 3 } }
// failure
{ "ok": false, "error": { "code": "E_NOT_FOUND", "message": "...", "details": {} }, "meta": { } }
```

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/` | – | Service index and route table |
| `GET` | `/health` | – | Liveness, kernel identity and metrics |
| `GET` | `/api/v1` | – | Version index |
| `GET` | `/api/v1/system/info` | – | Kernel identity, uptime, counters |
| `GET` | `/api/v1/system/metrics` | – | Process counters and scheduler stats |
| `GET` | `/api/v1/capabilities` | – | All capabilities with input schemas |
| `GET` | `/api/v1/capabilities/:name` | – | One capability contract |
| `POST` | `/api/v1/syscall` | –¹ | Execute a capability (returns `201`) |
| `POST` | `/api/v1/capabilities/:name/invoke` | –¹ | Shorthand invoke; body is the capability input |
| `GET` | `/api/v1/processes` | – | List processes (`?limit=`, `?state=`, `?owner=`) |
| `GET` | `/api/v1/processes/:id` | – | Read a process record |
| `POST` | `/api/v1/processes/:id/cancel` | key | Cancel a non-terminal process |
| `DELETE` | `/api/v1/processes/:id` | key | Delete a process record |
| `GET` | `/api/v1/events` | – | Kernel audit event trail |

¹ Open unless the invoked capability is itself `privileged`.

### Example

```bash
curl -X POST https://<your-worker>/api/v1/syscall \
  -H 'content-type: application/json' \
  -d '{
        "capability": "text.summarize",
        "input": { "text": "…long document…", "maxSentences": 3 }
      }'
```

```jsonc
{
  "ok": true,
  "data": {
    "id": "proc_01kym15k6fkzp771vgmn8g",
    "capability": "text.summarize",
    "state": "succeeded",
    "attempts": 1,
    "durationMs": 1,
    "result": { "summary": "…", "sentences": ["…"], "compressionRatio": 0.6032 }
  }
}
```

---

## Capabilities

| Capability | Permission | Description |
| --- | --- | --- |
| `system.echo` | public | Echo a payload with execution metadata (liveness probe) |
| `system.hash` | public | SHA-256/384/512 digest via WebCrypto |
| `system.diff` | public | Structural JSON diff reported as JSON-path changes |
| `system.sleep` | privileged | Bounded yield; exercises deadlines and cancellation |
| `text.summarize` | public | Extractive summarisation, length-normalised sentence scoring |
| `text.sentiment` | public | Lexicon polarity with negation handling |
| `text.analyze` | public | Flesch reading ease, lexical diversity, reading time |
| `text.keywords` | public | Ranked keyword extraction over stop-word-filtered term frequency |

### Adding a capability

```ts
registry.register({
  name: 'domain.action',           // dotted lowercase
  version: '1.0.0',
  description: 'What it does.',
  permission: 'public',            // or 'privileged'
  timeoutMs: 5_000,
  input: {
    value: { type: 'string', required: true, maxLength: 10_000 },
  },
  handler: async (input, ctx) => {
    ctx.log('working', { processId: ctx.processId });
    return { value: input.value };
  },
});
```

The kernel validates input, enforces the permission tier, applies the deadline, records the
process and emits events — the handler only implements the logic.

---

## Process lifecycle

```
pending ──► running ──┬──► succeeded
                      ├──► failed      (after maxAttempts, retryable faults only)
                      └──► cancelled   (operator action)
```

`E_TIMEOUT`, `E_STORAGE` and `E_INTERNAL` are retried with exponential backoff up to
`maxAttempts` (max 5). Contract violations such as `E_BAD_REQUEST` are never retried.

---

## Configuration

| Binding | Required | Purpose |
| --- | --- | --- |
| `NEXUS_KV` | no | KV namespace for durable processes and events. Without it the kernel uses isolate-local storage. |
| `NEXUS_API_KEY` | no | Secret enabling privileged principals. Unset means privileged routes are closed. |
| `ENVIRONMENT` | no | Environment label reported by `/health`. |
| `RELEASE` | no | Version stamp reported by `/health`. |

```bash
# durable storage
npx wrangler kv namespace create NEXUS_KV     # paste the id into wrangler.toml
# privileged access
npx wrangler secret put NEXUS_API_KEY
```

Authenticate with either header:

```
Authorization: Bearer <NEXUS_API_KEY>
X-API-Key: <NEXUS_API_KEY>
```

---

## Deployment

### Activating the GitHub workflows (one-time, 10 seconds)

The CI and deploy workflows live in [`ci/github-workflows/`](ci/github-workflows). They ship
outside `.github/` because the automation token used to create this branch does not hold the
GitHub `workflows` permission scope. Activate them with:

```bash
mkdir -p .github/workflows
git mv ci/github-workflows/ci.yml     .github/workflows/ci.yml
git mv ci/github-workflows/deploy.yml .github/workflows/deploy.yml
git commit -m "ci: activate GitHub Actions workflows" && git push
```

Once moved, pushing to `main` runs `deploy.yml`, which typechecks, tests, deploys with
`wrangler`, and re-runs the smoke suite against production. Every push and PR runs `ci.yml`
(typecheck → test → build → smoke).

Required repository secrets:

| Secret | Where to get it |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare dashboard → My Profile → API Tokens → *Edit Cloudflare Workers* template |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare dashboard → Workers & Pages → Account ID |

Optional repository variable `PRODUCTION_URL` (e.g. `https://nexus-ai-os.<subdomain>.workers.dev`)
enables post-deploy production verification.

Manual deploy:

```bash
npx wrangler deploy --env ""
node scripts/smoke.mjs https://nexus-ai-os.<subdomain>.workers.dev
```

---

## Error codes

| Code | HTTP | Meaning |
| --- | --- | --- |
| `E_BAD_REQUEST` | 400 | Malformed body, bad query parameter, or schema violation |
| `E_UNAUTHORIZED` | 401 | Credentials were presented but invalid |
| `E_FORBIDDEN` | 403 | Endpoint requires a privileged principal |
| `E_CAPABILITY_DENIED` | 403 | Capability requires a privileged principal |
| `E_NOT_FOUND` | 404 | No such route or process |
| `E_CAPABILITY_UNKNOWN` | 404 | No such capability |
| `E_CONFLICT` | 409 | Duplicate capability registration |
| `E_PROCESS_STATE` | 409 | Illegal transition (e.g. cancelling a terminal process) |
| `E_QUOTA_EXCEEDED` | 429 | Scheduler admission queue is full |
| `E_SYSCALL_FAILED` | 500 | Capability handler failed |
| `E_TIMEOUT` | 504 | Capability exceeded its deadline |
| `E_STORAGE` | 503 | Persistence layer fault |

---

## Testing

| Suite | Coverage |
| --- | --- |
| `tests/kernel.test.ts` | Syscalls, authorisation, validation, retries, deadlines, lifecycle, metrics |
| `tests/capabilities.test.ts` | Text and system algorithms, registry invariants |
| `tests/http.test.ts` | Full HTTP surface: envelopes, status codes, auth, CORS, 404/405 |
| `scripts/smoke.mjs` | 23 end-to-end checks against a live runtime (local or production) |

## License

MIT
