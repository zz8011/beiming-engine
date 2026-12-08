// raw tables, carried in the page by `beiming-raea playable` (engine/bundle inline.rs: a .bin import is a Uint8Array)
declare module "*.bin" {
  const bytes: Uint8Array;
  export default bytes;
}
