import * as NodeEvents from "node:events";
import type * as NodeStream from "node:stream";
import * as NodeStreamConsumers from "node:stream/consumers";

import { expect, it, vi } from "vite-plus/test";

import { type AgentLinkSocket, AgentLinkStreams } from "./agentLinkStreams.ts";

/** One end of a WebSocket whose other end is in this process too. */
class SocketEnd extends NodeEvents.EventEmitter implements AgentLinkSocket {
  other: SocketEnd = this;

  static pair(): readonly [SocketEnd, SocketEnd] {
    const ends = [new SocketEnd(), new SocketEnd()] as const;
    [ends[0].other, ends[1].other] = [ends[1], ends[0]];
    return ends;
  }

  send(frame: Uint8Array, sent: () => void = () => undefined): void {
    setImmediate(() => {
      this.other.emit("message", Buffer.from(frame), true);
      sent();
    });
  }

  ping(): void {
    this.other.emit("ping");
  }

  terminate(): void {
    setImmediate(() => {
      this.emit("close");
      this.other.emit("close");
    });
  }
}

/** The service's end of a link to a computer that serves each stream with `serve`. */
function linkTo(serve: (stream: NodeStream.Duplex) => void) {
  const [service, computer] = SocketEnd.pair();
  new AgentLinkStreams(computer).accept(serve);
  return { link: new AgentLinkStreams(service), service, computer };
}

it("holds up nothing but the stream that nobody reads", async () => {
  const { link } = linkTo((stream) => stream.pipe(stream));
  const much = Buffer.alloc(5 * 1024 * 1024, "much ");
  const unread = link.open().end(much);
  const read = link.open().end("hello");

  expect(await NodeStreamConsumers.text(read)).toBe("hello");
  expect(unread.writableFinished).toBe(false);
  expect((await NodeStreamConsumers.buffer(unread)).equals(much)).toBe(true);
});

it("ends every stream on both sides when the socket drops", async () => {
  const served: Array<Promise<unknown>> = [];
  const { link, computer } = linkTo((stream) => {
    served.push(NodeEvents.EventEmitter.once(stream, "close"));
    if (served.length === 2) computer.terminate();
  });
  const opened = [link.open(), link.open()];
  await Promise.all(opened.map((stream) => NodeEvents.EventEmitter.once(stream, "close")));
  await Promise.all(served);
  expect(() => link.open()).toThrow("closed");
});

it("cuts off a side that breaks the rules", async () => {
  const frame = (kind: number, bytes = 0) =>
    Buffer.concat([Buffer.from([kind, 0, 0, 0, 1]), Buffer.alloc(bytes)]);
  const [open, data, unknown] = [1, 2, 9];
  const flood = Array.from({ length: 20 }, () => frame(data, 60_000));
  for (const frames of [[frame(open)], [frame(unknown)], [Buffer.from([data])], flood]) {
    const { link, service, computer } = linkTo(() => {
      for (const frame of frames) computer.send(frame);
    });
    const cutOff = NodeEvents.EventEmitter.once(service, "close");
    link.open();
    await cutOff;
  }
});

it("gives up on a side that went silent", () => {
  vi.useFakeTimers();
  try {
    const { service, computer } = linkTo(() => undefined);
    const terminate = vi.spyOn(service, "terminate");
    vi.advanceTimersByTime(10 * 60_000);
    expect(terminate).not.toHaveBeenCalled();
    // As a computer that fell asleep.
    computer.removeAllListeners();
    computer.ping = () => undefined;
    vi.advanceTimersByTime(80_000);
    expect(terminate).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
