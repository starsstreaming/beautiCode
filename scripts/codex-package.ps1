# Used by both the packaged Node adapter and the Windows tray launcher.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Executable,
  [ValidateRange(1,65535)][int]$CdpPort = 9335,
  [switch]$CheckOnly
)
$ErrorActionPreference = 'Stop'
$apps = @(Get-AppxPackage -Name OpenAI.Codex | Where-Object {
  $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' -and
  [IO.Path]::Combine($_.InstallLocation, 'app', 'ChatGPT.exe') -ieq $Executable.Replace('/', '\')
})
if ($apps.Count -ne 1) { throw 'package-path-mismatch' }
$package = $apps[0]
$manifest = Get-AppxPackageManifest -Package $package.PackageFullName
$entries = @($manifest.Package.Applications.Application | Where-Object {
  $_.Id -eq 'App' -and ([string]$_.Executable).Replace('/', '\') -ieq 'app\ChatGPT.exe'
})
if ($entries.Count -ne 1 -or !(Test-Path -LiteralPath $Executable -PathType Leaf)) {
  throw 'package-entry-mismatch'
}
if (-not ('BeautiCode.PackageActivator' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace BeautiCode {
  [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IApplicationActivationManager {
    [PreserveSig] int ActivateApplication(
      [MarshalAs(UnmanagedType.LPWStr)] string appId,
      [MarshalAs(UnmanagedType.LPWStr)] string arguments,
      uint options, out uint processId);
  }
  public static class PackageActivator {
    public static uint Run(string id, string args, bool checkOnly) {
      Type type = Type.GetTypeFromCLSID(new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C"));
      var manager = (IApplicationActivationManager)Activator.CreateInstance(type);
      try {
        if (checkOnly) return 0;
        uint pid;
        Marshal.ThrowExceptionForHR(manager.ActivateApplication(id, args, 0, out pid));
        if (pid == 0) throw new InvalidOperationException("empty activation pid");
        return pid;
      } finally { Marshal.ReleaseComObject(manager); }
    }
  }
}
'@
}
$arguments = "--remote-debugging-address=127.0.0.1 --remote-debugging-port=$CdpPort"
$result = [BeautiCode.PackageActivator]::Run(($package.PackageFamilyName + '!App'), $arguments, $CheckOnly.IsPresent)
if ($CheckOnly) { 'ready' } else { $result }
