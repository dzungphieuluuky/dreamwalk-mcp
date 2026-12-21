import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

import type { ITransportPlugin, PluginMetadata, PluginConfig } from '../../types/plugin.js';
import type { SSEPluginConfig } from '../../types/config.js';
import { createLogger } from '@extension/shared/lib/logger';
import { classifyConnectionError } from '@extension/shared/lib/connection-diagnostics';


const logger = createLogger('SSEPlugin');

export class SSEPlugin implements ITransportPlugin {
  readonly metadata: PluginMetadata = {
    name: 'SSE Transport Plugin',
    version: '1.0.0',
    transportType: 'sse',
    description: 'Server-Sent Events transport for MCP protocol',
    author: 'Dreamwalk MCP',
  };

  private config: SSEPluginConfig = {};
  private transport: Transport | null = null;
  private stream = new EventTarget();
  private isConnectedFlag: boolean = false;
  private connectionPromise: Promise<Transport> | null = null;

  async initialize(config: PluginConfig): Promise<void> {
    this.config = {
      keepAlive: true,
      connectionTimeout: 5000,
      readTimeout: 30000,
      ...config,
    } as SSEPluginConfig;

    logger.debug(`Initialized with config:`, this.config);
  }

  async connect(uri: string): Promise<Transport> {
    logger.debug(`Creating transport for: ${uri}`);

    try {
      const transport = await this.createConnection(uri);
      this.transport = transport;
      logger.debug('[SSEPlugin] Transport created successfully');
      return transport;
    } catch (error) {
      logger.error('[SSEPlugin] Transport creation failed:', error);
      throw error;
    }
  }

  private async createConnection(uri: string): Promise<Transport> {
    try {
      // Validate and parse URI
      const url = new URL(uri);
      logger.debug(`Creating SSE transport for: ${url.toString()}`);

      // Create SSE transport
      const transport = new SSEClientTransport(url);
      // The SDK can reconnect the stream while a dispatched call still awaits its response.
      const stream = new EventTarget();
      this.stream = stream;
      transport.onerror = error => {
        if (error instanceof SseError) stream.dispatchEvent(new Event('lost'));
      };

      // Return the transport without testing
      // The main client will handle the connection test
      logger.debug('[SSEPlugin] SSE transport created successfully');
      return transport;
    } catch (error) {
      const diagnosis = classifyConnectionError(error, { uri, transport: 'sse' });
      throw new Error(`SSE Plugin: ${diagnosis.title}. ${diagnosis.cause}`);
    }
  }

  async disconnect(): Promise<void> {
    logger.debug('[SSEPlugin] Disconnecting...');

    if (this.transport) {
      try {
        // SSE transport may not have explicit close method, but we clean up references
        if ('close' in this.transport && typeof this.transport.close === 'function') {
          await (this.transport as any).close();
        }
      } catch (error) {
        logger.warn('[SSEPlugin] Error during transport cleanup:', error);
      }
    }

    this.transport = null;
    this.isConnectedFlag = false;
    this.connectionPromise = null;

    logger.debug('[SSEPlugin] Disconnected');
  }

  isConnected(): boolean {
    // The plugin creates transports but doesn't manage connection state
    // Connection state is managed by the main client
    return this.transport !== null;
  }

  isSupported(uri: string): boolean {
    try {
      const url = new URL(uri);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

  getDefaultConfig(): PluginConfig {
    return {
      keepAlive: true,
      connectionTimeout: 5000,
      readTimeout: 30000,
      headers: {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
    };
  }

  async isHealthy(): Promise<boolean> {
    if (!this.isConnected() || !this.transport) {
      return false;
    }

    try {
      // For SSE, we can't easily ping the server, so we assume healthy if connected
      // In a real implementation, you might want to track last received event timestamp
      return true;
    } catch (error) {
      logger.warn('[SSEPlugin] Health check failed:', error);
      return false;
    }
  }

  async callTool(client: Client, toolName: string, args: any, onStreamLoss?: () => void): Promise<any> {
    if (!this.isConnected()) {
      throw new Error('SSE Plugin: Not connected');
    }

    logger.debug(`Calling tool: ${toolName}`);

    const stream = this.stream;
    if (onStreamLoss) stream.addEventListener('lost', onStreamLoss, { once: true });
    try {
      const result = await client.callTool({ name: toolName, arguments: args });
      logger.debug(`Tool call completed: ${toolName}`);
      return result;
    } catch (error) {
      logger.error(`Tool call failed: ${toolName}`, error);
      throw error;
    } finally {
      if (onStreamLoss) stream.removeEventListener('lost', onStreamLoss);
    }
  }

  async getPrimitives(client: Client): Promise<any[]> {
    if (!this.isConnected()) {
      throw new Error('SSE Plugin: Not connected');
    }

    logger.debug('[SSEPlugin] Getting primitives...');

    try {
      const capabilities = client.getServerCapabilities();
      const primitives: any[] = [];
      const promises: Promise<void>[] = [];

      if (capabilities?.resources) {
        promises.push(
          client.listResources().then(({ resources }) => {
            resources.forEach(item => primitives.push({ type: 'resource', value: item }));
          }),
        );
      }

      if (capabilities?.tools) {
        promises.push(
          client.listTools().then(({ tools }) => {
            tools.forEach(item => primitives.push({ type: 'tool', value: item }));
          }),
        );
      }

      if (capabilities?.prompts) {
        promises.push(
          client.listPrompts().then(({ prompts }) => {
            prompts.forEach(item => primitives.push({ type: 'prompt', value: item }));
          }),
        );
      }

      await Promise.all(promises);
      logger.debug(`Retrieved ${primitives.length} primitives`);
      return primitives;
    } catch (error) {
      logger.error('[SSEPlugin] Failed to get primitives:', error);
      throw error;
    }
  }
}
