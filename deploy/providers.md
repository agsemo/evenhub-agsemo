# Provider gate check (issue #5)

`scripts/check-providers.ts` proves that the planner provider and the speech-to-text option work with synthetic data. It
sends nothing real: the planner request is a three-line invented chat, the audio is a spoken sentence you generate
yourself. It never prints a key, never takes a key as an argument, and prints redacted request and response summaries
plus one evidence line for the gate issue.

## Configure

Keys go into the local `.env` (ignored by git), never into the issue, a shell argument or a commit. Variables are the
ones in `.env.example`:

| Variable | Meaning |
|---|---|
| `PLANNER_PROVIDER` | `anthropic` or `openrouter`. `none` makes the planner check `NOT_RUN`. |
| `PLANNER_API_KEY` | Key for that provider. |
| `PLANNER_API_BASE_URL` | Optional. Defaults to `https://api.anthropic.com` or `https://openrouter.ai/api`. A trailing `/v1` is ignored. |
| `PLANNER_MODEL` | Exact model id. Leave empty on the first run to list the ids your key can use. The server defaults to `claude-opus-5-5` when it is empty and the provider is `anthropic`. |
| `STT_API_KEY` | OpenAI key. Not needed for a self-hosted server. |
| `STT_API_BASE_URL` | Empty means `https://api.openai.com`. For a self-hosted server, its HTTPS base URL. |
| `STT_MODEL` | Exact transcription model id of the chosen option. |

A self-hosted server must expose the OpenAI-compatible route `POST <base>/v1/audio/transcriptions` with multipart fields
`file` and `model`, answering JSON with a `text` field. If its route differs, put the full URL ending in
`/audio/transcriptions` into `STT_API_BASE_URL`. Plain `http` is accepted only on loopback, for a server on the same host.

## Create the synthetic WAV

The speech check needs a 16 kHz, mono, 16-bit PCM WAV, the same shape the glasses path produces. On macOS:

```sh
say -o sample.wav --data-format=LEI16@16000 "Please send the vendor checklist to Bob by Friday"
```

The script reads the header and refuses anything that is not 16 kHz mono 16-bit, shorter than 0.3 s or longer than 15 s.
`sample.wav` is not committed. Do not record real people or real work talk.

## Run

```sh
# first run: list the model ids the planner key can use
npm run check:providers -- --only planner

# set PLANNER_MODEL and STT_MODEL, then run both checks
npm run check:providers -- --audio sample.wav \
  --expect "Please send the vendor checklist to Bob by Friday" \
  --owner "<name>" --evidence-ref "<link to the issue comment>"
```

| Option | Effect |
|---|---|
| `--only planner` or `--only stt` | Run one check. The evidence line then reports `PARTIAL`. |
| `--audio <path>` | WAV file, default `sample.wav`. |
| `--expect <phrase>` | The phrase spoken in the sample. Required for a speech `PASS`: the transcript must contain at least 60 percent of its words. |
| `--owner`, `--evidence-ref` | Fill those fields of the evidence line. Both default to `unset`; the script does not invent names or links. |
| `--timeout-ms <n>` | Per-request timeout, default 60000. |

Exit codes: `0` every selected check passed, `1` a check failed, `2` `NOT_RUN`: a key, model, sample or `--expect` is
missing, or the run was inconclusive. A rate limit, a provider 5xx or 529, a network error, a timeout and a dropped
connection are inconclusive (the summary says so), not a failed gate: rerun. Wrong keys, bad requests, invalid or refused
output remain `FAIL`. Requests never follow redirects, so a key cannot be forwarded to another origin.

## What each check does

Planner, Anthropic: `GET /v1/models` (all pages) records the exact ids and their lifecycle. If `PLANNER_MODEL` is set and
listed, one draft request is made through the official SDK (`client.beta.messages.create`, no retries) with the request
the server sends: `max_tokens` 16000, the `server-side-fallback-2026-07-01` beta header with `fallbacks: "default"`, the
system prompt as one text block with an ephemeral cache breakpoint, `output_config` with effort `medium` and a
`json_schema` format. The header `anthropic-version` is `2026-10-21` (override with `--anthropic-version`). `thinking`,
sampling parameters and an assistant prefill are never sent: the model thinks on its own and rejects them. The model
that answered is read from the response and recorded as `served_model`, since a fallback can differ from the one asked
for.

Planner, OpenRouter: `GET /v1/models` to confirm the id, then one `POST /v1/chat/completions` with a strict
`response_format` JSON schema and `provider: { require_parameters: true, data_collection: "deny" }`, so the request only
reaches endpoints that support structured output and do not retain data.

The answer must parse as JSON and satisfy `contracts/planner-draft.schema.json`: reply text, task name, due candidate
(date or null), ambiguity flags, evidence refs, clarification flag. The provider receives a reduced copy of the schema
(length, count and pattern limits moved into field descriptions, because constrained-output modes reject them); the full
schema is applied to the result locally. The script also checks that the due date is a real calendar date and that every
evidence ref was in the input. It also rejects a due date in the past, a due date other than 2026-11-27 for the synthetic
"by Friday" unless `DUE_UNCLEAR` is flagged, a clarification request without a flag, invisible or direction-control
characters, and text over the limits counted in UTF-16 code units (an emoji counts as 2, the unit the server's outbox
validator uses). A refusal, a cut-off, an extra field or an unknown ref is a `FAIL`.

Speech: one multipart `POST /v1/audio/transcriptions` with the WAV and the model id. The check passes only with `--expect`:
the transcript must match at least 60 percent of the phrase's words. Without it the call is made and recorded but the
result is `NOT_RUN`, because a non-empty transcript alone would also pass for silence the provider invents text for.
A sample with no sound is refused before any request. Note on model names: the current OpenAI speech-to-text
guide recommends `gpt-transcribe` and lists `whisper-1` among models that shut down on 2027-02-26. The model is your
choice, set it in `STT_MODEL` and record the exact id.

A planner endpoint on a loopback address is reported as `NOT_RUN`, so a local fake can never be recorded as a provider
check. A speech endpoint on loopback is allowed (a self-hosted server on the same host) and is marked
`stt_endpoint=loopback` in the configuration field.

## Evidence line

The last line of the output is ready to paste into the issue:

```text
check; status; owner; decided_at; configuration; evidence_ref; next_action
```

`status` is `PASS`, `FAIL`, `NOT_RUN`, or `PARTIAL` (one check passed, the other did not run). The gate stays open unless
the status is `PASS`. `configuration` holds the provider, endpoint, exact model ids and anthropic-version, no keys. Attach
the redacted request and response summaries printed above it. If a field would be invented, the script prints `unset`:
fill it in by hand.

## Data terms (manual, owner confirms)

The script cannot judge data terms. Summaries below were read from the linked pages on 2026-11-20 and paraphrased. They
are a starting point: the owner opens each page, confirms the lines still hold, and posts the summary for the chosen
provider in the issue. Terms change, so the date matters.

- Anthropic ([API data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)), as of
  2026-11-20. Prompts and outputs are not stored by default, except for a few newer models that require 30-day
  retention. Retained data is not used for training without express permission. Zero data retention is an arrangement
  for eligible features, arranged with the account contact; flagged content can be kept up to 2 years regardless. The
  page notes that JSON schemas used for structured outputs are cached separately from message content, so no private
  data belongs in the schema (the planner draft schema holds none). Read again on 2026-11-21: the
  [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) (section B) say customer content from the
  services is not used to train models, and the privacy center article
  [How long do you store my organization's data?](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data)
  says API inputs and outputs are deleted on the backend within 30 days, with exceptions for content flagged under the
  Usage Policy (up to 2 years) and for explicit feedback.
- OpenAI ([API data controls](https://developers.openai.com/api/docs/guides/your-data)), as of 2026-11-20. Abuse
  monitoring logs are kept up to 30 days by default; the audio transcription endpoints are shown without that
  retention. API data is not used for training unless the organization opts in. Zero data retention needs approval
  from OpenAI and is then enabled per organization or project.
- OpenRouter ([provider routing and data collection](https://openrouter.ai/docs/features/provider-routing)), as of
  2026-11-20. Routing is per request: `data_collection: "deny"` (used by the script) limits routing to providers that
  do not collect data, `zdr: true` limits it to zero-retention endpoints. The default is `allow`, and some upstream
  providers may keep or train on prompts. The page says its policy tags are a best understanding, not each provider's
  own statement, and it did not state how long OpenRouter itself keeps prompts, so the owner should check that. Read
  again on 2026-11-21: the [privacy policy](https://openrouter.ai/privacy) (updated 2026-08-31) says OpenRouter does
  not use inputs or outputs for model training and does not keep audio, image or video files beyond routing, except
  for abuse, security, billing or legal reasons; upstream providers may keep or train on data unless routing is
  limited as above. The [zero data retention guide](https://openrouter.ai/docs/guides/features/zdr) announced
  screening of all traffic, including zero-retention traffic, for child-safety abuse from 2026-10-27.

Not verified by the script or by this summary: the retention actually applied to the owner's account or project.

Also record whether the rules of the event allow a hosted speech-to-text API. If they do not, use the
self-hosted option or the text fallback, and do not claim voice input.

### Issue comment for #5

Fill the angle-bracket slots after reading the chosen provider's page. Keep keys and `.env` contents out of it.

```text
Provider data terms
planner provider: <anthropic | openrouter>, model: <exact id>, page: <link>, read on <YYYY-MM-DD>
- retention: <what is kept and for how long, default>
- training use: <whether API data is used for training, and the opt-in rule>
- zero retention: <available or not, how it is requested, status for our account>
speech provider: <openai | self-hosted>, model: <exact id>, page: <link>, read on <YYYY-MM-DD>
- retention: <...>
- training use: <...>
- zero retention: <...>
event rule on hosted speech-to-text: <allowed | not allowed | unanswered>, source: <link>
owner: <name>
```

## AI drafting on the server

The same providers back the server's AI draft, which is off until `PLANNER_PROVIDER` is set. The template flow works
without it, and so does everything else. Variables are in `.env.example`.

| Variable | Meaning |
|---|---|
| `PLANNER_PROVIDER`, `PLANNER_API_KEY`, `PLANNER_API_BASE_URL` | The primary planner, as above. |
| `PLANNER_MODEL` | Empty means `claude-opus-5-5` for `anthropic` (an exact id, no date suffix). Required for `openrouter`. |
| `PLANNER_TIMEOUT_MS` | Budget of one draft, 25000 by default. The primary, the backup and the one corrective call share it. |
| `PLANNER_DAILY_TURNS` | AI turns per person per UTC day, text and voice together, 30 by default. |
| `PLANNER_BACKUP_PROVIDER`, `PLANNER_BACKUP_API_KEY`, `PLANNER_BACKUP_API_BASE_URL`, `PLANNER_BACKUP_MODEL` | The backup. `none` by default. |
| `STT_MODEL`, `STT_API_KEY`, `STT_API_BASE_URL`, `STT_TIMEOUT_MS` | Speech to text for voice turns. Without `STT_MODEL` voice answers "not configured". |

How a draft is made:

- The prompt has a stable system part (instructions and the role of the verified owner, no dates or sources, so the
  provider can cache it) and a per-request part: the owner's request, the time and zone, the destinations the server
  issued, the sources and the open tasks. Sources and task titles sit in delimited blocks marked as untrusted and are
  escaped, at most 12 snippets, already filtered by consent. The prompt version (`planner-v1`) is recorded.
- The model returns reply text, task title, a due phrase (words copied from the request, never a date), a destination
  reference, ambiguity flags and claims. Each claim names the evidence snippet that supports it or is marked as an
  assumption. The provider receives a reduced schema (structured output modes drop length, count and pattern limits);
  the answer is checked against the full schema and the server's own rules locally.
- The server resolves the due phrase with its date resolver (a phrase that appears nowhere in the request or the
  sources, an ambiguous time or a time that has passed asks the person instead of guessing), binds the destination to a
  reference it issued (the only one, or one the model named from the list), appends the attribution line and builds the
  proposal through the same path as a template. The person still confirms on the glasses.
- A reply that is not valid JSON or breaks a rule gets one corrective request that carries the reasons, never the
  earlier answer. If that fails too, nothing becomes a proposal: the client is told to use a template. A refusal, a
  cut-off, a rejected key or a rejected request ends the draft at once.
- The backup is used only after a timeout, a rate limit or an outage of the primary (a 5xx, a 529, a dropped
  connection). It gets the identical request. OpenRouter requests ask for `response_format` of type `json_schema`,
  `strict: true`, `require_parameters: true` and `data_collection: "deny"`.
- Each AI draft records the provider, the model that answered, the prompt version, the provider request id and whether a
  corrective call was needed, on the proposal. No prompt, source or answer text is logged or stored in the trace.
- The quota of `PLANNER_DAILY_TURNS` is kept in the database. A turn that never reached a provider is handed back. Over
  the limit the server answers `RATE_LIMITED` and the templates stay available.
  A voice turn takes one unit for transcription and drafting together. Once the audio has been sent to the speech
  provider the unit is kept, even when drafting is then not configured, because the provider has already done the work.
- A voice upload is decoded into one buffer that is zeroed when the request ends, and no audio is written to the database.
  The speech adapter makes one more copy for the upload body. That copy is freed by the garbage collector, not wiped.
- `PLANNER_API_KEY`, the backup key and `STT_API_KEY` stay on the server and are never sent to a client or logged.
