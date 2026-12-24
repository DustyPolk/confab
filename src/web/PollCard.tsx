import { useId, useRef, useState } from "react";

import type { Poll } from "../shared/api";
import { pollVoterCount } from "../shared/polls";
import { actionErrorMessage } from "./api";
import { useConnection } from "./connection";
import { CheckIcon } from "./Icons";
import { useUserIdentity } from "./user-identity";

const people = (count: number): string => (count === 1 ? "1 person" : `${count} people`);

/** The choices of a Poll, under the question, which is the text of its Message. */
export function PollCard({
  poll,
  viewerId,
  onVote,
  onClose,
}: {
  poll: Poll;
  viewerId: string;
  /** All of the Member's choices. Null where nobody can vote: while it is being sent, and in an archived Channel. */
  onVote: ((options: readonly number[]) => Promise<void>) | null;
  /** Null for everyone but the author. */
  onClose: (() => Promise<void>) | null;
}): React.JSX.Element {
  const id = useId();
  const { resolveUser } = useUserIdentity();
  const { serverReached } = useConnection();
  /** What the Member chose and the server didn't confirm yet. It is sent as a whole, one request at a time. */
  const [wanted, setWanted] = useState<readonly number[] | null>(null);
  const wantedRef = useRef<readonly number[] | null>(null);
  const isSending = useRef(false);
  const [showsVoters, setShowsVoters] = useState(false);
  const [closing, setClosing] = useState<"asked" | "sent" | null>(null);
  const [voteError, setVoteError] = useState<string | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);

  const mine = poll.options.flatMap(({ voters }, index) =>
    voters.some((voter) => voter.id === viewerId) ? [index] : [],
  );
  const chosen = wanted ?? mine;
  const isClosed = poll.closedAt !== null;
  // The server may have closed it although its answer was lost.
  const error = voteError ?? (isClosed ? null : closeError);
  const canVote = onVote !== null && !isClosed;
  const others = poll.options.map(({ voters }) => voters.filter((voter) => voter.id !== viewerId));
  const counts = others.map((voters, index) => voters.length + (chosen.includes(index) ? 1 : 0));
  const voterCount =
    pollVoterCount({ ...poll, options: others.map((voters) => ({ text: "", voters })) }) +
    (chosen.length > 0 ? 1 : 0);

  async function sendVote(vote: NonNullable<typeof onVote>): Promise<void> {
    if (isSending.current) {
      return;
    }
    isSending.current = true;
    try {
      while (wantedRef.current !== null) {
        const sent: readonly number[] = wantedRef.current;
        await vote(sent);
        if (wantedRef.current === sent) {
          wantedRef.current = null;
          setWanted(null);
        }
      }
    } catch (caught) {
      wantedRef.current = null;
      setWanted(null);
      setVoteError(actionErrorMessage(caught, "Could not save your vote. Please try again."));
    } finally {
      isSending.current = false;
    }
  }

  function choose(index: number): void {
    if (onVote === null) {
      return;
    }
    const current = wantedRef.current ?? mine;
    const next = current.includes(index)
      ? current.filter((option) => option !== index)
      : poll.multiple
        ? [...current, index]
        : [index];
    wantedRef.current = next;
    setWanted(next);
    setVoteError(null);
    setCloseError(null);
    void sendVote(onVote);
  }

  async function close(): Promise<void> {
    if (onClose === null) {
      return;
    }
    setClosing("sent");
    setVoteError(null);
    setCloseError(null);
    try {
      await onClose();
    } catch (caught) {
      setCloseError(actionErrorMessage(caught, "Could not close the poll. Please try again."));
    } finally {
      setClosing(null);
    }
  }

  return (
    <div className="poll" role="group" aria-label="Poll" data-testid="poll">
      <ul className="poll-options">
        {poll.options.map(({ text, voters }, index) => {
          const isChosen = chosen.includes(index);
          const count = counts[index] ?? 0;
          return (
            <li key={index}>
              <button
                type="button"
                className="poll-option"
                aria-pressed={isChosen}
                aria-describedby={showsVoters ? `${id}-voters-${index}` : undefined}
                disabled={!canVote || !serverReached}
                onClick={() => choose(index)}
              >
                <span
                  className="poll-option-bar"
                  style={{ width: `${voterCount === 0 ? 0 : (count / voterCount) * 100}%` }}
                />
                <span className="poll-option-mark" aria-hidden="true">
                  {isChosen ? <CheckIcon size={14} /> : null}
                </span>
                <span className="poll-option-text" dir="auto">
                  {text}
                </span>
                <span className="poll-option-count">
                  {count}
                  <span className="sr-only">{count === 1 ? " vote" : " votes"}</span>
                </span>
              </button>
              {showsVoters && voters.length > 0 ? (
                <p className="poll-voters" id={`${id}-voters-${index}`}>
                  {voters.map((voter) => resolveUser(voter).displayName).join(", ")}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
      <p className="poll-footer">
        <span>
          {isClosed ? "Closed · " : ""}
          {voterCount === 0 ? "No votes yet" : `${people(voterCount)} voted`}
          {poll.multiple && !isClosed ? " · You can choose more than one" : ""}
        </span>
        {voterCount > 0 ? (
          <button
            type="button"
            className="message-action"
            aria-expanded={showsVoters}
            onClick={() => setShowsVoters(!showsVoters)}
          >
            {showsVoters ? "Hide voters" : "Show voters"}
          </button>
        ) : null}
        {onClose !== null && !isClosed && closing === null ? (
          <button
            type="button"
            className="message-action"
            disabled={!serverReached}
            onClick={() => setClosing("asked")}
          >
            Close poll
          </button>
        ) : null}
      </p>
      {closing !== null && !isClosed ? (
        <div className="message-delete-confirm" role="group" aria-label="Confirm close">
          <span className="message-delete-question">Close it for good?</span>
          <button
            type="button"
            className="message-action message-action--danger"
            disabled={closing === "sent"}
            onClick={() => void close()}
          >
            {closing === "sent" ? "Closing…" : "Confirm close"}
          </button>
          <button
            type="button"
            className="message-action"
            // Not on the other button: holding Enter on "Close poll" would press it.
            autoFocus
            disabled={closing === "sent"}
            onClick={() => setClosing(null)}
          >
            Cancel
          </button>
        </div>
      ) : null}
      {error !== null ? (
        <p className="message-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
