// npm 11 reports an array, npm 12 keys the same records by package name.
// All three package checks stage one unscoped package in a private directory.
export function readPackResult(stdout, name) {
  const result = JSON.parse(stdout);
  const artifact = Array.isArray(result) ? result[0] : result?.[name];
  if (!artifact || Object.keys(result).length !== 1 || artifact.name !== name ||
      typeof artifact.version !== "string" || !/^[0-9A-Za-z.+-]+$/.test(artifact.version) ||
      artifact.filename !== name + "-" + artifact.version + ".tgz") {
    throw new Error("Expected a single npm pack archive for " + name);
  }
  return artifact;
}
