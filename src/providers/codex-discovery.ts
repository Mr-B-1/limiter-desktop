import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { RpcClient, SourceError, record } from './protocol.js';

const exec = promisify(execFile);
export type Candidate = { path: string; version: string; schemaHash: string; arch: string; notifications?: string[] };
export function parseNotificationMethods(text: string): string[] {
  try {
    const schema: unknown = JSON.parse(text);
    if (!record(schema)) return [];
    const variants = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : [];
    const methods = new Set<string>();
    for (const variant of variants) {
      if (!record(variant) || !record(variant.properties) || !record(variant.properties.method)) continue;
      const methodProp = variant.properties.method;
      const values = Array.isArray(methodProp.enum) ? methodProp.enum : typeof methodProp.const === 'string' ? [methodProp.const] : [];
      for (const value of values) {
        if (typeof value === 'string' && value.length >= 1 && value.length <= 120) methods.add(value);
      }
    }
    return [...methods].sort();
  } catch { return []; }
}
export async function parseMsixRoots(keysOutput: string, queryKey: (key: string) => Promise<string>): Promise<string[]> {
  const keys = keysOutput.split(/\r?\n/).map(line => line.trim())
    .filter(line => /^HKEY_CURRENT_USER\\.+\\OpenAI\.Codex_/i.test(line))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).slice(0, 4);
  const out: string[] = [];
  for (const key of keys) {
    try {
      const value = await queryKey(key);
      const folder = /^\s*PackageRootFolder\s+REG_SZ\s+(.+)$/im.exec(value)?.[1]?.trim();
      if (folder) out.push(path.join(folder, 'app', 'resources', 'codex.exe'));
    } catch { /* Skip unreadable package entries. */ }
  }
  return out;
}
async function msixCodexPaths(signal?: AbortSignal): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  try {
    const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    const options = { signal, windowsHide: true, timeout: 5000, maxBuffer: 512 * 1024, encoding: 'utf8' as const };
    const packagesKey = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
    const { stdout } = await exec(reg, ['query', packagesKey, '/f', 'OpenAI.Codex_', '/k'], options);
    return await parseMsixRoots(stdout, async key => (await exec(reg, ['query', key, '/v', 'PackageRootFolder'], options)).stdout);
  } catch { return []; }
}
export async function candidatePaths(explicit?: string, previous?: string, signal?: AbortSignal): Promise<string[]> {
  const result = [explicit, previous].filter((value): value is string => Boolean(value));
  const pathValue = process.env.PATH || '';
  for (const directory of pathValue.split(path.delimiter)) if (directory) result.push(path.join(directory, 'codex.exe'));
  const local = process.env.LOCALAPPDATA;
  if (local) {
    const bundled = path.join(local, 'OpenAI', 'Codex', 'bin');
    try {
      const versions = await fs.readdir(bundled, { withFileTypes: true });
      const candidates = await Promise.all(versions.filter(entry => entry.isDirectory()).map(async entry => {
        const filename = path.join(bundled, entry.name, 'codex.exe');
        return { filename, time: (await fs.stat(filename).catch(() => null))?.mtimeMs || 0 };
      }));
      for (const candidate of candidates.sort((a, b) => b.time - a.time || a.filename.localeCompare(b.filename))) result.push(candidate.filename);
    } catch { /* Optional install folder unavailable. */ }
  }
  result.push(...await msixCodexPaths(signal));
  const targets = process.arch === 'arm64' ? ['windows-aarch64', 'windows-x86_64'] : ['windows-x86_64'];
  for (const editor of ['.vscode', '.cursor', '.windsurf', '.antigravity']) {
    const extensionRoot = path.join(os.homedir(), editor, 'extensions');
    try {
      const extensions = (await fs.readdir(extensionRoot)).filter(name => name.startsWith('openai.chatgpt-')).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const target of targets) for (const name of extensions) result.push(path.join(extensionRoot, name, 'bin', target, 'codex.exe'));
    } catch { /* Optional editor folder unavailable. */ }
  }
  const roaming = process.env.APPDATA;
  if (roaming) {
    const vendors = process.arch === 'arm64' ? ['aarch64-pc-windows-msvc', 'x86_64-pc-windows-msvc'] : ['x86_64-pc-windows-msvc'];
    for (const vendor of vendors) result.push(path.join(roaming, 'npm', 'node_modules', '@openai', 'codex', 'vendor', vendor, 'codex', 'codex.exe'));
  }
  return [...new Set(result.filter(value => path.isAbsolute(value) && path.extname(value).toLowerCase() === '.exe'))];
}
export async function nativeExecutable(filename: string, architecture = process.arch): Promise<boolean> {
  if (!path.isAbsolute(filename) || path.basename(filename).toLowerCase() !== 'codex.exe') return false;
  let handle;
  try {
    handle = await fs.open(filename, 'r');
    const header = Buffer.alloc(64);
    await handle.read(header, 0, 64, 0);
    if (header.toString('ascii', 0, 2) !== 'MZ') return false;
    const offset = header.readUInt32LE(60);
    if (offset > 1024 * 1024) return false;
    const pe = Buffer.alloc(6);
    await handle.read(pe, 0, 6, offset);
    const machine = pe.readUInt16LE(4);
    // x64 Windows runs only x64 (0x8664); ARM64 Windows runs native ARM64 (0xaa64) and x64 binaries under Windows emulation.
    return pe.readUInt32LE(0) === 0x4550 && (machine === 0x8664 || (architecture === 'arm64' && machine === 0xaa64));
  } catch { return false; }
  finally { await handle?.close(); }
}
export async function validateCandidate(filename: string, stateRoot: string, signal?: AbortSignal): Promise<Candidate> {
  if (!(await nativeExecutable(filename))) throw new SourceError('unavailable');
  const options = { signal, windowsHide: true, timeout: 12000, maxBuffer: 1024 * 1024, encoding: 'utf8' as const };
  const { stdout } = await exec(filename, ['--version'], options);
  const version = /^codex-cli ([0-9A-Za-z.+-]+)\s*$/.exec(stdout)?.[1];
  if (!version) throw new SourceError('compatibility');
  const help = await exec(filename, ['app-server', '--help'], options);
  if (!help.stdout.includes('--stdio')) throw new SourceError('compatibility');
  await fs.mkdir(stateRoot, { recursive: true });
  const schemaDir = await fs.mkdtemp(path.join(stateRoot, 'protocol-'));
  try {
  await exec(filename, ['app-server', 'generate-json-schema', '--out', schemaDir], options);
  const text = await fs.readFile(path.join(schemaDir, 'v2', 'GetAccountRateLimitsResponse.json'), 'utf8');
  const schema: unknown = JSON.parse(text);
  if (!record(schema) || !record(schema.definitions) || !record(schema.definitions.RateLimitWindow)) throw new SourceError('compatibility');
  const window = schema.definitions.RateLimitWindow;
  const properties = window.properties;
  if (!record(properties) || !record(properties.usedPercent) || properties.usedPercent.type !== 'integer' ||
      !Array.isArray(window.required) || !window.required.includes('usedPercent')) throw new SourceError('compatibility');
  for (const name of ['resetsAt', 'windowDurationMins']) {
    const property = properties[name];
    if (!record(property) || !Array.isArray(property.type) || property.type.length !== 2 ||
        !property.type.includes('integer') || !property.type.includes('null')) throw new SourceError('compatibility');
  }
  const client = await fs.readFile(path.join(schemaDir, 'ClientRequest.json'), 'utf8');
  for (const method of ['initialize', 'account/read', 'account/rateLimits/read']) {
    if (!client.includes('"' + method + '"')) throw new SourceError('compatibility');
  }
  const notifications = parseNotificationMethods(await fs.readFile(path.join(schemaDir, 'ServerNotification.json'), 'utf8').catch(() => ''));
  const profile = { path: filename, version, schemaHash: createHash('sha256').update(text).digest('hex'), arch: process.arch };
  await fs.writeFile(path.join(stateRoot, 'protocol-profile.json'), JSON.stringify(profile, null, 2));
  return { ...profile, notifications };
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new SourceError('compatibility');
  } finally {
    const realRoot = await fs.realpath(stateRoot);
    const realScratch = await fs.realpath(schemaDir);
    if (path.dirname(realScratch).toLowerCase() !== realRoot.toLowerCase() || !path.basename(realScratch).startsWith('protocol-')) throw new SourceError('compatibility');
    await fs.rm(realScratch, { recursive: true });
  }
}
export async function connectCodex(stateRoot: string, explicit?: string, previous?: string, signal?: AbortSignal): Promise<{ candidate: Candidate; client: RpcClient }> {
  const deadline = AbortSignal.timeout(30000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const paths = await candidatePaths(explicit, previous, combined);
  let failure: SourceError = new SourceError('unavailable');
  for (const filename of paths) {
    if (combined.aborted) throw new SourceError(signal?.aborted ? 'stopped' : 'timeout');
    let client: RpcClient | undefined;
    try {
      const candidate = await validateCandidate(filename, stateRoot, combined);
      client = new RpcClient(filename, ['app-server', '--stdio'], 15000, signal, candidate.notifications);
      const abortHandshake = () => { void client?.close(); };
      combined.addEventListener('abort', abortHandshake, { once: true });
      try { await client.initialize(); }
      finally { combined.removeEventListener('abort', abortHandshake); }
      if (combined.aborted) { await client.close(); throw new SourceError(signal?.aborted ? 'stopped' : 'timeout'); }
      return { candidate, client };
    } catch (error) {
      if (error instanceof SourceError && error.kind === 'compatibility') failure = error;
      await client?.close();
      if (combined.aborted) throw new SourceError(signal?.aborted ? 'stopped' : 'timeout');
    }
  }
  throw failure;
}
