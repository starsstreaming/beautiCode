#!/usr/bin/env node
import { doctorExitCode, formatDoctor, getAllStatus, helpText, parseCommand, runAllHealth, runAllInstall, runDoctor, runHostCommand, runHostHealth, statusText } from "../src/index.mjs";

try {
  const args = process.argv.slice(2);
  if (args[0] === "themes" || args[0] === "ui" || (args[0] === "doctor" && args[1] === "--ui")) {
    const { runThemes } = await import("../src/theme-cli.mjs");
    await runThemes(
      args[0] === "themes" ? args.slice(1)
        : args[0] === "ui" ? args
          : ["doctor", ...args.slice(2)],
    );
  } else await runClassic(args);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}

async function runClassic(args) {
  const command = parseCommand(args);
  if (command.kind === "help") {
    process.stdout.write(`${helpText()}\n`);
    process.exit(0);
  }
  if (command.kind === "doctor") {
    const report = await runDoctor(command.host);
    process.stdout.write(formatDoctor(report, command.format) + "\n");
    process.exitCode = doctorExitCode(report);
  } else if (command.kind === "all") {
    const result = command.command === "status" ? getAllStatus()
      : command.command === "health" ? await runAllHealth()
        : runAllInstall();
    process.stdout.write(`${statusText(result)}\n`);
    if (command.command === "install" && !result.ok) process.exitCode = 2;
  } else {
    const result = command.command === "health"
      ? await runHostHealth(command.host)
      : runHostCommand(command.host, command.command);
    if (command.command === "status" || command.command === "health") process.stdout.write(`${statusText(result)}\n`);
  }
}
