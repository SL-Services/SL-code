import * as NodeHttp from "node:http";
import pg from "pg";
import { WebSocketServer } from "ws";

import { migrate } from "./db.ts";
import { githubApi } from "./github.ts";
import { createHub } from "./hub.ts";
import { createRelay } from "./relay.ts";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required");

const pool = new pg.Pool({ connectionString });
const db = {
  query: <T>(sql: string, params?: ReadonlyArray<unknown>) =>
    pool.query(sql, params ? [...params] : undefined) as unknown as Promise<{ rows: Array<T> }>,
  exec: (sql: string) => pool.query(sql),
};
await migrate(db);

const relay = createRelay(db);
const { handle, authenticate } = createHub({ db, github: githubApi, relay });
const port = Number(process.env.PORT ?? 8787);

const server = NodeHttp.createServer(async (req, res) => {
  const chunks: Array<Buffer> = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const response = await handle(
    new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method ?? "GET",
      headers: req.headers as Record<string, string>,
      ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
    }),
  ).catch((cause: unknown) => {
    console.error(cause);
    return new Response(JSON.stringify({ error: "internal error" }), { status: 500 });
  });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
});

// The node's first frame is {auth: <session token>}; tokens stay out of URLs and logs.
const wss = new WebSocketServer({ server, path: "/v1/ws" });
wss.on("connection", (socket) => {
  let userId: number | null = null;
  const relaySocket = { send: (text: string) => socket.send(text) };
  socket.on("message", async (data) => {
    const frame = JSON.parse(String(data)) as { auth?: string; ack?: number };
    if (userId === null) {
      const user = frame.auth ? await authenticate(frame.auth) : null;
      if (user === null) return socket.close(4401, "unauthorized");
      userId = user.id;
      await relay.attach(userId, relaySocket);
    } else if (typeof frame.ack === "number") {
      await relay.ack(userId, frame.ack);
    }
  });
  socket.on("close", () => {
    if (userId !== null) relay.detach(userId, relaySocket);
  });
});

server.listen(port, () => console.log(`hub listening on :${port}`));
