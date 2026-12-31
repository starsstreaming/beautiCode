import path from "node:path";

const CODEX_CLI_EXEC_PATTERNS = [
  // Standalone OpenAI Codex CLI under ...\OpenAI\Codex\bin\[<hash>\]codex(.exe)
  /(?:^|\/)openai\/codex\/bin\/(?:[^/]+\/)?codex(?:\.exe)?$/,
  // npm / pnpm / yarn package layouts for @openai/codex or node_modules/.bin shims
  /(?:^|\/)node_modules\/(?:@openai\/codex(?:-[^/]+)?\/|\.bin\/)/,
  /(?:^|\/)@openai\/codex(?:-[^/]+)?\/.*\/codex(?:\.exe)?$/,
  // Confirmed CLI tool binary directories (immediate parent bin/shims/npm dir,
  // never arbitrary ancestor directories named "bin" in a user profile path).
  /(?:^|\/)(?:\.cargo|\.local|\.bun|\.volta|\.pnpm|\.npm-global|homebrew|linuxbrew|usr\/local|usr)\/bin\/codex(?:\.exe)?$/,
  /(?:^|\/)(?:scoop\/shims|\.asdf\/shims|appdata\/roaming\/npm)\/codex(?:\.exe|\.cmd)?$/,
];

const CODEX_CLI_SUBCOMMANDS = new Set([
  "app-server",
  "exec-server",
  "remote-control",
  "mcp-server",
  "mcp",
  "exec",
  "proto",
  "resume",
  "login",
  "logout",
  "completion",
  "sandbox",
  "cloud",
  "apply",
  "fork",
  "review",
]);

const CODEX_CLI_SHORT_FLAGS = new Set(["-c", "-i", "-m", "-s", "-a", "-C", "-p"]);

const CODEX_CLI_VALUE_FLAGS = new Set([
  "--config",
  "--image",
  "--model",
  "--local-provider",
  "--profile",
  "--enable",
  "--disable",
  "--sandbox",
  "--ask-for-approval",
  "--cd",
  "--add-dir",
  "--remote",
  "--remote-auth-token-env",
]);

const CODEX_CLI_LONG_FLAGS = new Set([
  ...CODEX_CLI_VALUE_FLAGS,
  "--oss",
  "--search",
  "--no-alt-screen",
  "--no-daemon",
  "--strict-config",
  "--worktree",
  "--approve-for-me",
  "--full-auto",
  "--dangerously-bypass-approvals-and-sandbox",
  "--dangerously-bypass-hook-trust",
]);

const DESKTOP_VALUE_FLAGS = new Set([
  "--user-data-dir",
  "--profile-directory",
  "--data-dir",
  "--remote-debugging-port",
  "--remote-debugging-address",
  "--lang",
  "--proxy-server",
  "--log-file",
  "--crash-dumps-dir",
  "--disk-cache-dir",
  "--title",
  "--window-size",
  "--window-position",
]);

function splitExecutableAndArgs(
  commandLine: string,
  exePath = "",
): { execToken: string; argsText: string } {
  const trimmed = commandLine.trim();
  if (!trimmed) return { execToken: "", argsText: "" };
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0]!;
    const close = trimmed.indexOf(quote, 1);
    if (close > 0) {
      return {
        execToken: trimmed.slice(1, close),
        argsText: trimmed.slice(close + 1).trim(),
      };
    }
  }
  const cleanExe = exePath.trim();
  if (
    cleanExe &&
    trimmed.toLowerCase().startsWith(cleanExe.toLowerCase()) &&
    (trimmed.length === cleanExe.length || /\s/.test(trimmed[cleanExe.length]!))
  ) {
    return {
      execToken: trimmed.slice(0, cleanExe.length),
      argsText: trimmed.slice(cleanExe.length).trim(),
    };
  }
  const codexExeMatch = /^((?:.+?[\\/])?(?:chatgpt|codex)\.exe)(?=\s|$)/i.exec(trimmed);
  if (codexExeMatch?.[1] && !/(?:^|\s)--[a-z]/i.test(codexExeMatch[1])) {
    return {
      execToken: codexExeMatch[1],
      argsText: trimmed.slice(codexExeMatch[1].length).trim(),
    };
  }
  const exeMatch = /^(.+?\.exe)(?=\s|$)/i.exec(trimmed);
  if (exeMatch?.[1]) {
    return {
      execToken: exeMatch[1],
      argsText: trimmed.slice(exeMatch[1].length).trim(),
    };
  }
  const space = trimmed.search(/\s/);
  if (space < 0) return { execToken: trimmed, argsText: "" };
  return {
    execToken: trimmed.slice(0, space),
    argsText: trimmed.slice(space + 1).trim(),
  };
}

function tokenizeArgs(argsText: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < argsText.length) {
    while (i < argsText.length && /\s/.test(argsText[i]!)) i++;
    if (i >= argsText.length) break;
    let token = "";
    let quote: '"' | "'" | null = null;
    while (i < argsText.length) {
      const ch = argsText[i]!;
      if (ch === "\\") {
        let bs = 0;
        while (i + bs < argsText.length && argsText[i + bs] === "\\") bs += 1;
        if (i + bs < argsText.length && argsText[i + bs] === '"' && quote !== "'") {
          token += "\\".repeat(Math.floor(bs / 2));
          if (bs % 2 === 1) {
            token += '"';
          } else {
            quote = quote === '"' ? null : '"';
          }
          i += bs + 1;
          continue;
        }
        token += "\\".repeat(bs);
        i += bs;
        continue;
      }
      if (quote) {
        if (ch === quote) {
          quote = null;
          i++;
          continue;
        }
        token += ch;
        i++;
        continue;
      }
      if (ch === '"') {
        quote = ch;
        i++;
        continue;
      }
      // Single quotes inside a Windows path (O'Brien) are literal, not
      // delimiters that can hide the next --type switch.
      if (ch === "'" && (!token || (token.startsWith("-") && token.indexOf("=") === token.length - 1))) {
        const close = argsText.indexOf("'", i + 1);
        if (close > i && (close + 1 === argsText.length || /\s/.test(argsText[close + 1]!))) {
          quote = ch;
          i++;
          continue;
        }
      }
      if (/\s/.test(ch)) break;
      token += ch;
      i++;
    }
    tokens.push(token);
  }
  return tokens;
}

function isCodexCliExecutablePath(candidate: string): boolean {
  const normalized = candidate.trim().replace(/\\/g, "/").toLowerCase();
  if (!normalized) return false;
  return CODEX_CLI_EXEC_PATTERNS.some((pattern) => pattern.test(normalized));
}

function inspectCodexArgs(argsOrText: string | readonly string[]): {
  isChildType: boolean;
  firstPositional: string | null;
  hasCliFlag: boolean;
} {
  const tokens = typeof argsOrText === "string"
    ? (argsOrText ? tokenizeArgs(argsOrText) : [])
    : [...argsOrText];
  if (tokens.length === 0) {
    return { isChildType: false, firstPositional: null, hasCliFlag: false };
  }
  let isChildType = false;
  let firstPositional: string | null = null;
  let hasCliFlag = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i]!;
    if (!raw) continue;
    if (raw === "--") break;
    if (raw.startsWith("-")) {
      const eq = raw.indexOf("=");
      const flag = eq > 0 ? raw.slice(0, eq) : raw;
      const lowerFlag = flag.toLowerCase();
      const hasNextValue = eq < 0 && i + 1 < tokens.length && !tokens[i + 1]!.startsWith("-");
      if (lowerFlag === "--type") {
        isChildType = true;
        if (hasNextValue) i += 1;
        continue;
      }
      if (flag.startsWith("--")) {
        if (CODEX_CLI_LONG_FLAGS.has(lowerFlag)) {
          hasCliFlag = true;
          if (hasNextValue && CODEX_CLI_VALUE_FLAGS.has(lowerFlag)) i += 1;
        } else if (hasNextValue && DESKTOP_VALUE_FLAGS.has(lowerFlag)) {
          i += 1;
        }
      } else if (CODEX_CLI_SHORT_FLAGS.has(flag)) {
        hasCliFlag = true;
        if (hasNextValue) i += 1;
      }
      continue;
    }
    if (firstPositional === null) {
      firstPositional = raw.toLowerCase();
    }
  }
  return { isChildType, firstPositional, hasCliFlag };
}

export function looksLikeCodexMain(
  commandLine: string,
  name: string,
  exePath = "",
  argv?: readonly string[],
): boolean {
  const hay = `${name} ${exePath} ${commandLine}`;
  if (!/\b(ChatGPT|Codex)\.exe\b/i.test(hay) && !/\b(ChatGPT|Codex)\b/i.test(hay)) {
    return false;
  }
  const hasArgv = Array.isArray(argv) && argv.length > 0;
  const { execToken, argsText } = hasArgv
    ? { execToken: argv[0] ?? "", argsText: "" }
    : splitExecutableAndArgs(commandLine, exePath);
  const argsInfo = hasArgv ? inspectCodexArgs(argv.slice(1)) : inspectCodexArgs(argsText);
  if (argsInfo.isChildType) return false;
  if (argsInfo.firstPositional === "app-server") return false;
  const resolvedExec = exePath || execToken;
  if (/\\resources\\/i.test(resolvedExec) || /\/resources\//i.test(resolvedExec)) {
    return false;
  }
  // Standalone Codex CLI binaries (e.g. AppData\Local\OpenAI\Codex\bin\<hash>\codex.exe)
  // share the codex.exe process name with desktop builds and must not be mistaken for
  // the Electron desktop host. Inspect only the executable path and explicit CLI args,
  // never arbitrary path segments in user directories or desktop launch arguments.
  const baseName = path.win32.basename(resolvedExec || name);
  if (/^codex(?:\.exe)?$/i.test(baseName)) {
    if (
      (exePath && isCodexCliExecutablePath(exePath)) ||
      (execToken && isCodexCliExecutablePath(execToken))
    ) {
      return false;
    }
    if (
      argsInfo.hasCliFlag ||
      (argsInfo.firstPositional !== null && CODEX_CLI_SUBCOMMANDS.has(argsInfo.firstPositional))
    ) {
      return false;
    }
  }
  return true;
}
