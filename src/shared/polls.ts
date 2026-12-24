/** What a Poll may hold, for the dialog that makes one and the server that stores it. */
import type { Poll } from "./api";

export const POLL_QUESTION_MAX_LENGTH = 300;
export const POLL_OPTION_MAX_LENGTH = 100;
export const POLL_MIN_OPTIONS = 2;
export const POLL_MAX_OPTIONS = 10;

/** A Poll before anyone voted. The question is the text of its Message. */
export interface NewPoll {
  options: string[];
  /** Whether a Member may choose more than one. */
  multiple: boolean;
}

// Control characters, line breaks included.
const NOT_ONE_LINE = /[\p{Cc}\u2028\u2029]/u;

function optionsProblem(options: readonly string[]): string | null {
  if (options.length < POLL_MIN_OPTIONS || options.length > POLL_MAX_OPTIONS) {
    return `Give ${POLL_MIN_OPTIONS} to ${POLL_MAX_OPTIONS} choices.`;
  }
  if (options.some((option) => option === "")) {
    return "A choice can’t be empty.";
  }
  if (options.some((option) => [...option].length > POLL_OPTION_MAX_LENGTH)) {
    return `A choice can have at most ${POLL_OPTION_MAX_LENGTH} characters.`;
  }
  if (options.some((option) => NOT_ONE_LINE.test(option))) {
    return "A choice must be one line of text.";
  }
  if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) {
    return "Two choices are the same.";
  }
  return null;
}

export type NewPollResult = { ok: true; poll: NewPoll } | { ok: false; message: string };

export function validateNewPoll(raw: unknown): NewPollResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, message: "Poll must be an object with options and multiple." };
  }
  const { options, multiple, ...others } = raw as Record<string, unknown>;
  if (
    Object.keys(others).length > 0 ||
    typeof multiple !== "boolean" ||
    !Array.isArray(options) ||
    !options.every((option): option is string => typeof option === "string")
  ) {
    return { ok: false, message: "Poll must be an object with options and multiple." };
  }
  const trimmed = options.map((option) => option.trim());
  const problem = optionsProblem(trimmed);
  return problem === null
    ? { ok: true, poll: { options: trimmed, multiple } }
    : { ok: false, message: problem };
}

export const pollQuestionProblem = (question: string): string | null =>
  question.trim() === ""
    ? "Enter a question."
    : [...question].length > POLL_QUESTION_MAX_LENGTH
      ? `A question can have at most ${POLL_QUESTION_MAX_LENGTH} characters.`
      : null;

/** `{ "options": [0, 2] }`, the places of the choices in the Poll. Whether the Poll has them is checked with the vote. */
export function readPollVote(raw: Record<string, unknown>): number[] | null {
  const { options, ...others } = raw;
  return Object.keys(others).length === 0 &&
    Array.isArray(options) &&
    options.length <= POLL_MAX_OPTIONS &&
    options.every(
      (option): option is number =>
        Number.isInteger(option) && option >= 0 && option < POLL_MAX_OPTIONS,
    ) &&
    new Set(options).size === options.length
    ? options
    : null;
}

/** How many Members voted; with several choices each counts once. */
export const pollVoterCount = (poll: Poll): number =>
  new Set(poll.options.flatMap(({ voters }) => voters.map(({ id }) => id))).size;

/** The later of two snapshots of one Poll, whose version only ever goes up. */
export const laterPoll = (left: Poll | undefined, right: Poll | undefined): Poll | undefined =>
  left !== undefined && (right === undefined || left.version > right.version) ? left : right;
