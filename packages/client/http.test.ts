import { expect, test } from "vitest";
import { httpTransport } from "./http.ts";

const item = (seq: number) => ({
  v: 1,
  seq,
  type: "project.changed",
  projectId: "p",
  at: "2026-12-14T00:00:00Z",
  data: { summary: "x" },
});

class FakeSocket {
  static all: FakeSocket[] = [];
  sent: unknown[] = [];
  onopen?: () => void;
  onmessage?: (m: { data: string }) => void;
  onclose?: (e: { code: number }) => void;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1006) {
    this.onclose?.({ code });
  }
  push(seq: number) {
    this.onmessage?.({ data: JSON.stringify(item(seq)) });
  }
}
const next = async (count: number) => {
  while (FakeSocket.all.length < count)
    await new Promise((r) => setTimeout(r, 1));
  const socket = FakeSocket.all[count - 1]!;
  socket.onopen!();
  return socket;
};

test("reconnects from the last event, drops repeats, stops when retired", async () => {
  FakeSocket.all = [];
  const stops: string[] = [];
  const seen: number[] = [];
  httpTransport({
    baseUrl: "http://127.0.0.1:1",
    WebSocket: FakeSocket as never,
    retryMs: 1,
    onStop: (r) => stops.push(r),
  }).subscribe(3, (e) => seen.push(e.seq));
  const first = await next(1);
  expect(first.url).toBe("ws://127.0.0.1:1/api/v1/events");
  first.push(4);
  first.push(4);
  first.close();
  const second = await next(2);
  expect(second.sent).toEqual([{ after: 4 }]);
  second.push(3);
  second.push(5);
  second.push(7); // a gap forces a reconnect instead of skipping
  const third = await next(3);
  expect(third.sent).toEqual([{ after: 5 }]);
  third.close(4410);
  await new Promise((r) => setTimeout(r, 10));
  expect(seen).toEqual([4, 5]);
  expect(stops).toEqual(["cursor_expired"]);
  expect(FakeSocket.all).toHaveLength(3);
});
