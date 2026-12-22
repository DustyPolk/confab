import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import { useState, type ReactNode } from "react";

import {
  BoldIcon,
  BulletListIcon,
  CodeBlockIcon,
  CodeIcon,
  IndentIcon,
  ItalicIcon,
  LinkIcon,
  NumberListIcon,
  OutdentIcon,
  QuoteIcon,
  StrikethroughIcon,
  TodoListIcon,
} from "./Icons";
import {
  MAX_INDENT,
  currentBlock,
  indentBlocks,
  toHref,
  toggleBlockType,
  type BlockType,
} from "./note-blocks";
import { runCommand } from "./note-schema";

const MARKS: ReadonlyArray<{ name: string; label: string; icon: ReactNode }> = [
  { name: "bold", label: "Bold", icon: <BoldIcon size={16} /> },
  { name: "italic", label: "Italic", icon: <ItalicIcon size={16} /> },
  { name: "strike", label: "Strikethrough", icon: <StrikethroughIcon size={16} /> },
  { name: "code", label: "Inline code", icon: <CodeIcon size={16} /> },
];

const BLOCKS: ReadonlyArray<{ type: BlockType; label: string; icon: ReactNode }> = [
  { type: "heading1", label: "Heading 1", icon: <span className="note-tool-text">H1</span> },
  { type: "heading2", label: "Heading 2", icon: <span className="note-tool-text">H2</span> },
  { type: "heading3", label: "Heading 3", icon: <span className="note-tool-text">H3</span> },
  { type: "todo", label: "To-do list", icon: <TodoListIcon size={17} /> },
  { type: "bullet", label: "Bulleted list", icon: <BulletListIcon size={17} /> },
  { type: "number", label: "Numbered list", icon: <NumberListIcon size={17} /> },
  { type: "quote", label: "Quote", icon: <QuoteIcon size={16} /> },
  { type: "code", label: "Code block", icon: <CodeBlockIcon size={16} /> },
];

export interface NoteToolbarProps {
  editor: Editor;
  /** Blocks first, for a phone, where there is no "/" key at hand and no Tab. */
  touch: boolean;
}

/** Formatting for the selected text and the blocks it is in. */
export function NoteToolbar({ editor, touch }: NoteToolbarProps): React.JSX.Element {
  const [linking, setLinking] = useState(false);
  const active = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      block: currentBlock(current.state),
      marks: MARKS.filter(({ name }) => current.isActive(name)).map(({ name }) => name),
      href: (current.getAttributes("link").href as string | undefined) ?? null,
      empty: current.state.selection.empty,
    }),
  });

  if (linking) {
    return (
      <LinkForm
        initial={active.href ?? ""}
        onSubmit={(href) => {
          const chain = editor.chain().focus().extendMarkRange("link");
          const worked = href === "" ? chain.unsetLink().run() : chain.setLink({ href }).run();
          if (worked) {
            setLinking(false);
          }
          return worked;
        }}
        onCancel={() => {
          setLinking(false);
          editor.commands.focus();
        }}
      />
    );
  }

  const inCode = active.block?.type === "code";
  const indent = active.block?.indent ?? 0;
  const blocks = BLOCKS.map(({ type, label, icon }) => (
    <Tool
      key={type}
      label={label}
      pressed={active.block?.type === type}
      onPress={() => runCommand(editor, toggleBlockType(type))}
    >
      {icon}
    </Tool>
  ));
  const marks = [
    ...MARKS.map(({ name, label, icon }) => (
      <Tool
        key={name}
        label={label}
        pressed={active.marks.includes(name)}
        disabled={inCode}
        onPress={() => editor.chain().focus().toggleMark(name).run()}
      >
        {icon}
      </Tool>
    )),
    <Tool
      key="link"
      label="Link"
      pressed={active.href !== null}
      disabled={inCode || (active.empty && active.href === null)}
      onPress={() => setLinking(true)}
    >
      <LinkIcon size={16} />
    </Tool>,
  ];
  const separator = <span className="note-tool-separator" aria-hidden="true" />;
  return (
    <div className="note-toolbar" role="toolbar" aria-label="Formatting">
      {touch ? (
        <>
          {blocks}
          {separator}
          <Tool
            label="Decrease indent"
            disabled={indent === 0}
            onPress={() => runCommand(editor, indentBlocks(-1))}
          >
            <OutdentIcon size={17} />
          </Tool>
          <Tool
            label="Increase indent"
            disabled={indent === MAX_INDENT}
            onPress={() => runCommand(editor, indentBlocks(1))}
          >
            <IndentIcon size={17} />
          </Tool>
          {separator}
          {marks}
        </>
      ) : (
        <>
          {marks}
          {separator}
          {blocks}
        </>
      )}
    </div>
  );
}

function Tool({
  label,
  pressed,
  disabled = false,
  onPress,
  children,
}: {
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  onPress: () => void;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <button
      type="button"
      className="composer-tool-btn note-tool"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      // Taking the focus would end the selection, and close a phone's keyboard.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onPress}
    >
      {children}
    </button>
  );
}

function LinkForm({
  initial,
  onSubmit,
  onCancel,
}: {
  initial: string;
  /** Returns whether the address was accepted. An empty one removes the link. */
  onSubmit: (href: string) => boolean;
  onCancel: () => void;
}): React.JSX.Element {
  const [address, setAddress] = useState(initial);
  const [refused, setRefused] = useState(false);
  return (
    <form
      className="note-toolbar note-link-form"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setRefused(!onSubmit(toHref(address)));
      }}
    >
      <input
        type="text"
        inputMode="url"
        className="option-search"
        aria-label="Link address"
        aria-invalid={refused ? true : undefined}
        placeholder="Paste a link"
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        autoFocus
        value={address}
        onChange={(event) => {
          setAddress(event.target.value);
          setRefused(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          }
        }}
      />
      <button type="submit" className="button button--primary">
        {address.trim() === "" && initial !== "" ? "Remove" : "Save"}
      </button>
      <button type="button" className="button button--ghost" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}
