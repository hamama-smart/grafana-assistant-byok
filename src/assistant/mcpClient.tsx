// Connection to the Grafana LLM app's MCP server, which provides the Grafana tools.
//
// Replaces @grafana/llm's MCPClientProvider for two reasons:
// - it builds the server URL from Grafana's configured root_url, so a Grafana
//   reached at another address (Tailscale, a reverse proxy, a LAN IP) connected
//   to an address the browser can't reach. The endpoint is same-origin (it uses
//   the session cookie), so the page's own origin is always right.
// - a failed connection threw during render and took the whole side panel down
//   ("Extension failed to load"); here it becomes a warning and the chat works
//   without the Grafana tools.

import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { config } from '@grafana/runtime';
import { mcp } from '@grafana/llm';
import { LoadingPlaceholder } from '@grafana/ui';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import pluginJson from '../plugin.json';
import { sessionFetch } from './sessionFetch';

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

/** Grafana's tools, with a connection that heals itself (see GrafanaTools). */
export interface McpToolClient {
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export interface McpConnection {
  client: McpToolClient | null;
  enabled: boolean;
  error?: Error;
  /** Tries to connect again after an error. */
  reconnect?: () => void;
}

const LLM_APP = 'grafana-llm-app';

/** The MCP endpoint at the address this page was loaded from. */
export function mcpUrl(origin = window.location.origin, subUrl = config.appSubUrl ?? ''): URL {
  return new URL(`${origin}${subUrl.replace(/\/$/, '')}/api/plugins/${LLM_APP}/resources/mcp/grafana`);
}

const TOOLS_TTL_MS = 60000;
const CALL_TIMEOUT_MS = 180000;

/** Errors that mean the session is gone (Grafana or the LLM app restarted), not that the call was wrong. */
export function connectionLost(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  const message = e instanceof Error ? e.message : String(e);
  return (
    code === 404 ||
    code === -32000 ||
    /not connected|connection closed|session (not found|expired)|HTTP 404|HTTP 502|HTTP 503|failed to fetch|networkerror/i.test(
      message
    )
  );
}

/**
 * Grafana's tools for the chat. When the connection is lost it connects again
 * and repeats the request once (every tool offered only reads).
 */
export class GrafanaTools implements McpToolClient {
  private tools: { at: number; list: Promise<McpTool[]> } | null = null;

  constructor(
    private client: Client,
    private open: () => Promise<Client>
  ) {}

  private async withClient<T>(request: (c: Client) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const client = this.client;
    try {
      return await request(client);
    } catch (e) {
      if (signal?.aborted || !connectionLost(e)) {
        throw e;
      }
      if (this.client === client) {
        void client.close().catch(() => {});
        this.client = await this.open();
      }
      return request(this.client);
    }
  }

  listTools(): Promise<McpTool[]> {
    if (!this.tools || Date.now() - this.tools.at > TOOLS_TTL_MS) {
      const list = this.withClient(async (c) => (await c.listTools()).tools as McpTool[]);
      list.catch(() => (this.tools = null));
      this.tools = { at: Date.now(), list };
    }
    return this.tools.list;
  }

  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    return this.withClient(
      (c) => c.callTool({ name, arguments: args }, undefined, { signal, timeout: CALL_TIMEOUT_MS }),
      signal
    );
  }
}

// One connection per page, shared by the side panel and the full page; a failed
// attempt isn't kept, so reopening the panel tries again.
let connection: Promise<McpConnection> | null = null;

async function openClient(): Promise<Client> {
  const client = new Client({ name: pluginJson.id, version: pluginJson.info.version });
  await client.connect(
    new StreamableHTTPClientTransport(mcpUrl(), {
      fetch: sessionFetch,
      reconnectionOptions: {
        maxRetries: 5,
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 5000,
        reconnectionDelayGrowFactor: 1.5,
      },
    })
  );
  return client;
}

async function connect(): Promise<McpConnection> {
  try {
    if (!(await mcp.enabled())) {
      return { client: null, enabled: false };
    }
    return { client: new GrafanaTools(await openClient(), openClient), enabled: true };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return {
      client: null,
      enabled: false,
      error: new Error(
        `Couldn't connect to the Grafana LLM app's MCP server (${reason}), so I can only answer from what you tell me.`
      ),
    };
  }
}

function getConnection(): Promise<McpConnection> {
  if (!connection) {
    connection = connect().then((c) => {
      if (c.error) {
        connection = null;
      }
      return c;
    });
  }
  return connection;
}

const McpContext = createContext<McpConnection>({ client: null, enabled: false });

export function McpProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<McpConnection | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    getConnection().then((c) => live && setState(c));
    return () => {
      live = false;
    };
  }, [attempt]);
  const value = useMemo(
    () => state && { ...state, ...(state.error ? { reconnect: () => setAttempt((n) => n + 1) } : {}) },
    [state]
  );
  if (!value) {
    return <LoadingPlaceholder text="" />;
  }
  return <McpContext.Provider value={value}>{children}</McpContext.Provider>;
}

export function useMcpClient(): McpConnection {
  return useContext(McpContext);
}
