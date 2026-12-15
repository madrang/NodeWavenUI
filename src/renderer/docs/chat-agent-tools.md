# Chat agent tools

The chat assistant is a tool-calling agent. The workspace setting "Agent tool rounds" caps the provider rounds one message may spend on tool calls; the default is no limit. The workspace setting "Parallel task sessions" caps the task sessions that run at the same time; the default is no cap. The workspace setting "Asks per task" caps the questions one running stretch of a task allows when the record sets no limit of its own; the default is no limit.

# Environment

Every request carries an environment block after the system prompt. It states the working folder of the chat, the workspace folder, the platform, the shell, the git state of the working folder and of its ancestors, and the known paths with their access. The working folder is the work path of the task the chat runs, else the workspace folder. A relative path of the file tools joins it, and a `run` call that names no `cwd` starts there. The chats, the patches, the tasks, and the instructions of the app sit in the workspace folder. The system message freezes when the session starts: the bound prompt and the environment block stay for the life of the chat, and no later change reaches them. The brief of a task names the working folder of that task. `harness:///nodewavenui/known-paths.md` serves the live list of the known paths.

The user can stop a running turn at any time (Stop beside Send): the in-flight request aborts, the streamed partial stays, and a `Stopped.` notice lands. A message sent while a turn runs queues as a dimmed entry and delivers itself when the turn ends; a stop leaves the queue untouched. The Send now button of a queued entry hands the entry to the next step of the running turn.

| Tool | Arguments | What it does |
|---|---|---|
| `evaluate` | `pageId`, `expression` | The same evaluation the MCP host runs, as the `agent` principal: JavaScript in a page. The first use on one page asks for approval, unless its tool rule allows it. |
| `read` | `action`, `path`, `uri`, `cursor`, `startLine`, `endLine`, `lineNumber`, `searchText`, `windowSize`, `pattern`, `maxResults` | Reads files and URIs. Every action is a read. `read` returns one file whole, by pages, or one URI. See `harness:///nodewavenui/read-uris.md`. `lines` returns an exact line range, and each line carries its number. `window` returns a range of lines around a line number or around the first match of a `searchText`. A start line or a line number past the last line of the file refuses as a stale address. A file that holds no line answers `lines` and `window` with that fact alone. A `searchText` that sits nowhere starts the window at the first line, and the answer says so before its rows. `folder` lists the entries of one folder, and a glob `pattern` lists the files of the whole subtree that match it. `grep` scans a regular expression over one file or a folder subtree. A relative path joins the working folder of the chat, and a symlink reads as its target. Every read of a path answers from the file with the pending patches of the chat applied. The Known paths rules decide which paths need a card: a read of a path that no known path covers asks one card. |
| `files` | `action`, `path`, `destination` | Proposes file management as patches that wait for the user review: `create` makes a new empty file, `delete` removes a file, `move` moves or renames a file to `destination`, and `copy` copies a file to `destination`. Nothing lands on disk until the user approves. The actions serve files, and `delete` and `copy` serve text files only. A destination that exists refuses. A path that a pending `delete` or `move` of the chat empties refuses `create`, and refuses as a destination, until that review applies. A file that no review created yet answers `delete` and `move` in place: `delete` withdraws the patch that creates the file, and `move` changes where that patch creates it. Each opens no patch of its own. A copy opens its own patch, and holds the file as the chat reads it, pending changes included. The chat must read an existing file before it changes it. The reply names the patch id. |
| `write` | `action`, `path`, `text`, `oldText`, `newText`, `all`, `line`, `before` | Proposes file changes as patches that wait for the user review. `write` proposes the whole file text, `replace` changes one passage, and `insert` adds lines at an anchor. Nothing lands on disk until the user approves. The chat must read an existing file before it changes the file. The reply names the patch id. |
| `tasks` | `action` and the arguments of the action | Manages the dispatchable task records of the workspace. See the Tasks section. |
| `<label>.<tool>` | per the tool | Every MCP endpoint in Native mode contributes its tools under its sanitized label, for example `vault.search`. The first call of each tool asks for approval. |

# File pages

A read that can run long comes by pages: `read`, `lines`, `window`, and `folder`. A page holds at most 50000 characters of whole lines. A page before the last ends with a line that carries a cursor. Pass that cursor in `cursor` with the same call to read the next page. The cursor belongs to the call that printed it: the same action, path, pattern, and range.

A file the chat changed reads as if the change landed. A written file reads with its patch. A file of a pending `delete` reads as absent, and a file of a pending `move` or `copy` reads at its new path. A write on the new path of a moved file joins the patch of the move. A `delete` of a file no review created yet withdraws its patch, and a `move` of that file changes where the patch creates it.

# Images

Each model in the settings carries a Vision flag: on when the model reads image parts. The flag decides what the chat does with pictures.

The user pastes or drops images into the chat: they arrive as thumbnails above the input, at most four per message, each scaled down to a 1280 pixel box. On a model without the flag, a send with images refuses: the chat shows a notice, and the text and the thumbnails stay ready. Tool image results — the `screenshot` page tool, or image content of native MCP tools — reach a flagged model as image parts of one follow-up message; a model without the flag reads an omission note in the tool result instead. Images ride again with every later request of the conversation, so they cost context tokens each turn.

# Page tools

The agent carries the same page tools the MCP host serves: `list_pages`, `open_uri`, `close_page`, `attach_session`, `detach_session`, `screenshot`, `console_entries`, `clear_console`, and `navigate`. The arguments match `harness:///nodewavenui/mcp-host-tools.md`. They act as the `agent` principal, so the mutating ones show the same approval cards in the chat. `screenshot` returns the image to a vision model as an image part; a text-only model reads the note in the result text.

# Command tools

The agent carries the command tools `run`, `process_output`, and `process_stop`. The MCP host serves none of them, because the harness of the external agent carries its own command tools and file tools. A `run` call that names no `cwd` starts in the working folder of the chat. A `run` call asks one card that parses the command into its stages: the program of each stage emphasized, the operators between stages, the redirects separated, and the expansions marked without resolving them. The raw command sits one line below, because the shell runs the command exactly as given and the parse serves display only. Evaluated code opens the DevTools of its own page with `nodewavenui.windows.openDevTools()` when the page holds the bridge: a repeated call changes nothing, and `toggleDevTools()` flips them both ways.

`open_uri` embeds a frame of the center workspace when its `kind` is `iframe` or `webview`. An `iframe` page loads app content but never attaches. A `webview` page runs its own guest process with its own debug target. An attach on a `webview` page that is not shared asks the user to share it: the approval turns the share switch on and covers the attach of that call, and a denial fails the attach.

# Tasks

The `tasks` tool manages the dispatchable task records of the workspace. One task holds one outcome. Its checklist (`goals`) holds the verifiable end results of that outcome, and its `plan` holds the steps to them. A goal is never a step, and it is never a second finding. A chat session runs the task, and the user reviews the result on the task board.

A review or a request can yield several independent findings. Create one tree of records for them:

1. Create one parent task. Its `description` names the scope of the whole effort. It carries no checklist. A session proves a goal through a patch or a command of its own. The goals of the children do not count for the parent.
2. Create one child task per finding, and set `parentTaskId` to the parent id. Each child carries the brief, the checklist, and the plan of that finding alone.
3. When one child needs the result of another child, set `blockedBy`. Leave `blockedBy` empty for independent children.

A parent groups its children. It does not settle when they settle. A dispatch of the parent starts a session on the brief of the parent alone.

- `name` titles the work of the chat. The title renames the tab, groups the patch events, and feeds the commit title.
- `create` starts a draft. Its arguments are `title`, `description`, `goal`, `goals`, `plan`, `workPath`, `maxAsks`, `parentTaskId`, `blockedBy`, `category`, `priority`, and the caps `maxTokens`, `maxTurns`, `timeLimitMs`. `maxTokens` takes 40000 or more, and `maxTurns` takes 4 or more. `workPath` names the folder the session of the task works in: the path or the name of a known path, or an absolute path. `maxAsks` caps the questions of one running stretch: absent means the default of the workspace, and 0 turns asking off. `template` copies a task template. `templates` lists the templates.
- `dispatch` binds a record to a chat session: a new one, or an existing one by `sessionFileId`. The dispatch asks one card, unless an allow rule governs the tool.
- `list` and `read` inspect the records. `list` narrows by `status` or `parentTaskId`. `read` with `part: "entries"` returns the transcript of the session of the task, with its errors and notices. `read` names the record actions the chat of the call holds, and a session that waits on a permission card.
- `plan` replaces the steps of the plan of the task the session runs. The engine reminds a session whose plan keeps open steps after ten rounds without a change of it, and again after each ten rounds. The reminder rides the request of that round alone, as the last message.
- `goals` replaces the checklist of a task.
- `parent` sets the parent of a task. Pass the full id of the new parent or the short id that `list` prints, or an empty string or a null when the task sits under no parent. The session that runs the task and the chat that created the task may set it. A task cannot sit under itself or under one of its own children.
- `prove` meets one goal of the checklist with its `proof` list. One item of the proof is a patch the session proposed (`kind: "patch"`, `id`), or a command the session ran to exit code zero (`kind: "command"`, `command`). The engine verifies each item. `complete` refuses while one goal stays open.
- `send` delivers one message into the session of a task. A busy session queues the message.
- `ask` puts one focused question to the operator. The task waits in `blocked` until the operator answers, and the answer arrives as the next message. While the task waits, the session offers no tool, so it can only close in text. The limit that binds is the `maxAsks` of the record, else the default of the workspace. A session that spent its limit hears that the ask changed nothing, and the task runs on.
- `complete` and `fail` settle the work of the session agent.
- `wait` blocks until the task reaches `review`, `blocked`, or a terminal state.
- `cancel` stops a task. `reopen` returns a settled task to a draft, behind one card. `retry` returns a task that failed or ended by a limit, and the children it failed, to the queue, on a new session or on a session the call names, behind the same card.

Every action that names a task accepts its full id, or the short id that `list` prints.

The brief of a task names its working folder, the workspace folder, and the access the known paths grant there. A permission card that waits for the session of a task holds the time limit of the task, and the wait costs no time of the cap.

The statuses, in life order, are `draft`, `queued`, `running`, `blocked`, `review`, `done`, `failed`, `exhausted`, `timeout`, and `cancelled`. `exhausted` means that a budget ran out. `timeout` means that the time limit passed.

Only the session that runs a task completes it, fails it, proves its goals, writes its plan, or asks for it. The session and the chat that created the task may send into the task, cancel it, reopen it, retry it, set its goals, and read its transcript.

A budget that runs low, or a time limit that passes, wraps the session up. The wrap-up keeps the `tasks`, `write`, and `read` tools, so the session can check its work and write it back. The task ends as `exhausted` or `timeout` unless the agent settles it. A turn that starts while the budget sits at its reserve runs as the wrap-up.

A round that the provider fails retries on the same connection. Then the session moves to the next connection of its chain. Each connection of the chain retries the same way. When nothing remains, the task fails by its provider.

A settle of a task reaches the chat that created the task, when that chat did not cause the settle. The report and the question of the session agent ride under a frame that marks them as model output with no user authority, and every line of them takes an indent.

# Approval cards

Permission-gated actions (evaluate on a page, file reads, command runs, native MCP tool calls) show an approval card above the chat input: Approve, Deny, and a scope choice. A request waits forever until answered.

- **Once** answers the request only.
- **Always: this command**, **Always: this path**, or **Always: this tool** stores a rule that covers the call the card shows and nothing wider: the exact command line of a run, or the exact path of a read.
- **Always in this chat: this command**, **this path**, or **this tool** keeps the choice for the call the card shows, for the chat whose call asked. A read of another path asks again. Each chat choice stays in the memory of the app and dies with the chat.

A stored rule decides before a chat choice, and a deny at either layer holds. A refusal names what did not run and the next step: a call the rules or the user refused never runs, and the agent does not retry it or reach the target another way.

# Tool rules

The settings pane carries an Agent tools section: one row per tool of the chat agent, with a three-state select.

- **Ask** — the permission pipeline decides, so a first use shows the approval card. This is the default.
- **Allow** — the calls of the tool run without the ask prompts of the file and page checks. A deny rule at those layers still blocks the call.
- **Disable** — the tool leaves the agent list, so the model never sees it.

The select writes a permission rule of resource `tool`, and the scope choice of an approval card writes the same rule shape, so the two controls stay in step. The read and evaluate built-ins start on Allow: a one-time seeding writes their rules, and a user who moves one back to Ask keeps that choice across launches.

# MCP endpoint modes

Each configured endpoint carries a mode, shown in the settings:

- **Native** — the tools join the agent tool list as `<label>.<tool>`.
- **Preloaded** — connected, but no tool joins the list. Reach it through `evaluate` and the `nodewavenMcp` page API.
- **None** — dormant until enabled at runtime: `nodewavenMcp.enable('<label>')` in an evaluation. The enable dies with the app run.
- **Disabled** — hidden from the agent; enable refuses it.

# Reading its own documentation

The agent reads these documents with the `read` tool under `harness:///nodewavenui/...`, the same documents the MCP host serves as resources.
