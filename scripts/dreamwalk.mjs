#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DaemonStore } from './proxy/daemon/store.mjs';
import { DreamwalkServerManager, probeRtkAvailable } from './proxy/server-manager.mjs';
import { createProxyServer, isLoopbackHost } from './proxy/transports.mjs';
import { createTerminal } from './terminal.mjs';
import { createCallLogger, DEFAULT_LOG_CALLS_DIR, DEFAULT_MAX_OUTPUT_CHARS } from './proxy/tool-log.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const args = process.argv.slice(2);
const quiet = args.includes('--quiet');
const verbose = args.includes('--verbose');
const noBuiltin = args.includes('--no-builtin');
const noRtk = args.includes('--no-rtk');
const noDashboard = args.includes('--no-dashboard');
const enableCodeMode = !args.includes('--no-code-mode');

if (quiet && verbose) {
  console.error('Choose either --quiet or --verbose.');
  process.exit(1);
}

if (args.includes('--help') || args.includes('-h')) {
  console.log(
    `Dreamwalk MCP v${pkg.version}\n` +
      '  --config <path>            Path to MCP server config JSON (default: ~/.dreamwalk/config.json)\n' +
      '  --state-db <path>          Path to SQLite daemon state DB (default: ~/.dreamwalk/state.db)\n' +
      '  --host <host>              Bind host (default: 127.0.0.1)\n' +
      '  --port <port>              Bind port (default: 3006)\n' +
      '  --outputTransport <type>   streamableHttp (default: streamableHttp; sse/ws retired)\n' +
      '  --cors <origin-or-regex>   Allowed Origin string or /regex/\n' +
      '  --token <token>            Require Bearer token (or DREAMWALK_TOKEN env var)\n' +
      '  --root <dir>               Default workspace root (repeatable; default: current working directory)\n' +
      '  --sandbox-mode <mode>      Default sandbox mode: unsandboxed (default), strict, or readonly\n' +
      '  --no-builtin               Disable built-in read, edit, search, and sh tools\n' +
      '  --no-rtk                   Disable RTK command instructions even if rtk is installed\n' +
      '  --no-dashboard             Disable the local observability dashboard and metrics endpoints\n' +
      '  --no-code-mode             Disable dreamwalk.run Code Mode tool in tools/list\n' +
      '  --log-calls [path]         Log tool calls (site, preview, RL/SFT JSONL; default dir: ./log_calls)\n' +
      '  --log-calls-max-chars <n>  Max observation chars per logged call (default: 8192)\n' +
      '  --verbose                  Show proxy settings, request timings and list counts\n' +
      '  --quiet                    Only warnings and errors\n' +
      '  --version                  Show version\n',
  );
  process.exit(0);
}

if (args.includes('--version')) {
  console.log(pkg.version);
  process.exit(0);
}

function getFlagValue(argv, name) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      if (i + 1 >= argv.length) {
        console.error(`Missing value for Argument: ${name}`);
        process.exit(1);
      }
      return argv[i + 1];
    }
    if (arg.startsWith(`--${name}=`)) {
      return arg.slice(name.length + 3);
    }
  }
  return undefined;
}

function getOptionalFlagPath(argv, name, fallback) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      const next = argv[i + 1];
      return next && !next.startsWith('-') ? next : fallback;
    }
    if (arg.startsWith(`--${name}=`)) {
      const value = arg.slice(name.length + 3);
      return value || fallback;
    }
  }
  return undefined;
}

function getFlagValues(argv, name) {
  const values = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      if (i + 1 >= argv.length) {
        console.error(`Missing value for Argument: ${name}`);
        process.exit(1);
      }
      values.push(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith(`--${name}=`)) {
      values.push(arg.slice(name.length + 3));
    }
  }
  return values;
}

const cliRoots = getFlagValues(args, 'root');
const cliSandboxMode = getFlagValue(args, 'sandbox-mode');
if (cliSandboxMode !== undefined && !['strict', 'readonly', 'unsandboxed'].includes(cliSandboxMode)) {
  console.error(`Invalid Argument: sandbox-mode (${cliSandboxMode}). Expected strict, readonly, or unsandboxed.`);
  process.exit(1);
}
const logCallsPath = getOptionalFlagPath(args, 'log-calls', DEFAULT_LOG_CALLS_DIR);
const rawMaxLogChars = getFlagValue(args, 'log-calls-max-chars');
const maxLogChars = rawMaxLogChars === undefined ? DEFAULT_MAX_OUTPUT_CHARS : Number(rawMaxLogChars);
if (!Number.isInteger(maxLogChars) || maxLogChars < 0) {
  console.error(`Invalid Argument: log-calls-max-chars (${rawMaxLogChars}).`);
  process.exit(1);
}
const cors = getFlagValue(args, 'cors');
const authToken = getFlagValue(args, 'token') ?? process.env.DREAMWALK_TOKEN;
let configPath = getFlagValue(args, 'config');
const stateDbPath = getFlagValue(args, 'state-db') ?? join(homedir(), '.dreamwalk', 'state.db');

if (!configPath) {
  const dir = join(homedir(), '.dreamwalk');
  configPath = join(dir, 'config.json');
  const defaults = {
    builtinTools: true,
    mcpServers: {},
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(configPath, JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (!quiet) console.error(`Created ${configPath} with built-in read, edit, search, and sh tools enabled.`);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

const VALID_TRANSPORTS = {
  streamableHttp: 'streamableHttp',
  'streamable-http': 'streamableHttp',
};

const rawTransport = getFlagValue(args, 'outputTransport') ?? 'streamableHttp';
const outputTransport = VALID_TRANSPORTS[rawTransport];
if (!outputTransport) {
  console.error(`Invalid Argument: outputTransport (${rawTransport}). Only streamableHttp is supported.`);
  process.exit(1);
}

const host = getFlagValue(args, 'host') ?? '127.0.0.1';
const rawPort = getFlagValue(args, 'port');
const port = rawPort === undefined ? 3006 : Number(rawPort);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`Invalid Argument: port (${rawPort}).`);
  process.exit(1);
}

const hasAuthToken = typeof authToken === 'string' && authToken.trim().length > 0;
if (!isLoopbackHost(host) && !hasAuthToken) {
  console.error(`Refusing to bind non-loopback host "${host}" without --token (or DREAMWALK_TOKEN).`);
  process.exit(1);
}

let logger;
const callLog = logCallsPath
  ? createCallLogger(logCallsPath, { maxOutputChars: maxLogChars, onWarn: msg => logger?.warn(msg) })
  : undefined;
logger = createTerminal({ quiet, verbose, callLog });
logger.info('Starting...');
logger.info(`  - outputTransport: ${outputTransport}`);
logger.info(`  - config: ${configPath}`);
logger.info(`  - host: ${host}`);
logger.info(`  - port: ${port}`);
if (cors !== undefined) logger.info(`  - CORS: ${cors}`);
if (authToken) logger.info('  - auth: bearer token required');
if (callLog) logger.info(`  - callLog: ${callLog.filePath}`);

const store = new DaemonStore(stateDbPath);
const manager = new DreamwalkServerManager({
  logger,
  version: pkg.version,
  metrics: noDashboard ? false : undefined,
  store,
  enableCodeMode,
});

try {
  await manager.loadConfig(configPath);
  const hasExplicitRoots = cliRoots.length > 0 || manager.config.mountedRoots !== undefined;
  const configuredRoots = hasExplicitRoots ? [...(manager.config.mountedRoots ?? []), ...cliRoots] : [process.cwd()];
  if (configuredRoots.length > 0) {
    manager.setDefaultMountedRoots(configuredRoots);
  }
  const configuredSandboxMode = cliSandboxMode ?? manager.config.sandboxMode ?? 'unsandboxed';
  manager.setDefaultSandboxMode(configuredSandboxMode);
} catch (error) {
  logger.error(`Failed to load config: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

logger.info(
  manager.defaultMountedRoots.length > 0
    ? `  - mountedRoots: ${manager.defaultMountedRoots.join(', ')}`
    : '  - mountedRoots: none (mount via --root <dir>, config.json, or Sidebar → Settings → Mounted Roots)',
);
if (manager.defaultSandboxMode !== undefined) {
  logger.info(`  - sandboxMode: ${manager.defaultSandboxMode}`);
}

manager.builtinTools = !noBuiltin && manager.config.builtinTools !== false;
const rtkEnabled = !noRtk && manager.config.rtk !== false;
const discovery = Promise.all([
  manager.startAll(manager.config.mcpServers),
  rtkEnabled && probeRtkAvailable().then(available => {
    manager.rtkAvailable = available;
    if (available) logger.info('  - rtk: available');
  }),
]).catch(err => logger.error('Server discovery failed', err));

const proxy = createProxyServer({
  manager,
  host,
  port,
  cors,
  authToken,
  dashboard: !noDashboard,
  logger,
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await proxy.close().catch(() => {});
  await manager.close().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

try {
  // Give fast local servers a chance to join the first catalog without waiting on stalled ones.
  await Promise.race([discovery, new Promise(resolve => setTimeout(resolve, 250))]);
  await proxy.start();
} catch (error) {
  logger.error(`Failed to start proxy server: ${error instanceof Error ? error.message : String(error)}`);
  await manager.close().catch(() => {});
  process.exit(1);
}
