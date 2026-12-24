/** Routes that import a Slack export (ADR-0020). An Admin's browser reads the file and calls them one after another. */
import {
  readSlackChannels,
  readSlackImportSource,
  readSlackMessages,
  readSlackPeople,
  SLACK_IMPORT_MAX_BODY_BYTES,
  type Parsed,
  type SlackImportListResponse,
  type SlackImportMessagesResponse,
  type SlackImportRemoveResponse,
  type SlackImportResponse,
} from "../../shared/slack-import";
import type {
  AddSlackMessagesResult,
  AddToSlackImportResult,
  ListSlackImportsResult,
  PublishSlackImportResult,
  RemoveSlackImportResult,
  SlackImportRef,
  StartSlackImportResult,
} from "../domain/slack-import";
import type { RateLimited } from "../domain/channel-content";
import {
  adminRequiredResponse,
  errorResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { generateId } from "../security/tokens";

type ImportContext = ApiAuthContext<{ readonly importId: string }>;

type Refusal = Exclude<
  | ListSlackImportsResult
  | StartSlackImportResult
  | AddToSlackImportResult
  | AddSlackMessagesResult
  | PublishSlackImportResult
  | RemoveSlackImportResult
  | RateLimited,
  { status: "ok" }
>;

function refusal(result: Refusal): Response {
  switch (result.status) {
    case "forbidden":
      return adminRequiredResponse();
    case "not_found":
      return errorResponse(404, "slack_import_not_found", "This import does not exist.");
    case "channel_not_found":
      return errorResponse(404, "slack_channel_not_found", "The import has no such Channel.");
    case "unknown_person":
      return validationErrorResponse({
        messages: `${result.key} is not among the people of the import.`,
      });
    case "other_unfinished":
      return errorResponse(
        409,
        "slack_import_unfinished",
        "Another import is not finished. Finish or remove it first.",
      );
    case "wrong_step":
      return errorResponse(409, "slack_import_wrong_step", `This import is ${result.is}.`);
    case "in_use":
      return errorResponse(
        409,
        "slack_import_in_use",
        `Somebody has used #${result.slug} since the import, so it can’t be removed. You can archive its Channels.`,
      );
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        result.retryAfterSeconds < 60
          ? "Too many requests. The import can go on shortly."
          : `Too many requests. The import can go on in ${Math.ceil(result.retryAfterSeconds / 60)} min.`,
      );
  }
}

const refOf = ({ auth, params }: ImportContext): SlackImportRef => ({
  actingUserId: auth.identity.user.id,
  importId: params.importId,
});

async function readBody<T>(
  request: Request,
  parse: (raw: Record<string, unknown>) => Parsed<T>,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  const body = await readJsonObject(request, SLACK_IMPORT_MAX_BODY_BYTES);
  if (!body.ok) {
    return body;
  }
  const parsed = parse(body.value);
  return parsed.ok ? parsed : { ok: false, response: validationErrorResponse(parsed.fields) };
}

const importResponse = (
  result: StartSlackImportResult | AddToSlackImportResult | PublishSlackImportResult | RateLimited,
): Response =>
  result.status === "ok"
    ? jsonResponse({ import: result.import } satisfies SlackImportResponse)
    : refusal(result);

/** GET /api/admin/slack-imports */
export async function handleSlackImportsList({
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const result = await workspace.listSlackImports(auth.identity.user.id);
  return result.status === "ok"
    ? jsonResponse({
        imports: result.imports,
      } satisfies SlackImportListResponse)
    : refusal(result);
}

/** POST /api/admin/slack-imports: `{ source }`. The same file finds the import that it already has. */
export async function handleSlackImportStart({
  request,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const body = await readBody(request, readSlackImportSource);
  return body.ok
    ? importResponse(
        await workspace.startSlackImport({
          actingUserId: auth.identity.user.id,
          importId: generateId("sli"),
          source: body.value,
        }),
      )
    : body.response;
}

/** POST /api/admin/slack-imports/:importId/people */
export async function handleSlackPeopleAdd(context: ImportContext): Promise<Response> {
  const body = await readBody(context.request, readSlackPeople);
  return body.ok
    ? importResponse(
        await context.workspace.addSlackPeople({
          ...refOf(context),
          people: body.value,
        }),
      )
    : body.response;
}

/** POST /api/admin/slack-imports/:importId/channels */
export async function handleSlackChannelsAdd(context: ImportContext): Promise<Response> {
  const body = await readBody(context.request, readSlackChannels);
  return body.ok
    ? importResponse(
        await context.workspace.addSlackChannels({
          ...refOf(context),
          channels: body.value,
        }),
      )
    : body.response;
}

/** POST /api/admin/slack-imports/:importId/messages: the next Messages of one Channel. */
export async function handleSlackMessagesAdd(context: ImportContext): Promise<Response> {
  const body = await readBody(context.request, readSlackMessages);
  if (!body.ok) {
    return body.response;
  }
  const result = await context.workspace.addSlackMessages({
    ...refOf(context),
    ...body.value,
  });
  return result.status === "ok"
    ? jsonResponse({
        channel: result.channel,
      } satisfies SlackImportMessagesResponse)
    : refusal(result);
}

/** POST /api/admin/slack-imports/:importId/publish: to be asked until the import is `published`. */
export async function handleSlackImportPublish(context: ImportContext): Promise<Response> {
  return importResponse(await context.workspace.publishSlackImport(refOf(context)));
}

/** DELETE /api/admin/slack-imports/:importId: to be asked until it is `done`. */
export async function handleSlackImportRemove(context: ImportContext): Promise<Response> {
  const result = await context.workspace.removeSlackImport(refOf(context));
  return result.status === "ok"
    ? jsonResponse({ done: result.done } satisfies SlackImportRemoveResponse)
    : refusal(result);
}
