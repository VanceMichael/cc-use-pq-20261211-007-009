import {randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {open, readFile, rename, unlink} from 'node:fs/promises';
import {dirname} from 'node:path';
import {FormatError} from '../wire/bytes.js';
import {Checkpoint} from './checkpoint.js';
import {DispatchBook} from './dispatch.js';
import {validateDeclaration} from '../wire/export.js';
import {IntakeService} from './service.js';

const MAX_JOURNAL_BYTES = 20 * 1024 * 1024;
const MAX_BOOK_BYTES = 4 * 1024 * 1024;

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export async function readDesk(file: string): Promise<IntakeService> {
  let input;
  try {
    input = await open(file, 'r');
  } catch (error) {
    if (missing(error)) return new IntakeService();
    throw error;
  }
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.size > MAX_JOURNAL_BYTES) {
      throw new FormatError('file-limit', 'ledger is not a regular file within the 20 MiB limit');
    }
    return new IntakeService(Checkpoint.parse(await input.readFile('utf8')));
  } finally {
    await input.close();
  }
}

async function replaceFileAtomic(file: string, text: string): Promise<void> {
  const temporary = file + '.' + randomUUID() + '.tmp';
  const output = await open(temporary, 'wx', 0o600);
  try {
    try {
      await output.writeFile(text);
      await output.sync();
    } finally {
      await output.close();
    }
    await rename(temporary, file);
    const directory = await open(dirname(file), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temporary).catch(error => {
      if (!missing(error)) throw error;
    });
  }
}

async function replaceDesk(file: string, service: IntakeService): Promise<void> {
  const text = service.serialize();
  if (Buffer.byteLength(text) > MAX_JOURNAL_BYTES) throw new FormatError('file-limit', 'ledger would exceed 20 MiB');
  await replaceFileAtomic(file, text);
}

async function withDeskLock<T>(file: string, action: () => Promise<T>): Promise<T> {
  const lockFile = file + '.lock';
  let lock;
  try {
    lock = await open(lockFile, 'wx', 0o600);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new FormatError('busy', 'ledger is reserved by another intake process');
    }
    throw error;
  }
  try {
    await lock.writeFile(String(process.pid) + '\n');
    return await action();
  } finally {
    await lock.close();
    await unlink(lockFile);
  }
}

export async function receiveExport(file: string, exportFile: string, declarationFile?: string) {
  const declaration = declarationFile ? validateDeclaration(JSON.parse(await readFile(declarationFile, 'utf8'))) : undefined;
  return withDeskLock(file, async () => {
    const service = await readDesk(file);
    const report = await service.ingest(createReadStream(exportFile), declaration);
    await replaceDesk(file, service);
    return {report, summary: service.summary()};
  });
}

export async function readBook(ledgerFile: string): Promise<DispatchBook> {
  const file = ledgerFile + '.book';
  let input;
  try {
    input = await open(file, 'r');
  } catch (error) {
    if (missing(error)) return new DispatchBook();
    throw error;
  }
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.size > MAX_BOOK_BYTES) {
      throw new FormatError('file-limit', 'dispatch book is not a regular file within the 4 MiB limit');
    }
    return DispatchBook.parse(await input.readFile('utf8'));
  } finally {
    await input.close();
  }
}

async function replaceBook(ledgerFile: string, book: DispatchBook): Promise<void> {
  const text = book.serialize();
  if (Buffer.byteLength(text) > MAX_BOOK_BYTES) {
    throw new FormatError('file-limit', 'dispatch book would exceed 4 MiB');
  }
  await replaceFileAtomic(ledgerFile + '.book', text);
}

export async function mutateDispatch<T>(ledgerFile: string,
                                        action: (service: IntakeService, book: DispatchBook) => T): Promise<T> {
  return withDeskLock(ledgerFile, async () => {
    const service = await readDesk(ledgerFile);
    const book = await readBook(ledgerFile);
    const result = action(service, book);
    await replaceBook(ledgerFile, book);
    return result;
  });
}

export async function readDispatch<T>(ledgerFile: string,
                                      action: (service: IntakeService, book: DispatchBook) => T): Promise<T> {
  return action(await readDesk(ledgerFile), await readBook(ledgerFile));
}

export async function readReceiptFile(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}
