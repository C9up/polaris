# @c9up/polaris

One API for language models, whatever the provider. Your application sends a
request and reads a reply the same way, whether it talks to Claude, to an
OpenAI-compatible endpoint or to a model running on your own server.
Switching provider is a config change.

It ships two providers: Claude, and every service that speaks OpenAI's chat
completions API (Groq, Cloudflare Workers AI, Infomaniak, a local Ollama
server, OpenAI itself).

## Install

```sh
pnpm add @c9up/polaris
```

Register the provider in `reamrc.ts`:

```ts
providers: [() => import('@c9up/polaris/provider')]
```

## Configure

`config/polaris.ts` declares the providers by name and picks a default:

```ts
import { defineConfig, type InferProviders, providers } from '@c9up/polaris'

const polarisConfig = defineConfig({
  default: 'claude',
  providers: {
    claude: providers.anthropic({
      model: 'claude-opus-5-5',
      apiKey: env.get('ANTHROPIC_API_KEY'),
    }),
  },
  // Optional bounds, applied to every call:
  timeout: 600_000, // ms, per call, streams included
  maxResponseBytes: 32 * 1024 * 1024,
})

export default polarisConfig

declare module '@c9up/polaris/types' {
  interface ProvidersList extends InferProviders<typeof polarisConfig> {}
}
```

The `declare module` block makes `polaris.use('claude')` type-checked: a name
that is not in `providers` does not compile.

## Send a request

```ts
import polaris from '@c9up/polaris/services/main'

const reply = await polaris.use('claude').chat({
  system: 'Answer in one sentence.',
  messages: [{ role: 'user', content: 'What is a cross-border commuter?' }],
})

reply.text // the reply's text
reply.toolCalls // the tools the model asks to run
reply.stopReason // 'end', 'max_tokens', 'tool_use', 'refusal'…
reply.usage // input, output and cache tokens
```

`polaris.chat()` without `use()` goes to the default provider.

### Stream a reply

```ts
for await (const event of polaris.stream({ messages })) {
  if (event.type === 'text') process.stdout.write(event.text)
  if (event.type === 'done') console.log(event.response.usage)
}
```

The stream ends with one `done` event holding the whole response. Leaving the
loop early cancels the request to the provider.

### Stream a reply to the browser

In a ream route, answer with an SSE stream and hand it to `streamTo()`:

```ts
router.post('/chat', async ({ auth, request, response }) => {
  // The question comes from the browser; the history comes from your
  // database. Never take assistant turns or tool results from the client.
  const { question } = await request.validateUsing(chatValidator)
  const messages = [...(await conversations.history(auth.user)), { role: 'user', content: question }]

  const sse = await response.sse()
  void polaris.use('claude').streamTo(sse, { messages }).then((outcome) => {
    if (outcome.status === 'failed') logger.error(outcome.error)
  })
})
```

Do not `await` it: ream starts sending the response once the handler has
returned, so an awaited stream would reach the browser all at once, at the end.
`streamTo()` never rejects; how it ended is in its result (`done`,
`client_left` or `failed`).

The browser receives named events: `text` and `reasoning` (`{ text }`),
`tool_call` (`{ id, name, input }`), then `done` (`{ id, provider, model, text,
stopReason, usage }`), after which the stream ends. `{ prefix: 'polaris.' }`
names them `polaris.text` and so on. When the browser leaves, the request to
the provider is cancelled, and you stop paying for a reply nobody reads. A
failure sends `error` with the polaris code only (`{ code: 'E_POLARIS_RATE_LIMITED' }`,
or `null` for another error): a message can carry details the page must not see.

The stream of the request is what carries the reply, rather than a relay
channel: it belongs to the one client waiting, and its close tells for sure
that the client left, even with several instances. To show the same reply to
other people as well (a consultant following the conversation), broadcast the
events on a relay channel next to it.

### Embeddings

```ts
const { vectors, model, dimensions } = await polaris.use('local').embed({ inputs: passages })
```

One `Float32Array` per input, in input order, every one of `dimensions`
numbers. `model` is the model that answered: keep it with the vectors, so an
index can refuse vectors from another model, which would not compare.

A long list is split into batches of `embeddingBatchSize` inputs (128 by
default), sent one after the other, their order kept; polaris checks that
every batch answered with vectors of one size. `dimensions` in the request
asks a model that can shorten its vectors for that length.

Claude has no embedding model: `polaris.use('claude').features.embeddings` is
`false`, and `embed()` raises `E_POLARIS_UNSUPPORTED`.
Use an OpenAI-compatible provider with an `embeddingModel`, such as a local
Ollama (`bge-m3`, `nomic-embed-text`: the texts never leave the server),
Infomaniak in Switzerland (`bge_multilingual_gemma2`), Cloudflare Workers AI
(`@cf/baai/bge-m3`) or OpenAI (`text-embedding-3-small`).

## Tools

A tool is a function the model may ask your application to run. Declare it
with a schema for its input, and let `run()` handle the back and forth:

```ts
import rune from '@c9up/rune'
import { defineTool, ToolError } from '@c9up/polaris'

const cantonRule = defineTool({
  name: 'canton_rule',
  description: 'Look up a tax rule for a Swiss canton',
  schema: rune.create({ canton: rune.string().minLength(2) }),
  async run({ canton }) {
    const rule = await rules.find(canton)
    if (!rule) throw new ToolError(`No canton named '${canton}'.`)
    return rule
  },
})

const { response, messages, steps, usage } = await polaris.run(
  { messages: [{ role: 'user', content: 'How is a cross-border commuter taxed in Geneva?' }], tools: [cantonRule] },
  { maxSteps: 5, onToolError: (error, call) => logger.warn({ error, tool: call.name }) },
)
```

`run()` sends the request, runs the tools the model calls, sends their results
back, and goes on until the model answers without calling a tool:

- The handler's input is typed from the schema, and checked by it first. Input
  that fails the schema goes back to the model as an error it can correct; the
  handler does not run.
- The calls of one turn run at the same time, and their results go back in one
  message.
- A `ToolError`'s message is shown to the model. Any other error reaches it as
  "The tool failed.": its message and stack stay on your server.
  `onToolError` receives the real error.
- After `maxSteps` requests (8 by default) with the model still calling tools,
  `run()` raises `E_POLARIS_TOO_MANY_STEPS`.
- A reply cut at the output limit, or refused, is returned without running its
  tool calls, which may be incomplete.

The schema is any object that implements Standard Schema v1 and Standard JSON
Schema v1, as rune's schemas do. polaris itself depends on no validation
library. A returned string goes to the model as it is; anything else is sent as
JSON.

### A tool with a plain JSON Schema

A tool whose input is already described by JSON Schema (one from an MCP server,
from a skill, or written by hand) takes `inputSchema` in place of `schema`:

```ts
const weather = defineTool<{ city: string }>({
  name: 'weather',
  description: 'The weather in a city',
  inputSchema: {
    type: 'object',
    properties: { city: { type: 'string', minLength: 2 } },
    required: ['city'],
  },
  run: ({ city }) => forecasts.today(city),
})
```

- The schema goes to the provider as it was given, without its `$schema` key.
- polaris checks the model's input against it before `run`, as it does with
  rune. The type parameter only types the handler's input: nothing checks it
  against the schema.
- The schema itself is checked when the tool is defined. Each keyword must be
  one polaris checks, or an annotation (`description`, `default`, `format`...);
  any other keyword (`if`, `nullable`, a remote `$ref`) is refused with
  `E_POLARIS_INVALID_REQUEST`, so a schema is never half-checked.
  `JSON_SCHEMA_KEYWORDS` lists them. `format` is sent but not checked, as JSON
  Schema has it by default.
- A schema must describe an object, be at most 256 KiB as JSON and 32 levels
  deep; `$ref` points inside the schema (`#/$defs/...`, `#/definitions/...`).
- Defaults are not filled in: the handler gets the input as the model wrote it.

`jsonSchema(schema)` wraps a JSON Schema as a Standard Schema, for anywhere
else polaris takes one.

### Tools added during a run

A tool can add tools to its run, so loading a skill or a server's tools does
not mean declaring every tool upfront. The handler calls `context.addTools()`;
the model can call the new tools from the run's next request:

```ts
const rate = defineTool({ name: 'canton_rate', /* ... */ })

const loadTaxTools = defineTool({
  name: 'load_tax_tools',
  description: 'Make the tax tools available',
  inputSchema: { type: 'object', properties: {} },
  run: (_input, { addTools }) => {
    addTools([rate])
    return 'The tax tools are loaded.'
  },
})

// Tools added when loaded: the request after the load sends `canton_rate`.
await polaris.run({ messages, tools: [loadTaxTools] })

// Declared upfront: `canton_rate` is sent from the first request, and callable once loaded.
await polaris.run({ messages, tools: [loadTaxTools], inactiveTools: [rate], cache: true })
```

- The tools of one turn are added once the turn is answered: the other calls of
  that turn do not see them.
- Adding a tool already in the run does nothing, so loading twice is harmless.
  Another tool under a name the run has is refused with a `ToolError`, which the
  model reads, and nothing of that batch is added. A run holds at most
  `MAX_RUN_TOOLS` (128) tools, active and inactive.
- `maxSteps`, `maxToolCalls` and budgets count added tools as the others.

Which mode pays off depends on the prompt cache: the tools sent are the start
of the cached prefix, so adding one makes the next request write the prefix
again, once per load. That is fine for a run that loads rarely, or a few times
over many steps. With `inactiveTools`, the tools sent never change and the
prefix stays cached through the whole run; a call to an inactive tool is
answered with an error the model can read, until a tool adds it. It pays off
for long runs over a known set of tools, at the price of sending them all from
the first request.

### Stream a tool run

`streamRun()` is `run()` read as it is written: the events of each step as
`stream()` gives them, a `tool_result` for each call as soon as its tool is
done, then one `done` holding what `run()` returns.

```ts
for await (const event of polaris.streamRun({ messages, tools: [cantonRule] })) {
  if (event.type === 'text') write(event.text)
  if (event.type === 'tool_call') showLookup(event.call.name)
  if (event.type === 'tool_result') hideLookup(event.call.id, event.result.isError)
  if (event.type === 'done') save(event.result.messages, event.result.cost)
}
```

Every rule of `run()` holds, and each step is a request of its own for the
budget and the exchange log; the run's cost is their sum. Leaving the loop
cancels the provider request in flight and aborts the signal handed to the
tools still running; so does the call's `signal`, and the run then stops
waiting for a tool that ignores it.

`streamRunTo()` sends it to the browser as `streamTo()` does for one reply.
`tool_result` carries `{ id, name, isError }`: the result itself is your
application's data, read by the model, and stays on the server. `done` adds
the run's `steps`, and its `usage` counts every step. When the browser leaves,
the run stops, tools included.

```ts
router.post('/chat', async ({ response }) => {
  const sse = await response.sse()
  void polaris.use('claude').streamRunTo(sse, { messages, tools: [cantonRule] }).then((outcome) => {
    if (outcome.status === 'done') return conversations.save(outcome.result.messages)
    if (outcome.status === 'failed') logger.error(outcome.error)
  })
})
```

## MCP servers

`@c9up/polaris/mcp` connects to a [Model Context Protocol](https://modelcontextprotocol.io)
server and turns its tools into polaris tools. polaris speaks the protocol
itself: there is no SDK to install.

```ts
import { connectMcp } from '@c9up/polaris/mcp'

const github = await connectMcp({
  name: 'github',
  server: {
    type: 'http',
    url: 'https://mcp.example.com/mcp',
    token: () => oauth.accessToken('github'),
  },
  allow: ['search_issues', 'get_issue'],
  prefix: 'github_',
})

const files = await connectMcp({
  name: 'files',
  server: { type: 'stdio', command: 'node', args: ['./mcp/files.js'] },
  allow: 'all',
})

try {
  await polaris.run({ messages, tools: [...github.tools, ...files.tools] })
} finally {
  await Promise.all([github.close(), files.close()])
}
```

- `allow` is required. It lists the tools the model may see, by the server's
  names, or is `'all'`. `client.skipped` lists the allowed tools the model
  does not see, with the reason: a name the server does not offer, a name
  outside `[a-zA-Z0-9_-]`, a schema keyword polaris does not check, or no
  input schema.
- `prefix` keeps the tool names of two servers apart. The server is still
  called with its own name. polaris checks the input against the tool's
  schema before calling the server, as for [`jsonSchema`](#a-tool-with-a-plain-json-schema).
- Everything the server writes is untrusted, like any text that reaches the
  model: tool descriptions, schemas, results and `client.server.instructions`.
  A result can try to steer the model. Connect to servers you trust, and allow
  only the tools you need.
- What the model reads: text as it is, and an embedded resource as its text.
  An image or audio clip becomes a mention (`[image: image/png, about 2048 bytes, not shown]`),
  and a linked resource its URI. `structuredContent` is sent as JSON when the
  result has no other content. A result the server flags `isError` is a tool
  error, which the model reads.
- Limits:
  - `timeout` applies to each request, connecting included (default 60 s).
    A call that times out, or whose run is cancelled, is cancelled at the
    server too.
  - A result larger than `maxResultBytes` (256 KiB) becomes a tool error.
  - A message larger than `maxMessageBytes` (4 MiB) ends the connection.
- When the server says its tool list changed, polaris reads the list again and
  `client.tools` changes. A run that calls one of the server's tools gets the
  new ones from its next request (see [Tools added during a run](#tools-added-during-a-run)).
  A tool the server dropped answers with an error. If reading the list fails in
  the background, the error goes to `onError`.
- A stdio server inherits only `PATH`, `HOME`, `USER`, `SHELL`, `TERM` and
  `LOGNAME` (their Windows counterparts on Windows), plus its own `env`: the
  application's secrets are not passed on. Its stderr goes to the
  application's, unless `stderr: 'ignore'`. On `close()`, polaris ends its
  stdin, then sends `SIGTERM`, then `SIGKILL`, allowing 2 s at each step.
- An HTTP server is spoken to over Streamable HTTP: one POST per message, and
  the session id the server gives with every request. Redirects are refused.
  Credentials go in `headers`, or in `token`, which polaris sends as a bearer
  token. polaris asks `token` once, and again when the server answers 401.
  Getting the token (the OAuth flow, its refresh) is up to the application.
- Header values, tokens, `env` values and the URL's password are taken out of
  error messages.
- polaris speaks the protocol versions from 2024-11-05 to 2025-11-25
  (`MCP_PROTOCOL_VERSIONS`), and uses only the server's tools: not its
  resources, prompts or sampling.

## Offer your tools over MCP

The same module serves the application's tools to outside agents (Claude
Code, an IDE, another service), in two ways: a route of the application, over
Streamable HTTP, and a stdio server, through a manifest and a worker.

Put the tools you offer in one module. Export them as `default` or `tools`:
a list, or a function (sync or async) that returns one. A function is where
the application boots what its tools need (a database pool, a container),
once.

```ts
// app/mcp/tools.ts
import { app } from '#start/app.js'

export default async function tools() {
  await app.boot()
  const cantons = await app.container.make(CantonService)
  return [cantonRate(cantons), cantonHolidays(cantons)]
}
```

Offer only the tools an agent should have: the module is the list. A tool
that only reads is a safer first offer than one that writes.

### A route of the application

`mcpEndpoint` answers one request at a time, with no session: each POST
carries one JSON-RPC message (`initialize`, `ping`, `tools/list`,
`tools/call`) and gets JSON back.

```ts
import { mcpEndpoint } from '@c9up/polaris/mcp'
import tools from '#app/mcp/tools.js'

const mcp = mcpEndpoint({ tools: await tools(), name: 'cantons', version: '1.0.0' })

router.post('/mcp', async ({ request, response }) => {
  const answer = await mcp.handle({
    method: request.method(),
    header: (name) => request.header(name),
    body: request.rawBuffer(),
  })
  response.status(answer.status)
  for (const [name, value] of Object.entries(answer.headers)) response.header(name, value)
  response.send(answer.body)
}).use(middleware.auth())
```

`mcp.fetch(request)` does the same for a framework that hands over a Fetch
API `Request` and expects a `Response`.

- **Authentication is the application's.** The endpoint checks no identity:
  mount it behind the middleware that checks the bearer token or the session.
  Every caller that reaches it can list and call every tool of the list.
- A request from a browser carries an `Origin`: it is refused with 403 unless
  `allowedOrigins` lists it, so a page cannot drive the tools with a logged-in
  user's cookies. Agents send none.
- A body over `maxBodyBytes` (1 MiB) is refused with 413; `fetch` stops
  reading it there. Set the framework's own body limit too. A body that is not JSON, a batch, a method other than POST or an
  unsupported `MCP-Protocol-Version` are refused too (415, 400, 405, 400).
- polaris checks the input against the tool's schema before running it.
- A tool that fails answers the agent `The tool failed.` (or the message of a
  `ToolError`): no stack trace, no error message that might hold a secret.
  `onToolError` receives the real error, to log it.
- A tool gets `timeout` (60 s) to finish. Past it, or when the client leaves
  (`signal`), its run is cancelled and the agent told so.
- The endpoint sends no server-sent stream and no notification: an agent
  reads the tool list when it connects.

### A stdio server: the manifest and the worker

An agent that starts its MCP servers itself (Claude Code, an IDE) talks over
stdio. The application then writes a manifest, `tools.json`, at build time:

```ts
import { writeToolsManifest } from '@c9up/polaris/mcp'

await writeToolsManifest({ module: 'build/app/mcp/tools.js', output: 'build/tools.json' })
```

It holds the tools' definitions, the path to the module and the path to the
polaris worker, both relative to the manifest. The server that reads it, such
as `ream mcp:serve`, answers `initialize` and `tools/list` from the manifest,
without starting Node, and starts the worker for the first call:
`node <worker> <tools.json>`. The worker imports the module once and runs the
calls until its stdin ends.

The worker speaks one JSON object per line, both ways (protocol 1,
`WORKER_PROTOCOL`):

| From | Line | Meaning |
|---|---|---|
| worker | `{"type":"ready","protocol":1}` | The tools are loaded. Always the first line. |
| worker | `{"type":"failed","message":"..."}` | The module could not be loaded. The worker exits with code 1. |
| parent | `{"type":"call","id":1,"name":"canton_rate","input":{...}}` | Run a tool. `id` is a string or a number. |
| parent | `{"type":"cancel","id":1}` | Cancel a running call. |
| worker | `{"type":"result","id":1,"ok":true,"content":"..."}` | The call's answer. `ok: false` is a failure meant for the agent. |
| worker | `{"type":"error","id":null,"message":"..."}` | A line the worker could not read, or a call it refused. |

- Calls run side by side. Each call is answered once, even when it is
  cancelled.
- An unknown tool, an input the schema refuses or a failing tool is a result
  with `ok: false`, never a crash. A line over 4 MiB is answered with an
  `error` and skipped.
- stdout carries only the protocol. What the application writes there
  (`console.log`) goes to stderr, with the tools' errors and their stacks.
- A manifest that asks for another protocol is refused with `failed`: write
  it again with the polaris that runs it.

## Skills

A skill is a set of instructions the model loads when a task calls for it,
with the files those instructions refer to and, if it needs them, its own
tools. Only each skill's name and description sit in the system prompt; the
rest costs tokens once the model asks for it.

A skill is a folder whose `SKILL.md` starts with a frontmatter:

```
resources/skills/payroll/
  SKILL.md              name, description, then the instructions
  reference/avs.md      a file the model may read
  scripts/compute.sh    text the model may read: never run
  tools/rates.ts        a tool module: exports tools
```

```md
---
name: payroll
description: Compute a Swiss payslip. Use it for any salary question.
---
# Payroll

1. Ask for the canton.
2. Read reference/avs.md, then call social_rate.
```

```ts
import { readSkill, readSkills, useSkills } from '@c9up/polaris/skills'

const skills = useSkills(await readSkills('resources/skills'))

await polaris.run({
  system: `${prompt}\n\n${skills.system}`,
  messages,
  tools: [...tools, ...skills.tools],
  inactiveTools: skills.inactiveTools,
})
```

`useSkills()` gives the run two tools. `load_skill` returns a skill's
instructions and the list of its files, and lets its tools in from the next
request. `read_skill_file` returns one of its files. A skill's tool called
before the skill is loaded is answered with an error the model reads.

What runs, and what does not:

- The modules of `tools/` (`.js`, `.mjs`, `.ts`, `.mts`) are imported in the
  application's process and run like its own code. Each exports a tool, a
  list, or a function (sync or async) that returns one, as `default` or
  `tools`. A file whose name starts with `_` or `.`, a `.d.ts` and a test are
  not tool modules: put shared code in `tools/_shared.ts`.
  `readSkill(dir, { importTools: false })` imports none of them, for a skill
  you did not write.
- Nothing else in the folder runs. A script is text the model can read, and
  `allowed-tools` in the frontmatter is ignored.
- An MCP server is attached by the application, never by a `SKILL.md`:
  `readSkill(dir, { tools: github.tools })`.
- `read_skill_file` reads within the skill's folder only: no `..`, no
  absolute path, no symbolic link leading out. It reads UTF-8 text up to
  256 KiB, and lists at most 500 files, 8 folders deep, without hidden files
  and `node_modules`.

A skill can be declared in code as well, with its files as strings:

```ts
import { defineSkill } from '@c9up/polaris/skills'

const vat = defineSkill({
  name: 'vat',
  description: 'Swiss VAT rates: compute a price with VAT.',
  instructions: 'The standard rate is 8.1%. Read rates.md for the others.',
  files: { 'rates.md': '...' },
  tools: [vatRate],
})
```

- A name is 1 to 64 lower-case letters, digits and single hyphens; a
  description at most 1024 characters; instructions at most 256 KiB. A
  `SKILL.md` that breaks a rule raises `E_POLARIS_INVALID_SKILL`, which names
  the folder; `defineSkill()` raises `E_POLARIS_INVALID_REQUEST`.
- `readSkills(dir)` reads each sub-folder that holds a `SKILL.md`, and refuses
  two skills under one name.
- `useSkills()` takes 1 to 64 skills, and refuses one tool name in two skills,
  or a skill tool named `load_skill` or `read_skill_file`.
- `useSkills(skills, { sendTools: 'from-start' })` sends the skills' tools from
  the first request, callable once their skill is loaded: the tools sent never
  change, so the cached prompt prefix holds (see
  [Tools added during a run](#tools-added-during-a-run)).

## Tools and skills in folders

An application's tools and skills live in folders polaris finds by itself:
`app/tools/` and `resources/skills/` by default, or wherever `config/polaris.ts`
says, a module's own folders included:

```ts
const polarisConfig = defineConfig({
  providers: { /* ... */ },
  catalog: {
    tools: ['app/tools', 'app/modules/*/tools', 'app/modules/*/http/*_tool.ts'],
    skills: ['app/modules/*/skills'],
    manifest: 'polaris.json', // the default
  },
})
```

Each entry is a glob pattern, relative to the application's root: no absolute
path, no `..`. A folder it matches gives its tool modules (the rules of a
skill's `tools/` apply: `_shared.ts`, a `.d.ts` and a test are not tool
modules); a file it matches is one. A folder that holds other code as well,
such as a module's `infrastructure/`, is named by its tool files:
`app/modules/*/infrastructure/*_tool.ts`. For skills, a folder that holds a
`SKILL.md` is a skill, and so is each sub-folder of a matched folder that
holds one. Two tools, or two skills, under one name are refused, and the error
names both files.

`ream polaris:index` imports each module once and lists every tool and skill,
name and description, in `polaris.json`. Run it after adding or renaming one,
and in the build; list the manifest in `metaFiles` of `reamrc.ts` so the build
copies it. At boot, `PolarisProvider` reads it (an absent manifest is an empty
catalog), binds it as `polaris.catalog` and publishes it:

```ts
import catalog from '@c9up/polaris/services/catalog'

await polaris.run({
  messages,
  tools: await catalog.tools(['canton_rate', 'open_checklist']),
})

const skills = useSkills(await catalog.skills(['payroll']))
```

`catalog.tools(names)` imports only the modules that export those tools, once;
without names, all of them. `catalog.skills(names, options)` reads those skill
folders, which must ship with the application. `catalog.toolList` and
`catalog.skillList` give what the manifest lists, without importing anything.
A name the manifest does not list, or a module that no longer exports its
tool, raises `E_POLARIS_INVALID_CATALOG`, which says to run
`ream polaris:index`. In a built application, a module listed as `.ts` is
imported from its `.js`. `catalog: false` reads no manifest.

The commands come with the package, registered once in `reamrc.ts`:

```ts
commands: [() => import('@c9up/polaris/commands')]
```

```sh
ream polaris:index
ream make:tool canton_rate                     # app/tools/canton_rate.ts
ream make:tool open_checklist --module checklists
                                               # app/modules/checklists/tools/open_checklist.ts
ream make:skill payroll --module hr            # app/modules/hr/skills/payroll/SKILL.md
```

`make:tool` and `make:skill` write in the first pattern that fits: with
`--module`, the first whose folder has a `*`, which the module replaces;
without, the first with none. A file pattern like `http/*_tool.ts` names the
file. `--dry-run` shows the path and the content and writes nothing;
`--force` overwrites a file that exists, which is otherwise left alone.

## Structured output

`extract()` asks for one JSON value that matches a schema, and returns it typed
and validated:

```ts
const profile = rune.create({
  canton: rune.string().minLength(2),
  borderCommuter: rune.boolean(),
})

const { value, attempts, usage } = await polaris.extract({
  messages: conversation,
  schema: profile,
  name: 'profile',
  description: "The person's situation, as far as the conversation tells",
})

value.canton // string, checked by the schema
```

- The provider's own structured-output mode is used when it has one. Without
  it, polaris gives the model a tool to call with the answer.
- The answer is always checked against the schema itself, constraints the
  provider does not enforce included (`minLength`, `minimum`…).
- An answer that fails the schema, or is not JSON, goes back to the model with
  the schema's issues, once by default (`{ retries: 2 }` to allow more). After
  that, `extract()` raises `E_POLARIS_INVALID_OUTPUT`; its `cause.issues` lists
  what was wrong.
- A refused answer, or one cut at the output limit, raises at once: asking
  again the same way would not help.

## Claude

`providers.anthropic()` talks to Claude through the official SDK. Install it
next to polaris; it is loaded the first time the provider is used:

```sh
pnpm add @anthropic-ai/sdk
```

| Option | What it does |
|---|---|
| `model` | The model every request uses, unless the request names another. Required. |
| `apiKey` | The API key. Without it, the SDK reads `ANTHROPIC_API_KEY`. |
| `baseURL` | Another endpoint that speaks the Anthropic API. |
| `maxTokens` | The output limit when a request sets none. Default 16 000, or 64 000 for a stream. |
| `maxRetries` | How many times a rate-limited, overloaded or failed request is retried, following the API's `retry-after`. Default 2. All retries stay within the call's deadline. |
| `fallbacks` | When the model declines a request, run it again on a fallback model: `'default'` lets the API choose, or name the models. Recommended on the current Opus, Sonnet and Fable models. |
| `betas` | Extra `anthropic-beta` flags sent with every request. |
| `server` | Server-side tools every request gets: see [Server-side tools](#server-side-tools-code-execution-skills-mcp-servers). |

Fields polaris does not model go through `providerOptions.anthropic`, as they
are written in the API:

```ts
await polaris.chat({
  messages,
  providerOptions: { anthropic: { thinking: { type: 'adaptive', display: 'summarized' } } },
})
```

A structured output's schema is rewritten into what Claude accepts (every
object closed with `additionalProperties: false`, unsupported constraints moved
into the description), with the SDK's own rewrite; polaris then checks the
answer against your full schema.

Claude's reasoning comes back as `reasoning` parts. Every part of a reply keeps
the block Claude sent (`origin`), so a reply passed back in the next request
reaches Claude exactly as Claude wrote it: Claude rejects a history whose
reasoning was altered. Blocks with no neutral equivalent, such as the result
of a server-side tool, come back as `provider` parts for the same reason.

### Server-side tools: code execution, skills, MCP servers

Claude can run some tools on Anthropic's side: code in a sandboxed container,
the skills loaded into it, and MCP servers it connects to over the internet.
Ask for them with the request's `server`, or with the provider's `server`
option for every request:

```ts
const result = await polaris.run({
  messages: [{ role: 'user', content: "Put last month's invoices in a spreadsheet." }],
  tools: [listInvoices],
  server: {
    skills: [{ source: 'anthropic', id: 'xlsx' }],
    mcpServers: [
      { name: 'crm', url: 'https://mcp.example.com/sse', authorizationToken: env.get('CRM_TOKEN'), tools: ['find_client'] },
    ],
  },
})
```

| `server` | What it does |
|---|---|
| `codeExecution` | Let Claude run code in a container. Implied by `skills`. |
| `skills` | `{ source: 'anthropic' \| 'custom'; id: string; version?: string }[]`, at most 20: Anthropic's skills (`xlsx`, `pptx`, `docx`, `pdf`) or one uploaded to your account (`skill_…`). Default version `latest`. They are loaded into the container and bring the code execution tool. |
| `mcpServers` | `{ name: string; url: string; authorizationToken?: string; tools?: string[] }[]`: `https://` servers speaking Streamable HTTP or SSE, each name unique. `tools` keeps only those; default all. Turns on the `mcp-client-2025-11-20` beta. |
| `container` | The id of a container to work in again (`response.container.id`), so its files are still there. |

A key the request's `server` sets replaces the same key of the provider's;
`container` is per request only. polaris runs none of these calls: they come
back as `provider` parts with their results, `toolCalls` holds only your own
tools' calls, and `run()` sends the server's blocks back to Claude unchanged.
A long turn the API pauses (`stopReason: 'pause'`) resumes by itself in
`run()`, in the same container: `run()` carries `response.container.id` from
one step to the next. Files the code writes are Files API ids inside the
result blocks; download them with the SDK's Files API.

Tokens the skills and the MCP results read and write are in `usage`, priced as
usual. The server's tool calls are counted in `usage.serverToolUse`
(`{ codeExecutionRequests: 2 }`), as the API counts them, and added up over a
run. The container's time is not: Anthropic bills code execution per container
hour (1,550 free hours a month per organization, then $0.05 an hour, 5 minutes
at least; free alongside the current web search and web fetch tools), and the
response does not report it, so `cost` and budgets leave it out. The Console's
usage page shows it.

The MCP token goes to Anthropic, which calls the server with it; polaris keeps
it out of errors and of the exchange log (`[redacted]`). Only Claude takes
`server`: another provider refuses the request with `E_POLARIS_UNSUPPORTED`
before sending it.

#### Server-side or client-side

polaris runs skills and MCP servers itself too ([Skills](#skills),
[MCP servers](#mcp-servers)). The server-side form is the better one when:

- the skill has to run code and you have no sandbox to give it: building a
  spreadsheet, a deck or a PDF, analysing a file in Python. Anthropic's
  document skills come ready-made;
- the MCP server is public over HTTPS and you only need its tools: Claude
  calls it within its turn, with no step and no history sent again per call,
  and your process holds no connection.

The client-side form is the better one when:

- the tools touch your application: its database, its services, the user's
  session, anything behind your network;
- the MCP server runs over stdio or on a private network, or you need its
  resources and prompts;
- your code has to check, approve, log or limit each call (`onToolError`,
  `maxToolCalls`, budgets per scope);
- the data or the token must not leave your infrastructure;
- the same code has to work with another provider;
- you need what each call costs: a client tool costs its tokens only, a server
  container costs time polaris cannot see.

The two mix: your tools and the server's go in the same request.

## OpenAI-compatible services

`providers.openaiCompatible()` talks to a service that speaks OpenAI's chat
completions API. It needs no SDK.

```ts
providers: {
  // A local Ollama server: no key, data never leaves the machine.
  local: providers.openaiCompatible({
    name: 'ollama',
    baseURL: 'http://localhost:11434/v1',
    model: 'qwen3',
    embeddingModel: 'bge-m3',
  }),
  groq: providers.openaiCompatible({
    name: 'groq',
    baseURL: 'https://api.groq.com/openai/v1',
    apiKey: env.get('GROQ_API_KEY'),
    model: 'openai/gpt-oss-20b',
  }),
  workers: providers.openaiCompatible({
    name: 'workers-ai',
    baseURL: `https://api.cloudflare.com/client/v4/accounts/${env.get('CF_ACCOUNT_ID')}/ai/v1`,
    apiKey: env.get('CF_API_TOKEN'),
    model: '@cf/qwen/qwen3-30b-a3b-fp8',
  }),
  // Hosted in Switzerland: "data centers in Switzerland", requests neither
  // stored nor used for training (infomaniak.com/en/hosting/llm-api).
  swiss: providers.openaiCompatible({
    name: 'infomaniak',
    baseURL: `https://api.infomaniak.com/2/ai/${env.get('INFOMANIAK_PRODUCT_ID')}/openai/v1`,
    apiKey: env.get('INFOMANIAK_TOKEN'),
    model: 'Qwen/Qwen3-VL-235B-A22B-Instruct',
    maxTokensField: 'max_completion_tokens',
  }),
}
```

| Option | What it does |
|---|---|
| `baseURL` | The API's base URL, up to and including `/v1`. Required. |
| `model` | The chat model every request uses, unless the request names another. Required. |
| `apiKey` | Sent as a bearer token. Leave it out for a server that needs none. |
| `name` | The provider's name in responses and in `providerOptions`. Default `openai-compatible`. |
| `embeddingModel` | The embedding model. Without it, the provider does not embed. |
| `embeddingBatchSize` | Inputs per embedding request; a longer list is sent in batches, in order. Default 128. |
| `features` | What the model supports: `{ tools, structuredOutput, images }`. Default: tools and structured output on, images off. `serverTools` stays off: the API has no server-side tools to send. |
| `maxTokens` | The output limit when a request sets none. Default 16 000. |
| `maxTokensField` | `max_tokens` (default: Ollama, Workers AI) or `max_completion_tokens` (Infomaniak). |
| `streamUsage` | Ask a stream for its token usage. Default true; turn it off for a service that rejects the field. |
| `maxRetries` | How many times a rate-limited, overloaded or failed request is retried, following `retry-after`. Default 2. |
| `headers` | Further headers sent with every request. |

What a model can do depends on the model, not on the API: declare it in
`features`, and polaris refuses a request asking for more before sending it.
Reasoning comes back as `reasoning` parts, wherever the service puts it
(`reasoning` for Groq and Ollama, `reasoning_content` for Workers AI). A tool
call whose arguments are not valid JSON keeps the string the model wrote, so
your validation refuses it.

Notes on the services, from their documentation:

- **Ollama** ignores `toolChoice`, and reports an error met mid-stream inside
  the stream; polaris raises it as `E_POLARIS_PROVIDER_UNAVAILABLE`.
- **Groq** offers strict structured output on a few models only, and none while
  streaming or with tools.
- **Infomaniak** streams unless told not to (polaris always says), reads only
  `max_completion_tokens`, and rejects the older `json_object` format (polaris
  only sends `json_schema`).
- **Workers AI** documents structured output for a few models only, and none
  while streaming.
- **Gemini** (`https://generativelanguage.googleapis.com/v1beta/openai`) signs
  each tool call (`extra_content.google.thought_signature`) and rejects a
  history without the signature. A tool call keeps the fields polaris does not
  model in its `origin`, and they go back with it to the provider that wrote
  them, so `run()` works there as elsewhere.

## Cost, budgets and the exchange log

Declare your prices, and every response carries its cost, computed exactly
with `@c9up/atom` (decimal strings, never floating point):

```ts
defineConfig({
  providers: { claude: providers.anthropic({ model: 'claude-opus-5-5' }) },
  pricing: {
    currency: 'USD',
    // Per million tokens, by the model id the provider answers with.
    models: { 'claude-opus-5-5': { input: '4', output: '20', cacheRead: '0.2' } },
  },
})

const reply = await polaris.chat(request)
reply.cost // for example { amount: '0.0114', currency: 'USD' }
reply.usage // { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
```

The three input counts never overlap: `inputTokens` are the tokens billed at
the full input price, neither read from nor written to a cache. Cache prices
default to the input price. `run()`, `streamRun()` and `extract()` add up the
cost of their requests.

### Prompt caching

A request that starts the same way as the previous one (the same tools, the
same system prompt, the same first messages) can have that prefix read from
the provider's cache, at a fraction of the input price. Ask for it with
`cache: true`:

```ts
await polaris.chat({ system: longInstructions, messages, cache: true })
```

Claude caches only when asked: writing the prefix costs more than plain input
(1.25 times the input price), and every read within the next 5 minutes costs a
tenth of it. It pays off when the same long prefix comes back within minutes:
a long system prompt or document, a conversation, each step of a tool run. A
prefix shorter than the model's minimum (from 512 to 4 096 tokens, by model)
is not cached, and a change anywhere in it, even a date in the system prompt,
makes the next request write it again. For a 1-hour cache, add
`providerOptions: { anthropic: { cache_control: { type: 'ephemeral', ttl: '1h' } } }`
and declare its write price (twice the input price) as `cacheWrite`.

The OpenAI-compatible services cache on their own, or not at all, and ignore
the option. Either way, `usage.cacheReadTokens` says how much was read from the
cache and `usage.cacheWriteTokens` how much was written: if reads stay at 0
over repeated requests, the prefix is changing. Declare `cacheRead` and
`cacheWrite` in the price table, and the cost and the budget estimate (which
counts the input of a cached request at the write price) follow.

### Budgets

A budget limits what a scope (a user, a tenant) may spend, here 5 CHF a month
per user, counted across every instance of the application:

```ts
import { redisBudgetStore } from '@c9up/polaris'
import redis from '@c9up/quasar/services/main'

defineConfig({
  // ...
  budget: {
    limit: (scope) => (scope.startsWith('user:') ? '5' : undefined),
    period: 'month',
    store: redisBudgetStore(() => redis.connection()),
  },
})

await polaris.chat(request, { scope: `user:${user.id}` })
await polaris.chat(request, { maxCost: '0.50' }) // a ceiling for this one request
```

Before a request is sent, its most expensive outcome is estimated: its input
from its length (erring high) and its output at the full `maxTokens`. That
estimate is reserved on the scope; if the total would pass the limit, the
reservation is taken back and the request refused with
`E_POLARIS_BUDGET_EXCEEDED`, before anything is sent. Once the reply is in,
the reservation is replaced by the real cost. Reserving rather than reading
the spend is what keeps requests sent at the same moment from passing the
limit together. A failed request gives its reservation back; a stream the
client left after it started keeps it, as the provider may bill it.

`period` is `'day'` or `'month'`, in UTC: spend counts from the start of the
current period and starts again at zero on the next. Without it, spend counts
for as long as the store keeps it. A reservation stays on the period it was
made in, so a request sent just before midnight settles into the day it
reserved on, and the reservation of a process that died before settling goes
with its period instead of holding the scope's spend for ever.

The default store is in memory: one process, lost on restart.
`redisBudgetStore(client, { prefix })` keeps spend in Redis, shared by every
instance that talks to the same server; it takes a `@c9up/quasar` connection
or an ioredis client as they are, or a function that answers one on each
addition, so that a config read before the connections are booted can name it. It adds with `INCRBY`, exactly, in
billionths of the currency, and expires a past period's key a day after the
period ends, in the same transaction. Keys start with `polaris:budget:`
unless `prefix` says otherwise. Another store implements
`add(key, amount, expiresAt?)`: an atomic addition (an SQL
`UPDATE … SET spent = spent + ?` does it), and, with a period, the time in
epoch milliseconds after which the key may be dropped. A scope with no limit
is neither refused nor counted. A budget needs a price for the model
asked for, or the request is refused with `E_POLARIS_UNKNOWN_PRICE`: a budget
cannot be kept for a model whose cost is unknown.

### Exchange log

```ts
defineConfig({
  // ...
  log: { handler: (entry) => logger.info(entry, 'llm exchange') },
})
```

Every exchange reaches `handler`: provider, model, operation, status (`ok`,
`error`, `cancelled`), the polaris error code, stop reason, usage, cost,
duration and scope. It holds no message content: conversations carry personal
data. `content: true` adds the request and the response; `redact(entry)` runs
before every entry is handed over, to take out what must not be kept. A
per-call key never appears in an entry, and a handler that throws does not
fail the call.

## A key per call

When each account brings its own provider key, pass it with the call:

```ts
await polaris.use('claude').chat(request, { apiKey: account.llmKey })
```

It replaces the configured key for that call only. If the provider's error
mentions the key, polaris replaces the error with `E_POLARIS_PROVIDER_FAILED`,
whose message has the key taken out and which keeps no reference to the
original error.

## Limits and cancellation

Every call runs under a deadline (`timeout`, overridable per call) and reads at
most `maxResponseBytes` from the provider. Pass `signal` to cancel a call:

```ts
await polaris.chat(request, { signal: AbortSignal.timeout(5_000) })
```

A call that runs out of time raises `E_POLARIS_TIMEOUT`. A call cancelled by
your signal rejects with your signal's reason.

## Checked before sending

polaris checks a request against what the provider supports before anything
leaves the server. Asking a provider for something it cannot do raises
`E_POLARIS_UNSUPPORTED` the same way on every provider: tools, structured
output, images, streaming or embeddings.

## Testing

`polaris.fake()` makes every provider answer from a script until `restore()`:
no network, no key.

```ts
const fake = polaris.fake()
fake
  .reply('Bonjour') // a text reply
  .callTool('canton_rule', { canton: 'GE' }) // a turn that calls a tool
  .replyJson({ canton: 'VD', borderCommuter: true }) // a structured answer
  .reply({ text: 'Hello', chunks: ['Hel', 'lo'], usage: { inputTokens: 900, outputTokens: 40 } })
  .fail(new errors.E_POLARIS_RATE_LIMITED(['fake', 'slow down']))

await assistant.answer(question)

fake.assertSent((request) => request.system?.includes('newcomer'))
fake.assertSentCount(2)
fake.calls // every call: operation, provider, request, per-call key
polaris.restore()
```

Each request takes the next scripted reply, in order; a request the script
did not plan for raises `E_POLARIS_FAKE_NO_REPLY`. `replyJson()` answers as
structured output, or through the answer's tool when the fake is told it has
no structured output (`polaris.fake({ features: { structuredOutput: false } })`).
Streams send the reply's chunks, then `done`. Embeddings return the same
vector for the same text (`fake.embedWith(fn)` to choose them).

The fake reports usage (10 input and 10 output tokens unless the reply says
otherwise), so prices, budgets and the exchange log run as they would against
a provider. It answers with the model `fake-model` unless the request names
one: give it a price to test cost code.

`FakeProvider` is also exported from `@c9up/polaris/testing`, to declare it as
a provider of its own: `providers: { main: () => fake.driver('main') }`.

## Write a driver

A driver is an object with a provider name, the features it supports and a
`chat()` method. `stream()` and `embed()` are optional.

```ts
import { createResponse, type PolarisDriver } from '@c9up/polaris'

export function myDriver(options: { apiKey: string }): PolarisDriver {
  return {
    provider: 'my-provider',
    features: { tools: false, structuredOutput: false, images: false },
    async chat(request, call) {
      const response = await call.fetch('https://llm.example/v1/chat', {
        method: 'POST',
        signal: call.signal,
        headers: { authorization: `Bearer ${call.apiKey ?? options.apiKey}` },
        body: JSON.stringify({ messages: request.messages }),
      })
      const body = await response.json()
      return createResponse({
        id: body.id,
        provider: 'my-provider',
        model: body.model,
        content: [{ type: 'text', text: body.text }],
        stopReason: 'end',
        usage: { inputTokens: body.input_tokens, outputTokens: body.output_tokens },
      })
    },
  }
}
```

Send every HTTP request through `call.fetch` with `call.signal`: that is how
the deadline, the size limit and cancellation reach the network. A driver that
can send a request's `server` tools declares `serverTools: true` in its
features; without it, polaris refuses such a request.

## Errors

| Code | When |
|---|---|
| `E_POLARIS_MISSING_CONFIG` | The application has no `polaris` config. |
| `E_POLARIS_INVALID_CONFIG` | A config value or a call option is out of range. |
| `E_POLARIS_NO_DEFAULT_PROVIDER` | `use()` without a name, and no `default`. |
| `E_POLARIS_UNKNOWN_PROVIDER` | `use(name)` names an undeclared provider. |
| `E_POLARIS_INVALID_REQUEST` | No messages, a bad token limit, two tools with one name… |
| `E_POLARIS_UNSUPPORTED` | The provider cannot serve what the request asks for. |
| `E_POLARIS_TIMEOUT` | The call ran past its deadline. |
| `E_POLARIS_RESPONSE_TOO_LARGE` | The provider sent more than `maxResponseBytes`. |
| `E_POLARIS_STREAM_INCOMPLETE` | A stream ended without its final response. |
| `E_POLARIS_BUDGET_EXCEEDED` | A request would pass its `maxCost` or its scope's budget. Nothing was sent. HTTP status 429. |
| `E_POLARIS_UNKNOWN_PRICE` | A budget applies, but `pricing` has no price for the model. Nothing was sent. |
| `E_POLARIS_INVALID_OUTPUT` | `extract()` got no answer matching the schema, after its retries; or the answer was refused or cut. |
| `E_POLARIS_TOO_MANY_STEPS` | `run()` or `streamRun()` reached `maxSteps` with the model still calling tools. |
| `E_POLARIS_INVALID_RESPONSE` | A driver broke the contract (wrong number of vectors…). |
| `E_POLARIS_AUTHENTICATION` | The provider refused the key (401, 403). HTTP status 502. |
| `E_POLARIS_RATE_LIMITED` | The provider is rate limiting, after the retries. HTTP status 503. |
| `E_POLARIS_PROVIDER_UNAVAILABLE` | The provider is overloaded or failing, after the retries. HTTP status 503. |
| `E_POLARIS_PROVIDER_REJECTED` | The provider rejected the request itself (400, 404…). HTTP status 502. |
| `E_POLARIS_PROVIDER_UNREACHABLE` | The provider could not be reached. HTTP status 502. |
| `E_POLARIS_PROVIDER_FAILED` | A provider error mentioned the call's key; the key is removed. |
| `E_POLARIS_INVALID_SKILL` | A skill folder has no `SKILL.md`, a frontmatter without `name` or `description`, a value out of bounds, or a tool module that exports no tools. |
| `E_POLARIS_INVALID_CATALOG` | A catalog pattern leaves the application, two tools or skills share a name, a module exports no tool, `polaris.json` is not a manifest, or a run asks for a name it does not list. |
| `E_POLARIS_MCP` | An MCP server could not be started or reached, refused a request, broke the protocol or ran past `timeout`. HTTP status 502. |
| `E_POLARIS_FAKE_NO_REPLY` | The test fake was asked for a reply it was not given. |
| `E_POLARIS_ASSERTION_FAILED` | An assertion of the test fake does not hold. |
| `E_POLARIS_NOT_BOOTED` | `services/main` or `services/catalog` was used before the provider booted. |

## License

MIT
