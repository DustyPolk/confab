/**
 * Channel Note routes.
 */
import {
  MAX_NOTES_PER_CHANNEL,
  MAX_NOTE_SAVE_BYTES,
  NOTE_FORMAT,
  encodeUpdate,
  validateNoteInput,
  validateSaveNoteInput,
  type DeleteNoteResponse,
  type NoteDetailResponse,
  type NoteListResponse,
  type NoteResponse,
} from "../../shared/notes";
import { isYjsUpdate } from "../domain/notes";
import {
  activeMembershipRequiredResponse,
  channelMemberRequiredResponse,
  conversationAccessErrorResponse,
  errorResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { generateId } from "../security/tokens";

type NoteParams = ApiAuthContext<{ readonly noteId: string }>;
type ChannelParams = ApiAuthContext<{ readonly channelId: string }>;

/**
 * Access failures for a Note ID. One in a private Channel the caller
 * cannot see answers exactly like one that does not exist.
 */
function accessErrorResponse(status: "forbidden" | "not_found" | "member_required"): Response {
  switch (status) {
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "member_required":
      return channelMemberRequiredResponse();
    case "not_found":
      return errorResponse(404, "note_not_found", "Note not found.");
  }
}

function throttledResponse(retryAfterSeconds: number): Response {
  return rateLimitedResponse(retryAfterSeconds, "Too many Note changes. Try again shortly.");
}

/** GET /api/channels/:channelId/notes */
export async function handleNotesList({
  auth,
  workspace,
  params,
}: ChannelParams): Promise<Response> {
  const result = await workspace.listNotes({
    actingUserId: auth.identity.user.id,
    conversationId: params.channelId,
  });
  if (result.status !== "ok") {
    return conversationAccessErrorResponse(result.status);
  }
  const body: NoteListResponse = { notes: result.notes };
  return jsonResponse(body);
}

/** POST /api/channels/:channelId/notes */
export async function handleNoteCreate({
  request,
  auth,
  workspace,
  params,
}: ChannelParams): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateNoteInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const result = await workspace.createNote({
    actingUserId: auth.identity.user.id,
    conversationId: params.channelId,
    noteId: generateId("not"),
    name: validation.values.name,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: NoteResponse = { note: result.note };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "limit_reached":
      return errorResponse(
        422,
        "note_limit_reached",
        `A Channel can have at most ${MAX_NOTES_PER_CHANNEL} Notes.`,
      );
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return conversationAccessErrorResponse(result.status);
  }
}

/** GET /api/notes/:noteId, with an optional `?since=<version>`. */
export async function handleNoteGet({
  request,
  auth,
  workspace,
  params,
}: NoteParams): Promise<Response> {
  const rawSince = new URL(request.url).searchParams.get("since");
  const since = Number(rawSince ?? 0);
  if (rawSince !== null && !(/^[0-9]+$/.test(rawSince) && Number.isSafeInteger(since))) {
    return validationErrorResponse({ since: "Must be a Note version." });
  }
  const result = await workspace.getNote({
    actingUserId: auth.identity.user.id,
    noteId: params.noteId,
    since,
  });
  if (result.status !== "ok") {
    return accessErrorResponse(result.status);
  }
  const body: NoteDetailResponse = {
    note: result.note,
    format: NOTE_FORMAT,
    updates: result.updates.map(encodeUpdate),
  };
  return jsonResponse(body);
}

/** PATCH /api/notes/:noteId */
export async function handleNoteRename({
  request,
  auth,
  workspace,
  params,
}: NoteParams): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateNoteInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const result = await workspace.renameNote({
    actingUserId: auth.identity.user.id,
    noteId: params.noteId,
    name: validation.values.name,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: NoteResponse = { note: result.note };
      return jsonResponse(responseBody);
    }
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status);
  }
}

/** DELETE /api/notes/:noteId */
export async function handleNoteDelete({
  auth,
  workspace,
  params,
}: NoteParams): Promise<Response> {
  const result = await workspace.deleteNote({
    actingUserId: auth.identity.user.id,
    noteId: params.noteId,
  });
  switch (result.status) {
    case "ok": {
      const body: DeleteNoteResponse = { noteId: result.noteId };
      return jsonResponse(body);
    }
    case "not_allowed":
      return errorResponse(
        403,
        "note_delete_forbidden",
        "Only the Member who created this Note, or an Admin in a public Channel, can delete it.",
      );
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status);
  }
}

/** POST /api/notes/:noteId/updates */
export async function handleNoteSave({
  request,
  auth,
  workspace,
  params,
}: NoteParams): Promise<Response> {
  const body = await readJsonObject(request, MAX_NOTE_SAVE_BYTES);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateSaveNoteInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const { format, update } = validation.values;
  if (format !== NOTE_FORMAT) {
    return errorResponse(409, "note_editor_outdated", "Reload the page to keep editing this Note.");
  }
  if (!isYjsUpdate(update)) {
    return validationErrorResponse({ update: "Not a valid change." });
  }
  const result = await workspace.saveNote({
    actingUserId: auth.identity.user.id,
    noteId: params.noteId,
    update,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: NoteResponse = { note: result.note };
      return jsonResponse(responseBody);
    }
    case "too_large":
      return errorResponse(422, "note_full", "This Note is full. Remove some text or start another.");
    case "rate_limited":
      return throttledResponse(result.retryAfterSeconds);
    default:
      return accessErrorResponse(result.status);
  }
}
