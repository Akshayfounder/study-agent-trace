const fs = require("fs");
const path = require("path");
const Sentry = require("@sentry/node");

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  tracesSampleRate: 1.0,
  sendDefaultPii: false,
  environment: process.env.SENTRY_ENV || "study-trace",
  release: "study-agent@2.0.0",
});

const MODEL = process.env.MODEL || "nvidia/nemotron-3.5-lightning:free";
const DATA = path.join(__dirname, "data", "deadlines.json");

function daysLeft(deadlineIso, now) {
  // v2: ceil, so a deadline tomorrow morning reads as 1 day, not 0.
  return Math.ceil((new Date(deadlineIso).getTime() - now.getTime()) / 86400000);
}

function listDeadlines(days) {
  const now = new Date();
  const items = JSON.parse(fs.readFileSync(DATA, "utf8"));
  // v2: the file uses title and closes_at. v1 read name and deadline, so every row was
  // undefined, the filter dropped them all, and the agent answered "no deadlines".
  const rows = items
    .map((d) => ({ name: d.title, url: d.url, deadline: d.closes_at, prize: d.prize, days_left: daysLeft(d.closes_at, now) }))
    .filter((d) => Number.isFinite(d.days_left) && d.days_left <= days)
    .sort((a, b) => a.days_left - b.days_left);
  // v2: fail loudly instead of handing the model an empty list it can invent around.
  if (rows.length === 0) throw new Error("no deadlines matched; check the data file shape");
  return rows;
}

function planSessions(items, hoursPerDay) {
  const total = items.length;
  return items.map((it, i) => ({
    name: it.name,
    days_left: it.days_left,
    hours: Math.max(1, Math.round(hoursPerDay / Math.max(1, total - i))),
  }));
}

const tools = [
  { type: "function", function: { name: "list_deadlines", description: "List deadlines closing within N days", parameters: { type: "object", properties: { days: { type: "number" } }, required: ["days"] } } },
  { type: "function", function: { name: "plan_sessions", description: "Split available hours across the open items", parameters: { type: "object", properties: { hours_per_day: { type: "number" } }, required: ["hours_per_day"] } } },
];

async function callModel(messages, label) {
  return Sentry.startSpan({ name: label + " " + MODEL, op: "gen_ai.chat" }, async (span) => {
    span.setAttribute("gen_ai.operation.name", "chat");
    span.setAttribute("gen_ai.request.model", MODEL);
    span.setAttribute("gen_ai.system", "openrouter");
    span.setAttribute("gen_ai.request.messages_count", messages.length);
    const started = Date.now();
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.OPENROUTER_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages, tools, max_tokens: 400 }),
    });
    const json = await res.json();
    span.setAttribute("http.response.status_code", res.status);
    span.setAttribute("gen_ai.response.latency_ms", Date.now() - started);
    if (json.usage) {
      span.setAttribute("gen_ai.usage.input_tokens", json.usage.prompt_tokens || 0);
      span.setAttribute("gen_ai.usage.output_tokens", json.usage.completion_tokens || 0);
      span.setAttribute("gen_ai.usage.total_tokens", json.usage.total_tokens || 0);
    }
    if (json.error) {
      span.setAttribute("error", true);
      span.setAttribute("gen_ai.response.error", String(json.error.code || "error"));
      throw new Error("model error: " + (json.error.message || "unknown"));
    }
    return json;
  });
}

async function main() {
  await Sentry.startSpan({ name: "study agent run", op: "gen_ai.invoke_agent" }, async (root) => {
    root.setAttribute("gen_ai.agent.name", "study-agent");
    root.setAttribute("gen_ai.request.model", MODEL);
    const goal = process.argv[2] || "What should I study this week? I have about two hours a day.";
    const messages = [
      { role: "system", content: "You are a study planner. You must call the list_deadlines tool first, every time, before you answer. Never answer from memory. Then answer in at most five lines." },
      { role: "user", content: goal },
    ];
    for (let turn = 0; turn < 4; turn++) {
      const json = await callModel(messages, "turn " + (turn + 1));
      const msg = json.choices[0].message;
      messages.push(msg);
      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        console.log("\n" + (msg.content || "(model returned no text; finish_reason=" + (json.choices[0].finish_reason || "?") + ")"));
        return;
      }
      for (const call of msg.tool_calls) {
        const args = JSON.parse(call.function.arguments || "{}");
        const result = await Sentry.startSpan({ name: "tool " + call.function.name, op: "gen_ai.execute_tool" }, async (span) => {
          span.setAttribute("gen_ai.tool.name", call.function.name);
          span.setAttribute("gen_ai.tool.call.id", call.id);
          span.setAttribute("gen_ai.tool.arguments", JSON.stringify(args));
          let out;
          if (call.function.name === "list_deadlines") out = listDeadlines(args.days ?? 30);
          else if (call.function.name === "plan_sessions") out = planSessions(listDeadlines(30), args.hours_per_day ?? 2);
          else out = { error: "unknown tool" };
          span.setAttribute("gen_ai.tool.result_count", Array.isArray(out) ? out.length : 0);
          span.setAttribute("gen_ai.tool.result", JSON.stringify(out).slice(0, 900));
          return out;
        });
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    console.log("\n(agent stopped after four turns)");
    console.log(JSON.stringify(messages.slice(-2)).slice(0, 600));
  });
  await Sentry.flush(5000);
}

main().catch(async (e) => {
  Sentry.captureException(e);
  await Sentry.flush(3000);
  console.error("failed:", e.message);
  process.exit(1);
});
