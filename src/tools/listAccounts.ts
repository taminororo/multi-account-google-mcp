import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runTool, type ToolDeps } from "./common.js";

export function listAccountsHandler(deps: ToolDeps) {
  const accounts = deps.listAccounts();
  return {
    accounts: accounts.map((a) => ({
      alias: a.alias,
      email: a.email,
      ...(a.description && { description: a.description }),
      groups: a.groups,
      permissions: a.permissions,
      status: a.status,
    })),
    groups: [...new Set(accounts.flatMap((a) => a.groups))].sort(),
    defaultAccount: deps.settings().defaultAccount ?? null,
  };
}

export function registerListAccounts(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "list_accounts",
    {
      title: "List connected Google accounts",
      description:
        "Lists the Google accounts connected to this server: alias, email, description, groups, permissions and status. " +
        "Call this first to decide which value to pass as `account` to other tools. " +
        'Read tools accept an alias, "all", or "group:<name>"; write tools require a single alias.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => runTool("list_accounts", async () => listAccountsHandler(deps)),
  );
}
