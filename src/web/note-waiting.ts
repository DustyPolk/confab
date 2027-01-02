/**
 * What has arrived in an open Note before something that it refers to.
 *
 * Yjs reads all of it again with every update. This looks only at the clients that an update
 * is by, and at those that can go on because of it.
 */
import * as Y from "yjs";

import {
  append,
  endOf,
  from,
  inOrder,
  writeChanges,
  type Deleted,
  type NoteChanges,
  type Struct,
} from "../shared/note-changes";
import { Heap } from "./heap";

/** What a document can store and delete now. */
export interface Ready {
  /** Structs of one client each, in an order in which each comes behind what it refers to. */
  runs: Struct[][];
  deleted: Deleted;
}

type StateOf = (client: number) => number;

/** The first of an item's references that is not there yet. */
function missingFor({ origin, rightOrigin, parent }: Y.Item, stateOf: StateOf): Y.ID | null {
  for (const id of [origin, rightOrigin, parent as unknown]) {
    if (id instanceof Y.ID && id.clock >= stateOf(id.client)) {
      return id;
    }
  }
  return null;
}

export class Waiting {
  /** Each client's structs, in order. Those before `next` are stored. */
  private readonly queues = new Map<number, { structs: readonly Struct[]; next: number }>();
  /** For each client the others that can go on once its text is there up to a clock. */
  private readonly blocked = new Map<number, Heap<{ clock: number; client: number }>>();
  /** The lowest clocks last. */
  private readonly deleted = Y.createDeleteSet();

  /** Adds changes, and takes out all that is ready. */
  take({ store, clientID }: Y.Doc, { structs, deleted }: NoteChanges): Ready {
    const states = new Map<number, number>();
    const stateOf: StateOf = (client) => states.get(client) ?? Y.getState(store, client);
    const clients: number[] = [];
    // Something can also wait for what was written in this tab since.
    this.release(clientID, stateOf(clientID), clients);
    for (const [client, added] of structs) {
      const queue = this.queues.get(client);
      const earlier = queue?.structs.slice(queue.next) ?? [];
      const all = earlier.length === 0 ? added : inOrder([...earlier, ...added]);
      this.queues.set(client, { structs: all, next: 0 });
      if (all[0] !== earlier[0]) {
        clients.push(client);
      }
    }

    const runs: Struct[][] = [];
    for (let client = clients.pop(); client !== undefined; client = clients.pop()) {
      const run = this.takeRun(client, stateOf, states);
      if (run.length > 0) {
        runs.push(run);
        this.release(client, stateOf(client), clients);
      }
    }

    for (const [client, ranges] of deleted.clients) {
      const all = Y.createDeleteSet();
      all.clients.set(client, [...(this.deleted.clients.get(client) ?? []), ...ranges]);
      this.deleted.clients.set(client, Y.mergeDeleteSets([all]).clients.get(client)!.reverse());
    }
    const ready = Y.createDeleteSet();
    for (const client of new Set([clientID, ...states.keys(), ...deleted.clients.keys()])) {
      this.takeDeleted(client, stateOf(client), ready);
    }
    return { runs, deleted: ready };
  }

  /** Everything that still waits, as an update. */
  write(): Uint8Array {
    const structs = [...this.queues].map(
      ([client, { structs, next }]) => [client, structs.slice(next)] as const,
    );
    return writeChanges({ structs: new Map(structs), deleted: this.deleted });
  }

  /** Lets those go on that waited for the text of `client` up to a clock before `state`. */
  private release(client: number, state: number, clients: number[]): void {
    const blocked = this.blocked.get(client);
    while ((blocked?.first()?.clock ?? state) < state) {
      clients.push(blocked!.take()!.client);
    }
  }

  /** Takes a client's structs up to the first one that has to wait. */
  private takeRun(client: number, stateOf: StateOf, states: Map<number, number>): Struct[] {
    const run: Struct[] = [];
    const queue = this.queues.get(client);
    if (queue === undefined) {
      return run;
    }
    for (; queue.next < queue.structs.length; queue.next += 1) {
      const struct = queue.structs[queue.next]!;
      const state = stateOf(client);
      if (endOf(struct) <= state) {
        continue;
      }
      if (struct.id.clock > state || struct instanceof Y.Skip) {
        return run;
      }
      const missing = struct instanceof Y.Item ? missingFor(struct, stateOf) : null;
      if (missing !== null) {
        const blocked = this.blocked.get(missing.client) ?? new Heap((a, b) => a.clock < b.clock);
        blocked.add({ clock: missing.clock, client });
        this.blocked.set(missing.client, blocked);
        return run;
      }
      run.push(from(struct, state));
      states.set(client, endOf(struct));
    }
    this.queues.delete(client);
    return run;
  }

  /** Takes the deleted ranges of a client whose text is there up to `state`. */
  private takeDeleted(client: number, state: number, ready: Deleted): void {
    const ranges = this.deleted.clients.get(client) ?? [];
    while ((ranges.at(-1)?.clock ?? state) < state) {
      const { clock, len } = ranges.pop()!;
      append(ready.clients, client, { clock, len: Math.min(len, state - clock) });
      if (clock + len > state) {
        ranges.push({ clock: state, len: clock + len - state });
      }
    }
    if (ranges.length === 0) {
      this.deleted.clients.delete(client);
    }
  }
}
