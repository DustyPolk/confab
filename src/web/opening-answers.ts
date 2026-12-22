/**
 * Answers that came along with the one that opened Confab, by the path of the
 * request each one saves. `requestJson` hands an answer out once, in place of
 * that request, so the screens load the same way on opening as at any other time.
 *
 * An answer nobody took is dropped at the first change the server announces.
 */
const answers = new Map<string, unknown>();

export function keepOpeningAnswer(path: string, body: unknown): void {
  answers.set(path, body);
}

/** The answer to a GET of this path, once; undefined when it has to be requested. */
export function takeOpeningAnswer(path: string): unknown {
  const body = answers.get(path);
  answers.delete(path);
  return body;
}

export function dropOpeningAnswers(): void {
  answers.clear();
}
