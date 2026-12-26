import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:os';
import { nativeCommand } from '../shared/native-commands.ts';

/** Preserve interactive input, binary output and gh's own formatting/exit codes. */
export async function runNativeCommand(argv: string[]): Promise<number> {
  if (!nativeCommand(argv)) throw new Error('not a supported native read or local command');
  return new Promise((resolve, reject) => {
    // No shell, credential lookup, environment override, daemon binary override,
    // argument interpolation, or access escalation after a failed command.
    // The handlers come first: a signal right after the start would otherwise end only this process and leave gh running.
    let child: ChildProcess | undefined;
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    const handlers = signals.map(signal => () => { child?.kill(signal); });
    signals.forEach((signal, index) => process.on(signal, handlers[index]));
    const cleanup = () => signals.forEach((signal, index) => process.removeListener(signal, handlers[index]));
    child = spawn('gh', argv, { stdio: 'inherit' });
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', (code, signal) => { cleanup(); resolve(code ?? (signal ? 128 + (constants.signals[signal] ?? 1) : 1)); });
  });
}
