/**
 * The editor for one Note. Large, so `NoteView` loads this module only when a
 * Note is opened.
 */
import { InputRule, type Editor, type Mark } from "@tiptap/core";
import { Bold } from "@tiptap/extension-bold";
import { Code } from "@tiptap/extension-code";
import { Collaboration } from "@tiptap/extension-collaboration";
import { Italic } from "@tiptap/extension-italic";
import { Link } from "@tiptap/extension-link";
import { Strike } from "@tiptap/extension-strike";
import { Text } from "@tiptap/extension-text";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as Y from "yjs";

import { NOTE_NAME_MAX_LENGTH, type Note, type NoteDetailResponse } from "../shared/notes";
import type { ApiRequestError } from "./api";
import { useIsArchived } from "./archived";
import { AutosaveText } from "./AutosaveText";
import type { SyncStatus } from "./content-sync";
import { insideCode } from "./note-blocks";
import { NoteMenu, chooseFromMenu, readNoteMenu, type OpenNoteMenu } from "./note-menu";
import { BLOCK_NAME, noteBlocks } from "./note-rescue";
import { Block, Doc, PasteMarkdown } from "./note-schema";
import { NoteSync, readUpdates } from "./note-sync";
import { NoteToolbar } from "./NoteToolbar";
import { fetchNote, saveNote } from "./notes-api";
import { isTouchPrimary } from "./touch";
import type { LoadedContent } from "./use-open-content";

/** Leaves text such as `__init__` alone in a code block. */
function notInCode(mark: Mark): Mark {
  return mark.extend({
    addInputRules() {
      return (this.parent?.() ?? []).map(
        (rule) =>
          new InputRule({
            find: rule.find,
            undoable: rule.undoable,
            handler: (props) =>
              insideCode(props.state.selection.$from) ? null : rule.handler(props),
          }),
      );
    },
  });
}

const EXTENSIONS = [
  Doc,
  Block,
  Text,
  NoteMenu,
  PasteMarkdown,
  notInCode(Bold),
  notInCode(Italic),
  notInCode(Strike),
  notInCode(Code),
  // Only the address is stored, so nobody can store other attributes for the link.
  Link.extend({ addAttributes: () => ({ href: { default: null } }) }).configure({
    defaultProtocol: "https",
    HTMLAttributes: { target: "_blank", rel: "noopener noreferrer nofollow" },
  }),
];

export interface NoteEditorProps {
  loaded: LoadedContent<NoteDetailResponse>;
  note: Note;
  reconnectCount: number;
  onRename: (name: string) => Promise<boolean>;
  onStatus: (status: SyncStatus) => void;
  onReceived: (note: Note) => void;
  onLost: (error: ApiRequestError) => void;
}

export default function NoteEditor({
  loaded,
  note,
  reconnectCount,
  onRename,
  onStatus,
  onReceived,
  onLost,
}: NoteEditorProps): React.JSX.Element {
  const archived = useIsArchived();
  const [outdated, setOutdated] = useState(false);
  const readOnly = archived || outdated;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const [doc] = useState(() => {
    const created = new Y.Doc();
    for (const update of readUpdates(loaded.detail)) {
      Y.applyUpdate(created, update);
    }
    return created;
  });
  const [touch] = useState(isTouchPrimary);
  const scroller = useRef<HTMLDivElement>(null);
  const syncRef = useRef<NoteSync | null>(null);
  const [sync, setSync] = useState<NoteSync | null>(null);
  const noteId = note.id;

  const editor = useEditor({
    extensions: [
      ...EXTENSIONS,
      Collaboration.configure({
        fragment: noteBlocks(doc),
        // Undoing never removes a block that someone else has written in.
        yUndoOptions: { protectedNodes: new Set([BLOCK_NAME]) },
      }),
    ],
    // The Content-Security-Policy blocks added style tags. notes.css has these rules.
    injectCSS: false,
    editable: !readOnly,
    // A phone would open its keyboard over the text.
    autofocus: !readOnly && !touch && noteBlocks(doc).length === 0 ? "end" : false,
    editorProps: {
      attributes: () => ({
        class: "note-text",
        role: "textbox",
        "aria-label": "Note text",
        "aria-multiline": "true",
        "aria-readonly": String(readOnlyRef.current),
      }),
      scrollMargin: 24,
      scrollThreshold: 24,
    },
  });

  useLayoutEffect(() => {
    const current = new NoteSync(
      {
        doc,
        load: async (since) => {
          const detail = await fetchNote(noteId, since);
          onReceived(detail.note);
          return detail;
        },
        save: (update) => saveNote(noteId, update),
        onStatus,
        onLost,
        onOutdated: () => setOutdated(true),
      },
      loaded.detail,
    );
    syncRef.current = current;
    setSync(current);
    return () => {
      current.stop();
      syncRef.current = null;
    };
  }, [doc, editor, loaded, noteId, onStatus, onReceived, onLost]);

  useEffect(() => {
    sync?.versionAnnounced(note.version);
  }, [sync, note.version]);

  const seenReconnects = useRef(loaded.reconnectCount);
  useEffect(() => {
    if (sync !== null && reconnectCount !== seenReconnects.current) {
      seenReconnects.current = reconnectCount;
      sync.reconnected();
    }
  }, [sync, reconnectCount]);

  useLayoutEffect(() => {
    editor.setEditable(!readOnly);
  }, [editor, readOnly]);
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
    // A phone can end a page in the background without asking.
    const saveNow = (): void => {
      if (document.visibilityState === "hidden") {
        syncRef.current?.flush();
      }
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("visibilitychange", saveNow);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("visibilitychange", saveNow);
    };
  }, []);

  // An on-screen keyboard makes this area shorter, often over the line in use.
  useEffect(() => {
    const area = scroller.current;
    if (area === null) {
      return;
    }
    let height = area.clientHeight;
    const observer = new ResizeObserver(() => {
      const shrank = area.clientHeight < height;
      height = area.clientHeight;
      if (shrank && editor.isFocused) {
        editor.commands.scrollIntoView();
      }
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, [editor]);

  const menu = useEditorState({ editor, selector: ({ editor: { state } }) => readNoteMenu(state) });
  const dock = useRef<HTMLDivElement>(null);
  const [docked, setDocked] = useState(false);
  useEffect(() => {
    if (!touch) {
      return;
    }
    const show = (): void => setDocked(true);
    const hide = ({ event }: { event: FocusEvent }): void => {
      if (!(event.relatedTarget instanceof Node && dock.current?.contains(event.relatedTarget))) {
        setDocked(false);
      }
    };
    editor.on("focus", show);
    editor.on("blur", hide);
    return () => {
      editor.off("focus", show);
      editor.off("blur", hide);
    };
  }, [editor, touch]);

  return (
    <div className="note-editor">
      <div ref={scroller} className="note-scroll" data-testid="note-scroll">
        <div className="note-page">
          <AutosaveText
            className="task-page-title note-title"
            label="Note name"
            value={note.name}
            maxLength={NOTE_NAME_MAX_LENGTH}
            singleLine
            onEnter={() => editor.commands.focus("start")}
            onSave={onRename}
          />
          <EditorContent editor={editor} className="note-content" />
        </div>
      </div>
      {menu === null || readOnly ? null : <BlockMenu editor={editor} menu={menu} area={scroller} />}
      {readOnly ? null : touch ? (
        <div
          ref={dock}
          className="note-dock"
          hidden={!docked}
          onBlur={(event) => {
            const next = event.relatedTarget;
            if (!dock.current?.contains(next) && !editor.view.dom.contains(next)) {
              setDocked(false);
            }
          }}
        >
          <NoteToolbar editor={editor} touch />
        </div>
      ) : (
        <BubbleMenu
          editor={editor}
          className="note-bubble"
          options={{ placement: "top-start", offset: 6, flip: true, shift: { padding: 8 } }}
        >
          <NoteToolbar editor={editor} touch={false} />
        </BubbleMenu>
      )}
    </div>
  );
}

const MENU_GAP = 4;

/** The blocks to choose from after "/", next to the cursor. The keys are in note-menu.ts. */
function BlockMenu({
  editor,
  menu,
  area,
}: {
  editor: Editor;
  menu: OpenNoteMenu;
  area: React.RefObject<HTMLDivElement | null>;
}): React.JSX.Element {
  const list = useRef<HTMLDivElement>(null);
  const [, setScrolled] = useState(0);

  useEffect(() => {
    const element = area.current;
    const update = (): void => setScrolled((count) => count + 1);
    element?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      element?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [area]);

  // On every render, because the text around it moves.
  useLayoutEffect(() => {
    const popup = list.current;
    const bounds = area.current?.getBoundingClientRect();
    if (popup === null || bounds === undefined) {
      return;
    }
    const cursor = editor.view.coordsAtPos(menu.from);
    const below = bounds.bottom - cursor.bottom - 2 * MENU_GAP;
    const above = cursor.top - bounds.top - 2 * MENU_GAP;
    popup.style.maxHeight = "";
    const goesBelow = below >= popup.scrollHeight || below >= above;
    popup.style.maxHeight = `${Math.max(goesBelow ? below : above, 0)}px`;
    popup.style.top = goesBelow
      ? `${cursor.bottom + MENU_GAP}px`
      : `${cursor.top - MENU_GAP - popup.offsetHeight}px`;
    popup.style.left = `${Math.max(bounds.left + MENU_GAP, Math.min(cursor.left, bounds.right - popup.offsetWidth - MENU_GAP))}px`;
    popup.querySelector("[data-active]")?.scrollIntoView({ block: "nearest" });
  });

  return (
    <div ref={list} className="note-menu" role="listbox" aria-label="Turn into">
      {menu.items.map((item, index) => (
        <div
          key={item.type}
          role="option"
          className="option"
          aria-selected={index === menu.index}
          data-active={index === menu.index ? "" : undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => chooseFromMenu(editor.view, item.type)}
        >
          {item.label}
        </div>
      ))}
    </div>
  );
}
