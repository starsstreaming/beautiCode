export function helpText(cliName = "beauticode-desktop", platform = process.platform) {
  const lines = [
    `用法：${cliName} <dsh|codex|workbuddy|cursor|doubao|doubaowork> <install|status|uninstall|health>`,
    `      ${cliName} all <install|status|health>`,
    `      ${cliName} doctor [--host <宿主>] [--json|--markdown]  只读脱敏诊断（--host 仅诊断单个宿主）`,
    ...(cliName === "beauticode-desktop" ? [
      "      beauticode-desktop doctor --ui [--host <宿主>] [--root <独立宿主目录>]  本机只读诊断页（始终诊断全部六宿主；--host 仅选择主题库，默认 codex）",
      "      beauticode-desktop themes --help  主题管理、备份、恢复及修复",
      "",
      "首次安装后请手动连接宿主。以下安装命令会写入当前用户的启动项。",
      "全局安装后：beauticode-desktop all install",
      "项目内安装后：npm exec -- beauticode-desktop all install",
      "检查安装结果：beauticode-desktop all status",
    ] : []),
    "",
    "宿主：dsh、codex、workbuddy、cursor、doubao、doubaowork",
    "命令：install 安装后台接线；status 检查守护；health 检查宿主、CDP 与背景入口；uninstall 卸载后台接线",
    "提示：各宿主的 install/uninstall 只调用包内运行时；不会依赖源码 workspace。",
    platform === "linux"
      ? "all install 连接受支持宿主并创建对应的应用启动项；安装时不启动客户端。"
      : "all install 安装守护并创建五个背景版开始菜单快捷方式；安装时不启动客户端。原图标仍由守护兜底。",
  ];
  if (platform === "linux") {
    lines.push("Linux：支持 codex、workbuddy、cursor（以及已安装的 dsh）；守护写入 ~/.config/autostart，背景版启动项写入 ~/.local/share/applications；doubao 与 doubaowork 无 Linux 客户端，自动跳过。");
  }
  return lines.join("\n");
}
