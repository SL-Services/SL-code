import { createServer } from "node:http";
import pg from "pg";

import { migrate } from "./db.ts";
import { githubApi } from "./github.ts";
import { createHub } from "./hub.ts";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required");

const pool = new pg.Pool({ connectionString });
const db = {
  query: <T>(sql: string, params?: ReadonlyArray<unknown>) =>
    pool.query(sql, params ? [...params] : undefined) as unknown as Promise<{ rows: Array<T> }>,
  exec: (sql: string) => pool.query(sql),
};
await migrate(db);

const handle = createHub({ db, github: githubApi });
const port = Number(process.env.PORT ?? 8787);

createServer(async (req, res) => {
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
}).listen(port, () => console.log(`hub listening on :${port}`));
