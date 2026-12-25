import { expect, it } from "vitest";

import {
  listDueScheduledMessages,
  listScheduledMessages,
  scheduleMessage,
} from "../../src/worker/domain/scheduled-messages";
import { T0, createGeneral, createHarness, tx } from "./fanout-harness";

it("keeps Messages for the same time in the order in which they were scheduled", () => {
  const harness = createHarness(1);
  const [author] = harness.users as [string];
  const conversationId = createGeneral(harness);
  const sendAtMs = T0 + 60_000;
  // Real IDs are random. These sort in another order than they are made in.
  const ids = ["sch_c", "sch_a", "sch_d", "sch_b"];
  for (const id of ids) {
    const result = tx(harness, (sql) =>
      scheduleMessage(
        sql,
        {
          actingUserId: author,
          id,
          conversationId,
          rootMessageId: null,
          body: id,
          sendAt: new Date(sendAtMs).toISOString(),
          clientMessageId: `client_${id}`,
        },
        // All within one millisecond.
        T0,
      ),
    );
    expect(result).toMatchObject({ status: "ok", created: true });
  }

  expect(listDueScheduledMessages(harness.sql, { limit: 20 }, sendAtMs)).toEqual(ids);
  expect(listDueScheduledMessages(harness.sql, { limit: 2 }, sendAtMs)).toEqual(ids.slice(0, 2));
  const list = listScheduledMessages(harness.sql, author);
  expect(list.status === "ok" && list.scheduledMessages.map(({ id }) => id)).toEqual(ids);
});
