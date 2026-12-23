/**
 * What GitHub sends to a repository's or an organization's webhook, as one short Message each.
 * https://docs.github.com/en/webhooks/webhook-events-and-payloads
 */
import { MESSAGE_BODY_MAX_LENGTH } from "../../shared/validation";
import { asList, asObject, asText, bold, cut, link, plain, type Json } from "./markdown";

const MAX_COMMITS = 5;
const MAX_QUOTE_LINES = 6;
const MAX_QUOTE_LENGTH = 500;

/** The Message for an event, or null for one that Confab doesn't show. */
export function readGitHubEvent(event: string, payload: Json): string | null {
  const summary = Object.hasOwn(EVENTS, event) ? EVENTS[event]!(payload) : null;
  if (summary === null) {
    return null;
  }
  const { did, about = "", quote: quoted = "" } = summary;
  const who = bold(plain(asText(asObject(payload.sender).login))) || "Someone";
  const repository = asObject(payload.repository);
  const where = link(plain(asText(repository.full_name)), asText(repository.html_url));
  const text = [`${who} ${did}${where === "" ? "" : ` in ${where}`}`, about, quote(quoted)]
    .filter((part) => part !== "")
    .join("\n");
  return cut(text, MESSAGE_BODY_MAX_LENGTH);
}

interface Summary {
  /** What the person did, after their name and before the repository's. */
  did: string;
  /** More lines, as Markdown. */
  about?: string;
  /** What the person wrote. */
  quote?: string;
}

const EVENTS: Readonly<Record<string, (payload: Json) => Summary | null>> = {
  push(payload) {
    const branch = /^refs\/heads\/(.+)$/.exec(asText(payload.ref))?.[1];
    const commits = asList(payload.commits).map(asObject);
    if (branch === undefined || payload.deleted === true) {
      return null;
    }
    if (commits.length === 0 && payload.forced !== true) {
      return null;
    }
    const count = `${commits.length} ${commits.length === 1 ? "commit" : "commits"}`;
    const lines = commits.slice(0, MAX_COMMITS).map((commit) => {
      const id = asText(commit.id).slice(0, 7);
      return `- ${link(plain(id), asText(commit.url))} ${firstLine(commit.message)}`;
    });
    if (commits.length > MAX_COMMITS) {
      lines.push(`- and ${commits.length - MAX_COMMITS} more`);
    }
    return {
      did: `${payload.forced === true ? "force-pushed" : "pushed"} ${link(count, asText(payload.compare))} to ${bold(plain(branch))}`,
      about: lines.join("\n"),
    };
  },

  pull_request(payload) {
    const pull = asObject(payload.pull_request);
    const name = `pull request ${numbered(pull)}`;
    switch (payload.action) {
      case "opened":
        return { did: `opened ${pull.draft === true ? "draft " : ""}${name}` };
      case "closed":
        return { did: `${pull.merged === true ? "merged" : "closed"} ${name}` };
      case "reopened":
        return { did: `reopened ${name}` };
      case "ready_for_review":
        return { did: `marked ${name} as ready for review` };
      default:
        return null;
    }
  },

  pull_request_review(payload) {
    const review = asObject(payload.review);
    const did = (
      {
        approved: "approved",
        changes_requested: "requested changes on",
        // Comments on lines of code come as events of their own.
        commented: asText(review.body) === "" ? undefined : "reviewed",
      } as Readonly<Record<string, string | undefined>>
    )[asText(review.state).toLowerCase()];
    return payload.action !== "submitted" || did === undefined
      ? null
      : {
          did: `${link(did, asText(review.html_url))} pull request ${numbered(payload.pull_request)}`,
          quote: asText(review.body),
        };
  },

  pull_request_review_comment: (payload) =>
    comment(payload, `pull request ${numbered(payload.pull_request)}`),

  issues(payload) {
    const action = asText(payload.action);
    return ["opened", "closed", "reopened"].includes(action)
      ? { did: `${action} issue ${numbered(payload.issue)}` }
      : null;
  },

  issue_comment(payload) {
    const issue = asObject(payload.issue);
    const kind = issue.pull_request === undefined ? "issue" : "pull request";
    return comment(payload, `${kind} ${numbered(issue)}`);
  },

  commit_comment: (payload) =>
    comment(payload, `commit ${plain(asText(asObject(payload.comment).commit_id).slice(0, 7))}`),

  release(payload) {
    // GitHub also sends "released" and "created" for the same release.
    if (payload.action !== "published") {
      return null;
    }
    const release = asObject(payload.release);
    const name = plain(asText(release.name) || asText(release.tag_name));
    return {
      did: `published ${release.prerelease === true ? "pre-release" : "release"} ${link(name, asText(release.html_url))}`,
    };
  },

  workflow_run(payload) {
    const run = asObject(payload.workflow_run);
    const failed = ["failure", "timed_out", "startup_failure"].includes(asText(run.conclusion));
    if (payload.action !== "completed" || !failed) {
      return null;
    }
    const name = plain(asText(run.name) || "A workflow");
    return {
      did: `started ${link(name, asText(run.html_url))}, which **failed** on ${bold(plain(asText(run.head_branch)) || "a tag")}`,
      about: firstLine(asObject(run.head_commit).message),
    };
  },
};

function comment(payload: Json, on: string): Summary | null {
  const { html_url: url, body } = asObject(payload.comment);
  return payload.action === "created"
    ? { did: `${link("commented", asText(url))} on ${on}`, quote: asText(body) }
    : null;
}

/** An issue or pull request, by number and title. */
function numbered(item: unknown): string {
  const { number, title, html_url: url } = asObject(item);
  const label = `${typeof number === "number" ? `#${number} ` : ""}${plain(cut(asText(title), 200))}`;
  return link(label.trim(), asText(url));
}

function firstLine(message: unknown): string {
  return plain(cut(asText(message).trim().split("\n", 1)[0] ?? "", 200));
}

/** The start of what someone wrote, without GitHub's hidden comments. */
function quote(markdown: string): string {
  const lines = markdown
    .replace(/<!--[^]*?-->/g, "")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    return "";
  }
  const start = cut(lines.slice(0, MAX_QUOTE_LINES).join("\n"), MAX_QUOTE_LENGTH);
  const more = lines.length > MAX_QUOTE_LINES && !start.endsWith("…") ? "\n…" : "";
  return (start + more).replace(/^/gm, "> ");
}
