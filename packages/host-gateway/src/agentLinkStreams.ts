import * as NodeStream from "node:stream";

/** Names the frames below. A side that needs other ones asks for another name and can be refused. */
export const AGENT_LINK_PROTOCOL = "agent-link.v1";

const OPEN = 1;
const DATA = 2;
const END = 3;
const CREDIT = 4;
const RESET = 5;

/** What kind of frame it is, and which stream it belongs to. */
const HEADER_BYTES = 5;
/** Small enough to let other streams through while one has much to send. */
const CHUNK_BYTES = 64 * 1024;
export const AGENT_LINK_MAX_FRAME_BYTES = HEADER_BYTES + CHUNK_BYTES;
/** What a stream may send before the other side has read it. */
const WINDOW_BYTES = 1024 * 1024;
const MAX_STREAMS = 256;

const PING_MS = 20_000;
const SILENCE_MS = 50_000;

/** The part of a `ws` WebSocket that this uses. */
export interface AgentLinkSocket {
  send(frame: Uint8Array, sent: (error?: Error | null) => void): void;
  ping(): void;
  terminate(): void;
  on(event: "message", listener: (frame: unknown, isBinary: boolean) => void): unknown;
  on(event: "ping" | "pong" | "error" | "close", listener: () => void): unknown;
}

type SendFrame = (kind: number, payload?: Uint8Array, sent?: () => void) => void;

class LinkStream extends NodeStream.Duplex {
  readonly #send: SendFrame;
  readonly #forget: () => void;
  #credit = WINDOW_BYTES;
  #writeMore: (() => void) | undefined;
  #unread = 0;
  #hasEnded = false;

  constructor(send: SendFrame, forget: () => void) {
    super();
    this.#send = send;
    this.#forget = forget;
  }

  override _write(chunk: Buffer, encoding: BufferEncoding, done: () => void): void {
    if (chunk.length === 0) return done();
    const size = Math.min(chunk.length, this.#credit, CHUNK_BYTES);
    if (size === 0) {
      this.#writeMore = () => this._write(chunk, encoding, done);
      return;
    }
    this.#credit -= size;
    const rest = chunk.subarray(size);
    this.#send(DATA, chunk.subarray(0, size), () => this._write(rest, encoding, done));
  }

  override _final(done: () => void): void {
    this.#send(END, undefined, done);
  }

  override _read(): void {
    this.#returnCredit();
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    this.#forget();
    if (!this.readableEnded || !this.writableFinished) this.#send(RESET);
    done(error);
  }

  /** Takes a frame from the other side. Returns false when it breaks the rules. */
  receive(kind: number, payload: Buffer): boolean {
    if (kind === DATA) {
      this.#unread += payload.length;
      if (this.#hasEnded || this.#unread > WINDOW_BYTES) return false;
      if (this.push(payload)) this.#returnCredit();
      return true;
    }
    if (kind === CREDIT && payload.length === 4) {
      this.#credit += payload.readUInt32BE();
      const writeMore = this.#writeMore;
      this.#writeMore = undefined;
      writeMore?.();
      return this.#credit <= WINDOW_BYTES;
    }
    if (kind === END) {
      this.#hasEnded = true;
      this.push(null);
      return true;
    }
    if (kind === RESET) this.destroy();
    return kind === RESET;
  }

  /** In large steps, so that small messages do not each cost a frame back. */
  #returnCredit(): void {
    if (this.#unread < WINDOW_BYTES / 4) return;
    const credit = Buffer.alloc(4);
    credit.writeUInt32BE(this.#unread);
    this.#unread = 0;
    this.#send(CREDIT, credit);
  }
}

/**
 * Many two-way streams over the one WebSocket that a computer opens to its agent's service. The
 * service opens a stream for each HTTP request, so the computer needs no address of its own.
 *
 * Not HTTP/2: over anything but a real socket, Node's crashes the whole process when a session
 * ends while it still writes.
 */
export class AgentLinkStreams {
  readonly #socket: AgentLinkSocket;
  #accept: ((stream: NodeStream.Duplex) => void) | undefined;
  readonly #streams = new Map<number, LinkStream>();
  #lastId = 0;
  #isClosed = false;

  constructor(socket: AgentLinkSocket) {
    this.#socket = socket;
    let heardAt = Date.now();
    const heard = () => {
      heardAt = Date.now();
    };
    socket.on("ping", heard);
    socket.on("pong", heard);
    socket.on("message", (frame, isBinary) => {
      heard();
      if (!isBinary || !Buffer.isBuffer(frame) || !this.#receive(frame)) socket.terminate();
    });
    // A side that went to sleep or lost its network says nothing, not even that it is gone.
    const timer = setInterval(() => {
      if (Date.now() - heardAt > SILENCE_MS) socket.terminate();
      else socket.ping();
    }, PING_MS);
    // Unheard, it would end the process. `close` follows it.
    socket.on("error", () => undefined);
    socket.on("close", () => {
      clearInterval(timer);
      this.#isClosed = true;
      for (const stream of this.#streams.values()) stream.destroy();
    });
  }

  /** Lets the other side open streams, which is against the rules without this. */
  accept(onStream: (stream: NodeStream.Duplex) => void): void {
    this.#accept = onStream;
  }

  /** Throws once the socket is closed. */
  open(): NodeStream.Duplex {
    if (this.#isClosed) throw new Error("The link is closed.");
    const id = ++this.#lastId;
    this.#send(id, OPEN);
    return this.#add(id);
  }

  close(): void {
    this.#socket.terminate();
  }

  #add(id: number): LinkStream {
    const stream = new LinkStream(
      (kind, payload, sent) => this.#send(id, kind, payload, sent),
      () => this.#streams.delete(id),
    );
    this.#streams.set(id, stream);
    return stream;
  }

  #send(id: number, kind: number, payload: Uint8Array = Buffer.alloc(0), sent?: () => void): void {
    if (this.#isClosed) return;
    const header = Buffer.alloc(HEADER_BYTES);
    header.writeUInt8(kind);
    header.writeUInt32BE(id, 1);
    this.#socket.send(Buffer.concat([header, payload]), (error) => {
      // The socket closes after an error, and its streams with it.
      if (!error) sent?.();
    });
  }

  /** Returns false when the frame breaks the rules. */
  #receive(frame: Buffer): boolean {
    if (frame.length < HEADER_BYTES) return false;
    const kind = frame.readUInt8();
    const id = frame.readUInt32BE(1);
    if (kind !== OPEN) {
      // One that is gone here was still open there when this was sent.
      return this.#streams.get(id)?.receive(kind, frame.subarray(HEADER_BYTES)) ?? true;
    }
    if (this.#accept === undefined || id <= this.#lastId) return false;
    this.#lastId = id;
    if (this.#streams.size < MAX_STREAMS) this.#accept(this.#add(id));
    else this.#send(id, RESET);
    return true;
  }
}
