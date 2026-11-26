import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { APP_NAME } from "./config/paths.js";
import { registerCalendarTools } from "./tools/calendar.js";
import { registerDriveTools } from "./tools/drive.js";
import { registerGmailTools } from "./tools/gmail.js";
import { registerGmailWriteTools } from "./tools/gmailWrite.js";
import { registerListAccounts } from "./tools/listAccounts.js";
import type { ToolDeps } from "./tools/common.js";
import { log } from "./util/redact.js";

export const SERVER_VERSION = "0.1.0";

export function createMcpServer(deps: ToolDeps): McpServer {
  const server = new McpServer({ name: APP_NAME, version: SERVER_VERSION });
  registerListAccounts(server, deps);
  registerGmailTools(server, deps);
  registerGmailWriteTools(server, deps);
  registerDriveTools(server, deps);
  registerCalendarTools(server, deps);
  return server;
}

export async function serveStdio(deps: ToolDeps): Promise<void> {
  const server = createMcpServer(deps);
  await server.connect(new StdioServerTransport());
  log.info(`${APP_NAME} ${SERVER_VERSION} listening on stdio`);
}
