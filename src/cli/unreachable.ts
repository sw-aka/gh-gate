import { paths } from '../shared/paths.ts';

/** Why the agent socket could not be used, with what to do about it. Any other error is returned as it is. */
export function unreachable(error: NodeJS.ErrnoException): Error {
  const where = `(${paths.socket}, ${error.code})`;
  if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
    return new Error(`gh-gate does not seem to be running on this Mac. Ask the human to open the gh-gate app, then run this command again. Do not try to work around gh-gate. ${where}`);
  }
  if (error.code === 'EACCES' || error.code === 'EPERM') {
    return new Error(`this sandbox does not let the command reach gh-gate. Ask the human to allow its socket in the sandbox. Do not try to work around gh-gate. ${where}`);
  }
  return error;
}
