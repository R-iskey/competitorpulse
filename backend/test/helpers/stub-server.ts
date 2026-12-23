import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface StubRequest {
  method: string;
  path: string;
  body: string;
  receivedAt: number;
}

export type StubHandler = (request: StubRequest, response: ServerResponse) => void;

export interface StubServer {
  url: string;
  requests: StubRequest[];
  handle(handler: StubHandler): void;
  close(): Promise<void>;
}

/** A small HTTP server that plays the listing source or the LLM and records every request. */
export async function startStubServer(initial: StubHandler): Promise<StubServer> {
  let handler = initial;
  const requests: StubRequest[] = [];
  const server = createServer((incoming, response) => {
    const receivedAt = performance.now();
    void readBody(incoming).then((body) => {
      const request = { method: incoming.method ?? "", path: incoming.url ?? "", body, receivedAt };
      requests.push(request);
      handler(request, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    handle: (next) => {
      handler = next;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

async function readBody(incoming: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
