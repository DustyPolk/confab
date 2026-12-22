import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ConnectionProvider } from "../../../src/web/connection";
import { UserAvatar } from "../../../src/web/UserAvatar";

const avatar = { initials: "AL", color: "#0369a1", imageUrl: "/api/avatars/ava_1" };

const render = (opened: boolean): string =>
  renderToStaticMarkup(
    createElement(
      ConnectionProvider,
      { value: { opened, serverReached: true } },
      createElement(UserAvatar, { avatar }),
    ),
  );

describe("an Avatar image", () => {
  it("is not requested until the server said who is signed in; the initials show instead", () => {
    expect(render(false)).not.toContain(avatar.imageUrl);
    expect(render(false)).toContain("AL");
    expect(render(true)).toContain(`src="${avatar.imageUrl}"`);
  });
});
