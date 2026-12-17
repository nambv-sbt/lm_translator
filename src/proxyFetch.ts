import { execFile } from 'child_process';
import * as https from 'https';
import * as net from 'net';
import * as tls from 'tls';
import { URL } from 'url';
import * as zlib from 'zlib';

export interface ProxySettings {
  extensionProxy?: string;
  vscodeProxy?: string;
  vscodeProxySupport?: string;
  vscodeProxyAuthorization?: string;
  vscodeNoProxy?: string[];
  proxyStrictSSL?: boolean;
}

export interface FetchInitLike {
  method?: string;
  headers?: Record<string, string> | [string, string][] | { forEach?: (cb: (value: string, key: string) => void) => void };
  body?: string | Buffer;
  credentials?: string;
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export type RequestFunction = (url: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

export interface CreateProxyFetchOptions {
  getSettings?: () => ProxySettings;
  platform?: NodeJS.Platform;
  requestTimeoutMs?: number;
  detectWindowsProxy?: (targetUrl: string) => Promise<string | undefined>;
}

interface CacheEntry {
  proxyUrl: string | undefined;
  expiresAt: number;
}

type NodeFetchFn = (
  url: string,
  init?: Record<string, unknown>
) => Promise<FetchResponseLike>;

const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const WINDOWS_PROXY_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_ERROR_CHAIN_DEPTH = 5;

const windowsProxyCache = new Map<string, CacheEntry>();

/**
 * Clear cached Windows system proxy lookups.
 */
export function clearProxyCache(): void {
  windowsProxyCache.clear();
}

/**
 * Load node-fetch dynamically to preserve CommonJS compatibility without @types/node-fetch.
 */
function getNodeFetch(): NodeFetchFn {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require('node-fetch') as NodeFetchFn & { default?: NodeFetchFn };
  return mod.default || mod;
}

/**
 * Format nested error messages, codes, causes, and AggregateError details for diagnostics.
 */
export function formatErrorDetails(error: unknown): string {
  if (!error) {
    return 'Unknown error';
  }
  if (typeof error === 'string') {
    return error;
  }

  const parts: string[] = [];
  const seen = new Set<unknown>();

  const walk = (err: unknown, depth: number): void => {
    if (!err || depth > MAX_ERROR_CHAIN_DEPTH || seen.has(err)) {
      return;
    }
    seen.add(err);

    if (err instanceof Error) {
      const anyErr = err as Error & { code?: string; cause?: unknown; errors?: unknown[] };
      const codePrefix = anyErr.code ? `[${anyErr.code}] ` : '';
      const msg = anyErr.message || anyErr.name || 'Error';
      const entry = `${codePrefix}${msg}`.trim();
      if (entry && !parts.includes(entry)) {
        parts.push(entry);
      }
      if (Array.isArray(anyErr.errors)) {
        for (const subErr of anyErr.errors) {
          walk(subErr, depth + 1);
        }
      }
      if (anyErr.cause) {
        walk(anyErr.cause, depth + 1);
      }
      return;
    }

    const str = String(err);
    if (str && !parts.includes(str)) {
      parts.push(str);
    }
  };

  walk(error, 0);
  return parts.length > 0 ? parts.join(' -> ') : 'Unknown error';
}

/**
 * Check if an error looks like a TLS/SSL certificate verification failure.
 */
export function isCertificateError(error: unknown): boolean {
  const details = formatErrorDetails(error).toUpperCase();
  return (
    details.includes('SELF_SIGNED_CERT_IN_CHAIN') ||
    details.includes('UNABLE_TO_VERIFY_LEAF_SIGNATURE') ||
    details.includes('UNABLE_TO_GET_ISSUER_CERT') ||
    details.includes('CERT_HAS_EXPIRED') ||
    details.includes('ERR_TLS_CERT_ALTNAME_INVALID') ||
    details.includes('DEPTH_ZERO_SELF_SIGNED_CERT')
  );
}

/**
 * Normalize a proxy string into a valid URL, or 'direct' when explicitly bypassed.
 */
export function normalizeProxyUrl(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'direct' || lower === 'none') {
    return 'direct';
  }

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (!parsed.hostname) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Parse Windows Internet Settings ProxyServer value (either "host:port" or "http=...;https=...").
 */
export function parseWindowsProxyServer(proxyServer: string, targetProtocol: string): string | undefined {
  const trimmed = proxyServer.trim();
  if (!trimmed) {
    return undefined;
  }

  if (!trimmed.includes('=')) {
    return normalizeProxyUrl(trimmed);
  }

  const entries = new Map<string, string>();
  for (const part of trimmed.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const scheme = part.slice(0, eqIndex).trim().toLowerCase();
    const value = part.slice(eqIndex + 1).trim();
    if (value) {
      entries.set(scheme, value);
    }
  }

  const preferredOrder = targetProtocol === 'https:'
    ? ['https', 'http', 'socks']
    : ['http', 'https', 'socks'];

  for (const key of preferredOrder) {
    const candidate = entries.get(key);
    if (candidate) {
      const prefix = key === 'socks' && !candidate.includes('://') ? `socks5://${candidate}` : candidate;
      return normalizeProxyUrl(prefix);
    }
  }

  return undefined;
}

/**
 * Split NO_PROXY / Windows ProxyOverride strings into normalized patterns.
 */
function parseNoProxyEntries(entries: Array<string | undefined>): string[] {
  const result: string[] = [];
  for (const entry of entries) {
    if (!entry) {
      continue;
    }
    for (const token of entry.split(/[,;\s]+/)) {
      const trimmed = token.trim();
      if (trimmed) {
        result.push(trimmed);
      }
    }
  }
  return result;
}

/**
 * Convert a simple wildcard pattern (e.g., *.corp.local or 10.*) to a RegExp.
 */
function wildcardMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

/**
 * Determine whether targetUrl should bypass proxy rules.
 */
export function shouldBypassProxy(targetUrl: string, noProxyPatterns: string[]): boolean {
  if (noProxyPatterns.length === 0) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  const hostWithPort = `${hostname}:${port}`;

  for (const rawPattern of noProxyPatterns) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) {
      continue;
    }
    if (pattern === '*') {
      return true;
    }
    if (pattern === '<local>') {
      if (!hostname.includes('.') || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
        return true;
      }
      continue;
    }

    if (pattern.includes('*')) {
      if (wildcardMatches(pattern, hostname) || wildcardMatches(pattern, hostWithPort)) {
        return true;
      }
      continue;
    }

    if (pattern.startsWith('.')) {
      const bare = pattern.slice(1);
      if (hostname === bare || hostname.endsWith(pattern)) {
        return true;
      }
      continue;
    }

    if (pattern.includes(':')) {
      if (hostWithPort === pattern) {
        return true;
      }
      continue;
    }

    if (hostname === pattern || hostname.endsWith(`.${pattern}`)) {
      return true;
    }
  }

  return false;
}

function execFileAsync(
  command: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: env || process.env,
        maxBuffer: 1024 * 1024
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function extractRegistryValue(output: string, name: string): string | undefined {
  const regex = new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*)$`, 'im');
  const match = output.match(regex);
  return match ? match[1].trim() : undefined;
}

/**
 * Query Windows Internet Settings registry and .NET GetSystemWebProxy (handles PAC/WPAD).
 */
export async function detectWindowsSystemProxy(targetUrl: string): Promise<string | undefined> {
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return undefined;
  }

  const cacheKey = parsedTarget.origin;
  const cached = windowsProxyCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.proxyUrl;
  }

  let resolvedProxy: string | undefined;

  // Fast path: read Windows WinINET registry keys via reg.exe
  try {
    const regOutput = await execFileAsync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      2500
    );
    const proxyEnableRaw = extractRegistryValue(regOutput, 'ProxyEnable');
    const proxyServerRaw = extractRegistryValue(regOutput, 'ProxyServer');
    const proxyOverrideRaw = extractRegistryValue(regOutput, 'ProxyOverride');

    const proxyEnabled = proxyEnableRaw === '0x1' || proxyEnableRaw === '1';
    if (proxyEnabled && proxyServerRaw) {
      const bypassList = parseNoProxyEntries([proxyOverrideRaw]);
      if (shouldBypassProxy(targetUrl, bypassList)) {
        windowsProxyCache.set(cacheKey, {
          proxyUrl: undefined,
          expiresAt: Date.now() + WINDOWS_PROXY_CACHE_TTL_MS
        });
        return undefined;
      }
      resolvedProxy = parseWindowsProxyServer(proxyServerRaw, parsedTarget.protocol);
    }
  } catch {
    // Continue to .NET WebRequest fallback
  }

  // Fallback for PAC scripts (AutoConfigURL) and WPAD auto-detection
  if (!resolvedProxy) {
    try {
      const psScript = [
        '$u=[Uri]$env:LM_PROXY_TARGET_URL;',
        '$p=[System.Net.WebRequest]::GetSystemWebProxy();',
        'if ($p.IsBypassed($u)) { "" } else { $p.GetProxy($u).AbsoluteUri }'
      ].join(' ');
      const stdout = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        3500,
        { ...process.env, LM_PROXY_TARGET_URL: parsedTarget.toString() }
      );
      const candidate = stdout.trim();
      if (candidate) {
        const candidateUrl = new URL(candidate);
        if (candidateUrl.origin !== parsedTarget.origin) {
          resolvedProxy = normalizeProxyUrl(candidate);
        }
      }
    } catch {
      // Ignore if PowerShell or WinINET query is unavailable
    }
  }

  windowsProxyCache.set(cacheKey, {
    proxyUrl: resolvedProxy,
    expiresAt: Date.now() + WINDOWS_PROXY_CACHE_TTL_MS
  });

  return resolvedProxy;
}

/**
 * Resolve proxy URL from extension config, VS Code http.proxy, env vars, or Windows system proxy.
 */
async function resolveFallbackProxyUrl(
  targetUrl: string,
  settings: ProxySettings,
  platform: NodeJS.Platform,
  detectWinProxy: (url: string) => Promise<string | undefined>
): Promise<string | undefined> {
  const noProxyPatterns = parseNoProxyEntries([
    ...(settings.vscodeNoProxy || []),
    process.env.NO_PROXY,
    process.env.no_proxy
  ]);

  if (shouldBypassProxy(targetUrl, noProxyPatterns)) {
    return undefined;
  }

  const vscodeProxy = normalizeProxyUrl(settings.vscodeProxy);
  if (vscodeProxy && vscodeProxy !== 'direct') {
    return vscodeProxy;
  }

  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return undefined;
  }

  const envCandidates = parsedTarget.protocol === 'https:'
    ? [process.env.HTTPS_PROXY, process.env.https_proxy, process.env.ALL_PROXY, process.env.all_proxy]
    : [process.env.HTTP_PROXY, process.env.http_proxy, process.env.ALL_PROXY, process.env.all_proxy];

  for (const candidate of envCandidates) {
    const normalized = normalizeProxyUrl(candidate);
    if (normalized && normalized !== 'direct') {
      return normalized;
    }
  }

  if (platform === 'win32') {
    return detectWinProxy(targetUrl);
  }

  return undefined;
}

function normalizeHeaders(headersInit?: FetchInitLike['headers']): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headersInit) {
    return result;
  }

  if (Array.isArray(headersInit)) {
    for (const [key, value] of headersInit) {
      result[key] = value;
    }
    return result;
  }

  if (typeof (headersInit as { forEach?: unknown }).forEach === 'function') {
    (headersInit as { forEach: (cb: (value: string, key: string) => void) => void }).forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }

  for (const [key, value] of Object.entries(headersInit as Record<string, string>)) {
    if (value !== undefined) {
      result[key] = String(value);
    }
  }
  return result;
}

function hasHeaderIgnoreCase(headers: Record<string, string>, targetKey: string): boolean {
  const lowerTarget = targetKey.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lowerTarget);
}

/**
 * Decode HTTP/1.1 chunked transfer-encoding buffer when complete; returns null if more data is needed.
 */
export function tryDecodeChunkedBody(buffer: Buffer): Buffer | null {
  const chunks: Buffer[] = [];
  let offset = 0;

  while (true) {
    const lineEnd = buffer.indexOf('\r\n', offset);
    if (lineEnd === -1) {
      return null;
    }

    const sizeLine = buffer.slice(offset, lineEnd).toString('ascii');
    const semiIndex = sizeLine.indexOf(';');
    const hexSize = (semiIndex === -1 ? sizeLine : sizeLine.slice(0, semiIndex)).trim();
    const chunkSize = parseInt(hexSize, 16);

    if (Number.isNaN(chunkSize) || chunkSize < 0) {
      throw new Error(`Invalid HTTP chunk size: "${sizeLine}"`);
    }

    offset = lineEnd + 2;

    if (chunkSize === 0) {
      // Terminating empty line immediately after 0\r\n, or trailer headers ending with \r\n\r\n
      if (buffer.length >= offset + 2 && buffer[offset] === 13 && buffer[offset + 1] === 10) {
        return Buffer.concat(chunks);
      }
      const trailerEnd = buffer.indexOf('\r\n\r\n', offset);
      if (trailerEnd !== -1) {
        return Buffer.concat(chunks);
      }
      return null;
    }

    if (buffer.length < offset + chunkSize + 2) {
      return null;
    }

    chunks.push(buffer.slice(offset, offset + chunkSize));
    offset += chunkSize + 2;
  }
}

function decompressBody(body: Buffer, contentEncoding: string | undefined): Buffer {
  if (!contentEncoding) {
    return body;
  }
  const encoding = contentEncoding.toLowerCase().trim();
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    return zlib.gunzipSync(body);
  }
  if (encoding === 'deflate') {
    return zlib.inflateSync(body);
  }
  if (encoding === 'br' && typeof zlib.brotliDecompressSync === 'function') {
    return zlib.brotliDecompressSync(body);
  }
  return body;
}

function parseStatusLine(statusLine: string): { status: number; statusText: string } {
  const match = statusLine.match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})(?:\s+(.*))?$/i);
  if (!match) {
    throw new Error(`Malformed HTTP status line: "${statusLine}"`);
  }
  return {
    status: parseInt(match[1], 10),
    statusText: (match[2] || '').trim()
  };
}

function parseHeaderLines(lines: string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      continue;
    }
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
  }
  return headers;
}

/**
 * Open a socket to an HTTP/HTTPS proxy and issue an HTTP CONNECT tunnel to targetHostPort.
 */
function openConnectTunnel(
  proxyUrl: URL,
  targetHostPort: string,
  strictSSL: boolean,
  proxyAuthorization: string | undefined,
  timeoutMs: number
): Promise<net.Socket> {
  if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') {
    return Promise.reject(
      new Error(`Unsupported proxy protocol "${proxyUrl.protocol}". Use an http:// or https:// proxy URL.`)
    );
  }

  const proxyPort = proxyUrl.port ? parseInt(proxyUrl.port, 10) : (proxyUrl.protocol === 'https:' ? 443 : 80);

  return new Promise((resolve, reject) => {
    let settled = false;
    const proxySocket: net.Socket = proxyUrl.protocol === 'https:'
      ? tls.connect({
        host: proxyUrl.hostname,
        port: proxyPort,
        ...(net.isIP(proxyUrl.hostname) ? {} : { servername: proxyUrl.hostname }),
        rejectUnauthorized: strictSSL
      })
      : net.connect({
        host: proxyUrl.hostname,
        port: proxyPort
      });

    const cleanup = (): void => {
      proxySocket.removeListener('data', onData);
      proxySocket.removeListener('error', onError);
      proxySocket.removeListener('timeout', onTimeout);
      proxySocket.removeListener('close', onClose);
    };

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      proxySocket.destroy();
      reject(err);
    };

    let headerBuf = Buffer.alloc(0);

    const onData = (chunk: Buffer): void => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const headerEnd = headerBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }

      const headerBlock = headerBuf.slice(0, headerEnd).toString('latin1');
      const remainder = headerBuf.slice(headerEnd + 4);
      const lines = headerBlock.split('\r\n');

      try {
        const { status, statusText } = parseStatusLine(lines[0] || '');
        if (status !== 200) {
          const authHint = status === 407 ? ' (Proxy authentication required)' : '';
          fail(new Error(`Proxy CONNECT failed with HTTP ${status} ${statusText}${authHint}`.trim()));
          return;
        }

        settled = true;
        cleanup();
        if (remainder.length > 0) {
          proxySocket.unshift(remainder);
        }
        resolve(proxySocket);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const onError = (err: Error): void => fail(err);
    const onTimeout = (): void => fail(new Error(`Proxy connection timeout after ${timeoutMs}ms`));
    const onClose = (): void => fail(new Error('Proxy connection closed before CONNECT tunnel completed'));

    proxySocket.setTimeout(timeoutMs);
    proxySocket.on('data', onData);
    proxySocket.once('error', onError);
    proxySocket.once('timeout', onTimeout);
    proxySocket.once('close', onClose);

    const connectLines = [
      `CONNECT ${targetHostPort} HTTP/1.1`,
      `Host: ${targetHostPort}`,
      'Proxy-Connection: Keep-Alive'
    ];

    if (proxyUrl.username || proxyUrl.password) {
      const credentials = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
      connectLines.push(`Proxy-Authorization: Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`);
    } else if (proxyAuthorization) {
      connectLines.push(`Proxy-Authorization: ${proxyAuthorization}`);
    }

    proxySocket.write(`${connectLines.join('\r\n')}\r\n\r\n`);
  });
}

/**
 * Send an HTTP/1.1 request over an established stream/TLS socket and return a Fetch-like response.
 */
function sendHttpOverSocket(
  socket: net.Socket,
  targetUrl: URL,
  init: FetchInitLike,
  requestTargetPath: string,
  extraHeaders: Record<string, string>,
  timeoutMs: number
): Promise<FetchResponseLike> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const method = (init.method || 'GET').toUpperCase();
    const headers = { ...normalizeHeaders(init.headers), ...extraHeaders };

    if (!hasHeaderIgnoreCase(headers, 'host')) {
      headers['Host'] = targetUrl.host;
    }
    if (!hasHeaderIgnoreCase(headers, 'connection')) {
      headers['Connection'] = 'close';
    }
    if (!hasHeaderIgnoreCase(headers, 'accept-encoding')) {
      headers['Accept-Encoding'] = 'gzip, deflate';
    }

    const bodyBuf = init.body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(init.body)
        ? init.body
        : Buffer.from(String(init.body), 'utf8');

    if ((bodyBuf.length > 0 || method === 'POST' || method === 'PUT' || method === 'PATCH') &&
        !hasHeaderIgnoreCase(headers, 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.length);
    }

    const rawBufferParts: Buffer[] = [];
    let headersParsed = false;
    let status = 0;
    let statusText = '';
    let responseHeaders: Record<string, string> = {};
    let bodyStartOffset = 0;

    const finish = (rawBody: Buffer): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      try {
        const decompressed = decompressBody(rawBody, responseHeaders['content-encoding']);
        const text = decompressed.toString('utf8');
        resolve({
          ok: status >= 200 && status < 300,
          status,
          statusText,
          headers: responseHeaders,
          text: async () => text,
          json: async () => JSON.parse(text)
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      reject(err);
    };

    const tryCompleteResponse = (isEnd: boolean): void => {
      const combined = Buffer.concat(rawBufferParts);

      if (!headersParsed) {
        const headerEnd = combined.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          if (isEnd) {
            fail(new Error('Connection closed before HTTP response headers were received'));
          }
          return;
        }
        const headerText = combined.slice(0, headerEnd).toString('latin1');
        const lines = headerText.split('\r\n');
        const parsedStatus = parseStatusLine(lines[0] || '');
        status = parsedStatus.status;
        statusText = parsedStatus.statusText;
        responseHeaders = parseHeaderLines(lines.slice(1));
        bodyStartOffset = headerEnd + 4;
        headersParsed = true;
      }

      const bodySlice = combined.slice(bodyStartOffset);
      if (method === 'HEAD' || status === 204 || status === 304) {
        finish(Buffer.alloc(0));
        return;
      }

      const transferEncoding = responseHeaders['transfer-encoding']?.toLowerCase() || '';
      if (transferEncoding.includes('chunked')) {
        const decoded = tryDecodeChunkedBody(bodySlice);
        if (decoded !== null) {
          finish(decoded);
          return;
        }
        if (isEnd) {
          fail(new Error('Truncated chunked HTTP response body'));
        }
        return;
      }

      const contentLengthHeader = responseHeaders['content-length'];
      if (contentLengthHeader !== undefined) {
        const expectedLen = parseInt(contentLengthHeader, 10);
        if (!Number.isNaN(expectedLen) && bodySlice.length >= expectedLen) {
          finish(bodySlice.slice(0, expectedLen));
          return;
        }
        if (isEnd) {
          fail(new Error(`Truncated HTTP response body (expected ${contentLengthHeader} bytes, got ${bodySlice.length})`));
        }
        return;
      }

      if (isEnd) {
        finish(bodySlice);
      }
    };

    socket.setTimeout(timeoutMs);
    socket.on('data', (chunk: Buffer) => {
      rawBufferParts.push(chunk);
      try {
        tryCompleteResponse(false);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
    socket.once('end', () => {
      try {
        tryCompleteResponse(true);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
    socket.once('error', fail);
    socket.once('timeout', () => fail(new Error(`Request timeout after ${timeoutMs}ms`)));

    const headerLines = [`${method} ${requestTargetPath} HTTP/1.1`];
    for (const [key, value] of Object.entries(headers)) {
      headerLines.push(`${key}: ${value}`);
    }

    socket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
    if (bodyBuf.length > 0) {
      socket.write(bodyBuf);
    }
  });
}

/**
 * Perform an HTTP/HTTPS request explicitly through an HTTP/HTTPS proxy (bypasses VS Code agent overrides).
 */
export async function tunneledFetch(
  targetUrlStr: string,
  init: FetchInitLike,
  proxyUrlStr: string,
  options: { strictSSL: boolean; proxyAuthorization?: string; timeoutMs?: number }
): Promise<FetchResponseLike> {
  const targetUrl = new URL(targetUrlStr);
  const proxyUrl = new URL(proxyUrlStr);
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  if (targetUrl.protocol === 'https:') {
    const targetPort = targetUrl.port || '443';
    const rawSocket = await openConnectTunnel(
      proxyUrl,
      `${targetUrl.hostname}:${targetPort}`,
      options.strictSSL,
      options.proxyAuthorization,
      timeoutMs
    );

    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const sock = tls.connect({
        socket: rawSocket,
        ...(net.isIP(targetUrl.hostname) ? {} : { servername: targetUrl.hostname }),
        rejectUnauthorized: options.strictSSL
      });
      const onError = (err: Error): void => {
        sock.destroy();
        reject(err);
      };
      sock.once('error', onError);
      sock.once('secureConnect', () => {
        sock.removeListener('error', onError);
        resolve(sock);
      });
    });

    const requestPath = `${targetUrl.pathname}${targetUrl.search}` || '/';
    return sendHttpOverSocket(tlsSocket, targetUrl, init, requestPath, {}, timeoutMs);
  }

  // Plain HTTP target via forward proxy
  const proxyPort = proxyUrl.port ? parseInt(proxyUrl.port, 10) : (proxyUrl.protocol === 'https:' ? 443 : 80);
  const proxySocket: net.Socket = proxyUrl.protocol === 'https:'
    ? tls.connect({
      host: proxyUrl.hostname,
      port: proxyPort,
      ...(net.isIP(proxyUrl.hostname) ? {} : { servername: proxyUrl.hostname }),
      rejectUnauthorized: options.strictSSL
    })
    : net.connect({ host: proxyUrl.hostname, port: proxyPort });

  const extraHeaders: Record<string, string> = {};
  if (proxyUrl.username || proxyUrl.password) {
    const credentials = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
    extraHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
  } else if (options.proxyAuthorization) {
    extraHeaders['Proxy-Authorization'] = options.proxyAuthorization;
  }

  return sendHttpOverSocket(proxySocket, targetUrl, init, targetUrl.toString(), extraHeaders, timeoutMs);
}

/**
 * Perform a direct HTTPS/HTTP request bypassing any VS Code proxy patches.
 */
async function directFetch(
  targetUrlStr: string,
  init: FetchInitLike,
  strictSSL: boolean,
  timeoutMs: number
): Promise<FetchResponseLike> {
  const targetUrl = new URL(targetUrlStr);
  const port = targetUrl.port ? parseInt(targetUrl.port, 10) : (targetUrl.protocol === 'https:' ? 443 : 80);

  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const sock: net.Socket = targetUrl.protocol === 'https:'
      ? tls.connect({
        host: targetUrl.hostname,
        port,
        ...(net.isIP(targetUrl.hostname) ? {} : { servername: targetUrl.hostname }),
        rejectUnauthorized: strictSSL
      })
      : net.connect({ host: targetUrl.hostname, port });

    const eventName = targetUrl.protocol === 'https:' ? 'secureConnect' : 'connect';
    const onError = (err: Error): void => {
      sock.destroy();
      reject(err);
    };
    sock.once('error', onError);
    sock.once(eventName, () => {
      sock.removeListener('error', onError);
      resolve(sock);
    });
  });

  const requestPath = `${targetUrl.pathname}${targetUrl.search}` || '/';
  return sendHttpOverSocket(socket, targetUrl, init, requestPath, {}, timeoutMs);
}

/**
 * Create a Fetch-compatible requestFunction that supports:
 * 1. Explicit extension proxy setting (lmTranslator.proxy)
 * 2. node-fetch via VS Code's patched http/https & system CA stack
 * 3. Automatic fallback to VS Code http.proxy, env vars, or Windows system proxy (Registry/PAC/WPAD)
 */
export function createProxyFetch(options: CreateProxyFetchOptions = {}): RequestFunction {
  const getSettings: () => ProxySettings = options.getSettings ?? (() => ({}));
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const detectWinProxy = options.detectWindowsProxy ?? detectWindowsSystemProxy;

  return async (url: string, init: FetchInitLike = {}): Promise<FetchResponseLike> => {
    const settings = getSettings();
    const strictSSL = settings.proxyStrictSSL ?? true;
    const rawExtProxy = settings.extensionProxy?.trim();
    const explicitProxy = normalizeProxyUrl(rawExtProxy);

    if (rawExtProxy && !explicitProxy) {
      throw new Error(`Invalid lmTranslator.proxy URL: "${rawExtProxy}"`);
    }

    if (explicitProxy === 'direct') {
      return directFetch(url, init, strictSSL, timeoutMs);
    }

    if (explicitProxy) {
      return tunneledFetch(url, init, explicitProxy, {
        strictSSL,
        proxyAuthorization: settings.vscodeProxyAuthorization,
        timeoutMs
      });
    }

    // Attempt 1: Use node-fetch so requests flow through VS Code's patched http/https + system CA store
    const nodeFetch = getNodeFetch();
    const fetchOptions: Record<string, unknown> = {
      method: init.method || 'GET',
      headers: normalizeHeaders(init.headers),
      body: init.body,
      timeout: timeoutMs
    };

    if (!strictSSL && url.startsWith('https://')) {
      fetchOptions.agent = new https.Agent({ rejectUnauthorized: false });
    }

    let primaryError: unknown;
    try {
      return await nodeFetch(url, fetchOptions);
    } catch (err) {
      primaryError = err;
    }

    // Attempt 2: Fallback via explicit proxy URL resolved from VS Code settings, env vars, or Windows System Proxy
    const fallbackProxy = await resolveFallbackProxyUrl(url, settings, platform, detectWinProxy);
    if (fallbackProxy) {
      try {
        return await tunneledFetch(url, init, fallbackProxy, {
          strictSSL,
          proxyAuthorization: settings.vscodeProxyAuthorization,
          timeoutMs
        });
      } catch (tunnelErr) {
        const primaryDetail = formatErrorDetails(primaryError);
        const tunnelDetail = formatErrorDetails(tunnelErr);
        const combinedErr = new Error(
          `Direct/VSCode request failed (${primaryDetail}); proxy tunnel via ${fallbackProxy} also failed (${tunnelDetail})`
        ) as Error & { cause?: unknown };
        combinedErr.cause = tunnelErr;
        throw combinedErr;
      }
    }

    throw primaryError;
  };
}
