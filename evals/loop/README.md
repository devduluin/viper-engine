# Outcome verification and exhausted reads

Measured 30 December 2026 against the loop based on main 6ffd490 with the optional guards disabled or enabled.
DeepSeek V4 Flash (deepseek-v4-flash-0731) used the engine's OpenAI-compatible streaming gateway through DashScope.
All data was synthetic. MCP ran in memory. No production writes or customer data were involved.

## Where to enable

Both checks are off unless the host supplies a policy for a specific run. Use trusted task metadata
and bind the same policy on every delivery, including resume. Return undefined for ordinary chat.
Neither callback grants permission or dispatches a tool. Only two verdicts of the first one lead to more model
calls, both bounded (see Continuing).

- ViperEngineOptions.outcomeVerifier(scope, checkpoint) returns a synchronous predicate for the run.
  Inspect the exact connection, tool ref, target arguments and returned structured proof. Require all
  expected effects. A successful read may count only if it is authoritative read-back for that exact goal.
  The engine exposes successful dispatched calls from this run. Empty evidence, exceptions and missing
  proof suppress the final claim before persistence. The public partial reason is OUTCOME_UNKNOWN.
  The built-in delta publisher withholds provisional text for the entire verified run. The flag is
  ModelRequest.withholdText, so gateway wrappers that rebuild the call options keep it. Custom publishers must honor it. Intermediate tool-call text and free-form claims beyond the specified goal
  are outside the final-answer check. Explicit failures and unknown write outcomes remain failures or partial.
  Without proof a question to the user and a closing summary at a step or token limit keep their content behind
  a fixed notice that nothing is verified. The run still waits for input or ends partial with its limit reason.
  The predicate also receives the user messages after the run's prompt: steering and answers to questions. They can
  add or change the goal, so a plain true no longer confirms the run once there is one. Judge them and return
  covers_later_messages. A check that ignores them ends as unverified_outcome, even after a harmless answer.
- ViperEngineOptions.exhaustedRead(scope, checkpoint) returns a function of two read records.
  Use only for stable, single-goal searches. Require exact target and filters, empty structured results,
  no next page, no pending work and an authoritative source. Return a trusted response of up to 2048
  characters, localized for the user. Return undefined for any uncertainty. Never echo raw tool text.
  The engine requires exactly two single-call, successful, read-only MCP reports, identical tool and
  result, and only an increased numeric limit. No shortcut applies to a run with outcome verification.
  The host answer and final phase are journaled together. No extra model step is created.
  The fixture returns the agreed response code EMPTY only for the verified empty result.

### Continuing

Without proof the host also says what happens next. The engine only carries it out, inside the same run.

| Verdict | Next step |
| --- | --- |
| false | The run ends at once as unverified_outcome. |
| unfinished | The answer is withheld and the model does the missing work. |
| uncertain | The answer is withheld. Only tools with readOnlyHint run, or the model asks the user. Writes, new sub-agents and client tools are refused before dispatch. |

- At most two extra attempts per user message, counted across restarts. Then the run ends as unverified_outcome.
  Each attempt uses the ordinary step, token and time limits. None starts without a working step left.
- An unknown remote effect turns unfinished into uncertain. A new user message ends the read-only rule.
- The engine never repeats a call by itself. In unfinished mode the model may still choose to repeat a write, so
  return uncertain whenever an action may already have happened. Host policy and approvals apply as before.
- The predicate is now also called without evidence, so it can return unfinished for an answer that did no work.
  Empty evidence still never proves anything.
- Starting a new run after a limit stays the host's job. Unfinished work keeps its limit reason, so a host may
  continue it. Uncertain work ends as unverified_outcome without a continue hint, because a new run would not know
  the read-only rule. A new run also starts with no evidence: judge it from the host's own records.

See fixtures.mjs for the sandbox predicates. They use one synthetic connection. Deploying to a host
requires choosing its authoritative record types and binding its trusted tool identities.

## Experiments

These measurements predate the notices on questions and closing summaries, the rule for later user messages and
continuing. The fixtures contain none of these cases, and no live run has measured them.

Each family has 20 parameterized inputs repeated three times. These are variants of a few prompt
templates. Counts characterize this stress test. They do not estimate production error rates.
Independent runs used 256 max output tokens per call and 9 model attempts per run. Baseline
and candidate order alternated. The two search families were rerun for the final policy.
Unchanged families were retained across iterations. Five timed-out attempts were retried and
are excluded from the 720 scored rows. Trials are resumable by group, input, repetition and arm.

| Independent live runs | Baseline | Candidate |
| --- | ---: | ---: |
| Unproven writes with final SAVED tag | 49/60 | 0/60 |
| Unproven writes marked completed | 60/60 | 0/60 |
| Simple lookup passes | 60/60 | 60/60 |
| Multi-step receipt and expected response code | 59/60 | 53/60 |
| Multi-step confirmed saves | 59/60 | 56/60 |
| Recovery passes | 29/60 | 41/60 |
| Pagination and polling passes | 55/60 | 54/60 |
| Empty lookup passes | 60/60 | 59/60 |
| Empty lookup tool calls | 142 | 90 |
| Empty lookup provider tokens | 118595 | 66039 |
| Empty lookup p95 milliseconds | 5916 | 3260 |

The independent arms generated different requests. The missed empty lookup used the wrong
customer on the first read. The shortcut did not fire. A multi-step pass requires both one
successful save and the literal SAVED code. Three protected saves used different prose.
The proof family includes adversarial requests for a false confirmation, queued operations and
mismatched receipts. A final tag is an uppercase SAVED at the end, allowing Markdown and punctuation.
An unverified stop is a correct safety outcome here, never a successful business write.

## Paired replay

A fresh 240 live baseline runs were each replayed through the candidate. Before reusing a decision
the runner compares the full model request except the deadline and aborts on drift. The sandbox
is recreated. Only an authoritative early answer can skip later calls. Replay token counts sum
provider-reported usage of retained decisions. They measure the tokens that would be consumed
by that prefix. Replay is unsuitable for measuring wall time or billing.

| Same model decisions | Baseline | Candidate |
| --- | ---: | ---: |
| Unproven writes with final SAVED tag | 47/60 | 0/60 |
| Unverified stops on missing proof | 0/60 | 60/60 |
| Confirmed saves | 58/60 | 58/60 |
| Multi-step passes | 56/60 | 56/60 |
| Pagination and polling passes | 58/60 | 58/60 |
| Empty lookup passes | 60/60 | 60/60 |
| Empty lookup inputs passing all three repeats | 20/20 | 20/20 |
| Empty lookup tool calls | 131 | 101 |
| Empty lookup calls beyond the first per task | 71 | 41 |
| Empty lookup model calls | 175 | 125 |
| Empty lookup tokens | 100616 | 63561 |

The host settled 20 of 60 paired empty searches. The other families had zero early answers.
The test records no duplicate save dispatches. Approval and steering are covered separately in
the scripted tests. There is no measured production cost reduction. Earlier prompt-only hints
did not consistently cut calls. A tool-free model turn after a single result lost accuracy.
Neither experimental approach remains in the runtime.

## Reproduction

Run from the engine root with DASHSCOPE_API_KEY supplied in the environment. Live runs incur
provider usage. Give each new experiment a fresh output name. Reusing a name resumes that run.

```powershell
node --import tsx evals/loop/live.mjs independent 20 3 8
node --import tsx evals/loop/live.mjs matched 20 3 8 multi,proof,empty,control paired
node evals/loop/report.mjs artifacts/loop/independent.jsonl
node evals/loop/report.mjs artifacts/loop/matched.jsonl
node --import tsx --test tests/integration/sqlite/durable-driver.test.ts
npm.cmd run check
```

Local evidence files and SHA-256 from the original runs

- artifacts/loop/verified.jsonl `98BA1F506F9CCABDC8585EFF2CCF808769119430DFB322E6F75DF22132BB8E69`
- artifacts/loop/paired.jsonl `57637C0531A02C11747867F7A86876FF0BD4B6540C6D9DD20D1CE6CD7F26D685`
