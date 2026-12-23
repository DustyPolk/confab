/**
 * Everyone's Custom emoji, and how one looks wherever text holds `:name:`. The
 * page that adds and removes them is `CustomEmojiPage.tsx`.
 */
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { CustomEmoji } from "../shared/api";
import { customEmojiImagePath, customEmojiNameIn } from "../shared/custom-emoji";
import { fetchCustomEmoji } from "./api";
import {
  applyEventToCustomEmoji,
  NO_CUSTOM_EMOJI,
  toCustomEmojiSet,
  type CustomEmojiSet,
} from "./custom-emoji-state";
import type { LiveResourceStore } from "./live-resource";
import { useLiveResourceStore } from "./use-live-resource";

export interface CustomEmojiSource {
  /** Empty until loaded, and on a Device copy. Until then each shows as its name. */
  readonly store: LiveResourceStore<CustomEmojiSet>;
  /** Goes to the page where one is added. */
  readonly openPage: () => void;
}

const CustomEmojiContext = createContext<CustomEmojiSource | null>(null);

export const CustomEmojiProvider = CustomEmojiContext.Provider;

const load = async (signal: AbortSignal): Promise<CustomEmojiSet> =>
  toCustomEmojiSet((await fetchCustomEmoji(signal)).customEmoji);

/** The shell's Custom emoji. They come with the answer that opens Confab, so `opened` says when they are there. */
export function useCustomEmojiSource(
  opened: boolean,
  openPage: () => void,
  onSignedOut: () => void,
): CustomEmojiSource {
  const store = useLiveResourceStore(
    opened ? load : null,
    applyEventToCustomEmoji,
    { onSignedOut, onAccessLost: () => Promise.resolve() },
    { keepContent: true },
  );
  const open = useRef(openPage);
  open.current = openPage;
  return useMemo(() => ({ store, openPage: () => open.current() }), [store]);
}

export const useCustomEmoji = (): CustomEmojiSource | null => useContext(CustomEmojiContext);

const noSubscription = (): (() => void) => () => undefined;

/** Reads something out of the set, and redraws the caller only when that changes. */
function useFromCustomEmoji<T>(read: (set: CustomEmojiSet | null) => T): T {
  const store = useCustomEmoji()?.store;
  return useSyncExternalStore(store?.subscribe ?? noSubscription, () =>
    read(store?.getSnapshot().value ?? null),
  );
}

export const useCustomEmojiSet = (): CustomEmojiSet =>
  useFromCustomEmoji((set) => set ?? NO_CUSTOM_EMOJI);

/** The emoji with this name, null when there is none, or undefined while that isn't known. */
export const useCustomEmojiNamed = (name: string | null): CustomEmoji | null | undefined =>
  useFromCustomEmoji((set) =>
    name === null || set === null ? undefined : (set.byName.get(name) ?? null),
  );

// One for all pictures: asking anew for each makes a Conversation full of them slow to open.
let lessMotionQuery: MediaQueryList | null = null;
const lessMotion = (): MediaQueryList =>
  (lessMotionQuery ??= window.matchMedia("(prefers-reduced-motion: reduce)"));
function onLessMotionChange(listener: () => void): () => void {
  const query = lessMotion();
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

const onSeen = new WeakMap<Element, () => void>();
let observer: IntersectionObserver | null = null;

/** Calls back once, when the element is first in view. */
function whenSeen(element: Element, callback: () => void): () => void {
  observer ??= new IntersectionObserver((entries, own) => {
    for (const { isIntersecting, target } of entries) {
      if (isIntersecting) {
        own.unobserve(target);
        onSeen.get(target)?.();
      }
    }
  });
  const watching = observer;
  onSeen.set(element, callback);
  watching.observe(element);
  return () => watching.unobserve(element);
}

/**
 * Tries again behind the scenes to load what didn't load, at first soon and then
 * less and less often, so that a short trouble doesn't leave names until a reload.
 */
function useLoadLater(src: string, onLoaded: () => void): void {
  const loaded = useRef(onLoaded);
  loaded.current = onLoaded;
  useEffect(() => {
    let delay = 2_000;
    let timer = 0;
    const image = new Image();
    const wait = (): void => {
      timer = window.setTimeout(() => {
        image.src = src;
      }, delay);
      delay = Math.min(delay * 2, 300_000);
    };
    image.onload = () => loaded.current();
    image.onerror = wait;
    wait();
    return () => {
      window.clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
    };
  }, [src]);
}

/** What stands in for a picture that didn't load, until it does. */
function FailedPicture({
  src,
  text,
  onLoaded,
}: {
  src: string;
  text: string;
  onLoaded: () => void;
}): React.JSX.Element {
  useLoadLater(src, onLoaded);
  return <span className="emoji-picture-name">{text}</span>;
}

/**
 * A picture in a square that has its size from the start, so nothing moves when
 * it loads. `text` stands in for one that doesn't load. For people who asked for
 * less motion it stays on its first frame. Screen readers get nothing from it:
 * whatever holds it says the name.
 *
 * `inText` is for one in a Message: there it also has its name for screen readers,
 * and its text for what is copied.
 *
 * `inLongList` loads it only once it is in view. The browser's own `lazy` loads
 * everything within thousands of pixels, which is most of a list of 500.
 */
export function EmojiPicture({
  src,
  text,
  inText = false,
  inLongList = false,
}: {
  src: string;
  text: string;
  inText?: boolean;
  inLongList?: boolean;
}): React.JSX.Element {
  const still = useSyncExternalStore(onLessMotionChange, () => lessMotion().matches);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [seen, setSeen] = useState(!inLongList);
  const slot = useRef<HTMLSpanElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(
    () => (seen || slot.current === null ? undefined : whenSeen(slot.current, () => setSeen(true))),
    [seen],
  );
  useEffect(() => {
    const from = image.current;
    const to = canvas.current;
    if (!still || loadedSrc !== src || from === null || to === null) {
      return;
    }
    // A moving picture is drawn as its first frame. Large ones don't need all their pixels.
    const scale = Math.min(1, 128 / Math.max(from.naturalWidth, from.naturalHeight, 1));
    to.width = Math.max(1, Math.round(from.naturalWidth * scale));
    to.height = Math.max(1, Math.round(from.naturalHeight * scale));
    to.getContext("2d")?.drawImage(from, 0, 0, to.width, to.height);
  }, [still, loadedSrc, src]);

  if (failedSrc === src) {
    return <FailedPicture src={src} text={text} onLoaded={() => setFailedSrc(null)} />;
  }
  const picture = (
    <span
      ref={slot}
      className={`emoji-picture${still ? " emoji-picture--still" : ""}`}
      aria-hidden="true"
    >
      {seen ? (
        <img
          ref={image}
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setLoadedSrc(src)}
          onError={() => setFailedSrc(src)}
        />
      ) : null}
      {still ? <canvas ref={canvas} width={1} height={1} /> : null}
    </span>
  );
  return inText ? (
    <span className="emoji-in-text" title={text} data-testid="message-emoji">
      <span className="emoji-in-text-name">{text}</span>
      {picture}
    </span>
  ) : (
    picture
  );
}

/** `:name:` in a Message: its picture while there is one, and otherwise what was typed. */
export function MessageEmoji({ name, text }: { name: string; text: string }): React.JSX.Element {
  const emoji = useCustomEmojiNamed(name);
  return emoji ? <EmojiPicture src={customEmojiImagePath(emoji.id)} text={text} inText /> : <>{text}</>;
}

/** Whether there is a Custom emoji of each of these names. */
export const useAllCustomEmojiExist = (names: readonly string[]): boolean =>
  useFromCustomEmoji((set) => names.every((name) => set?.byName.has(name) === true));

/** What a Reaction or a picker shows: a Unicode emoji, or a Custom one as its picture or its name. */
export function EmojiGlyph({ emoji }: { emoji: string }): React.JSX.Element {
  const custom = useCustomEmojiNamed(customEmojiNameIn(emoji));
  return custom ? <EmojiPicture src={customEmojiImagePath(custom.id)} text={emoji} /> : <>{emoji}</>;
}

/** How a sentence for a screen reader calls it: the name without its colons, which are read out. */
export const spokenEmoji = (emoji: string): string => customEmojiNameIn(emoji) ?? emoji;
