import type { Db } from "./db.ts";

export interface RelaySocket {
  readonly send: (text: string) => void;
}

interface Frame {
  readonly id: number | null;
  readonly event: string;
  readonly payload: unknown;
}

/**
 * Routes events to a user's connected node. Durable events go through the outbox
 * and are re-sent on reconnect until acked; ephemeral ones (stream chunks) are best effort.
 */
export function createRelay(db: Db) {
  const sockets = new Map<number, Set<RelaySocket>>();

  const push = (userId: number, frame: Frame) => {
    const text = JSON.stringify(frame);
    for (const socket of sockets.get(userId) ?? []) socket.send(text);
  };

  return {
    isOnline: (userId: number) => (sockets.get(userId)?.size ?? 0) > 0,

    async publish(userId: number, event: string, payload: unknown) {
      const row = (
        await db.query<{ id: string }>(
          "INSERT INTO outbox (to_user, event, payload) VALUES ($1, $2, $3) RETURNING id",
          [userId, event, JSON.stringify(payload)],
        )
      ).rows[0]!;
      push(userId, { id: Number(row.id), event, payload });
    },

    ephemeral: (userId: number, event: string, payload: unknown) =>
      push(userId, { id: null, event, payload }),

    /** Registers the node and replays everything it has not acked, oldest first. */
    async attach(userId: number, socket: RelaySocket) {
      const set = sockets.get(userId) ?? new Set();
      set.add(socket);
      sockets.set(userId, set);
      const pending = await db.query<{ id: string; event: string; payload: unknown }>(
        "SELECT id, event, payload FROM outbox WHERE to_user = $1 AND delivered_at IS NULL ORDER BY id",
        [userId],
      );
      for (const row of pending.rows) {
        socket.send(JSON.stringify({ id: Number(row.id), event: row.event, payload: row.payload }));
      }
    },

    detach(userId: number, socket: RelaySocket) {
      const set = sockets.get(userId);
      set?.delete(socket);
      if (set?.size === 0) sockets.delete(userId);
    },

    async ack(userId: number, id: number) {
      await db.query("UPDATE outbox SET delivered_at = now() WHERE id = $1 AND to_user = $2", [
        id,
        userId,
      ]);
    },
  };
}

export type Relay = ReturnType<typeof createRelay>;
