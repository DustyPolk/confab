/**
 * The Excalidraw editor for one Whiteboard. Large, so `WhiteboardView` loads
 * this module only when a Whiteboard is opened.
 */
import {
  CaptureUpdateAction,
  Excalidraw,
  MainMenu,
  newElementWith,
  reconcileElements,
  restoreElements,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { whiteboardElementProblem, type Whiteboard, type WhiteboardElement } from "../shared/whiteboards";
import type { ApiRequestError } from "./api";
import { useIsArchived } from "./archived";
import type { SyncStatus } from "./content-sync";
import type { LoadedDrawing } from "./use-whiteboards";
import { withoutNewRevisions } from "./whiteboard-revisions";
import { WhiteboardSync } from "./whiteboard-sync";
import { fetchWhiteboard, saveWhiteboardElements } from "./whiteboards-api";

type EditorProps = React.ComponentProps<typeof Excalidraw>;
type EditorApi = Parameters<NonNullable<EditorProps["excalidrawAPI"]>>[0];
type SceneElements = ReturnType<EditorApi["getSceneElementsIncludingDeleted"]>;
type RemoteElements = Parameters<typeof reconcileElements>[1];

const UI_OPTIONS: EditorProps["UIOptions"] = {
  canvasActions: {
    // These would change one Member's copy without the others seeing it.
    changeViewBackgroundColor: false,
    loadScene: false,
    saveToActiveFile: false,
    // The editor follows the app's theme.
    toggleTheme: false,
  },
  tools: { image: false },
};

/**
 * The server keeps elements as opaque JSON; `restoreElements` repairs what it
 * returns. It also renumbers them as if they were the whole drawing, which
 * `mergeElements` does later with all of it at hand, so that is undone here.
 */
function fromServer(elements: readonly WhiteboardElement[]): RemoteElements {
  const sent = new Map(elements.map((element) => [element.id, element as Partial<SceneElements[number]>]));
  return restoreElements(elements as unknown as SceneElements, null).map((element) => {
    const { version, versionNonce, updated, index } = { ...element, ...sent.get(element.id) };
    return { ...element, version, versionNonce, updated, index };
  }) as unknown as RemoteElements;
}

/** Puts elements from the server and the editor's own together, in drawing order. */
function mergeElements(
  local: SceneElements,
  remote: RemoteElements,
  appState: Parameters<typeof reconcileElements>[2],
): ReturnType<typeof reconcileElements> {
  return withoutNewRevisions([...local, ...remote], () =>
    reconcileElements(local, remote, appState),
  );
}

function toServer(elements: SceneElements): readonly WhiteboardElement[] {
  return elements as unknown as readonly WhiteboardElement[];
}

/**
 * Pasted drawings can bring elements that a Whiteboard does not store. Drops
 * them, or only their link when that is the problem, and says why.
 */
function removeUnsupported(api: EditorApi, elements: SceneElements): void {
  let message: string | null = null;
  const next = elements.map((element) => {
    const problem = element.isDeleted ? null : whiteboardElementProblem(element);
    if (problem === null) {
      return element;
    }
    message = problem;
    return whiteboardElementProblem({ ...element, link: null }) === null
      ? newElementWith(element, { link: null })
      : newElementWith(element, { isDeleted: true });
  });
  if (message !== null) {
    api.updateScene({ elements: next, captureUpdate: CaptureUpdateAction.NEVER });
    api.setToast({ message, closable: true, duration: 6_000 });
  }
}

export interface WhiteboardCanvasProps {
  drawing: LoadedDrawing;
  whiteboard: Whiteboard;
  theme: "light" | "dark";
  reconnectCount: number;
  onStatus: (status: SyncStatus) => void;
  onReceived: (whiteboard: Whiteboard) => void;
  onLost: (error: ApiRequestError) => void;
}

export default function WhiteboardCanvas({
  drawing,
  whiteboard,
  theme,
  reconnectCount,
  onStatus,
  onReceived,
  onLost,
}: WhiteboardCanvasProps): React.JSX.Element {
  const archived = useIsArchived();
  const [api, setApi] = useState<EditorApi | null>(null);
  const [initialData] = useState(() => ({
    elements: mergeElements(
      [],
      fromServer(drawing.detail.elements),
      {} as Parameters<typeof reconcileElements>[2],
    ),
    scrollToContent: true,
  }));
  const syncRef = useRef<WhiteboardSync | null>(null);
  const [sync, setSync] = useState<WhiteboardSync | null>(null);
  const whiteboardId = whiteboard.id;

  // A layout effect, because its cleanup still finds the drawing in the editor.
  useLayoutEffect(() => {
    if (api === null) {
      return;
    }
    const current = new WhiteboardSync(
      {
        readScene: () => toServer(api.getSceneElementsIncludingDeleted()),
        mergeIntoScene: (elements, complete) => {
          const incoming = new Set(elements.map((element) => element.id));
          const local = api
            .getSceneElementsIncludingDeleted()
            .filter(
              (element) =>
                complete === null ||
                incoming.has(element.id) ||
                complete.keep(element as unknown as WhiteboardElement),
            );
          api.updateScene({
            elements: mergeElements(local, fromServer(elements), api.getAppState()),
            captureUpdate: CaptureUpdateAction.NEVER,
          });
        },
        load: async (since) => {
          const detail = await fetchWhiteboard(whiteboardId, since);
          onReceived(detail.whiteboard);
          return detail;
        },
        save: (elements) => saveWhiteboardElements(whiteboardId, elements),
        onStatus,
        onLost,
      },
      drawing.detail,
    );
    syncRef.current = current;
    setSync(current);
    return () => {
      current.stop();
      syncRef.current = null;
    };
  }, [api, drawing, whiteboardId, onStatus, onReceived, onLost]);

  useEffect(() => {
    sync?.versionAnnounced(whiteboard.version);
  }, [sync, whiteboard.version]);

  const seenReconnects = useRef(drawing.reconnectCount);
  useEffect(() => {
    if (sync !== null && reconnectCount !== seenReconnects.current) {
      seenReconnects.current = reconnectCount;
      sync.reconnected();
    }
  }, [sync, reconnectCount]);

  useEffect(() => {
    if (!archived) {
      sync?.restored();
    }
  }, [sync, archived]);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent): void => {
      if (syncRef.current?.hasUnsavedChanges() === true) {
        event.preventDefault();
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  return (
    <Excalidraw
      excalidrawAPI={setApi}
      initialData={initialData}
      theme={theme}
      name={whiteboard.name}
      autoFocus
      viewModeEnabled={archived ? true : undefined}
      aiEnabled={false}
      validateEmbeddable={false}
      UIOptions={UI_OPTIONS}
      onChange={(elements) => {
        if (api !== null) {
          removeUnsupported(api, elements);
          syncRef.current?.sceneChanged();
        }
      }}
    >
      <MainMenu>
        <MainMenu.DefaultItems.SaveAsImage />
        <MainMenu.DefaultItems.Export />
        <MainMenu.DefaultItems.SearchMenu />
        <MainMenu.DefaultItems.Help />
        {archived ? null : (
          <>
            <MainMenu.Separator />
            <MainMenu.DefaultItems.ClearCanvas />
          </>
        )}
      </MainMenu>
    </Excalidraw>
  );
}
