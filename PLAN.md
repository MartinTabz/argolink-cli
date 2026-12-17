# Design notes

Why argolink-cli works the way it does, and what was learned about the ArgoLink API. The API facts marked "tested" were checked with a real key on 17 December 2026.

## Goal

People who are not technical use this through an AI assistant. They should only ever do two things: paste one message to their assistant, and paste a key into one web page.

## Decisions

**Login is a local web page.** It is served from `127.0.0.1`, so the key never goes through the AI chat. The page has a random address and checks the request's host and origin. It closes after use or after 15 minutes. The page is `assets/login.html`. It uses the Manrope and Plus Jakarta Sans fonts (SIL Open Font License), which ship with the package, so it loads nothing from the internet.

**No model has to be chosen.** The defaults are cheap. The user or the assistant can name another model, or change the defaults with `argolink default`.

**Every generation is a background job.** Assistants often stop a command after two minutes, but pictures and audio are answered in one long request and have no ID to come back to. A separate process holds that request and writes the result to `~/.argolink/jobs`. Without a terminal, the command returns after 90 seconds and prints the `argolink wait` command.

**Nothing is paid for twice.** The REST API does not deduplicate requests: sending the same picture request again with the same `Idempotency-Key` was charged again (tested). A paid request is therefore repeated only after a rate-limit answer. If the connection is lost, ArgoLink answers with a server error, or a long request reports a failure after its 200, the job ends with exit code 6 instead of trying again: the work may have been done and charged. Only a 4xx answer, or a refusal of the key or the balance, counts as nothing charged.

**Anything over $1 needs `--yes`.** So does anything whose price cannot be worked out: models billed by tokens, videos with references of unknown length, and any request with `--param`, since an extra field may change the price. `--param` cannot set the fields the command builds itself. The real safety net is a quota on the key.

**Options and prices come from ArgoLink's catalog.** `GET /api/catalog/v1/catalog` is public. Most new models work without an update. The exceptions are written by hand: both audio models and `grok-imagine-video-1.5`.

**No runtime dependencies.** Installing is fast and there is less to trust.

## API facts

| Fact | Source |
|---|---|
| Local pictures can be sent to `/v1/images/edits` as `data:` links | tested |
| Upload links work as a video's first frame | tested |
| A finished video reports `usage.billed_seconds` | tested |
| Audio reports `usage.duration_ms`; each started second is charged | tested |
| Long requests send spaces before the JSON, so an error can arrive with status 200 | spaces tested, error assumed |
| A read-only key is refused by `/v1/media/uploads` | documentation |
| Links last 7 days for pictures and videos, 30 for audio | documentation |
| The MCP server accepts an `idempotency_key` for videos and gives pictures a task ID | tested |

## Ideas for later

- Draft videos that are finished in full quality later.
- Sign-in through ArgoLink's MCP OAuth, so that no key has to be copied.
- Sending videos through the MCP server, where a lost request can be repeated safely.
