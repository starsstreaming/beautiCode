import assert from "node:assert/strict";
import test from "node:test";
import { looksLikeCodexMain } from "../dist/processes.js";

test("Codex process scan filters standalone CLI while preserving desktop builds", () => {
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_test\\app\\ChatGPT.exe"',
      "ChatGPT.exe",
      "C:\\Program Files\\WindowsApps\\OpenAI.Codex_test\\app\\ChatGPT.exe",
    ),
    true,
  );
  assert.equal(
    looksLikeCodexMain(
      "C:\\Users\\me\\OpenAI\\Codex\\bin\\codex.exe app-server --analytics-default-enabled",
      "codex.exe",
      "C:\\Users\\me\\OpenAI\\Codex\\bin\\codex.exe",
    ),
    false,
  );
  // Standalone Codex CLI binaries under OpenAI\Codex\bin\<hash>\codex.exe, .cargo\bin,
  // or node_modules\@openai\codex must not be mistaken for the desktop host.
  assert.equal(
    looksLikeCodexMain(
      "C:\\Users\\me\\AppData\\Local\\OpenAI\\Codex\\bin\\24dcc9f70415adc7\\codex.exe -c features.shell_snapshot=true",
      "codex.exe",
      "C:\\Users\\me\\AppData\\Local\\OpenAI\\Codex\\bin\\24dcc9f70415adc7\\codex.exe",
    ),
    false,
  );
  assert.equal(
    looksLikeCodexMain(
      "C:\\Users\\me\\AppData\\Local\\OpenAI\\Codex\\bin\\24dcc9f70415adc7\\codex.exe",
      "codex.exe",
      "C:\\Users\\me\\AppData\\Local\\OpenAI\\Codex\\bin\\24dcc9f70415adc7\\codex.exe",
    ),
    false,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Users\\me\\.cargo\\bin\\codex.exe"',
      "codex.exe",
      "C:\\Users\\me\\.cargo\\bin\\codex.exe",
    ),
    false,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Users\\me\\proj\\node_modules\\@openai\\codex\\vendor\\x86_64-pc-windows-msvc\\codex\\codex.exe"',
      "codex.exe",
      "C:\\Users\\me\\proj\\node_modules\\@openai\\codex\\vendor\\x86_64-pc-windows-msvc\\codex\\codex.exe",
    ),
    false,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Users\\me\\codex.exe" exec --full-auto "audit"',
      "codex.exe",
      "C:\\Users\\me\\codex.exe",
    ),
    false,
  );
  // Desktop Codex under a username or directory containing "bin" or launching with
  // arguments containing "bin" / "node_modules" must still be recognized as desktop main.
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Users\\bin\\AppData\\Local\\Programs\\Codex\\Codex.exe" --remote-debugging-port=9335',
      "Codex.exe",
      "C:\\Users\\bin\\AppData\\Local\\Programs\\Codex\\Codex.exe",
    ),
    true,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Users\\me\\AppData\\Local\\Programs\\Codex\\Codex.exe" --user-data-dir="C:\\Users\\me\\bin\\profile" "C:\\Users\\me\\node_modules\\workspace"',
      "Codex.exe",
      "C:\\Users\\me\\AppData\\Local\\Programs\\Codex\\Codex.exe",
    ),
    true,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Users\\me\\AppData\\Local\\Programs\\Codex\\Codex.exe" --remote-debugging-port=9335',
      "Codex.exe",
      "C:\\Users\\me\\AppData\\Local\\Programs\\Codex\\Codex.exe",
    ),
    true,
  );
  // Desktop + standalone CLI coexisting in the same scan only keeps the desktop process.
  const mixed = [
    {
      cmd: '"C:\\Users\\bin\\AppData\\Local\\Programs\\Codex\\Codex.exe" --remote-debugging-port=9335',
      name: "Codex.exe",
      exe: "C:\\Users\\bin\\AppData\\Local\\Programs\\Codex\\Codex.exe",
    },
    {
      cmd: '"C:\\Users\\me\\AppData\\Local\\OpenAI\\Codex\\bin\\abcdef12\\codex.exe" resume',
      name: "codex.exe",
      exe: "C:\\Users\\me\\AppData\\Local\\OpenAI\\Codex\\bin\\abcdef12\\codex.exe",
    },
  ].filter((row) => looksLikeCodexMain(row.cmd, row.name, row.exe));
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].exe, "C:\\Users\\bin\\AppData\\Local\\Programs\\Codex\\Codex.exe");

  // #177 v5n: "app-server" inside username, directory, --user-data-dir, or flag value
  // must keep legitimate desktop main processes; real app-server subcommands, resources
  // helpers, and --type children must still be excluded.
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Users\\app-server\\AppData\\Local\\Programs\\Codex\\Codex.exe"',
      "Codex.exe",
      "C:\\Users\\app-server\\AppData\\Local\\Programs\\Codex\\Codex.exe",
    ),
    true,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Apps\\Codex.exe" --user-data-dir="C:\\proj\\app-server\\profile"',
      "Codex.exe",
      "C:\\Apps\\Codex.exe",
    ),
    true,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Program Files\\My Codex\\Codex.exe" --user-data-dir "C:\\proj\\app-server\\profile" --profile-directory app-server',
      "Codex.exe",
      "C:\\Program Files\\My Codex\\Codex.exe",
    ),
    true,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Apps\\app-server\\Codex.exe" "C:\\work\\app-server"',
      "Codex.exe",
      "C:\\Apps\\app-server\\Codex.exe",
    ),
    true,
  );
  // Real app-server subcommand, resources helper, and --type child remain excluded.
  for (const name of ["Codex.exe", "ChatGPT.exe"]) {
    const exe = "C:\\Apps\\" + name;
    const isMain = (args) => looksLikeCodexMain('"' + exe + '" ' + args, name, exe);
    for (const args of [
      "--profile dev app-server", "-p dev app-server", "--enable feature app-server",
      "--user-data-dir=C:\\O'Brien --type utility", "--profile-directory --type=renderer",
    ]) assert.equal(isMain(args), false, args);
    assert.equal(isMain("--user-data-dir=C:\\O'Brien --profile-directory 'app-server'"), true);
  }
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Apps\\Codex.exe" app-server',
      "Codex.exe",
      "C:\\Apps\\Codex.exe",
    ),
    false,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Apps\\ChatGPT.exe" app-server --analytics-default-enabled',
      "ChatGPT.exe",
      "C:\\Apps\\ChatGPT.exe",
    ),
    false,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Apps\\Codex\\resources\\helper\\Codex.exe"',
      "Codex.exe",
      "C:\\Apps\\Codex\\resources\\helper\\Codex.exe",
    ),
    false,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Apps\\Codex.exe" --type=renderer',
      "Codex.exe",
      "C:\\Apps\\Codex.exe",
    ),
    false,
  );
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Apps\\Codex.exe" --type utility',
      "Codex.exe",
      "C:\\Apps\\Codex.exe",
    ),
    false,
  );
});

test("Codex process scan excludes CLI global value flags before app-server while preserving desktop paths", () => {
  const cliExe = "C:\\Tools\\Codex.exe";
  for (const args of [
    "--add-dir C:\\repo app-server",
    "-i C:\\shot.png app-server",
    "--image C:\\shot.png app-server",
    "--local-provider ollama app-server",
    "--remote ws://127.0.0.1:8080 app-server",
    "--remote-auth-token-env MY_TOK app-server",
    "--oss app-server",
    "--search app-server",
    "exec-server",
    "remote-control",
  ]) {
    assert.equal(
      looksLikeCodexMain(`"${cliExe}" ${args}`, "Codex.exe", cliExe),
      false,
      args,
    );
  }
  const desktopExe = "C:\\Users\\bin\\AppData\\Local\\Programs\\Codex\\Codex.exe";
  assert.equal(
    looksLikeCodexMain(
      `"${desktopExe}" --user-data-dir="C:\\Users\\O'Brien\\app-server"`,
      "Codex.exe",
      desktopExe,
    ),
    true,
  );
  // Empty exePath with an ancestor directory containing ".exe " must not truncate before codex.exe.
  assert.equal(
    looksLikeCodexMain("C:\\My .exe dir\\codex.exe app-server", "codex.exe", ""),
    false,
  );
  // Windows CommandLineToArgvW escaped quote inside desktop flag value keeps the desktop process.
  assert.equal(
    looksLikeCodexMain(
      '"C:\\Apps\\Codex.exe" --title="a \\" --model x" --remote-debugging-port=9335',
      "Codex.exe",
      "C:\\Apps\\Codex.exe",
    ),
    true,
  );
  // Linux raw argv preserves literal double quotes inside a single argument without re-tokenizing.
  assert.equal(
    looksLikeCodexMain(
      '/opt/Codex/Codex "--user-data-dir=/tmp/a" --model x"',
      "Codex",
      "/opt/Codex/Codex",
      ["/opt/Codex/Codex", '--user-data-dir=/tmp/a" --model x'],
    ),
    true,
  );
  assert.equal(
    looksLikeCodexMain(
      "/opt/Codex/Codex --model o3",
      "Codex",
      "/opt/Codex/Codex",
      ["/opt/Codex/Codex", "--model", "o3"],
    ),
    false,
  );
});
