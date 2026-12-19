import {
  event,
  failure,
  prefix,
  browserSession,
  routes,
  type Event,
  type Input,
  type Output,
  type Route,
  type Transport,
} from "@relay/contracts";

export type ClientError = Error & {
  code: ReturnType<typeof failure.parse>["code"];
  status: number;
};

export type HttpOptions = {
  /** Defaults to the page's own origin. */
  baseUrl?: string;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  retryMs?: number;
  /** A subscription stopped for good: reload the snapshot or pair again. */
  onStop?: (reason: "cursor_expired" | "signed_out" | "invalid") => void;
};

function clientError(status: number, body: unknown): ClientError {
  const parsed = failure.safeParse(body);
  const value = parsed.success
    ? parsed.data
    : { code: "provider_unavailable" as const, message: "Unexpected response" };
  return Object.assign(new Error(value.message), {
    code: value.code,
    status,
  });
}

export function httpTransport(options: HttpOptions = {}) {
  const base = options.baseUrl ?? location.origin;
  const send = options.fetch ?? ((...args) => fetch(...args));
  const Socket = options.WebSocket ?? WebSocket;
  const retryMs = options.retryMs ?? 250;
  let token: string | null = null;

  async function call(
    method: string,
    path: string,
    body?: unknown,
    csrf?: string,
  ): Promise<unknown> {
    const response = await send(base + prefix + path, {
      method,
      credentials: "same-origin",
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(csrf ? { "x-relay-csrf": csrf } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401) {
        token = null;
        if (path !== browserSession.path) options.onStop?.("signed_out");
      }
      throw clientError(response.status, data);
    }
    return data;
  }

  const remember = (data: unknown) =>
    (token = browserSession.info.parse(data).csrfToken);

  /** After a reload the cookie survives but the token must be fetched again. */
  async function resume() {
    return remember(await call("GET", browserSession.path));
  }

  async function request<K extends Route>(
    key: K,
    input: Input<K>,
  ): Promise<Output<K>> {
    const parsed = routes[key].input.safeParse(input);
    if (!parsed.success)
      throw clientError(0, {
        code: "invalid_input",
        message: "Invalid request",
      });
    const [method, template] = key.split(" ") as [string, string];
    const body = { ...(input as Record<string, unknown>) };
    const path = template.replace(/\{(\w+)\}/g, (_, name: string) => {
      const value = String(body[name]);
      delete body[name];
      if (value === "." || value === "..")
        throw clientError(0, { code: "invalid_input", message: "Invalid ID" });
      return encodeURIComponent(value);
    });
    let data: unknown;
    if (method === "GET") data = await call(method, path);
    else {
      const used = token ?? (await resume());
      try {
        data = await call(method, path, body, used);
      } catch (error) {
        // Pairing again in another tab replaces the cookie. A refused write
        // changed nothing, so retry it once if the token really is new.
        if ((error as ClientError).status !== 403) throw error;
        const fresh = await resume();
        if (fresh === used) throw error;
        data = await call(method, path, body, fresh);
      }
    }
    return routes[key].output.parse(data) as Output<K>;
  }

  /**
   * Delivers each event after `after` once. Reconnects from the last delivered
   * sequence until unsubscribed or stopped by the service.
   */
  function subscribe(after: number, receive: (item: Event) => void) {
    let last = after;
    let done = false;
    let delay = retryMs;
    let socket: WebSocket;
    let timer: ReturnType<typeof setTimeout>;
    const stop = (
      reason: Parameters<NonNullable<HttpOptions["onStop"]>>[0],
    ) => {
      done = true;
      options.onStop?.(reason);
    };
    const connect = () => {
      let opened = false;
      socket = new Socket(base.replace(/^http/, "ws") + prefix + "/events");
      socket.onopen = () => {
        opened = true;
        socket.send(JSON.stringify({ after: last }));
      };
      socket.onmessage = (message) => {
        if (done) return;
        let data: unknown;
        try {
          data = JSON.parse(String(message.data));
        } catch {
          return socket.close();
        }
        const item = event.safeParse(data);
        if (!item.success) return; // failures arrive with a close code
        if (item.data.seq <= last) return;
        if (item.data.seq !== last + 1) return socket.close();
        last = item.data.seq;
        delay = retryMs;
        receive(item.data);
      };
      socket.onclose = async ({ code }) => {
        if (done) return;
        if (code === 4410) return stop("cursor_expired");
        if (code === 4401) return stop("signed_out");
        if (code === 4400) return stop("invalid");
        // A refused upgrade hides its status, so ask over HTTP.
        if (!opened)
          try {
            await resume();
          } catch (error) {
            if ((error as ClientError).status === 401)
              return stop("signed_out");
          }
        if (done) return;
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 5000);
      };
    };
    connect();
    return () => {
      done = true;
      clearTimeout(timer);
      socket.close();
    };
  }

  return {
    request,
    subscribe,
    resume: async () => void (await resume()),
    /** Exchanges the code shown by the service for a session cookie. */
    async pair(code: string) {
      remember(await call("POST", browserSession.path, { code }));
    },
    async signOut() {
      await call(
        "DELETE",
        browserSession.path,
        undefined,
        token ?? (await resume()),
      );
      token = null;
    },
  } satisfies Transport & Record<string, unknown>;
}
