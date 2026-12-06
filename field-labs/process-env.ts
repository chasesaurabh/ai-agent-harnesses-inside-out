// Local workers only need OS paths and locale. In particular a provider API key
// in the parent environment is unrelated to a museum lookup or a Git merge.
export function localProcessEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const visible = new Set([
    "path",
    "pathext",
    "systemroot",
    "windir",
    "comspec",
    "temp",
    "tmp",
    "tmpdir",
    "lang",
    "lc_all",
  ]);
  return Object.fromEntries(
    Object.entries(source).filter(([name]) => visible.has(name.toLowerCase())),
  );
}
