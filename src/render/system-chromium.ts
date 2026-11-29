import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';

function candidates(): string[] {
  if (process.platform === 'darwin') {
    return ['Google Chrome', 'Microsoft Edge', 'Chromium'].map(name =>
      path.join('/Applications', `${name}.app`, 'Contents', 'MacOS', name),
    );
  }
  if (process.platform === 'win32') {
    return [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
      .filter((directory): directory is string => Boolean(directory))
      .flatMap(directory => [
        path.join(directory, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(directory, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(directory, 'Chromium', 'Application', 'chrome.exe'),
      ]);
  }
  return (process.env.PATH ?? '').split(path.delimiter).filter(directory => path.isAbsolute(directory))
    .flatMap(directory => ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']
      .map(name => path.join(directory, name)));
}

export async function findSystemChromium(): Promise<string | undefined> {
  for (const executable of candidates()) {
    try { await access(executable, constants.X_OK); return executable; }
    catch { /* Look for the next installed browser. */ }
  }
  return undefined;
}
