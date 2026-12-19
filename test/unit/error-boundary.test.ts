import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ErrorBoundary } from "../../src/web/ErrorBoundary";

describe("ErrorBoundary", () => {
  it("renders children until a descendant throws", () => {
    const boundary = new ErrorBoundary({ children: createElement("p", null, "ok") });
    expect(renderToStaticMarkup(boundary.render() as never)).toBe("<p>ok</p>");
  });

  it("shows the Something went wrong panel with a Reload button after a render error", () => {
    const boundary = new ErrorBoundary({ children: createElement("p", null, "never shown") });
    boundary.state = ErrorBoundary.getDerivedStateFromError();
    const html = renderToStaticMarkup(boundary.render() as never);
    expect(html).toContain("Something went wrong");
    expect(html).toContain("Reload");
    expect(html).not.toContain("never shown");
  });
});
