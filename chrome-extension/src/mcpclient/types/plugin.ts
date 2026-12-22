export type TransportType = 'sse' | 'websocket' | 'streamable-http';

export interface PluginConfig {
  [key: string]: any;
}

export interface PluginMetadata {
  readonly name: string;
  readonly version: string;
  readonly transportType: TransportType;
  readonly description?: string;
  readonly author?: string;
}

export interface ITransportPlugin {
  readonly metadata: PluginMetadata;
}
