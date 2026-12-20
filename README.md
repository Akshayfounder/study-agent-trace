# study-agent-trace

A small study-planning agent, instrumented with Sentry Agent Tracing: every model call
and every tool call is a span with model name, latency, token usage and the tool result.

The agent reads a deadline list, asks a model (via OpenRouter) to plan the week, and lets
the model call two tools:

- `list_deadlines(days)` — what closes within N days, with days left
- `plan_sessions(hours_per_day)` — split the available hours across open items

## Run it

```bash
npm install
export SENTRY_DSN=...            # a Sentry project DSN
export OPENROUTER_API_KEY=...    # any OpenRouter key, a free model works
node agent.js "What should I study this week? I have about two hours a day."
```

Set `SENTRY_ENV` to separate runs (the post compares `v1-buggy` with `v2-fixed`).

## What the spans carry

| Span | Attributes |
| --- | --- |
| `study agent run` (`gen_ai.invoke_agent`) | agent name, model |
| `turn N <model>` (`gen_ai.chat`) | `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.latency_ms`, HTTP status |
| `tool <name>` (`gen_ai.execute_tool`) | tool name, call id, arguments, result count, result body |

## The bug the traces caught

v1 read `name` and `deadline` from the data file, which actually uses `title` and
`closes_at`. Every row became `undefined`, `days_left` became `NaN`, the filter dropped
everything, and the tool returned `[]` without complaining. The model then answered
confidently: "no deadlines in the next 30 days" — with six deadlines in the file.

v2 fixes the field names, uses `ceil` for days left so a deadline tomorrow reads as one
day instead of zero, and throws when nothing matches instead of handing the model an empty
list it can invent around.

MIT licensed.
