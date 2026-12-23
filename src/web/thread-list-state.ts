/** Pure state rules of the Threads view: folding events in, and merging pages. */
import type { Message, ThreadListItem, ThreadReadState } from "../shared/api";
import type { MessageCreatedPayload, RealtimeEvent } from "../shared/realtime";

export interface ThreadPage {
  readonly threads: readonly ThreadListItem[];
  readonly nextCursor: string | null;
}

/** The order of the server: see `ThreadListCursor`. */
function inOrder(left: ThreadListItem, right: ThreadListItem): number {
  const [leftAt, rightAt] = [left.newestReply.createdAt, right.newestReply.createdAt];
  if (leftAt !== rightAt) {
    return leftAt < rightAt ? 1 : -1;
  }
  return left.root.id < right.root.id ? 1 : left.root.id > right.root.id ? -1 : 0;
}

/** Both lists in order. Where both hold a Thread, the one in `threads` counts. */
export function mergeThreads(
  threads: readonly ThreadListItem[],
  others: readonly ThreadListItem[],
): ThreadListItem[] {
  const ids = new Set(threads.map(({ root }) => root.id));
  return [...threads, ...others.filter(({ root }) => !ids.has(root.id))].sort(inOrder);
}

const findThread = (page: ThreadPage | null, rootId: string): ThreadListItem | undefined =>
  page?.threads.find(({ root }) => root.id === rootId);

function keepThreads(page: ThreadPage, keep: (item: ThreadListItem) => boolean): ThreadPage {
  return page.threads.every(keep) ? page : { ...page, threads: page.threads.filter(keep) };
}

const withoutThread = (page: ThreadPage, rootId: string): ThreadPage =>
  keepThreads(page, ({ root }) => root.id !== rootId);

const withThread = (page: ThreadPage, item: ThreadListItem): ThreadPage => ({
  ...page,
  threads: mergeThreads([item], page.threads),
});

/** What an event about a root Message doesn't tell for sure, `read-state.updated` does. */
const withNewRoot = (item: ThreadListItem, root: Message): ThreadListItem => ({
  ...item,
  root: {
    ...root,
    threadParticipant: item.root.threadParticipant,
    unreadReplyCount: item.root.unreadReplyCount,
  },
});

function withReply(
  page: ThreadPage,
  { rootMessageId, message, rootThread }: MessageCreatedPayload,
  viewerId: string,
): ThreadPage {
  const item = rootMessageId === null ? undefined : findThread(page, rootMessageId);
  // The page may have been loaded after the Reply was sent.
  if (item === undefined || message.sequence <= item.newestReply.sequence) {
    return page;
  }
  return withThread(page, {
    ...item,
    root: { ...item.root, thread: rootThread ?? item.root.thread },
    newestReply: message,
    firstUnreadReplyId:
      item.firstUnreadReplyId ?? (message.author.id === viewerId ? null : message.id),
  });
}

function withReadState(
  page: ThreadPage,
  { rootMessageId, participant, unreadReplyCount }: ThreadReadState,
  unreadOnly: boolean,
): ThreadPage {
  const item = findThread(page, rootMessageId);
  if (item === undefined) {
    return page;
  }
  if (!participant || (unreadOnly && unreadReplyCount === 0)) {
    return withoutThread(page, rootMessageId);
  }
  return withThread(page, {
    ...item,
    root: { ...item.root, unreadReplyCount },
    firstUnreadReplyId: unreadReplyCount === 0 ? null : item.firstUnreadReplyId,
  });
}

function withChangedMessage(page: ThreadPage, message: Message): ThreadPage {
  const item = page.threads.find(
    ({ root, newestReply }) => root.id === message.id || newestReply.id === message.id,
  );
  if (item === undefined) {
    return page;
  }
  return withThread(
    page,
    item.root.id === message.id ? withNewRoot(item, message) : { ...item, newestReply: message },
  );
}

export interface ThreadListRules {
  applyEvent(page: ThreadPage, event: RealtimeEvent): ThreadPage;
  /** Whether only the server can tell what the list is after the event. `page` is the list before it. */
  needsRefresh(event: RealtimeEvent, page: ThreadPage | null): boolean;
}

/** How events change the list of all Threads of a Member, or of the unread ones. */
export function threadListRules(viewerId: string, unreadOnly: boolean): ThreadListRules {
  return {
    applyEvent(page, event) {
      switch (event.type) {
        case "message.created":
          return withReply(page, event.payload, viewerId);
        case "read-state.updated":
          return event.payload.threadReadState === null
            ? page
            : withReadState(page, event.payload.threadReadState, unreadOnly);
        case "message.updated":
          return withChangedMessage(page, event.payload.message);
        case "message.deleted": {
          const { message, rootMessageId, rootThread } = event.payload;
          const changed = withChangedMessage(page, message);
          const item =
            rootMessageId === null ? undefined : findThread(changed, rootMessageId);
          if (item === undefined || rootThread === null) {
            return changed;
          }
          return rootThread.replyCount === 0
            ? withoutThread(changed, item.root.id)
            : withThread(changed, { ...item, root: { ...item.root, thread: rootThread } });
        }
        case "conversation.updated":
          return event.payload.removed
            ? keepThreads(page, ({ conversation }) => conversation.id !== event.payload.conversationId)
            : page;
        default:
          return page;
      }
    },
    needsRefresh(event, page) {
      switch (event.type) {
        case "message.created": {
          // A Member's own Reply brings no read state, and it may be their first in the Thread.
          const { rootMessageId, message } = event.payload;
          return (
            !unreadOnly &&
            rootMessageId !== null &&
            message.author.id === viewerId &&
            findThread(page, rootMessageId) === undefined
          );
        }
        case "read-state.updated": {
          const state = event.payload.threadReadState;
          if (state === null || !state.participant || state.unreadReplyCount === 0) {
            return false;
          }
          // Fewer than before, but not none: another Reply is the first unread one now.
          const item = findThread(page, state.rootMessageId);
          return (
            item === undefined ||
            item.firstUnreadReplyId === null ||
            state.unreadReplyCount < item.root.unreadReplyCount
          );
        }
        case "message.deleted": {
          const { message, rootThread } = event.payload;
          return (
            rootThread !== null &&
            rootThread.replyCount > 0 &&
            page?.threads.some(({ newestReply }) => newestReply.id === message.id) === true
          );
        }
        default:
          return false;
      }
    },
  };
}
