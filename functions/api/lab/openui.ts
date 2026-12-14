// functions/api/lab/openui.ts
//
// Streaming agent endpoint for the /lab/openui concept demo. A Workers AI model is
// asked to answer in OpenUI Lang (openui.com) instead of prose, and its reply is
// streamed to the page as plain text, one chunk at a time, so the page can draw the
// screen while the reply is still being written.
//
//   GET  /api/lab/openui                          -> scenarios, library signatures, model
//   POST /api/lab/openui { scenario: "sales" | "invoices" | "stock" }
//   POST /api/lab/openui { prompt: "<free text, 240 chars max>" }
//   POST ... + { followUp: { message, context }, program }   the user pressed a button
//   POST ... + { stored: true }                    -> skip the model, stream the stored reply
//
// The response body is the program text. Headers say where it came from:
//   x-openui-source: model | stored      x-openui-note: why a stored reply was used
//
// Nothing is validated here. The page's parser drops what it cannot use, and asks
// for the stored reply if nothing could be drawn. Stored replies are paced so the
// progressive rendering is visible without a model.
//
// This is a teaching subset of OpenUI Lang 1.0 written for the lab, not the
// @openuidev packages. Uses the same Workers AI binding as /api/ask. No secret needed.

interface Env {
  AI?: { run: (model: string, input: unknown) => Promise<unknown> };
}

const MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const MAX_PROMPT = 240;

const cors: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, accept',
  'access-control-expose-headers': 'x-openui-source, x-openui-note, x-openui-model',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors },
  });

// ------------------------------------------------------------------ the library, as the model sees it

const SIGNATURES = `Stack(children: Component[], direction?: "column" | "row") — Lays out children. "row" puts them side by side. Default "column".
Card(children: Component[]) — A bordered panel.
Header(title: string, subtitle?: string) — The screen heading. Use once, first.
TextContent(text: string, style?: "default" | "muted" | "large") — A paragraph.
Metric(label: string, value: string, delta?: string, tone?: "success" | "warning" | "danger") — One headline number.
Table(columns: string[], rows: (string | number)[][]) — Each row is an array with one cell per column.
BarChart(labels: string[], values: number[], title?: string) — Horizontal bars. Values are plain numbers.
Callout(tone: "info" | "success" | "warning" | "danger", title: string, text: string) — A highlighted note.
Tag(text: string, tone?: "info" | "success" | "warning" | "danger") — A small label.
List(items: string[]) — A bulleted list.
Buttons(children: Button[]) — A row of buttons.
Button(label: string, action: Action, variant?: "primary" | "secondary") — Runs its action when pressed.`;

const SYSTEM = `You are an assistant that answers with a user interface instead of prose. You output only OpenUI Lang.

SYNTAX
- One statement per line: name = Expression
- The first line must be: root = Stack([...]) listing the names of the top-level parts. Define those names on later lines. Forward references are expected: write the structure first, then the data.
- Components are called with positional arguments in the order shown in the signatures. Never write property names. Use null to skip an optional argument.
- Strings use double quotes. Arrays use [ ]. Objects use {key: value}.
- State: declare a variable on its own line, for example $view = "chart". Read it in expressions: $view == "chart" ? chartCard : tableCard
- Expressions: a ? b : c, ==, !=, +, and the functions @Sum(array), @Count(array), @Avg(array), @Round(number, decimals).

COMPONENTS (you may use only these)
${SIGNATURES}

ACTIONS (the second argument of Button)
- @ToAssistant("message", {key: value}) — sends the message back to you as the next request. Use it for anything that needs more work from the assistant.
- @Set($variable, value) — changes state on the screen without a round trip. Use it for switching views.
- @OpenUrl("https://...") — opens a link.
- Action([@Set($a, 1), @ToAssistant("...")]) — several actions in order.

RULES
- Output the program only. No prose before or after, no code fences, no comments.
- Keep each statement on one line.
- Use only facts you are given. Do not invent numbers.
- Give every Table, BarChart, Metric, Callout, Buttons and Button its own named statement so the screen can fill in as you write. Never write a Button inside another call: name it, then list the name.
- Every string starts and ends with a double quote on the same value. Check the quotes on the last argument of each call.
- Objects are only used as the second argument of @ToAssistant. Never pass an object to a component.
- Keep it to 24 statements or fewer.
- End with one Buttons statement listing one to three Button names for useful next steps.

EXAMPLE
root = Stack([head, stats, list, next])
head = Header("Open support tickets", "3 open, 1 urgent")
stats = Stack([open, urgent], "row")
open = Metric("Open", "3")
urgent = Metric("Urgent", "1", "over 4 hours old", "danger")
list = Card([Table(["Ticket", "Customer", "Age"], [["T-118", "Acme", "5h"], ["T-121", "Bolt", "2h"], ["T-125", "Cove", "20m"]])])
next = Buttons([draft, all])
draft = Button("Draft a reply to T-118", @ToAssistant("Draft a reply to ticket T-118", {ticket: "T-118"}), "primary")
all = Button("Show closed tickets", @ToAssistant("Show the tickets closed this week"))`;

// ------------------------------------------------------------------ scenarios

interface Scenario {
  title: string;
  request: string;   // what the user asked
  facts: string;     // data the agent "looked up"; the model must use only this
  textReply: string; // what a text-only agent would have said (shown for contrast)
  stored: string;    // stored program, used when the model is unavailable or unusable
}

export const SCENARIOS: Record<string, Scenario> = {
  sales: {
    title: 'Sales this quarter',
    request: 'How did sales go this quarter?',
    facts:
      'Quarter: 1 July to 30 September. Revenue R4.82m, up 12% on last quarter. Orders 1,964, up 7%. Gross margin 31.4%, down 1.2 points. Revenue by region in R thousands: Gauteng 2140 (812 orders), Western Cape 1380 (590 orders), KwaZulu-Natal 860 (371 orders), Eastern Cape 440 (191 orders). Margin fell because courier costs in KwaZulu-Natal rose 18%. Let the user switch between a chart and a table of the regions using a $view variable and two buttons with @Set.',
    textReply:
      'Sales were good this quarter. Revenue came in at R4.82m, which is up 12% on last quarter, from 1,964 orders (up 7%). Gross margin slipped 1.2 points to 31.4%, mainly because courier costs in KwaZulu-Natal rose 18%. By region, Gauteng did R2.14m from 812 orders, Western Cape R1.38m from 590, KwaZulu-Natal R860k from 371 and Eastern Cape R440k from 191. Let me know if you would like the margin explained in more detail.',
    stored: `root = Stack([head, kpis, toggle, body, note, next])
head = Header("Sales this quarter", "1 July to 30 September, all regions")
kpis = Stack([revenue, orders, margin], "row")
$view = "chart"
toggle = Buttons([chartBtn, tableBtn])
body = $view == "chart" ? chart : table
revenue = Metric("Revenue", "R4.82m", "+12% on last quarter", "success")
orders = Metric("Orders", "1,964", "+7%", "success")
margin = Metric("Gross margin", "31.4%", "-1.2 points", "warning")
chartBtn = Button("Chart", @Set($view, "chart"), $view == "chart" ? "primary" : "secondary")
tableBtn = Button("Table", @Set($view, "table"), $view == "table" ? "primary" : "secondary")
regions = ["Gauteng", "Western Cape", "KwaZulu-Natal", "Eastern Cape"]
sales = [2140, 1380, 860, 440]
chart = Card([BarChart(regions, sales, "Revenue by region, R thousands")])
table = Card([Table(["Region", "Revenue (R000)", "Orders"], [["Gauteng", 2140, 812], ["Western Cape", 1380, 590], ["KwaZulu-Natal", 860, 371], ["Eastern Cape", 440, 191]]), TextContent("Total: R" + @Sum(sales) + " thousand", "muted")])
note = Callout("warning", "Margin is down 1.2 points", "Courier costs in KwaZulu-Natal rose 18% this quarter.")
next = Buttons([Button("Explain the margin drop", @ToAssistant("Explain why gross margin fell this quarter", {quarter: "Q3"}), "primary"), Button("Open the full report", @OpenUrl("https://example.com/reports/q3"))])
`,
  },
  invoices: {
    title: 'Chase overdue invoices',
    request: 'Which invoices are overdue, and who do I chase first?',
    facts:
      'Today is 14 October. Overdue invoices: INV-2087, Saldanha Freight, R86,400, 41 days overdue; INV-2102, Karoo Solar, R23,150, 19 days overdue; INV-2110, Umgeni Print, R12,900, 9 days overdue. Total overdue R122,450 across 3 invoices. Not yet due: 11 invoices worth R310,200. Saldanha Freight has not replied to two reminders, so it should be chased first by phone. The screen should offer to draft reminder emails for all three and to draft a call script for Saldanha Freight.',
    textReply:
      'You have three overdue invoices totalling R122,450. The oldest is INV-2087 for Saldanha Freight at R86,400, which is 41 days overdue and they have not replied to two reminders, so I would phone them first. Then INV-2102 for Karoo Solar at R23,150 (19 days) and INV-2110 for Umgeni Print at R12,900 (9 days). A further 11 invoices worth R310,200 are not yet due. Would you like me to draft reminders?',
    stored: `root = Stack([head, kpis, first, list, next])
head = Header("Overdue invoices", "As at 14 October")
kpis = Stack([overdue, count, notDue], "row")
first = Callout("danger", "Chase Saldanha Freight first", "INV-2087 is 41 days overdue and two reminders have had no reply. Phone them.")
overdue = Metric("Overdue", "R122,450", "3 invoices", "danger")
count = Metric("Oldest", "41 days", "INV-2087", "warning")
notDue = Metric("Not yet due", "R310,200", "11 invoices")
list = Card([Table(["Invoice", "Customer", "Amount", "Days overdue"], [["INV-2087", "Saldanha Freight", "R86,400", 41], ["INV-2102", "Karoo Solar", "R23,150", 19], ["INV-2110", "Umgeni Print", "R12,900", 9]])])
next = Buttons([Button("Draft a call script for Saldanha Freight", @ToAssistant("Draft a call script for Saldanha Freight about INV-2087", {invoice: "INV-2087"}), "primary"), Button("Draft reminder emails for all three", @ToAssistant("Draft reminder emails for the three overdue invoices", {invoices: ["INV-2087", "INV-2102", "INV-2110"]}))])
`,
  },
  stock: {
    title: 'Can we fill this order?',
    request: 'Can we fill order SO-5521 from stock?',
    facts:
      'Order SO-5521 for Bayside Hardware, due to ship 17 October. Lines: 40 x Cordless drill 18V, 52 in stock, can fill; 120 x Drill bit set 13-piece, 300 in stock, can fill; 60 x Angle grinder 115mm, 22 in stock, short by 38; 25 x Safety goggles, 0 in stock, short by 25. Two of four lines can be filled in full. The supplier lead time for angle grinders is 6 working days and for goggles 2 working days. Options: ship the two complete lines now and back-order the rest, or hold the whole order until 24 October.',
    textReply:
      'Not completely. For order SO-5521 (Bayside Hardware, due 17 October) you can fill the 40 cordless drills and the 120 drill bit sets from stock. You are short 38 angle grinders (22 on hand against 60 ordered) and all 25 safety goggles. Grinders take 6 working days from the supplier and goggles 2. You could ship the two complete lines now and back-order the rest, or hold everything until 24 October.',
    stored: `root = Stack([head, verdict, kpis, lines, options, next])
head = Header("Order SO-5521", "Bayside Hardware, due to ship 17 October")
verdict = Callout("warning", "Only part of this order can ship from stock", "Two of four lines can be filled in full. Angle grinders and safety goggles are short.")
kpis = Stack([filled, shortG, shortS], "row")
filled = Metric("Lines ready", "2 of 4", null, "success")
shortG = Metric("Angle grinders short", "38", "6 working days to restock", "danger")
shortS = Metric("Goggles short", "25", "2 working days to restock", "warning")
lines = Card([Table(["Item", "Ordered", "In stock", "Status"], [["Cordless drill 18V", 40, 52, "Can fill"], ["Drill bit set 13-piece", 120, 300, "Can fill"], ["Angle grinder 115mm", 60, 22, "Short by 38"], ["Safety goggles", 25, 0, "Short by 25"]])])
options = List(["Ship the two complete lines now and back-order the rest", "Hold the whole order until 24 October"])
next = Buttons([Button("Split the order and ship now", @ToAssistant("Split order SO-5521: ship the complete lines now and back-order the rest", {order: "SO-5521", plan: "split"}), "primary"), Button("Hold until 24 October", @ToAssistant("Hold order SO-5521 until 24 October", {order: "SO-5521", plan: "hold"}))])
`,
  },
};

const clean = (s: string) => s.replace(/["\\\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);

export function storedFollowUp(message: string): string {
  return `root = Stack([head, note, next])
head = Header("${clean(message) || 'Action received'}", "Stored reply")
note = Callout("info", "The assistant received your action", "A live model would now answer this with a new screen. This is a stored reply, shown because the model was unavailable or its reply could not be drawn.")
next = Buttons([Button("Try it again", @ToAssistant("${clean(message)}"), "primary")])
`;
}

// ------------------------------------------------------------------ prompts

function firstTurn(request: string, facts: string): string {
  return `The user asked: "${request}"\n\n${facts ? `Facts you looked up (use only these):\n${facts}` : 'You have no data source. Build a sensible screen for the request using clearly fictional example values, and say in a Callout that the values are examples.'}\n\nAnswer with an OpenUI Lang program.`;
}

function followUp(request: string, facts: string, program: string, message: string, context: unknown): string {
  return `Earlier the user asked: "${request}"\n${facts ? `\nFacts you looked up (use only these):\n${facts}\n` : ''}\nYou answered with this screen:\n${program.slice(0, 3000)}\n\nThe user pressed a button. Its action sent you this message: "${message}"${context == null ? '' : `\nContext: ${JSON.stringify(context).slice(0, 400)}`}\n\nNothing is changed in any real system: assume the step you were asked for is now done. If you were asked to draft or explain something, put the drafted text or the explanation itself on the screen, using TextContent or List, based only on the facts above. Answer with a new, complete OpenUI Lang program for the next screen.`;
}

// ------------------------------------------------------------------ streaming

const enc = new TextEncoder();

// A stored program, paced so the page can be watched filling in.
function paced(text: string): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    async pull(controller) {
      if (i >= text.length) return controller.close();
      const step = 14 + Math.floor(Math.random() * 10);
      controller.enqueue(enc.encode(text.slice(i, i + step)));
      i += step;
      await new Promise((r) => setTimeout(r, 28));
    },
  });
}

// Workers AI streams server-sent events. Pass the text through and drop the framing.
function unwrap(sse: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const dec = new TextDecoder();
  let buf = '';
  return sse.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buf += dec.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          const j = JSON.parse(data) as { response?: unknown; choices?: Array<{ delta?: { content?: unknown } }> };
          const piece = typeof j.response === 'string' ? j.response : typeof j.choices?.[0]?.delta?.content === 'string' ? (j.choices[0].delta!.content as string) : '';
          if (piece) controller.enqueue(enc.encode(piece));
        } catch { /* a partial or non-JSON frame: skip it */ }
      }
    },
  }));
}

const stream = (body: ReadableStream<Uint8Array>, source: 'model' | 'stored', note = '') =>
  new Response(body, {
    headers: {
      'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no',
      'x-openui-source': source, 'x-openui-model': MODEL, ...(note ? { 'x-openui-note': note } : {}), ...cors,
    },
  });

// Best-effort brake per isolate. Not a real rate limit (isolates are many and
// short-lived); it stops a single tab from looping.
const hits = new Map<string, number[]>();
function tooMany(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 500) hits.clear();
  return recent.length > 12;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

export const onRequestOptions: PagesFunction<Env> = async () => new Response(null, { status: 204, headers: cors });

export const onRequestGet: PagesFunction<Env> = async ({ env }) =>
  json({
    ok: true,
    configured: Boolean(env.AI),
    model: MODEL,
    signatures: SIGNATURES,
    system_prompt_chars: SYSTEM.length,
    scenarios: Object.fromEntries(Object.entries(SCENARIOS).map(([id, s]) => [id, { title: s.title, request: s.request, textReply: s.textReply }])),
  });

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let body: Record<string, unknown>;
  try { body = (await request.json()) as Record<string, unknown>; } catch { return json({ error: 'bad_json' }, 400); }

  const scenario = typeof body.scenario === 'string' ? SCENARIOS[body.scenario] : undefined;
  const prompt = typeof body.prompt === 'string' ? body.prompt.replace(/\s+/g, ' ').trim().slice(0, MAX_PROMPT) : '';
  if (!scenario && !prompt) return json({ error: 'missing_input', message: 'Send a scenario id or a prompt.' }, 400);

  const fu = isObj(body.followUp) && typeof body.followUp.message === 'string' ? body.followUp : null;
  const message = fu ? String(fu.message).replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  const stored = fu ? storedFollowUp(message) : scenario ? scenario.stored : null;

  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const blocked = !env.AI ? 'No Workers AI binding on this deployment.' : tooMany(ip) ? 'Too many requests from this address in the last minute.' : '';
  if (body.stored === true || blocked) {
    if (stored) return stream(paced(stored), 'stored', body.stored === true ? 'The model reply could not be drawn, so this is a stored one.' : blocked);
    return json({ error: 'unavailable', message: blocked || 'There is no stored reply for your own prompts.' }, env.AI ? 429 : 503);
  }

  const request_ = scenario ? scenario.request : prompt;
  const facts = scenario ? scenario.facts : '';
  const user = fu ? followUp(request_, facts, typeof body.program === 'string' ? body.program : '', message, fu.context) : firstTurn(request_, facts);

  try {
    const out = await env.AI!.run(MODEL, {
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }],
      max_tokens: 1400, temperature: 0.2, stream: true,
    });
    if (!(out instanceof ReadableStream)) throw new Error('The model did not return a stream');
    return stream(unwrap(out as ReadableStream<Uint8Array>), 'model');
  } catch (e) {
    const note = `Inference failed: ${(e as Error).message}`.slice(0, 160).replace(/[^\x20-\x7E]/g, ' ');
    if (stored) return stream(paced(stored), 'stored', note);
    return json({ error: 'inference_failed', message: note }, 502);
  }
};
