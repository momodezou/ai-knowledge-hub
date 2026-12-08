export interface ServerSentEvent {
  event: string;
  data: string;
}

export function readEventStream(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<ServerSentEvent>;
