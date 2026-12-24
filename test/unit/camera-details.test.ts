import { describe, expect, it } from "vitest";

import { withoutCameraDetails } from "../../src/web/camera-details";
import { CAMERA_FILES } from "../harness/camera-files";

const cleaned = async (name: string, type: string, bytes: Uint8Array): Promise<Buffer> => {
  const file = await withoutCameraDetails(new File([new Uint8Array(bytes)], name, { type }));
  expect([file.name, file.type]).toEqual([name, type]);
  return Buffer.from(await file.arrayBuffer());
};

const [jpeg, png] = CAMERA_FILES;

describe("What a camera writes about a photo or video", () => {
  it.each(CAMERA_FILES)("is taken out of $name", async ({ name, mimeType, buffer }) => {
    expect(buffer.includes("PLACE")).toBe(true);
    const result = await cleaned(name, mimeType, buffer);
    expect(result.includes("PLACE")).toBe(false);
    expect(result.includes("GPS")).toBe(false);
    // Doing it again changes nothing, so what is left is a file of the same kind.
    expect(await cleaned(name, mimeType, result)).toEqual(result);
  });

  it("goes whatever the file calls itself", async () => {
    expect((await cleaned("notes.txt", "", jpeg!.buffer)).includes("PLACE")).toBe(false);
  });

  it("goes, but not how the photo is turned or what a drawing program keeps in it", async () => {
    const turned = Buffer.from("4d4d002a00000008000101120003000000010006", "hex");
    expect((await cleaned("a.jpg", "image/jpeg", jpeg!.buffer)).includes(turned)).toBe(true);
    const drawing = await cleaned("a.png", "image/png", png!.buffer);
    expect(drawing.includes(turned)).toBe(true);
    expect(drawing.includes("drawing\0KEPT")).toBe(true);
  });

  it("goes from the rarer places too", async () => {
    const number = (value: number) => Buffer.from([value >>> 24, value >>> 16, value >>> 8, value]);
    const box = (type: string, ...inside: Buffer[]) => {
      const content = Buffer.concat(inside);
      return Buffer.concat([number(content.length + 8), Buffer.from(type), content]);
    };
    const place = Buffer.from("PLACE at 12:34:56 ");
    const zeros = Buffer.alloc(80);
    // The times of a video are numbers, 32 or 64 bits each.
    const header = (type: string) => box(type, zeros.subarray(0, 4), place.subarray(0, 8), zeros);
    const newHeader = (type: string) => box(type, Buffer.from([1, 0, 0, 0]), place.subarray(0, 16), zeros);
    const video = (time: (type: string) => Buffer) => [
      box("moov", time("mvhd"), box("uuid", place), box("trak", time("tkhd"), box("mdia", time("mdhd")))),
      box("uuid", place),
    ];
    const old = Buffer.concat([box("wide"), ...video(header)]);
    const chunk = (type: string, data: Buffer) =>
      Buffer.concat([number(data.length), Buffer.from(type), data, number(0)]);
    const withChunks = (...chunks: Buffer[]) =>
      Buffer.concat([png!.buffer.subarray(0, 33), ...chunks, png!.buffer.subarray(33)]);
    const files = {
      "old.mov": old,
      "new.mp4": Buffer.concat([box("ftyp", Buffer.from("mp42")), ...video(newHeader)]),
      // The start of a box that doesn't fit any more.
      "stray.mp4": Buffer.concat([old, number(1), number(0)]),
      "motion.heic": Buffer.concat([box("ftyp", Buffer.from("heic")), box("mpvd", old)]),
      "text.png": withChunks(chunk("tEXt", Buffer.from("exif:GPSLatitude\0PLACE")), chunk("tIME", place), chunk("caBX", place)),
    };
    for (const [name, bytes] of Object.entries(files)) {
      const result = await cleaned(name, "", bytes);
      expect(result.includes("PLACE"), name).toBe(false);
      expect(result.length, name).toBe(name === "text.png" ? (await cleaned("", "", png!.buffer)).length : bytes.length);
    }
  });

  it("leaves other files alone, and damaged ones end up as some file", async () => {
    const song = CAMERA_FILES.find(({ name }) => name === "video.mp4")!.buffer;
    expect(await cleaned("song.m4a", "audio/mp4", song)).toEqual(song);
    const named = Buffer.from(song);
    named.write("M4B ", 8);
    expect(await cleaned("book.m4b", "", named)).toEqual(named);
    const broken = Buffer.concat([jpeg!.buffer.subarray(0, 3), Buffer.alloc(500)]);
    expect(await cleaned("broken.jpg", "image/jpeg", broken)).toEqual(broken);
    const text = Buffer.from("PLACE");
    expect(await cleaned("a.jpg", "image/jpeg", text)).toEqual(text);
    for (const { name, mimeType, buffer } of CAMERA_FILES) {
      for (let length = 1; length < buffer.length; length += 7) {
        await cleaned(name, mimeType, buffer.subarray(0, length));
      }
    }
  });
});
