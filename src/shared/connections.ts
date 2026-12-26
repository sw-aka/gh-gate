import type { Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/**
 * Bounds what clients of a loopback server can hold open without a login: at most `max` connections, and none that
 * moves no data for `idleMs`. A request that is still being worked on is left alone, as an approval can take minutes.
 * When all are taken, a new connection takes the place of the oldest one that never asked for anything, else of the
 * oldest one whose answer is finished, else of the oldest one without a signed-in request: refusing the new one would let any local program lock the human out.
 * Call the returned function for the answer to a request once its login was checked.
 */
export function limitConnections(server: Server, max = 256, idleMs = 60_000): (res: ServerResponse) => void {
  const open = new Map<Socket, { answer?: ServerResponse; signedIn?: ServerResponse }>();
  const working = (answer: ServerResponse | undefined) => !!answer && !answer.writableFinished && !answer.destroyed;
  server.on('connection', (socket: Socket) => {
    if (open.size >= max) {
      const others = [...open].filter(([, use]) => !working(use.signedIn));
      const oldest = (others.find(([, use]) => !use.answer) ?? others.find(([, use]) => !working(use.answer)) ?? others[0])?.[0];
      if (!oldest) { socket.destroy(); return; }
      open.delete(oldest); oldest.destroy();
    }
    open.set(socket, {});
    socket.once('close', () => open.delete(socket));
  });
  server.prependListener('request', (req, res) => { const use = open.get(req.socket); if (use) use.answer = res; });
  server.setTimeout(idleMs, (socket) => {
    const answer = open.get(socket)?.answer;
    if (answer && !answer.headersSent && !answer.destroyed) return;
    socket.destroy();
  });
  return (res) => { const use = res.socket && open.get(res.socket); if (use) use.signedIn = res; };
}
