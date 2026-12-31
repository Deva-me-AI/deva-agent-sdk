import { test } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { createPublicKey, verify } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPayoutKey, loadPayoutKey, signerFromSeed } from "../dist/esm/node.js";
import { base58Decode } from "../dist/esm/payout/base58.js";

const posix = process.platform !== "win32";
const scratch = () => mkdtempSync(path.join(tmpdir(), "payout-key-"));

test("a seed gives the RFC 8032 public key and signatures that verify", () => {
  const seed = Uint8Array.from(Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex"));
  const signer = signerFromSeed(seed);
  assert.equal(Buffer.from(base58Decode(signer.publicKey)!).toString("hex"), "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
  const message = new Uint8Array([1, 2, 3]);
  const signature = signer.sign(message) as Uint8Array;
  assert.equal(signature.length, 64);
  const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(base58Decode(signer.publicKey)!)]), format: "der", type: "spki" });
  assert.equal(verify(null, Buffer.from(message), key, Buffer.from(signature)), true);
  assert.throws(() => signerFromSeed(new Uint8Array(31)), (error: any) => error.code === "invalid_signer");
});

test("createPayoutKey makes a 0600 file in a 0700 folder in the scripts' hex format, and load returns the same signer", () => {
  const file = path.join(scratch(), "nested", ".deva", "payout.key");
  const created = createPayoutKey({ path: file });
  assert.equal(created.path, file);
  assert.match(created.warning, /Back up/);
  assert.match(readFileSync(file, "ascii"), /^[0-9a-f]{64}$/);
  if (posix) {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
  assert.deepEqual(readdirSync(path.dirname(file)), ["payout.key"], "no temporary file is left behind");
  assert.equal(loadPayoutKey({ path: file }).publicKey, created.signer.publicKey);
});

test("load accepts the key file the Python scripts write, with or without a newline", () => {
  const dir = scratch();
  const hex = "11".repeat(32);
  for (const [name, text] of [["a", hex], ["b", `${hex}\n`]] as const) {
    const file = path.join(dir, name);
    writeFileSync(file, text, { mode: 0o600 });
    assert.equal(loadPayoutKey({ path: file }).publicKey, signerFromSeed(new Uint8Array(32).fill(0x11)).publicKey);
  }
});

test("an existing key file is never replaced", () => {
  const file = path.join(scratch(), "payout.key");
  const first = createPayoutKey({ path: file });
  const before = readFileSync(file, "ascii");
  assert.throws(() => createPayoutKey({ path: file }), (error: any) => error.code === "key_file_exists");
  assert.equal(readFileSync(file, "ascii"), before);
  assert.equal(loadPayoutKey({ path: file }).publicKey, first.signer.publicKey);

  // Anything at the path counts, including an empty file and a link to nowhere.
  const empty = path.join(scratch(), "empty.key");
  writeFileSync(empty, "", { mode: 0o600 });
  assert.throws(() => createPayoutKey({ path: empty }), (error: any) => error.code === "key_file_exists");
  assert.equal(readFileSync(empty, "ascii"), "");
  if (posix) {
    const dangling = path.join(scratch(), "dangling.key");
    symlinkSync(path.join(scratch(), "nowhere"), dangling);
    assert.throws(() => createPayoutKey({ path: dangling }), (error: any) => error.code === "key_file_exists");
  }
});

test("load throws for a missing, invalid or truncated file", () => {
  const dir = scratch();
  assert.throws(() => loadPayoutKey({ path: path.join(dir, "missing") }), (error: any) => error.code === "key_file_missing");
  for (const [name, text] of [["empty", ""], ["short", "ab".repeat(31)], ["long", "ab".repeat(33)], ["notHex", "zz".repeat(32)], ["bytes", "\u0000ÿ".repeat(32)]] as const) {
    const file = path.join(dir, name);
    writeFileSync(file, text, { mode: 0o600 });
    assert.throws(() => loadPayoutKey({ path: file }), (error: any) => error.code === "key_file_invalid", name);
  }
});

test("load refuses a symbolic link, even to a good key", { skip: !posix }, () => {
  const dir = scratch();
  const real = path.join(dir, "real.key");
  createPayoutKey({ path: real });
  const link = path.join(dir, "link.key");
  symlinkSync(real, link);
  assert.throws(() => loadPayoutKey({ path: link }), (error: any) => error.code === "key_file_symlink");
});

test("load refuses a file readable by others and a folder others can write", { skip: !posix }, () => {
  const file = path.join(scratch(), "payout.key");
  createPayoutKey({ path: file });
  for (const mode of [0o640, 0o604, 0o644, 0o660, 0o666, 0o777]) {
    chmodSync(file, mode);
    assert.throws(() => loadPayoutKey({ path: file }), (error: any) => error.code === "key_file_insecure", mode.toString(8));
  }
  chmodSync(file, 0o600);
  loadPayoutKey({ path: file });
  chmodSync(path.dirname(file), 0o777);
  assert.throws(() => loadPayoutKey({ path: file }), (error: any) => error.code === "key_file_insecure");
  chmodSync(path.dirname(file), 0o700);
});

test("load refuses a folder in place of a file", () => {
  const dir = scratch();
  mkdirSync(path.join(dir, "payout.key"));
  assert.throws(() => loadPayoutKey({ path: path.join(dir, "payout.key") }), (error: any) => error instanceof Error);
});

test("two simultaneous creates: exactly one wins and the key on disk is the winner's", async () => {
  const dir = scratch();
  const file = path.join(dir, "race", "payout.key");
  const gate = path.join(dir, "go");
  const script = `
    const { createPayoutKey } = await import(${JSON.stringify(new URL("../dist/esm/node.js", import.meta.url).href)});
    const fs = await import("node:fs");
    while (!fs.existsSync(${JSON.stringify(gate)})) {}
    try {
      const made = createPayoutKey({ path: ${JSON.stringify(file)} });
      console.log(JSON.stringify({ ok: true, publicKey: made.signer.publicKey }));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, code: error.code }));
    }
  `;
  const run = () =>
    new Promise<{ ok: boolean; publicKey?: string; code?: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script]);
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.on("error", reject);
      child.on("close", () => resolve(JSON.parse(out.trim().split("\n").pop()!)));
    });
  const racers = Array.from({ length: 6 }, run);
  await new Promise((resolve) => setTimeout(resolve, 500));
  writeFileSync(gate, "go");
  const results = await Promise.all(racers);

  const winners = results.filter((r) => r.ok);
  assert.equal(winners.length, 1, JSON.stringify(results));
  assert.ok(results.filter((r) => !r.ok).every((r) => r.code === "key_file_exists"));
  assert.equal(loadPayoutKey({ path: file }).publicKey, winners[0]!.publicKey);
  assert.deepEqual(readdirSync(path.dirname(file)), ["payout.key"]);
  assert.ok(existsSync(file));
});

test("a folder that already exists is not re-permissioned, and one others can write to is refused", { skip: !posix }, () => {
  const shared = scratch();
  chmodSync(shared, 0o755);
  createPayoutKey({ path: path.join(shared, "payout.key") });
  assert.equal(statSync(shared).mode & 0o777, 0o755, "an existing folder keeps its mode");

  const open = scratch();
  chmodSync(open, 0o777);
  assert.throws(() => createPayoutKey({ path: path.join(open, "payout.key") }), (error: any) => error.code === "key_file_unsafe_path");
  assert.equal(existsSync(path.join(open, "payout.key")), false);
  chmodSync(open, 0o700);

  const home = scratch();
  const deva = path.join(home, ".deva");
  mkdirSync(deva, { mode: 0o755 });
  chmodSync(deva, 0o755);
  createPayoutKey({ path: path.join(deva, "payout.key") });
  assert.equal(statSync(deva).mode & 0o777, 0o700, "the default .deva folder is tightened");
});

test("without hard links creation fails cleanly", () => {
  const file = path.join(scratch(), "payout.key");
  const original = fs.linkSync;
  fs.linkSync = (() => {
    throw Object.assign(new Error("not supported"), { code: "EPERM" });
  }) as typeof fs.linkSync;
  syncBuiltinESMExports();
  try {
    assert.throws(() => createPayoutKey({ path: file }), { code: "key_file_unwritable", message: /hard links/ });
    assert.deepEqual(readdirSync(path.dirname(file)), []);
  } finally {
    fs.linkSync = original;
    syncBuiltinESMExports();
  }
});

test("key rejects high bits and symlinked folders", { skip: !posix }, () => {
  const dir = scratch();
  const file = path.join(dir, "key");
  writeFileSync(file, Buffer.alloc(64, 0xb1), { mode: 0o600 });
  assert.throws(() => loadPayoutKey({ path: file }), { code: "key_file_invalid" });
  const link = path.join(scratch(), ".deva");
  symlinkSync(dir, link);
  assert.throws(() => createPayoutKey({ path: path.join(link, "new") }), { code: "key_file_unsafe_path" });
});

test("key refuses non-files before open, checks writes and syncs the folder", { skip: !posix }, t => {
  const dir = scratch();
  const file = path.join(dir, "key");
  const open = t.mock.method(fs, "openSync");
  const write = t.mock.method(fs, "writeSync", () => 1, { times: 1 });
  const sync = fs.fsyncSync;
  let synced = false;
  t.mock.method(fs, "fsyncSync", fd => {
    synced ||= fs.fstatSync(fd).isDirectory();
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => loadPayoutKey({ path: dir }));
    assert.equal(open.mock.callCount(), 0);
    assert.throws(() => createPayoutKey({ path: file }), { code: "key_file_unwritable" });
    assert.equal(write.mock.callCount(), 1);
    write.mock.restore();
    syncBuiltinESMExports();
    createPayoutKey({ path: file });
    assert.ok(synced);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const separator of ["//", "/./"]) {
  for (const operation of [loadPayoutKey, createPayoutKey]) {
    test(operation.name + " rejects symlinked folder with " + separator, { skip: !posix }, () => {
      const dir = scratch();
      const link = path.join(scratch(), ".deva");
      symlinkSync(dir, link);
      if (operation === loadPayoutKey) createPayoutKey({ path: path.join(dir, "payout.key") });
      assert.throws(() => operation({ path: link + separator + "payout.key" }), { code: "key_file_unsafe_path" });
    });
  }
}

for (const code of ["EINVAL", "ENOTSUP", "EIO"]) {
  test("folder sync after key creation handles " + code, { skip: !posix }, () => {
    const file = path.join(scratch(), "key");
    const sync = fs.fsyncSync;
    fs.fsyncSync = fd => {
      if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error(code), { code });
      sync(fd);
    };
    syncBuiltinESMExports();
    try {
      const create = () => createPayoutKey({ path: file });
      if (code === "EIO") {
        assert.throws(create, (error: any) => error.name === "PayoutError" && error.message.includes(file) && /created.*back up/i.test(error.message));
      } else assert.equal(create().path, file);
      assert.ok(loadPayoutKey({ path: file }).publicKey);
    } finally {
      fs.fsyncSync = sync;
      syncBuiltinESMExports();
    }
  });
}

test("temporary key failures report unwritable files and leftover keys", () => {
  for (const method of ["openSync", "writeSync", "fsyncSync", "unlinkSync"] as const) {
    const file = path.join(scratch(), "key");
    const original = fs[method];
    try {
      fs[method] = () => { throw new Error("disk error"); };
      syncBuiltinESMExports();
      assert.throws(() => createPayoutKey({ path: file }), (error: any) => {
        assert.equal(error.code, "key_file_unwritable");
        if (method === "unlinkSync") {
          assert.match(error.message, /was created/);
          assert.match(error.message, /Back up this key now\./);
          assert.match(error.message, /delete/i);
          const temp = readdirSync(path.dirname(file)).find(name => name.endsWith(".tmp"));
          assert.ok(temp && error.message.includes(path.join(path.dirname(file), temp)));
        }
        return true;
      });
    } finally {
      fs[method] = original;
      syncBuiltinESMExports();
      fs.rmSync(path.dirname(file), { recursive: true });
    }
  }
});

test("restrictive umask still produces a readable 0600 key", { skip: !posix }, () => {
  const file = path.join(scratch(), "key");
  const previous = process.umask(0o777);
  try {
    const created = createPayoutKey({ path: file });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(loadPayoutKey({ path: file }).publicKey, created.signer.publicKey);
  } finally {
    process.umask(previous);
  }
});
