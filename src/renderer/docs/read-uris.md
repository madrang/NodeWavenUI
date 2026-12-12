# The read URI schemes

The `read` tool reads one file or folder through `path`, with its actions. It reads one URI through `uri`, and the URI scheme names the provider, per the MCP resource model. A URI serves the `read` action in place of a path.

## harness:

`harness:///nodewavenui/<document>.md` reads the documentation of the app itself. A folder URI with its trailing slash, like `harness:///nodewavenui/`, lists the documents and subfolders under it the same way.

- `harness:///nodewavenui/overview.md`
- `harness:///nodewavenui/mcp-host-tools.md`
- `harness:///nodewavenui/chat-agent-tools.md`
- `harness:///nodewavenui/read-uris.md`
- `harness:///nodewavenui/nodewavenmcp-api.md`
- `harness:///nodewavenui/graphs.md`
- `harness:///nodewavenui/editor.md`
- `harness:///nodewavenui/project-layout.md`

`harness:///nodewavenui/known-paths.md` carries no file: it lists the registered path rules with their names, modes, and meanings, rendered from the live settings.

## file:

`file:///absolute/path` reads one file under the known paths rules. The read answers the text on disk. A read of the same file through `path` answers the file with the pending patches of the chat applied, and it counts as the read the `write` and `files` tools need. A path follows the rule of the longest known path that covers it, wherever it sits: a rule may be absolute, so a folder outside the workspace is a known path too. A path without a rule asks one card on every read, and a deny rule refuses it. A symlink reads as its target, and a `..` segment never carries a path out of the folder its name starts with. The workspace config files refuse until a rule opens them.

## storage:

`storage://<storageId>/<key>` reads one record of a storage the user shared read-only in the settings. A storage that is not shared is refused with the list of the ids that are shared. The settings storage of the workspace is not shared by default; when the user shares it, its id is the backend id (for example `json-file`).

## Every other scheme

The URI goes to the connected MCP server that lists the resource or claims the scheme (its `resources/read`). No approval card shows: the user configured the endpoint.

# Errors

Every refusal names the reason and, for storage, the shared ids, so a caller can self-correct the URI.
