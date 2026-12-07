import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';

export interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  json: unknown;
}

export interface FakeDatadog {
  url: string;
  requests: CapturedRequest[];
  /** Queue of status codes to answer with; falls back to 202 when empty. */
  statuses: number[];
  /** While true, responses are held back until `release()` is called. */
  holding: boolean;
  release(): void;
  close(): Promise<void>;
}

export async function startFakeDatadog(responseBody: unknown = {}): Promise<FakeDatadog> {
  const requests: CapturedRequest[] = [];
  const statuses: number[] = [];
  const held: (() => void)[] = [];
  let holding = false;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') raw = gunzipSync(raw);
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        json: JSON.parse(raw.toString('utf8')),
      });
      const respond = () => {
        const status = statuses.shift() ?? 202;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(status < 300 ? responseBody : { errors: ['nope'] }));
      };
      if (holding) held.push(respond);
      else respond();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    statuses,
    get holding() {
      return holding;
    },
    set holding(v: boolean) {
      holding = v;
    },
    release() {
      holding = false;
      for (const respond of held.splice(0)) respond();
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** JSON body of the n-th captured request; fails the test if it does not exist. */
export function bodyOf<T = Record<string, unknown>[]>(dd: FakeDatadog, n = 0): T {
  const req = dd.requests[n];
  if (!req) throw new Error(`expected request #${n}, got ${dd.requests.length}`);
  return req.json as T;
}
