import { getSchema } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";

import { BLOCK_ATTRIBUTES, BLOCK_NAME, MARKS, append } from "../../../src/shared/note-changes";
import { mergeNoteUpdates } from "../../../src/shared/note-merge";
import { addUpdatesKeepingText } from "../../../src/web/note-rescue";
import { EXTENSIONS } from "../../../src/web/note-schema";
import { addUpdates, everythingIn, noteBlocks } from "../../../src/web/note-updates";
import {
  CROWD,
  TEXT,
  at,
  block,
  contentOf,
  crowd,
  damaged,
  dice,
  edit,
  emptyBlock,
  letters,
  load,
  mark,
  nestedValues,
  piece,
  shuffled,
  text,
  updateOf,
  value,
  writeTogether,
  type Place,
  type Roll,
} from "../../harness/note-writers";

/** `list` in groups of up to `most`. */
function groups<T>(list: readonly T[], most: number, roll: Roll): T[][] {
  const parts: T[][] = [];
  for (let start = 0; start < list.length; ) {
    const end = start + 1 + roll(most);
    parts.push(list.slice(start, end));
    start = end;
  }
  return parts;
}

/** An open Note that gets `updates` a few at a time. */
function receive(updates: readonly Uint8Array[], roll: Roll): Y.Doc {
  const doc = new Y.Doc();
  groups(updates, 1 + roll(40), roll).forEach((group) => addUpdates(doc, group, "others"));
  return doc;
}

const note = { parent: "text" } as const;

type Content = Y.Item["content"];

const many = <T>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index));

/** What a client wrote in a row into the empty block, each piece one long. */
function row(
  count: number,
  make: (index: number) => Content,
  { client, clock }: Y.ID = at(1, 2),
): Y.Item[] {
  const place = (index: number): Place =>
    index === 0 ? { parent: TEXT } : { left: at(client, clock + index - 1) };
  return many(count, (index) => piece(at(client, clock + index), make(index), place(index)));
}

/** Every so many letters a mark, so that the letters around it don't fit together. */
const marked =
  (every: number) =>
  (index: number): Content =>
    index % every === 0 ? mark("bold", {}) : letters("a");

/** Blocks by client 1 with an empty text each, which is at clock `2 * index + 1`. */
const emptyBlocks = (count: number): Y.Item[] =>
  many(count, (index) => [
    piece(at(1, 2 * index), block(), index === 0 ? note : { left: at(1, 2 * index - 2) }),
    piece(at(1, 2 * index + 1), text(), { parent: at(1, 2 * index) }),
  ]).flat();

const textOf = (doc: Y.Doc, index: number): Y.XmlText =>
  (noteBlocks(doc).get(index) as Y.XmlElement).get(0) as Y.XmlText;

describe("Adding updates to an open Note", () => {
  it("gives the text that Yjs gives, in whatever order they arrive", () => {
    for (let seed = 1; seed <= 24; seed += 1) {
      const roll = dice(seed);
      const { updates } = writeTogether(seed, 120, { crowds: true, undo: seed % 3 === 0 });
      const own: Uint8Array[] = [];
      const doc = new Y.Doc();
      doc.clientID = 9_000;
      doc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin !== "others") {
          own.push(update);
        }
      });
      for (const group of groups(seed % 2 === 0 ? updates : shuffled(updates, roll), 30, roll)) {
        // Some of it again, merged, as the server sends it after a lost connection.
        addUpdates(doc, [...group, mergeNoteUpdates(updates.slice(0, roll(20)))], "others");
        doc.transact(() => edit(doc, roll));
      }
      expect(contentOf(doc), `seed ${String(seed)}`).toEqual(contentOf(load([...updates, ...own])));
    }
  });

  it("gives everyone the same text when they also undo and redo", () => {
    for (let seed = 1; seed <= 24; seed += 1) {
      const { updates, docs } = writeTogether(seed, 120, {
        undo: true,
        crowds: true,
        hear: addUpdates,
      });
      docs.forEach((doc) => addUpdates(doc, updates, "others"));
      const opened = contentOf(receive(updates, dice(seed)));
      docs.forEach((doc) => expect(contentOf(doc), `seed ${String(seed)}`).toEqual(opened));
    }
  });

  it("gives one text for any updates, in whatever order they arrive", () => {
    for (let seed = 1; seed <= 150; seed += 1) {
      const roll = dice(seed);
      const updates = [...scribble(roll), crowd(1, CROWD)];
      const expected = contentOf(receive(updates, roll));
      for (let time = 0; time < 3; time += 1) {
        const order = shuffled(updates, roll);
        const half = roll(order.length);
        const doc = receive(order.slice(0, half), roll);
        // A copy also has what still waits for something else.
        for (const each of [doc, receive([everythingIn(doc)], roll)]) {
          addUpdates(each, order.slice(half), "others");
          expect(contentOf(each), `seed ${String(seed)}`).toEqual(expected);
        }
      }
    }
  });

  it("waits for what an update refers to", () => {
    const doc = new Y.Doc();
    addUpdates(doc, []);
    const [first, second] = ["a", "b"].map((letter, index) =>
      updateOf([
        piece(
          at(1, 2 + index),
          letters(letter),
          index === 0 ? { parent: TEXT } : { left: at(1, 2) },
        ),
      ]),
    );
    addUpdates(doc, [second!]);
    addUpdates(doc, [updateOf([], [[at(1, 3), 1]])]);
    addUpdates(doc, [first!]);
    expect(contentOf(doc)).toEqual([]);
    addUpdates(doc, [updateOf(emptyBlock)]);
    expect(textOf(doc, 0).toString()).toBe("a");
    expect(everythingIn(doc)).toEqual(mergeNoteUpdates([Y.encodeStateAsUpdate(doc)]));
  });

  it("also waits for what is then written in this tab", () => {
    const doc = new Y.Doc();
    doc.clientID = 9_000;
    addUpdates(doc, [updateOf(emptyBlock)]);
    textOf(doc, 0).insert(0, "a");
    addUpdates(doc, [
      updateOf([piece(at(2, 0), letters("c"), { left: at(9_000, 1) })], [[at(9_000, 2), 1]]),
    ]);
    textOf(doc, 0).insert(1, "b!");
    addUpdates(doc, []);
    expect(textOf(doc, 0).toString()).toBe("abc");
  });

  it("goes on with a Note that Yjs loaded", () => {
    const doc = load([updateOf([...emptyBlock, piece(at(1, 2), letters("a"), { parent: TEXT })])]);
    addUpdates(doc, [updateOf([piece(at(1, 3), block(), { left: at(1, 0) })])]);
    expect(contentOf(doc)).toEqual([
      [{}, [["a", {}]]],
      [{}, []],
    ]);
  });

  it("opens any update that Yjs can read", () => {
    const [first, ...rest] = writeTogether(5, 12).updates;
    for (const update of damaged(mergeNoteUpdates(rest), 2_000, dice(5))) {
      const doc = new Y.Doc();
      addUpdates(doc, [update, first!]);
      contentOf(doc);
      everythingIn(doc);
    }
  });

  it("leaves out what the editor can't show, and keeps the text around it", () => {
    const pieces: Y.Item[] = [];
    const add = (content: Content, place: Place): Y.ID => {
      const last = pieces.at(-1);
      pieces.push(
        piece(at(1, last === undefined ? 0 : last.id.clock + last.length), content, place),
      );
      return pieces.at(-1)!.id;
    };
    const element = (name: string) => new Y.ContentType(new Y.XmlElement(name));
    const href = "https://confab.test";
    const first = add(element(BLOCK_NAME), note);
    const own = add(text(), { parent: first });
    let last = add(letters("a"), { parent: own });
    for (const content of [
      mark("blink", {}),
      mark("link", { href: 5 }),
      mark("link", "x"),
      letters("b"),
      new Y.ContentEmbed({ image: "x" }),
      mark("link", { href, target: "_top" }),
      mark("bold", { color: "red" }),
      letters("c"),
      mark("bold", null),
      letters("d"),
    ]) {
      last = add(content, { left: last });
    }
    const table = add(element("table"), { left: first });
    add(letters("in a table"), { parent: add(text(), { parent: table }) });
    add(element(BLOCK_NAME), { left: own });
    const second = add(element(BLOCK_NAME), { left: table });
    const other = add(letters("e"), { parent: add(text(), { parent: second }) });
    add(letters("in two places"), { left: last, right: other });
    // Of two values at once, the last one counts.
    add(value("text", "bullet"), { parent: first, key: "type" });
    add(value("red"), { parent: first, key: "color" });
    add(value("red"), { parent: own, key: "color" });
    add(value(["bullet"]), { parent: second, key: "type" });
    add(value({ valueOf: 1, toString: 1 }), { parent: second, key: "indent" });
    add(value("true"), { parent: second, key: "checked" });

    const doc = new Y.Doc();
    addUpdates(doc, [updateOf(pieces)]);
    expect(contentOf(doc)).toEqual([
      [
        { type: "bullet" },
        [
          ["a", {}],
          ["b", {}],
          ["c", { link: { href }, bold: {} }],
          ["d", { link: { href } }],
        ],
      ],
      [{}, [["e", {}]]],
    ]);
  });

  it("opens a value however many others it is in", () => {
    const places: Place[] = [
      { parent: at(1, 0), key: "type" },
      ...many(4, () => ({ parent: TEXT })),
    ];
    const pieces = nestedValues(100_000).map((content, index) =>
      piece(at(2, index), content, places[index]!),
    );
    const doc = new Y.Doc();
    addUpdates(doc, [updateOf([...emptyBlock, ...pieces])]);
    expect(contentOf(doc)).toEqual([[{}, []]]);
    expect(everythingIn(doc).length).toBeLessThan(100);
  });

  it("knows every attribute and mark of the editor", () => {
    const { nodes, marks } = getSchema(EXTENSIONS);
    expect(new Set(Object.keys(nodes))).toEqual(new Set(["doc", BLOCK_NAME, "text"]));
    const attributes = Object.entries(nodes[BLOCK_NAME]!.spec.attrs ?? {});
    expect(new Map(attributes.map(([name, spec]) => [name, typeof spec.default]))).toEqual(
      BLOCK_ATTRIBUTES,
    );
    const marksOf = Object.entries(marks).map(
      ([name, { spec }]) => [name, Object.keys(spec.attrs ?? {})] as const,
    );
    expect(new Map(marksOf)).toEqual(MARKS);
    // The editor stores a mark that can overlap itself under a longer name.
    expect(Object.values(marks).filter((type) => !type.excludes(type))).toEqual([]);
  });

  it.each([
    [1, 0],
    [50, 0],
    [1, CROWD],
  ])("tells the editor about a change of %i blocks when %i others write too", (changed, others) => {
    const doc = new Y.Doc();
    doc.clientID = 9_000;
    addUpdates(doc, [updateOf(emptyBlocks(50))]);
    const own = textOf(doc, 0);
    own.insert(0, "0123456789");
    own.insert(5, "|");

    const told = new Set<unknown>();
    noteBlocks(doc).observeDeep((events, { changedParentTypes }) => {
      expect(events.length).toBeGreaterThan(0);
      changedParentTypes.forEach((_, type) => told.add(type));
    });
    const change = many(changed, (index) =>
      piece(at(1_001, index), letters("x"), { parent: at(1, 2 * index + 1) }),
    );
    addUpdates(doc, [crowd(2, others), updateOf(change)], "others");
    const texts = many(changed, (index) => textOf(doc, index));
    expect(told).toEqual(
      new Set([noteBlocks(doc), ...texts, ...texts.map(({ parent }) => parent)]),
    );
    // Yjs remembers where the last letter was typed. That place has moved.
    own.insert(6, "!");
    expect(own.toString()).toBe("x01234!|56789");
  });

  it("writes nothing itself, also while the document reports another change", () => {
    const doc = new Y.Doc();
    addUpdates(doc, [
      updateOf([
        ...emptyBlock,
        ...row(3, (index) => (index === 1 ? letters("a") : mark("bold", index === 0 ? {} : null))),
      ]),
    ]);
    const origins: unknown[] = [];
    doc.on("update", (_update: Uint8Array, origin: unknown) => origins.push(origin));
    // Yjs would also remove the marks around the letter, and every open tab would save that.
    const removeLetter = (): void => addUpdates(doc, [updateOf([], [[at(1, 3), 1]])], "others");
    textOf(doc, 0).observe((_event, { origin }) => origin === "own" && removeLetter());
    doc.transact(() => textOf(doc, 0).insert(0, "b"), "own");
    expect(contentOf(doc)).toEqual([[{}, [["b", {}]]]]);
    expect(origins).toEqual(["own", "others"]);
  });

  it("keeps what undo needs when someone else deletes the same block", () => {
    const doc = new Y.Doc();
    addUpdates(doc, [
      updateOf([...emptyBlock, piece(at(1, 2), letters("two words"), { parent: TEXT })]),
    ]);
    const history = new Y.UndoManager(noteBlocks(doc), { captureTimeout: 0 });
    textOf(doc, 0).delete(0, 4);
    noteBlocks(doc).delete(0, 1);
    history.undo();
    expect(textOf(doc, 0).toString()).toBe("words");
    const { id } = (noteBlocks(doc).get(0) as Y.XmlElement)._item!;
    addUpdates(doc, [updateOf([], [[id, 1]])], "others");
    history.undo();
    expect(contentOf(doc)).toEqual([]);
  });

  it("keeps the value of an attribute when another one was written in front of it", () => {
    const doc = new Y.Doc();
    addUpdates(doc, [
      updateOf([
        ...emptyBlock,
        piece(at(1, 2), value("bullet"), { parent: at(1, 0), key: "type" }),
      ]),
    ]);
    addUpdates(doc, [updateOf([piece(at(2, 0), value("quote"), { right: at(1, 2) })])]);
    expect(contentOf(doc)).toEqual([[{ type: "bullet" }, []]]);
  });

  it("goes on behind the values of an attribute that was removed", () => {
    const doc = new Y.Doc();
    doc.clientID = 9_000;
    const removed = many(20, (index) => [
      piece(at(1, 40 + 2 * index), value("bullet"), { parent: at(1, 2 * index), key: "type" }),
      piece(at(1, 41 + 2 * index), value("todo"), { left: at(1, 40 + 2 * index) }),
    ]).flat();
    addUpdates(doc, [updateOf([...emptyBlocks(20), ...removed], [[at(1, 40), 40]])]);
    const first = noteBlocks(doc).get(0) as Y.XmlElement;
    expect(first.getAttributes()).toEqual({});
    first.setAttribute("type", "quote");
    // Someone else chose another type at the same time. The higher client wins.
    addUpdates(doc, [updateOf([piece(at(2, 0), value("bullet"), { left: at(1, 41) })])], "others");
    expect(first.getAttributes()).toEqual({ type: "quote" });
  });
});

describe("Large Notes", () => {
  const start = [
    ...emptyBlock,
    piece(at(1, 2), letters("a"), { parent: TEXT }),
    piece(at(1, 3), value("bullet"), { parent: at(1, 0), key: "type" }),
  ];
  const crowded = (place: Place): Uint8Array[] => [
    updateOf(start),
    ...many(8, (part) => crowd(2 + 6_250 * part, 6_250, place)),
  ];
  const valued = (place: Place): Uint8Array[] => [
    updateOf([
      ...start,
      ...many(40_000, (index) => piece(at(2 + index, 0), value("quote"), place)),
    ]),
  ];
  it.each<[string, number, () => Uint8Array[]]>([
    ["letters that many clients put at one place", 50_001, () => crowded({ parent: TEXT })],
    ["letters that many clients put behind another one", 50_001, () => crowded({ left: at(1, 2) })],
    [
      "letters that many clients put in front of another one",
      50_001,
      () => crowded({ right: at(1, 2) }),
    ],
    [
      "clients that each wait for the one before",
      60_000,
      () => [
        updateOf([
          ...emptyBlock,
          ...many(30_000, (index) => [
            piece(
              at(2 + index, 0),
              letters("a"),
              index === 0 ? { parent: TEXT } : { left: at(1 + index, 1) },
            ),
            piece(at(2 + index, 1), letters("b"), { parent: TEXT }),
          ]).flat(),
        ]),
      ],
    ],
    [
      "letters in front of ever different ones",
      100_000,
      () => [
        updateOf([
          ...emptyBlock,
          piece(at(1, 2), letters("a".repeat(50_000)), { parent: TEXT }),
          ...many(50_000, (index) =>
            piece(at(1, 50_002 + index), letters("b"), { right: at(1, 50_001 - index) }),
          ),
        ]),
      ],
    ],
    [
      "a long row that others write in front of",
      50_000,
      () => [
        updateOf([
          ...emptyBlock,
          ...row(25_000, marked(2), at(2, 0)),
          ...many(37_500, (index) => piece(at(3 + index, 0), letters("b"), { parent: TEXT })),
        ]),
      ],
    ],
    [
      "values that many clients give an attribute",
      1,
      () => valued({ parent: at(1, 0), key: "type" }),
    ],
    ["values that many clients put behind another one", 1, () => valued({ left: at(1, 3) })],
    ["values that many clients put in front of another one", 1, () => valued({ right: at(1, 3) })],
    [
      "text whose neighbours are not there",
      0,
      () => [
        updateOf([
          ...emptyBlock,
          ...many(40_000, (index) => piece(at(2 + index, 0), letters("a"), { left: at(1, 9) })),
        ]),
      ],
    ],
    [
      "text with every second letter deleted",
      80_000,
      () => [
        updateOf(
          [...emptyBlock, piece(at(1, 2), letters("a".repeat(160_000)), { parent: TEXT })],
          many(80_000, (index) => [at(1, 2 + 2 * index), 1]),
        ),
      ],
    ],
    [
      "marks with many names",
      30_000,
      () => [
        updateOf([
          ...emptyBlock,
          ...row(60_000, (index) => (index % 2 === 0 ? mark(`mark${index}`, {}) : letters("a"))),
        ]),
      ],
    ],
    [
      "pairs of letters that fit together",
      260_000,
      () => [updateOf([...emptyBlock, ...row(390_000, marked(3))])],
    ],
    [
      "blocks inside each other",
      0,
      () => [
        updateOf([
          ...emptyBlock,
          ...many(60_000, (index) =>
            piece(at(2, index), block(), { parent: index === 0 ? at(1, 0) : at(2, index - 1) }),
          ),
        ]),
      ],
    ],
  ])("open in time that grows with their size only: %s", (_name, length, make) => {
    const updates = make();
    const start = performance.now();
    const doc = new Y.Doc();
    addUpdates(doc, updates);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(textOf(doc, 0).length).toBe(length);
  });

  it.each<[string, Y.Item[], Uint8Array]>([
    [
      "every second letter of a text with marks goes",
      [
        ...emptyBlock,
        ...row(24_000, (index) =>
          index % 2 === 0 ? mark("bold", index % 4 === 0 ? {} : null) : letters("a"),
        ),
      ],
      updateOf(
        [],
        many(12_000, (index) => [at(1, 3 + 2 * index), 1]),
      ),
    ],
    [
      "every second pair of a mark and a letter goes",
      [...emptyBlock, ...row(320_000, marked(2))],
      updateOf(
        [],
        many(80_000, (index) => [at(1, 2 + 4 * index), 2]),
      ),
    ],
    [
      "text that refers to every pair of letters belongs nowhere",
      [...emptyBlock, ...row(210_000, marked(3))],
      updateOf([
        ...many(70_000, (index) =>
          piece(at(2, index), letters("b"), { left: at(1, 3 + 3 * index), right: TEXT }),
        ),
        piece(at(3, 0), letters("c"), { parent: TEXT }),
      ]),
    ],
    [
      "every block gets a letter",
      emptyBlocks(40_000),
      updateOf(
        many(40_000, (index) =>
          piece(at(2, index), letters("a"), { parent: at(1, 2 * index + 1) }),
        ),
      ),
    ],
  ])("change in time that grows with their size only: %s", (_name, before, change) => {
    const doc = new Y.Doc();
    addUpdates(doc, [updateOf(before)]);
    let events = 0;
    noteBlocks(doc).observeDeep(({ length }) => (events += length));
    const start = performance.now();
    addUpdates(doc, [change], "others");
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(events).toBeGreaterThan(0);
  });

  it("bring back many blocks at once that someone deletes without having seen them", () => {
    const doc = new Y.Doc();
    const words = many(20_000, String);
    const blocks = words.map((word) => {
      const written = new Y.XmlElement(BLOCK_NAME);
      written.insert(0, [new Y.XmlText(word)]);
      return written;
    });
    noteBlocks(doc).insert(0, blocks);
    const change = updateOf(
      [],
      blocks.map((written) => [written._item!.id, 1]),
    );
    const start = performance.now();
    addUpdatesKeepingText(doc, [change], "others");
    expect(performance.now() - start).toBeLessThan(2_000);
    const shown = noteBlocks(doc).toArray();
    expect(shown.map((each) => (each as Y.XmlElement).get(0).toString())).toEqual(words);
  });

  it.each<[string, Y.Item[], (index: number) => Y.Item, number]>([
    [
      "others wait for it and for more",
      [
        ...emptyBlock,
        ...many(30_000, (index) => piece(at(2, index), letters("b"), { left: at(1, 2 + index) })),
        ...many(30_000, (index) =>
          piece(at(3 + index, 0), letters("c"), { left: at(1, 2 + index) }),
        ),
      ],
      (index) =>
        piece(
          at(1, 2 + index),
          letters("a"),
          index === 0 ? { parent: TEXT } : { left: at(1, 1 + index) },
        ),
      600,
    ],
    [
      "many others are at the same place",
      [
        ...emptyBlock,
        ...many(60_000, (index) => piece(at(2, index), marked(2)(index), { parent: TEXT })),
      ],
      (index) => piece(at(3 + index, 0), letters("a"), { parent: TEXT }),
      30_200,
    ],
  ])("add a letter as fast when %s", (_name, before, letter, length) => {
    const doc = new Y.Doc();
    addUpdates(doc, [updateOf(before)]);
    const start = performance.now();
    for (let index = 0; index < 200; index += 1) {
      addUpdates(doc, [updateOf([letter(index)])], "others");
    }
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(textOf(doc, 0).length).toBe(length);
  });
});

/** Updates whose pieces refer to each other at random, as no editor writes them. */
function scribble(roll: Roll): Uint8Array[] {
  const clients = 1 + roll(4);
  const lists = new Map<number, Y.Item[]>();
  const ids: Y.ID[] = [];
  const write = (client: number, content: Content, place: Place): void => {
    const last = lists.get(client)?.at(-1);
    const item = piece(
      at(client, last === undefined ? 0 : last.id.clock + last.length),
      content,
      place,
    );
    append(lists, client, item);
    ids.push(...many(item.length, (offset) => at(client, item.id.clock + offset)));
  };
  // Now and then something that nobody wrote.
  const any = (): Y.ID => (roll(15) === 0 ? at(1_001 + roll(5), roll(20)) : ids[roll(ids.length)]!);
  const one = <T>(...options: T[]): T => options[roll(options.length)]!;

  write(1_001, block(), note);
  write(1_001, text(), { parent: at(1_001, 0) });
  // In two of three, everything is in one text or a value of one attribute, so that more of it comes to the same place.
  const only = one<Place | null>(
    null,
    { parent: at(1_001, 1) },
    { parent: at(1_001, 0), key: "type" },
  );
  for (let count = 0; count < clients * (2 + roll(8)); count += 1) {
    const inText = one<Content>(
      letters("abcdef".slice(roll(5))),
      new Y.ContentDeleted(1 + roll(3)),
      mark(one("bold", "blink"), one({}, null)),
    );
    const values = value(...["a", "b", count].slice(roll(3)));
    const between = one<Place>({ left: any() }, { right: any() }, { left: any(), right: any() });
    write(
      1_001 + roll(clients),
      only === null
        ? one<Content>(inText, block(), text(), values)
        : only.key === undefined
          ? inText
          : values,
      only === null
        ? one<Place>(
            note,
            { parent: any() },
            { parent: any(), key: one("type", "color") },
            between,
            between,
          )
        : one<Place>(only, between),
    );
  }
  return [...lists.values()].flatMap((list) =>
    groups(list, 5, roll).map((group) =>
      updateOf(group, roll(4) === 0 ? [[at(1_001, roll(9)), 1 + roll(3)]] : []),
    ),
  );
}
