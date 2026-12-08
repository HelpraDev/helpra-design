import path from 'node:path';
import koffi from 'koffi';
import type { EntryIdentity } from './preview-cache-fs.js';
import type { PreviewDeleteRequest } from './preview-delete-backend.js';

const backupSemantics = 0x02000000;
const openReparsePoint = 0x00200000;
const readAttributes = 0x80;
const synchronize = 0x100000;
const deleteAccess = 0x10000;
const shareAll = 7;
const directoryAttribute = 0x10;
const reparseAttribute = 0x400;
const ntfsOnly = 'Windows preview deletion requires a verified local NTFS volume';

export function windowsFileIdentity(info: Buffer): string {
 if (info.length !== 24 || !info.subarray(8).some(byte => byte !== 0)) throw new Error('Windows FileIdInfo is unavailable');
 return info.toString('hex');
}

export function verifyWindowsFileIdentity(info: Buffer, expected: string): void {
 if (windowsFileIdentity(info) !== expected) throw new Error('Windows 128-bit file identity changed');
}

export function verifyWindowsFilesystem(type: string): void {
 if (type !== 'NTFS') throw new Error(ntfsOnly);
}

export function windowsDeletion() {
 const kernel = koffi.load('kernel32.dll');
 const nt = koffi.load('ntdll.dll');
 const unicode = koffi.struct({ length: 'uint16', capacity: 'uint16', buffer: 'void *' });
 const attributes = koffi.struct({
  length: 'uint32', root: 'void *', name: koffi.pointer(unicode), attributes: 'uint32',
  security: 'void *', qos: 'void *',
 });
 const createFile = kernel.func('void * __stdcall CreateFileW(const str16 path, uint32 access, uint32 share, void *security, uint32 disposition, uint32 flags, void *template)');
 const openAt = nt.func('__stdcall', 'NtCreateFile', 'int32', [
  koffi.out(koffi.pointer('void', 2)), 'uint32', koffi.pointer(attributes), 'void *', 'void *',
  'uint32', 'uint32', 'uint32', 'uint32', 'void *', 'uint32',
 ]);
 const dosError = nt.func('uint32 __stdcall RtlNtStatusToDosError(int32 status)');
 const lastError = kernel.func('uint32 __stdcall GetLastError()');
 const close = kernel.func('int __stdcall CloseHandle(void *handle)');
 const getInfo = kernel.func('int __stdcall GetFileInformationByHandleEx(void *handle, int kind, void *info, uint32 size)');
 const setInfo = kernel.func('int __stdcall SetFileInformationByHandle(void *handle, int kind, void *info, uint32 size)');
 const filesystem = kernel.func('int __stdcall GetVolumeInformationByHandleW(void *handle, void *name, uint32 nameSize, void *serial, void *component, void *flags, void *type, uint32 typeSize)');
 const driveType = kernel.func('uint32 __stdcall GetDriveTypeW(const str16 root)');
 const winError = (number: number) => Object.assign(new Error('Windows handle-relative operation failed (' + number + ')'), {
  code: number === 2 || number === 3 ? 'ENOENT' : number === 5 ? 'EACCES' : number === 32 ? 'EBUSY' : undefined,
 });
 const relative = (parent: unknown, name: string, isDirectory: boolean, removing = false): unknown => {
  const buffer = Buffer.from(name + '\0', 'utf16le');
  const handle: unknown[] = [null];
  const result: number = openAt(handle, readAttributes | synchronize | (removing ? deleteAccess : 0), {
   length: koffi.sizeof(attributes), root: parent, name: { length: buffer.length - 2, capacity: buffer.length, buffer },
   attributes: 0, security: null, qos: null,
  }, Buffer.alloc(16), null, 0, shareAll, 1,
  openReparsePoint | 0x4000 | 0x20 | (isDirectory ? 1 : 0x40), null, 0);
  if (result < 0 || !handle[0]) throw winError(dosError(result));
  return handle[0];
 };
 const identity = (handle: unknown, directory: boolean, expected?: EntryIdentity) => {
  const basic = Buffer.alloc(40);
  const id = Buffer.alloc(24);
  if (!getInfo(handle, 0, basic, basic.length) || !getInfo(handle, 18, id, id.length)) throw winError(lastError());
  const flags = basic.readUInt32LE(32);
  if (flags & reparseAttribute || Boolean(flags & directoryAttribute) !== directory) throw new Error('Windows entry is a reparse point or changed type');
  if (expected) {
   if (String(id.readUInt32LE()) !== expected.dev || String(id.readBigUInt64LE(8)) !== expected.ino ||
       !directory && String((basic.readBigInt64LE(24) - 116444736000000000n) * 100n) !== expected.changed) {
    throw new Error('Windows entry metadata changed');
   }
   if (expected.windows) verifyWindowsFileIdentity(id, expected.windows);
  }
  return windowsFileIdentity(id);
 };
 return (job: PreviewDeleteRequest, _caller: number, remove: boolean) => {
  const root = path.win32.parse(job.parent).root;
  if (!/^[a-z]:\\$/i.test(root) || driveType(root) !== 3) throw new Error(ntfsOnly);
  const volume: unknown = createFile(root, readAttributes | synchronize, shareAll, null, 3, openReparsePoint | backupSemantics, null);
  if (!volume || koffi.address(volume) === (process.arch === 'ia32' ? 0xffffffffn : 0xffffffffffffffffn)) throw winError(lastError());
  const handles: unknown[] = [volume];
  try {
   const type = Buffer.alloc(64);
   if (!filesystem(volume, null, 0, null, null, null, type, type.length / 2)) throw winError(lastError());
   verifyWindowsFilesystem(type.toString('utf16le').split('\0')[0] ?? '');
   const volumeId = identity(volume, true).slice(0, 16);
   let parent: unknown = volume;
   for (const name of job.parent.slice(root.length).split('\\').filter(Boolean)) {
    parent = relative(parent, name, true);
    handles.push(parent);
    if (!identity(parent, true).startsWith(volumeId)) throw new Error('Windows parent volume changed');
   }
   identity(parent, true, job.parentIdentity);
   const child = relative(parent, job.name, job.directory, remove);
   handles.push(child);
   const actual = identity(child, job.directory, job.expected);
   if (!actual.startsWith(volumeId)) throw new Error('Windows child volume changed');
   if (remove && !setInfo(child, 4, Buffer.of(1), 1)) throw winError(lastError());
   return actual;
  } finally {
   for (const handle of handles.reverse()) close(handle);
  }
 };
}
