import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { externalError } from '../../contracts/external.js';

const run = promisify(execFile);
const aclScript = `
$ErrorActionPreference = 'Stop'
$path = $env:HELPRA_ACL_PATH
$directory = $env:HELPRA_ACL_KIND -eq 'directory'
$sidType = [System.Security.Principal.SecurityIdentifier]
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
if ([IO.File]::GetAttributes($path).HasFlag([IO.FileAttributes]::ReparsePoint)) { exit 1 }
$acl = Get-Acl -LiteralPath $path
if ($env:HELPRA_ACL_CREATE -eq '1') {
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in $acl.GetAccessRules($true, $false, $sidType)) { $acl.RemoveAccessRuleSpecific($rule) }
  $acl.SetOwner($sid)
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
  $acl.AddAccessRule($rule)
  Set-Acl -LiteralPath $path -AclObject $acl
  $acl = Get-Acl -LiteralPath $path
}
if (!$acl.GetOwner($sidType).Equals($sid) -or ($directory -and !$acl.AreAccessRulesProtected)) { exit 1 }
$rules = @($acl.GetAccessRules($true, $true, $sidType))
if ($rules.Count -ne 1) { exit 1 }
$rule = $rules[0]
if (!$rule.IdentityReference.Equals($sid) -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl' -or $rule.PropagationFlags -ne 'None') { exit 1 }
if ($directory -and $rule.InheritanceFlags -ne 'ContainerInherit, ObjectInherit') { exit 1 }
if (!$directory -and ([IO.File]::GetAttributes($path)).HasFlag([IO.FileAttributes]::ReadOnly)) { exit 1 }
`;

export async function verifyWindowsAcl(filename: string, kind: 'directory' | 'file', create: boolean): Promise<void> {
  const systemRoot = Object.entries(process.env).find(([name]) => name.toUpperCase() === 'SYSTEMROOT')?.[1];
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw externalError('external_storage_unsafe');
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(aclScript, 'utf16le').toString('base64')], {
      cwd: systemRoot,
      env: { SystemRoot: systemRoot, HELPRA_ACL_PATH: filename, HELPRA_ACL_KIND: kind, HELPRA_ACL_CREATE: create ? '1' : '0' },
      windowsHide: true,
      timeout: 15_000,
    });
  } catch {
    throw externalError('external_storage_unsafe');
  }
}
