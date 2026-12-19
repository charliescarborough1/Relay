import {
  event,
  failure,
  fixtures,
  routes,
  snapshot,
  type Event,
  type Input,
  type Output,
  type Route,
  type Transport,
} from "@relay/contracts";
type Handlers = {
  [K in Route]?: (input: Input<K>) => Output<K> | Promise<Output<K>>;
};
function fail(
  code: Parameters<typeof failure.parse>[0],
  message: string,
): never {
  throw Object.assign(new Error(message), failure.parse({ code, message }));
}
export function fakeTransport(
  seed = fixtures(),
  handlers: Handlers = {},
): Transport & { publish(raw: unknown): void } {
  const data = snapshot.parse(seed);
  const history: Event[] = [];
  const listeners = new Set<(item: Event) => void>();
  const defaults: Handlers = {
    "GET /health": () => ({ ok: true }),
    "GET /snapshot": () => data,
    "GET /projects": () => data.projects,
    "GET /providers": () => [],
    "GET /projects/{id}/roles": ({ id }) =>
      data.roles.filter((r) => r.projectId === id),
  };
  const all = { ...defaults, ...handlers };
  return {
    async request<K extends Route>(key: K, input: Input<K>) {
      const parsed = routes[key].input.safeParse(input);
      if (!parsed.success) fail("invalid_input", "Invalid request");
      const handle = all[key] as Handlers[K];
      if (!handle) fail("unsupported", "No fixture handler for " + key);
      return routes[key].output.parse(
        await handle(parsed.data as Input<K>),
      ) as Output<K>;
    },
    subscribe(after, receive) {
      if (after < data.cursor || after > data.cursor + history.length)
        fail("cursor_expired", "Reload the snapshot");
      for (const item of history)
        if (item.seq > after) receive(structuredClone(item));
      listeners.add(receive);
      return () => {
        listeners.delete(receive);
      };
    },
    publish(raw) {
      const item = event.parse(raw);
      const cursor = data.cursor + history.length;
      if (item.seq <= cursor) return;
      if (item.seq !== cursor + 1) fail("cursor_expired", "Missing event");
      history.push(item);
      for (const receive of listeners) receive(structuredClone(item));
    },
  };
}

export { httpTransport, type ClientError, type HttpOptions } from "./http.ts";
