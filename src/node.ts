/**
 * Node-only helpers for the payout key file. Import from `@deva-me/agent-sdk/node`.
 * Nothing here runs unless you call it, and nothing creates a key implicitly.
 */
import { createPrivateKey, createPublicKey, randomBytes, sign as edSign } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { base58Encode } from "./payout/base58.js";
import { PayoutError } from "./payout/errors.js";
import type { PayoutSigner } from "./payout/types.js";

export type { PayoutSigner } from "./payout/types.js";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SEED_HEX = /^[0-9a-fA-F]{64}$/;

/** The default key file, `~/.deva/payout.key`. */
export function defaultPayoutKeyPath(): string {
  return path.join(os.homedir(), ".deva", "payout.key");
}

/** Builds a signer from a 32-byte Ed25519 seed. */
export function signerFromSeed(seed: Uint8Array): PayoutSigner {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) {
    throw new PayoutError({ code: "invalid_signer", message: "An Ed25519 seed is 32 bytes." });
  }
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const publicKey = base58Encode(new Uint8Array(spki.subarray(spki.length - 32)));
  return {
    publicKey,
    sign: (bytes) => new Uint8Array(edSign(null, Buffer.from(bytes), privateKey))
  };
}

const posix = process.platform !== "win32";

function keyError(code: string, message: string, cause?: unknown): PayoutError {
  return new PayoutError({ code, message, cause });
}

/**
 * Loads the payout key. Throws if the file is missing, not a 64-character hex seed,
 * a symbolic link, not yours, or readable or writable by anyone else.
 */
export function loadPayoutKey(options: { path?: string } = {}): PayoutSigner {
  const file = options.path ?? defaultPayoutKeyPath();

  let linkInfo: fs.Stats;
  try {
    linkInfo = fs.lstatSync(file);
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    throw keyError(missing ? "key_file_missing" : "key_file_unreadable", `No usable payout key at ${file} (${missing ? "missing" : "cannot be read"}).`, error);
  }
  if (linkInfo.isSymbolicLink()) throw keyError("key_file_symlink", `${file} is a symbolic link. The payout key must be a file of your own.`);

  if (!linkInfo.isFile()) throw keyError("key_file_unreadable", file + " is not a regular file.");
  if (fs.lstatSync(path.dirname(file)).isSymbolicLink()) throw keyError("key_file_unsafe_path", "Refusing a symbolic link folder.");
  let raw: Buffer;
  let info: fs.Stats;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    info = fs.fstatSync(fd);
    if (!info.isFile()) throw keyError("key_file_unreadable", `${file} is not a regular file.`);
    raw = fs.readFileSync(fd);
  } catch (error) {
    if (error instanceof PayoutError) throw error;
    throw keyError("key_file_unreadable", `${file} cannot be read.`, error);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }

  if (posix) {
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw keyError("key_file_insecure", `${file} is not owned by you.`);
    }
    if (info.mode & 0o077) {
      throw keyError("key_file_insecure", `${file} is readable by others. Run: chmod 600 ${file}`);
    }
    const folder = fs.statSync(path.dirname(file));
    if (folder.mode & 0o022) {
      throw keyError("key_file_insecure", `The folder holding ${file} can be written by others. Keep the key in a folder only you can write to.`);
    }
  }

  const hex = raw.toString("latin1").replace(/\r?\n$/, "");
  if (!SEED_HEX.test(hex)) throw keyError("key_file_invalid", `${file} does not hold a 32-byte hex seed.`);
  return signerFromSeed(Uint8Array.from(Buffer.from(hex, "hex")));
}

function writeSeed(fd: number, seed: Uint8Array): void {
  const hex = Buffer.from(seed).toString("hex");
  if (fs.writeSync(fd, hex) !== hex.length) throw keyError("key_file_unwritable", "Incomplete key write.");
}

function writeExclusive(file: string, seed: Uint8Array): void {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw keyError("key_file_exists", `${file} already exists. It was not changed. Load it with loadPayoutKey().`);
    }
    throw keyError("key_file_unwritable", `Cannot create ${file}.`, error);
  }
  try {
    writeSeed(fd, seed);
    fs.fsyncSync(fd);
  } catch (error) {
    // Never leave an empty or partial key behind: it would block every later create.
    try {
      fs.unlinkSync(file);
    } catch {
      // Already gone.
    }
    throw keyError("key_file_unwritable", `Cannot write ${file}.`, error);
  } finally {
    fs.closeSync(fd);
  }
}

export interface CreatedPayoutKey {
  path: string;
  signer: PayoutSigner;
  /** Back this file up. Losing it loses any BIP sent to its address, permanently. */
  warning: string;
}

/**
 * Creates a new payout key and never replaces one. The folder is made 0700 and the file
 * 0600, written to a temporary file and linked into place so two simultaneous callers
 * cannot both succeed. Throws `key_file_exists` when anything is at the path.
 */
export function createPayoutKey(options: { path?: string } = {}): CreatedPayoutKey {
  const file = options.path ?? defaultPayoutKeyPath();
  const folder = path.dirname(file);

  try {
    const existed = fs.existsSync(folder);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const folderInfo = fs.lstatSync(folder);
    if (!folderInfo.isDirectory()) throw keyError("key_file_unsafe_path", `${folder} is not a folder.`);
    if (posix) {
      if (typeof process.getuid === "function" && folderInfo.uid !== process.getuid()) {
        throw keyError("key_file_unsafe_path", `${folder} is not yours.`);
      }
      // Tighten only a folder made for the key: one this call created, or the default `.deva` folder.
      // Any other existing folder is left alone, and refused if others can write to it.
      if (!existed || path.basename(folder) === ".deva") fs.chmodSync(folder, 0o700);
      else if (folderInfo.mode & 0o022) throw keyError("key_file_unsafe_path", `${folder} can be written by others. Choose another folder.`);
    }
  } catch (error) {
    if (error instanceof PayoutError) throw error;
    throw keyError("key_file_unsafe_path", `Cannot prepare ${folder}.`, error);
  }

  const seed = randomBytes(32);
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      writeSeed(fd, seed);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      // link() fails when the target exists, so an existing key is never replaced.
      fs.linkSync(temp, file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        throw keyError("key_file_exists", `${file} already exists. It was not changed. Load it with loadPayoutKey().`);
      }
      if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "ENOSYS" || code === "EMLINK") {
        // No hard links on this filesystem: O_EXCL also refuses to replace anything.
        writeExclusive(file, seed);
      } else {
        throw keyError("key_file_unwritable", `Cannot create ${file}.`, error);
      }
    }
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // The temporary name is gone or was never created.
    }
  }

  if (posix) {
    const dir = fs.openSync(folder, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  }
  return {
    path: file,
    signer: signerFromSeed(new Uint8Array(seed)),
    warning: `Back up ${file}. Losing it loses any BIP sent to its address, permanently.`
  };
}
