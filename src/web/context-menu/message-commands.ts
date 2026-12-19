/**
 * Message rows keep their edit, delete-confirmation, pin, and reaction state
 * locally, so a menu action reaches them as a DOM event dispatched on the row
 * instead of through a per-row callback prop. This keeps `MessageItem`
 * memoization intact: rows add one listener and receive no new props.
 */
export type MessageCommand =
  | { type: "edit" }
  | { type: "delete" }
  | { type: "toggle-pin" }
  | { type: "react"; emoji: string }
  | { type: "open-reaction-picker" }
  | { type: "open-lightbox"; attachmentId: string };

const MESSAGE_COMMAND_EVENT = "confab:message-command";

/** Sends a command to the Message row (or attachment element inside it) that owns the state. */
export function dispatchMessageCommand(element: Element, command: MessageCommand): void {
  element.dispatchEvent(
    new CustomEvent<MessageCommand>(MESSAGE_COMMAND_EVENT, { detail: command, bubbles: true }),
  );
}

/** Subscribes a row to commands dispatched on it or its descendants; returns the unsubscribe. */
export function onMessageCommand(
  element: Element,
  handler: (command: MessageCommand) => void,
): () => void {
  function listener(event: Event): void {
    if (event instanceof CustomEvent) {
      handler(event.detail as MessageCommand);
    }
  }
  element.addEventListener(MESSAGE_COMMAND_EVENT, listener);
  return () => {
    element.removeEventListener(MESSAGE_COMMAND_EVENT, listener);
  };
}
