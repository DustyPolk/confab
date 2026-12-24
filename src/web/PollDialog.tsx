import { useEffect, useId, useRef, useState } from "react";

import { extractMentions, requestedChannelMention } from "../shared/mentions";
import {
  POLL_MAX_OPTIONS,
  POLL_MIN_OPTIONS,
  POLL_OPTION_MAX_LENGTH,
  POLL_QUESTION_MAX_LENGTH,
  pollQuestionProblem,
  validateNewPoll,
  type NewPoll,
} from "../shared/polls";
import { asksBeforeAlerting, type ChannelAudience } from "./channel-alert";
import { ChannelMentionDialog } from "./ChannelMentionDialog";
import { Dialog } from "./ChannelSettingsDialogs";
import { CloseIcon } from "./Icons";

interface Choice {
  /** Keeps a field its own when one above it is removed. */
  key: number;
  text: string;
}

/** Asks for a question and its choices. Empty choices are left out. */
export function PollDialog({
  question: initialQuestion,
  audience,
  disabled,
  onSend,
  onClose,
}: {
  question: string;
  /** The Channel that `@channel` and `@here` alert; null where they do nothing. */
  audience: ChannelAudience | null;
  disabled: boolean;
  onSend: (question: string, poll: NewPoll) => void;
  onClose: () => void;
}): React.JSX.Element {
  const id = useId();
  const [question, setQuestion] = useState(initialQuestion);
  const [choices, setChoices] = useState<Choice[]>([{ key: 0, text: "" }, { key: 1, text: "" }]);
  const [multiple, setMultiple] = useState(false);
  const [error, setError] = useState<{ of: "question" | "choices"; text: string } | null>(null);
  const [asked, setAsked] = useState<ReturnType<typeof requestedChannelMention>>(null);
  const questionRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const nextKey = useRef(2);

  const fields = (): HTMLInputElement[] => [...(listRef.current?.querySelectorAll("input") ?? [])];
  useEffect(() => (initialQuestion === "" ? questionRef.current : fields()[0])?.focus(), [initialQuestion]);
  // A new field gets the focus once it is there.
  const count = choices.length;
  const countBefore = useRef(count);
  useEffect(() => {
    if (count > countBefore.current) {
      fields().at(-1)?.focus();
    }
    countBefore.current = count;
  }, [count]);

  function add(): void {
    nextKey.current += 1;
    setChoices([...choices, { key: nextKey.current, text: "" }]);
  }

  function submit(confirmed: boolean): void {
    const questionProblem = pollQuestionProblem(question);
    if (questionProblem !== null) {
      setError({ of: "question", text: questionProblem });
      questionRef.current?.focus();
      return;
    }
    const checked = validateNewPoll({
      options: choices.map(({ text }) => text).filter((text) => text.trim() !== ""),
      multiple,
    });
    if (!checked.ok) {
      setError({ of: "choices", text: checked.message });
      (fields().find(({ value }) => value.trim() === "") ?? fields()[0])?.focus();
      return;
    }
    if (!confirmed && audience !== null && asksBeforeAlerting(audience)) {
      const mention = requestedChannelMention(extractMentions(question));
      if (mention !== null) {
        setAsked(mention);
        return;
      }
    }
    onSend(question.trim(), checked.poll);
    onClose();
  }

  if (asked !== null && audience !== null) {
    return (
      <ChannelMentionDialog
        mention={asked}
        audience={audience}
        scheduled={false}
        onConfirm={() => submit(true)}
        onCancel={() => setAsked(null)}
      />
    );
  }
  const problemOf = (of: "question" | "choices"): React.JSX.Element | null =>
    error?.of === of ? (
      <p className="field-error" id={`${id}-${of}-error`} role="alert">
        {error.text}
      </p>
    ) : null;
  return (
    <Dialog title="Create poll" testId="poll-dialog" busy={false} onClose={onClose}>
      <form
        className="channel-topic-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit(false);
        }}
      >
        <div className="field">
          <label htmlFor={`${id}-question`}>Question</label>
          <input
            ref={questionRef}
            id={`${id}-question`}
            value={question}
            maxLength={POLL_QUESTION_MAX_LENGTH}
            autoComplete="off"
            aria-invalid={error?.of === "question"}
            aria-describedby={error?.of === "question" ? `${id}-question-error` : undefined}
            onChange={(event) => {
              setQuestion(event.target.value);
              setError(null);
            }}
          />
          {problemOf("question")}
        </div>
        <div className="field" role="group" aria-labelledby={`${id}-choices`}>
          <span className="field-label" id={`${id}-choices`}>
            Choices
          </span>
          <div className="poll-dialog-choices" ref={listRef}>
            {choices.map(({ key, text }, index) => (
              <div className="poll-dialog-choice" key={key}>
                <input
                  value={text}
                  maxLength={POLL_OPTION_MAX_LENGTH}
                  autoComplete="off"
                  aria-label={`Choice ${index + 1}`}
                  placeholder={`Choice ${index + 1}`}
                  aria-describedby={error?.of === "choices" ? `${id}-choices-error` : undefined}
                  onChange={(event) => {
                    setChoices(
                      choices.map((choice) =>
                        choice.key === key ? { key, text: event.target.value } : choice,
                      ),
                    );
                    setError(null);
                  }}
                />
                {count > POLL_MIN_OPTIONS ? (
                  <button
                    type="button"
                    className="icon-button profile-close-btn"
                    aria-label={`Remove choice ${index + 1}`}
                    onClick={() => {
                      setChoices(choices.filter((choice) => choice.key !== key));
                      fields()[index === 0 ? 1 : index - 1]?.focus();
                    }}
                  >
                    <CloseIcon size={16} />
                  </button>
                ) : null}
              </div>
            ))}
          </div>
          {problemOf("choices")}
          {count < POLL_MAX_OPTIONS ? (
            <button type="button" className="button button--ghost poll-dialog-add" onClick={add}>
              Add choice
            </button>
          ) : null}
        </div>
        <div className="field">
          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={multiple}
              onChange={(event) => setMultiple(event.target.checked)}
            />
            People can choose more than one
          </label>
          <p className="field-hint">Everyone here can see who voted for what.</p>
        </div>
        <div className="channel-topic-actions">
          <span />
          <div className="channel-topic-actions-right">
            <button className="button button--ghost" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="button button--primary" type="submit" disabled={disabled}>
              Send poll
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
