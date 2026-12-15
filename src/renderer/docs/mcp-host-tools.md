# MCP host tools

Every request is one JSON-RPC POST to the endpoint with the bearer token. The settings pane of the app shows the endpoint and the token.

| Tool | Arguments | What it does |
|---|---|---|
| `list_pages` | none | Lists the tracked pages: id, url, title, attached state, kind (`window`, `iframe`, `webview`), and for webview pages the `shared` state. |
| `open_uri` | `url`, `kind?`, `title?`, `width?`, `height?`, `frame?` | Opens one address as a page of the app. `kind` `iframe` loads the address inside the workspace page: it never attaches and carries no debug target of its own. `kind` `webview` (the default) loads it in its own guest process, with Node on for app-origin pages (`allownw`) and off for every other address. `kind` `window` opens a separate OS window, 900 x 700 unless `width` and `height` say otherwise; `frame` is `system` or `borderless`, and an omitted `frame` inherits the frame of the workspace window. `title` names the frame tab. A relative path resolves against the app root, and an absolute address loads as given. An attach on a webview page that is not shared asks the user first, from the host and from the chat agent alike: the approval shares the page and covers the attach of that call, and a denial fails the attach. The page id joins the id space of `list_pages`, `close_page`, and every session tool. |
| `close_page` | `pageId` | Closes one page. With `--expose-main-window`, the main window is a tracked page too, and closing it drains every child first. |
| `attach_session` | `pageId` | Attaches a debug session and starts the console capture. Needed for evaluate and screenshot. |
| `detach_session` | `pageId` | Detaches the debug session. |
| `evaluate` | `pageId`, `expression` | Runs JavaScript in the page. A promise result is awaited; objects come back as parsed JSON values. No top-level `await`: use an async IIFE. Evaluated code opens the DevTools of its own page with `nodewavenui.windows.openDevTools()` when the page holds the bridge: a repeated call changes nothing, and `toggleDevTools()` flips them both ways. |
| `screenshot` | `pageId`, `format?` | Captures the page as base64 image data, png or jpeg. |
| `console_entries` | `pageId` | Reads the captured console lines since attach or the last clear. |
| `clear_console` | `pageId` | Clears the captured console. |
| `navigate` | `pageId`, `url` | Loads an address in the page. `data:` URLs are refused. |
| `tasks` | `action`, then the arguments of the action | Serves the task records of the workspace with the tool the chat agent carries. The actions: `list`, `read`, `templates`, `create`, `dispatch`, `send`, `plan`, `goals`, `parent`, `prove`, `ask`, `complete`, `fail`, `wait`, `cancel`, `reopen`, `retry`. The schema of each action is the `inputSchema` of the tool. The host holds no chat and owns every record, the way the operator does. The `name` action serves a chat, so the host refuses it. A record the host creates carries no origin chat, so a settle of it notifies no chat. |

The host serves no command tools and no file tools. The harness of the external agent carries its own, so `run`, `process_output`, `process_stop`, `read`, `write`, and `files` stay out of this list. The chat agent carries them (`chat-agent-tools.md`).

# Resources

`resources/list` returns these harness documents, `resources/read` reads one by URI. All carry `text/markdown`.

# Permissions

The host shows one permission card: the share of a webview page that is not shared, before an attach. Every other tool runs with no card, because the caller holds the access token of the host. A deny rule for the `mcp` principal refuses a call.

The host serves the tools of the chat agent, minus the tools that duplicate the harness of the external agent. A chat agent tool outside that exception that this page does not list is missing from the host, and that is a defect.

# Sessions

Every MCP session (the `Mcp-Session-Id` you present, or a fresh one from `initialize`) gets its own chat tab that logs every tool call and result. A request waits forever until answered.

# Constraints

- The main window is trackable only when the app was launched with `--expose-main-window`.
- An attached session on the main window shows the Chromium debug banner on top of it, and while the banner shows the title-bar drag of the app breaks: the drag regions shift out of place. Detach the session when you are done; the drag comes back at once.
- One debugger holds one target: DevTools open on a page block a session attach.
- A page without the bridge — a remote webview guest or an external child window — opens its DevTools through the app menu, not from evaluated code.
- Two pages that show the same URL cannot be told apart by attach; the first unattached match wins.
