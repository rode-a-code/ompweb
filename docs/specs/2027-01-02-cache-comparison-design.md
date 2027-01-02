# Cache comparison of models

Status: accepted (2027-01-02). Mock: `ompweb-mocks/round3` ("Cache status" in `PROTO.md`).

## Intent
Before sending, the user sees what the next message costs with the selected model, what it would cost after switching to another one, and from which step on switching is cheaper. Shown in the prompt cache panel (the models the user works with) and in the model picker (every model with a price).

## Terms
- **Step**: one request to the model (the chat's activity rows use the same word).
- **Chat size** `C`: the live context token count, else prompt + output of the newest answer; never below the cached part of the entry looked at.
- **Base**: the model that gave the newest answer since the last compaction. Switching is measured against it. Usually the selected model; not after the user picked another one without sending yet.

## Prices
- `/api/models` `modelList` rows gain `cost?: ModelPrices` from omp's catalog `cost` ($ per million tokens): `{ input, output, cacheRead, cacheWrite, longContext?: { inputThreshold, input, output, cacheRead, cacheWrite } }`. Every number must be finite and >= 0, and `input` and `output` above 0; otherwise `cost` is left out (free, contributor and unknown prices come as zeros). A malformed `longContext` alone is dropped.
- `longContext` rates apply to the whole request when its prompt is above `inputThreshold` (Claude Haiku 5.5: 100k).
- Write rate: provider `anthropic` writes at its 1-hour rate, 2 x `input`, unless the newest lifetime an answer of that provider recorded in this chat is 5 minutes (then `cacheWrite`). omp asks Anthropic for 1-hour entries; the chats on the owner's server confirm it (every `cttl` is `ephemeral1h`, `cost.cacheWrite` = 2 x input). Every other provider: `cacheWrite`, or `input` when that is 0 (no separate write price).
- Read rate: `cacheRead`, or `input` when that is 0 (no cached price).
- The panel's own two numbers (with/without cache) come from these prices too. `promptCacheInfo` no longer derives rates from past answers and no longer returns costs.

## Which models still hold the chat
One pass over the transcript (`MAX_SCAN` messages, answers newer than the newest compaction only, as `promptCacheInfo` does today) keeps per model the newest answer that used the cache: time and prompt size.
- Lifetime: the newest `cttl` of that model. Providers that record none (GLM, OpenAI, DeepSeek): `UNDECLARED_LIFETIME_MS` = 30 min, for the comparison only. Measured on 70k follow-up requests on the owner's server: up to 30 min after the last answer about 95% still hit the cache, 30 to 60 min about 70%, later under 10%. The chip keeps saying nothing for these providers: a measured guess is no countdown.
- While a run is active, the base counts as cached (omp may keep the entry alive in ways the transcript does not show).

## Costs
`g` = average growth of the prompt per step, `o` = average answer, over the newest 50 pairs of neighbouring answers of one model since the compaction (negative growth skipped); with fewer than 5 pairs the defaults `g` = 1500, `o` = 1000.
- cached request = `cached x read + (C + g - cached) x write + o x output`
- fresh request = `(C + g) x write + o x output`
- `first` = cached request while the model's entry lives, else fresh request
- `step` = `C x read + g x write + o x output` (constant; the chat's growth over many steps is left out)

Against the base, with `df = first - base.first`, `ds = step - base.step`:

| | `ds < 0` | `ds >= 0` |
|---|---|---|
| `df < 0` | cheaper right away | `ds = 0`: right away; else cheaper up to step `ceil(-df / ds)` |
| `df >= 0` | cheaper from step `floor(df / -ds) + 2` | not cheaper |

Above 999 steps: "not cheaper" (from) and "right away" (for the first N). A model whose `contextWindow` is below `C + g` is `tooLong`: no numbers; when it is the selected one, the headline says so instead. Without a price for the base, rows show numbers without a verdict.

## Code
- `lib/prompt-cache.ts`: `chatCacheStats(messages, contextTokens): ChatCacheStats | null` (null without an answer since the compaction), `compareModelCosts(stats, models, { now, running }): Map<key, ModelCost>` with key `provider:modelId`. Pure. `ModelCost` = `{ first, step, fresh, cached: boolean, verdict }`, verdict `{ kind: "base" | "now" | "never" | "tooLong" } | { kind: "from" | "until", step } | null`. `promptCacheInfo` shares the scan helpers and loses `withCache`/`withoutCache`.
- `promptCacheInfo` `otherModel`: also when the newest answer came from another provider and the selected model has no answer since the compaction. It certainly holds nothing then, whatever its provider says about lifetimes. A selected model that did answer but records no lifetime still gives null.
- `lib/recent-models.ts` (server): `recentModelKeys()`: `provider:model` of the 20,000 newest uses in the existing usage database, most used first, at most 12; cached 10 min. Reads through the timestamp index (about 20 ms on 250k rows; an aggregate over 30 days takes 1.5 s and would block the server). No database file: empty, and the file is not created. Any error: empty. `GET /api/models` adds `recentModels` outside the models cache.
- `comparisonRows(modelOptions, recentModels, stats, selected)` (in `lib/prompt-cache.ts`): selected, base, other models that answered in this chat, then `recentModels`; only models in the list with a price (selected and base also without one); a recent model is skipped when the list of candidates has a newer `revision` of the same provider and `identity` class + family; at most 6. Without recent models, or with a single row: also the newest of each family of the selected model's provider.
- `ChatWindow` computes stats (memo on `messages` and the token count) and passes them to `ChatInput`; costs are computed only while the panel or the picker is open.

## Interface
**Panel** (`PromptCacheControl`, 340 px, on phones at most `100vw - 16px`). Headline sentence as today, its numbers are `first`/`fresh` of the selected model (`nextOtherModel` gains the cost when known). The two-line with/without box becomes the table:

```
                    First message   Each step after
✓ Opus 5.6                  $0.06             $0.06
  Current model
  Sonnet 5.6                $0.55             $0.03
  Cheaper from step 18
```
- Rows are buttons (at least 44 px high on phones) that pick the model as the picker does, then close the panel; the selected row is marked and only closes. Verdict of the base: "Current model" when it is the selected one, else "Used so far". Long names end in an ellipsis; numbers never wrap.
- Notes: the time sentence as today; "Estimate at API prices for this chat of 133k tokens, with an average answer."; when the base records no lifetime: "{model} doesn't say how long it keeps a chat cached; counted as 30 min."
- Without prices the sentence without numbers stays and the table is left out.

**Picker**: a priced model's row gets a second line, `First $0.55 · Cheaper from step 18` (base: `First $0.06 · Current model`), also in search results. No line in a chat without an answer. The footer says once: "Costs are estimates at API prices for this chat."

Money: cents, `<$0.01` below one cent. No new colour meanings; the verdict is text. All strings in the four locales.
