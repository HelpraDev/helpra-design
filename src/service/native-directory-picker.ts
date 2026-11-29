import { execFile } from 'node:child_process';
import { sep } from 'node:path';
import { DesignError } from '../contracts/common.js';

interface PickerCommand {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  isCancel?: (code: number | string | null | undefined, stderr: string) => boolean;
}

const appleScript = [
  'on run argv',
  'if (count argv) > 0 then',
  'return POSIX path of (choose folder default location (POSIX file (item 1 of argv) as alias))',
  'end if',
  'return POSIX path of (choose folder)',
  'end run',
];
const windowsScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$picker = New-Object System.Windows.Forms.FolderBrowserDialog
try {
  if ($env:HELPRA_PICKER_DIRECTORY) { $picker.SelectedPath = $env:HELPRA_PICKER_DIRECTORY }
  if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::WriteLine($picker.SelectedPath) }
} finally { $picker.Dispose() }
`;

function commands(startDirectory?: string): PickerCommand[] {
  if (process.platform === 'darwin') return [{
    file: '/usr/bin/osascript', args: [...appleScript.flatMap(line => ['-e', line]), ...(startDirectory ? ['--', startDirectory] : [])],
    isCancel: (_code, stderr) => stderr.includes('(-128)'),
  }];
  if (process.platform === 'win32') return [{
    file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-STA', '-Command', windowsScript],
    env: { ...process.env, HELPRA_PICKER_DIRECTORY: startDirectory ?? '' },
  }];
  if (process.platform !== 'linux' || (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) return [];
  const gtkArgs = ['--file-selection', '--directory', ...(startDirectory ? [`--filename=${startDirectory}${sep}`] : [])];
  // GTK and Qt can write diagnostics during a normal dialog close.
  const isCancel: PickerCommand['isCancel'] = (code, stderr) => code === 1 &&
    !/cannot open display|could not connect to display|no available display|failed to initialize|could not load.*platform plugin/i.test(stderr);
  return [
    { file: 'zenity', args: gtkArgs, isCancel },
    { file: 'kdialog', args: ['--getexistingdirectory', startDirectory ?? '.'], isCancel },
    { file: 'yad', args: gtkArgs, isCancel },
  ];
}

/** Only fixed OS commands are executed. Optional paths travel as argv or environment data. */
export async function pickNativeDirectory(startDirectory?: string, signal?: AbortSignal): Promise<string | null> {
  const deadline = Date.now() + 120_000;
  for (const command of commands(startDirectory)) {
    if (signal?.aborted) return null;
    const timeout = deadline - Date.now();
    if (timeout <= 0) break;
    const selected = await new Promise<string | null | undefined>(resolve => {
      execFile(command.file, command.args, { env: command.env, signal, timeout, maxBuffer: 16 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          if (!error) return resolve(stdout.replace(/\r?\n$/, '') || null);
          if (signal?.aborted || command.isCancel?.(error.code, stderr)) return resolve(null);
          resolve(undefined);
        });
    });
    if (selected !== undefined) return selected;
  }
  throw new DesignError('service_unavailable', 'Could not open the system folder chooser. Enter the folder path manually.');
}
