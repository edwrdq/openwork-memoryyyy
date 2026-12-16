# Cross-chat memory

Feature key: `memory`. Deployments: cloud and self-hosted. Author: `benjaminshafii`.

The agent keeps a small, human-readable memory on the local machine under `~/.openwork/memory/`:

- `MEMORY.md` is the index, injected into each session capped to its first 200 lines or 25 KB, whichever comes first.
- `topics/<slug>.md` holds one topic per file with YAML frontmatter (`type: user | feedback | project | reference`, `title`, `summary`, `sensitive`, `createdAt`, `updatedAt`).
- `transcripts/` holds optional plain-text transcript notes that search can scan.

## What changes

- Registered `openwork-memory` plugin injects the capped index into system context, offers `memory_read` and `memory_search` tools, detects "remember this" and "forget this", and asks the configured model after a meaningful exchange whether anything is worth keeping.
- Server routes under `/workspace/:id/memory` manage topics and extraction; extraction is a single lightweight completion through the active OpenWork model provider, with a 30-second debounce. The exchange is sent to that provider just as the chat exchange is.
- Settings > Memory lists, edits and deletes topics and opts into sensitive memories. The chat header shows a small memory pill; its cached status refreshes after write/delete events.
- Every plugin hook starts by checking `GET /managed-policy/memory`, which resolves the `memory` feature flag for the signed-in organization, and returns immediately when off.

## How to try

Turn `memory` on for an organization in `/admin` (or set the operator lock), open Settings > Memory to browse or add topics, then tell the agent "remember this: ..." or ask a question and check the topic appears. Restarting the app keeps the files.

## Fork local enable

This personal fork lists `memory` in `FORK_LOCAL_ENABLED_FEATURES` in `apps/app/src/react-app/domains/session/status/use-desktop-feature.ts` and `apps/server/src/managed-desktop-policy.ts`, so a local install runs the feature without a Den rollout. Remove both entries before proposing this upstream, then turn it on with the normal `/admin` rollout.

## Turning it off

The kill switch returns the flag to off; plugin hooks immediately stop reading or writing memory, and the settings tab and chat pill disappear. Existing files in `~/.openwork/memory/` stay on disk and are readable by hand.

## Watch

- Extraction failures never interrupt chat; the extraction route returns a bounded outcome and does not log memory content.
- Index growth: when `MEMORY.md` exceeds 200 lines or 25 KB, writes still succeed and report `indexOverCap`, and the injected index is truncated to the cap instead of deleting pointers.
- Topic and index files live on the OpenWork server's home directory and are not synced by this feature. During extraction, the exchange is sent to the active model provider for the single-shot decision.
