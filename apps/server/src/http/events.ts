import type { WebSocket } from "@fastify/websocket";
import { sockets } from "@relay/contracts";
import type { Auth, Session } from "../auth/index.ts";
import { StoreError } from "../store/errors.ts";
import type { Store } from "../store/index.ts";

/** Application close codes; packages/client knows them. */
export const closing = {
  invalid: 4400,
  signedOut: 4401,
  expired: 4410,
} as const;

const maxBuffered = 8 * 1024 * 1024;

export function serveEvents(
  socket: WebSocket,
  store: Store,
  auth: Auth,
  session: Session,
) {
  let subscribed = false;
  let stop = () => {};
  const idle = setTimeout(() => socket.close(closing.invalid), 10_000);
  const expiry = setTimeout(
    () => socket.close(closing.signedOut),
    Math.max(0, session.expiresAt - Date.now()),
  );
  const unwatch = auth.onRevoke((id) => {
    if (id === session.id) socket.close(closing.signedOut);
  });
  socket.on("close", () => {
    clearTimeout(idle);
    clearTimeout(expiry);
    unwatch();
    stop();
  });

  socket.on("message", (raw) => {
    if (subscribed) return socket.close(closing.invalid);
    subscribed = true;
    clearTimeout(idle);
    try {
      const { after } = sockets["WS /events"].subscribe.parse(
        JSON.parse(String(raw)),
      );
      stop = store.subscribe(after, (item) => {
        if (socket.readyState !== socket.OPEN) return;
        if (!auth.find(session.id)) return socket.close(closing.signedOut);
        // A slow reader reconnects from its last sequence.
        if (socket.bufferedAmount > maxBuffered) return socket.close(1013);
        socket.send(JSON.stringify(item));
      });
      if (socket.readyState !== socket.OPEN) stop();
    } catch (error) {
      const expired =
        error instanceof StoreError && error.code === "cursor_expired";
      socket.send(
        JSON.stringify({
          code: expired ? "cursor_expired" : "invalid_input",
          message: expired ? "Reload the snapshot" : "Bad subscription",
        }),
      );
      socket.close(expired ? closing.expired : closing.invalid);
    }
  });
}
