import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const DEFAULT_MAX_STDOUT = 8 * 1024 * 1024;
const DEFAULT_MAX_STDERR = 1024 * 1024;

export interface ExecResult {
  code: number;
  stdout: string;
  /** The same stdout as raw bytes: git paths may be invalid UTF-8, which the string form cannot keep. */
  stdoutBytes: Buffer;
  stderr: string;
  /** True if either stream exceeded its budget. Exit status is unchanged. */
  truncated: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  /** Max bytes of stdout kept (default 8 MiB); null collects complete output. */
  maxStdout?: number | null;
  /** Max bytes of stderr kept (default 1 MiB), excluding the fixed timeout annotation. */
  maxStderr?: number;
  /** Kill the child after this many ms (default 10 minutes); 0 disables the timer. */
  timeoutMs?: number;
  /** Stop the child like a timeout does (exit code 124) when this aborts. */
  signal?: AbortSignal;
  /** Kill the child after this many ms without stdout or stderr output; unset or 0 disables it. */
  idleTimeoutMs?: number;
  /**
   * Run the child in its own process group, so a timeout also kills the helpers it started
   * (git-remote-https, ssh, pack-objects). While it runs, SIGINT, SIGTERM and SIGHUP sent to
   * this process are passed on to the group. Default: on when idleTimeoutMs is set.
   */
  processGroup?: boolean;
  /** Keep the last maxStderr bytes of stderr instead of the first (final error lines matter). */
  stderrTail?: boolean;
  /**
   * Kill the child (SIGKILL, no process group) as soon as stdout passes maxStdout, instead of
   * draining the rest. Only for callers that treat a truncated result as unusable.
   */
  stopAtMaxStdout?: boolean;
}

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
/**
 * After the child exits, how long to keep reading pipes that a descendant still holds
 * (e.g. an OpenSSH ControlPersist master) before closing them and returning its exit code.
 */
const EXIT_GRACE_MS = 1500;

/**
 * After SIGTERM on a timeout, how long the child (and its group) gets to clean up, e.g. remove
 * its lock files, before SIGKILL.
 */
export const TERM_GRACE_MS = 2000;

/** Process groups of running grouped children; one handler per signal forwards to all of them. */
const activeGroups = new Set<number>();
let forwarding = false;
function setForwarding(on: boolean): void {
  if (on === forwarding) return;
  forwarding = on;
  for (const s of FORWARDED_SIGNALS) {
    if (on) process.on(s, forwardSignal);
    else process.removeListener(s, forwardSignal);
  }
}
function forwardSignal(signal: NodeJS.Signals): void {
  for (const pid of activeGroups) { try { process.kill(-pid, signal); } catch {} }
  activeGroups.clear();
  setForwarding(false);
  // Keep the default action (exit) when nothing else handles the signal.
  if (!process.listenerCount(signal)) process.kill(process.pid, signal);
}
function trackGroup(pid: number): void { activeGroups.add(pid); setForwarding(true); }
function untrackGroup(pid: number | undefined): void {
  if (pid !== undefined && activeGroups.delete(pid) && !activeGroups.size) setForwarding(false);
}

/** The last `max` bytes of a stream; whole chunks are copied so none keeps a large backing store. */
class TailOutput {
  private chunks: Buffer[] = [];
  private length = 0;
  private readonly max: number;
  truncated = false;

  constructor(max: number) { this.max = max; }

  append(chunk: Buffer): void {
    if (chunk.length > this.max) { this.truncated = true; chunk = chunk.subarray(chunk.length - this.max); }
    if (!chunk.length) return;
    this.chunks.push(Buffer.from(chunk));
    this.length += chunk.length;
    while (this.length - this.chunks[0].length >= this.max) {
      this.length -= this.chunks.shift()!.length;
      this.truncated = true;
    }
  }

  text(): string {
    let bytes = Buffer.concat(this.chunks, this.length);
    if (bytes.length > this.max) { this.truncated = true; bytes = bytes.subarray(bytes.length - this.max); }
    for (let i = 0; i < 2; i++) {
      // Skip a cut UTF-8 character at the start rather than decoding it as a replacement character.
      if (this.truncated) { let start = 0; while (start < bytes.length && start < 4 && (bytes[start] & 0xc0) === 0x80) start++; bytes = bytes.subarray(start); }
      const text = bytes.toString('utf8');
      if (Buffer.byteLength(text) <= this.max) return text;
      // Malformed UTF-8 can expand when decoded as replacement characters.
      this.truncated = true;
      const encoded = Buffer.from(text);
      bytes = encoded.subarray(encoded.length - this.max);
    }
    return '';
  }
}

/** Copy accepted bytes so even a small prefix never retains an oversized chunk's backing store. */
class BoundedOutput {
  private buffer = Buffer.alloc(0);
  private length = 0;
  private readonly max: number;
  truncated = false;

  constructor(max: number) { this.max = max; }

  append(chunk: Buffer): void {
    const kept = Math.min(chunk.length, this.max - this.length);
    if (kept < chunk.length) this.truncated = true;
    if (!kept) return;
    const length = this.length + kept;
    if (length > this.buffer.length) {
      const next = Buffer.allocUnsafeSlow(Math.min(this.max, Math.max(length, this.buffer.length * 2, 64 * 1024)));
      this.buffer.copy(next, 0, 0, this.length);
      this.buffer = next;
    }
    chunk.copy(this.buffer, this.length, 0, kept);
    this.length = length;
  }

  bytes(): Buffer {
    return Buffer.from(this.buffer.subarray(0, this.length));
  }

  text(): string {
    const bytes = this.buffer.subarray(0, this.length);
    // Do not turn a cut UTF-8 character into a replacement character beyond the byte budget.
    const text = this.truncated ? new StringDecoder('utf8').write(bytes) : bytes.toString('utf8');
    if (Buffer.byteLength(text) <= this.max) return text;
    // Malformed UTF-8 can expand when decoded as replacement characters.
    this.truncated = true;
    return new StringDecoder('utf8').write(Buffer.from(text).subarray(0, this.max));
  }
}

function byteLimit(value: number | undefined, fallback: number, name: string): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError(`${name} must be a finite nonnegative safe integer`);
  return limit;
}

/**
 * Run a command without a shell and collect its output. Never throws for non-zero exits.
 * Resolves with the child's exit code at most EXIT_GRACE_MS after it exits, even if a
 * descendant still holds its stdout or stderr (output written until then is kept).
 */
export function run(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const complete: Buffer[] | null = opts.maxStdout === null ? [] : null;
    const out = new BoundedOutput(byteLimit(opts.maxStdout === null ? 0 : opts.maxStdout, DEFAULT_MAX_STDOUT, 'maxStdout'));
    const maxStderr = byteLimit(opts.maxStderr, DEFAULT_MAX_STDERR, 'maxStderr');
    const err = opts.stderrTail ? new TailOutput(maxStderr) : new BoundedOutput(maxStderr);
    const group = opts.processGroup ?? Boolean(opts.idleTimeoutMs);
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'], detached: group });
    let timedOut: string | null = null;
    // Once the child has exited its pid may be reused: never signal its group after that.
    let exited = false;
    let grace: NodeJS.Timeout | undefined;
    let termGrace: NodeJS.Timeout | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      if (!group || exited || !child.pid) return;
      try { process.kill(-child.pid, signal); } catch {}
    };
    if (group && child.pid) trackGroup(child.pid);
    // Stop reading the pipes so 'close' does not wait for processes outside the group, or
    // ones that outlived the child, that still hold them.
    const closePipes = () => { child.stdout.destroy(); child.stderr.destroy(); };
    child.on('exit', () => {
      // After a timeout's SIGTERM, any group member still running (one that ignores or delays
      // SIGTERM) is SIGKILLed now. The pgid stays reserved while a member lives; if the group is
      // already empty the call fails with ESRCH, since a reused pid is not a group leader yet.
      if (timedOut && group && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
      exited = true;
      untrackGroup(child.pid);
      stopTimers();
      // The exit status is final: a descendant holding the pipes must not turn it into a timeout.
      grace = setTimeout(closePipes, EXIT_GRACE_MS);
    });
    const result = (code: number): ExecResult => ({
      code,
      stdout: complete ? Buffer.concat(complete).toString('utf8') : out.text(),
      stdoutBytes: complete ? Buffer.concat(complete) : out.bytes(),
      stderr: err.text() + (timedOut ? `\n${timedOut}` : ''),
      truncated: out.truncated || err.truncated,
      stdoutTruncated: out.truncated,
      stderrTruncated: err.truncated,
    });
    const kill = (note: string) => {
      // Report a timeout only if the child was still running when the timer fired.
      if (!exited && !timedOut) {
        timedOut = note;
        // SIGTERM first so git can remove its lock files; SIGKILL only if it is still running.
        signalGroup('SIGTERM');
        child.kill('SIGTERM');
        termGrace = setTimeout(() => {
          if (exited) return;
          signalGroup('SIGKILL');
          child.kill('SIGKILL');
        }, TERM_GRACE_MS);
        termGrace.unref();
      }
      closePipes();
    };
    const timer = opts.timeoutMs === 0 ? undefined : setTimeout(() => kill(`[killed after ${opts.timeoutMs ?? 600000} ms]`), opts.timeoutMs ?? 10 * 60_000);
    let idle: NodeJS.Timeout | undefined;
    const active = () => {
      if (!opts.idleTimeoutMs || exited) return;
      clearTimeout(idle);
      idle = setTimeout(() => kill(`[killed after ${opts.idleTimeoutMs} ms without output]`), opts.idleTimeoutMs);
    };
    const abort = () => kill('[stopped]');
    const stopTimers = () => { clearTimeout(timer); clearTimeout(idle); clearTimeout(termGrace); opts.signal?.removeEventListener('abort', abort); };
    if (opts.signal?.aborted) abort();
    else opts.signal?.addEventListener('abort', abort, { once: true });
    active();
    // Always drain both pipes: truncating diagnostics must not kill or retry an in-flight write.
    child.stdout.on('data', (d: Buffer) => {
      active();
      if (complete) { complete.push(d); return; }
      out.append(d);
      if (opts.stopAtMaxStdout && out.truncated && !exited) child.kill('SIGKILL');
    });
    child.stderr.on('data', (d: Buffer) => { active(); err.append(d); });
    child.on('error', (e) => {
      stopTimers();
      clearTimeout(grace);
      untrackGroup(child.pid);
      err.append(Buffer.from(String(e)));
      resolve(result(127));
    });
    child.on('close', (code) => {
      stopTimers();
      clearTimeout(grace);
      untrackGroup(child.pid);
      resolve(result(timedOut ? 124 : code ?? 1));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
  });
}

/** Like run() but rejects failures and incomplete output. Returns complete, trimmed stdout. */
export async function runOk(cmd: string, args: string[], opts: ExecOptions = {}): Promise<string> {
  const r = await run(cmd, args, opts);
  if (r.code !== 0 || r.truncated) {
    const name = cmd.split('/').at(-1);
    const status = r.code !== 0 ? `${name} failed (${r.code})` : `${name} response incomplete (exit 0)`;
    const streams = [r.stdoutTruncated ? 'stdout' : '', r.stderrTruncated ? 'stderr' : ''].filter(Boolean).join(' and ');
    const warning = r.truncated ? ` [${streams} truncated; command may have completed; inspect its result before retrying]` : '';
    throw new Error(`${status}${warning}: ${r.stderr.trim() || r.stdout.trim()}`);
  }
  return r.stdout.trim();
}
