// Ambient declarations for Bun asset imports used by
// src/core/embedded-assets.ts: `with { type: "text" }` yields the file
// contents, `with { type: "file" }` yields the file's path.

declare module "*.md" {
  const content: string;
  export default content;
}

declare module "*.wasm" {
  const path: string;
  export default path;
}
