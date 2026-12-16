// Declares the main module's exports so `ctx.exports.Workspace` is typed as the
// Durable Object namespace for the exported Workspace class. See
// @cloudflare/workers-types GlobalProps.
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./index");
    durableNamespaces: "Workspace";
  }
}
