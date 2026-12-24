import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  makeTransferId,
  fileAAD,
  encryptFileChunk,
  decryptFileChunk,
  bytesToB64,
  b64ToBytes,
  FILE_CHUNK_SIZE,
  FILE_WINDOW,
  MAX_FILE_SIZE_BYTES,
  admitFilePacket,
  appendTransfer,
  hasFileCapacity,
  parseFileOffer,
  waitForWritableBuffer,
  FILE_BUFFER_HIGH_WATER
} from "./fileTransfer.js";

function offer(size = FILE_CHUNK_SIZE + 1) {
  return {
    transferId: makeTransferId(), size, totalChunks: Math.ceil(size / FILE_CHUNK_SIZE),
    name: "report.pdf", type: "application/pdf",
    token: bytesToB64(new Uint8Array(16)), key: bytesToB64(new Uint8Array(32)),
  };
}

it("bounds offers, aggregate storage and retained downloads", () => {
  const transfers = new Map();
  assert.ok(hasFileCapacity(transfers, MAX_FILE_SIZE_BYTES));
  assert.equal(hasFileCapacity(transfers, MAX_FILE_SIZE_BYTES, 1), false);
  transfers.set("first", offer(1));
  assert.equal(hasFileCapacity(transfers, MAX_FILE_SIZE_BYTES), false);
  for (let i = 0; i < 3; i++) transfers.set(i, offer(1));
  assert.equal(hasFileCapacity(transfers, 1), false);
  transfers.delete("first");
  assert.ok(hasFileCapacity(transfers, 1));
});

it("validates offer metadata and keeps acceptance and write state local", () => {
  const valid = offer();
  for (const invalid of [
    { transferId: "id" }, { token: "" }, { key: valid.token }, { totalChunks: 1 },
    { size: MAX_FILE_SIZE_BYTES + 1 }, { name: "x".repeat(256) }, { type: {} },
  ]) assert.throws(() => parseFileOffer({ ...valid, ...invalid }));
  const parsed = parseFileOffer({ ...valid, name: "a/b", accepted: true, writable: {}, nextIndex: 20 });
  assert.equal(parsed.name, "a_b");
  assert.equal(parsed.accepted, undefined);
  assert.equal(parsed.writable, undefined);
  assert.equal(parsed.nextIndex, 0);
});

function receiver(size, window) {
  const transfer = parseFileOffer(offer(size));
  const { transferId, token, totalChunks } = transfer;
  const send = packet => admitFilePacket(transfer, { transferId, ...packet });
  const auth = { type: "file_auth", token };
  const start = { type: "file_start", size, totalChunks, window };
  assert.throws(() => send(start));
  assert.throws(() => send({ ...auth, token: "wrong" }));
  send(auth);
  assert.throws(() => send(auth));
  send(start);
  assert.throws(() => send(start));
  return { transfer, send };
}

it("checks chunk index, exact IV, ciphertext and final length before queueing", () => {
  const { send } = receiver(FILE_CHUNK_SIZE + 1);
  const chunk = { type: "file_chunk", index: 0, iv: new ArrayBuffer(12), ciphertext: new ArrayBuffer(FILE_CHUNK_SIZE + 16) };
  for (const invalid of [
    { index: 1 }, { iv: new ArrayBuffer(13) }, { ciphertext: new ArrayBuffer(FILE_CHUNK_SIZE + 17) },
    { ciphertext: new ArrayBuffer(16) }, { type: "file_end" }, { transferId: makeTransferId() },
  ]) assert.throws(() => send({ ...chunk, ...invalid }));
  send(chunk);
  assert.throws(() => send(chunk));
  assert.throws(() => send({ ...chunk, index: 1 }));
  send({ ...chunk, index: 1, ciphertext: new ArrayBuffer(17) });
  send({ type: "file_end" });
  assert.throws(() => send({ type: "file_end" }));
});

it("bounds pending writes for both negotiated and legacy transfers", () => {
  for (const window of [FILE_WINDOW, undefined]) {
    const limit = window ?? 256;
    const { transfer, send } = receiver((limit + 1) * FILE_CHUNK_SIZE, window);
    const chunk = { type: "file_chunk", iv: new ArrayBuffer(12), ciphertext: new ArrayBuffer(FILE_CHUNK_SIZE + 16) };
    for (let index = 0; index < limit; index++) send({ ...chunk, index });
    assert.throws(() => send({ ...chunk, index: limit }));
    transfer.nextIndex = limit;
    send({ ...chunk, index: limit });
  }
});

it("evicts completed rows without hiding active transfers", () => {
  let rows = [{ transferId: "active", status: "sending" }];
  for (let i = 0; i < 100; i++) rows = appendTransfer(rows, { transferId: String(i), status: "failed" });
  assert.equal(rows.length, 32);
  assert.equal(rows[0].transferId, "active");
});

describe("makeTransferId", () => {
  it("generates a valid URL-safe transfer ID", () => {
    const id = makeTransferId();
    assert.equal(typeof id, "string");
    assert.equal(id.length, 24);
    assert.match(id, /^[A-Za-z0-9_-]+$/);
  });

  it("generates distinct transfer IDs across calls", () => {
    const ids = new Set();
    for (let i = 0; i < 50; i++) {
      ids.add(makeTransferId());
    }
    assert.equal(ids.size, 50);
  });
});

describe("fileAAD", () => {
  it("produces a Uint8Array containing encoded metadata", () => {
    const transferId = "test-transfer-id";
    const aad = fileAAD(transferId, 0, 5);
    assert.ok(aad instanceof Uint8Array);

    const decoded = JSON.parse(new TextDecoder().decode(aad));
    assert.deepEqual(decoded, {
      v: 1,
      transferId: "test-transfer-id",
      index: 0,
      totalChunks: 5
    });
  });

  it("produces distinct AAD for different chunk indices or transfer IDs", () => {
    const aad1 = fileAAD("transfer-1", 0, 3);
    const aad2 = fileAAD("transfer-1", 1, 3);
    const aad3 = fileAAD("transfer-2", 0, 3);
    assert.notDeepEqual(aad1, aad2);
    assert.notDeepEqual(aad1, aad3);
  });
});

describe("encryptFileChunk", () => {
  it("encrypts plaintext and returns iv and ciphertext", async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const plaintext = new TextEncoder().encode("Hello, secure file transfer!");
    const aad = fileAAD("transfer-abc", 0, 1);

    const { iv, ciphertext } = await encryptFileChunk(keyBytes, plaintext, aad);

    assert.ok(iv instanceof ArrayBuffer);
    assert.equal(iv.byteLength, 12);
    assert.ok(ciphertext instanceof ArrayBuffer);
    assert.equal(ciphertext.byteLength, plaintext.byteLength + 16);
    assert.notDeepEqual(new Uint8Array(ciphertext), plaintext);
  });

  it("produces unique IVs and ciphertexts for identical plaintext", async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const plaintext = new TextEncoder().encode("Identical content");
    const aad = fileAAD("transfer-abc", 0, 1);

    const enc1 = await encryptFileChunk(keyBytes, plaintext, aad);
    const enc2 = await encryptFileChunk(keyBytes, plaintext, aad);

    assert.notDeepEqual(new Uint8Array(enc1.iv), new Uint8Array(enc2.iv));
    assert.notDeepEqual(new Uint8Array(enc1.ciphertext), new Uint8Array(enc2.ciphertext));
  });
});

describe("decryptFileChunk", () => {
  it("decrypts ciphertext back to original plaintext with authentic AAD", async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const originalText = "Test file chunk payload content";
    const plaintext = new TextEncoder().encode(originalText);
    const aad = fileAAD("transfer-xyz", 2, 10);

    const { iv, ciphertext } = await encryptFileChunk(keyBytes, plaintext, aad);
    const decryptedBuffer = await decryptFileChunk(keyBytes, iv, ciphertext, aad);

    assert.ok(decryptedBuffer instanceof ArrayBuffer);
    const decryptedText = new TextDecoder().decode(decryptedBuffer);
    assert.equal(decryptedText, originalText);
  });

  it("successfully handles full FILE_CHUNK_SIZE (16KB) binary payload", async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const chunkData = crypto.getRandomValues(new Uint8Array(FILE_CHUNK_SIZE));
    const aad = fileAAD("transfer-16k", 0, 1);

    const { iv, ciphertext } = await encryptFileChunk(keyBytes, chunkData, aad);
    const decryptedBuffer = await decryptFileChunk(keyBytes, iv, ciphertext, aad);

    assert.deepEqual(new Uint8Array(decryptedBuffer), chunkData);
  });

  it("fails decryption when AAD is tampered (different index)", async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const plaintext = new TextEncoder().encode("Critical chunk data");
    const authenticAAD = fileAAD("transfer-safe", 0, 5);
    const tamperedAAD = fileAAD("transfer-safe", 1, 5);

    const { iv, ciphertext } = await encryptFileChunk(keyBytes, plaintext, authenticAAD);

    await assert.rejects(
      async () => {
        await decryptFileChunk(keyBytes, iv, ciphertext, tamperedAAD);
      },
      (err) => err instanceof Error
    );
  });

  it("fails decryption when AAD is tampered (different transferId)", async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const plaintext = new TextEncoder().encode("Critical chunk data");
    const authenticAAD = fileAAD("transfer-alpha", 0, 5);
    const tamperedAAD = fileAAD("transfer-bravo", 0, 5);

    const { iv, ciphertext } = await encryptFileChunk(keyBytes, plaintext, authenticAAD);

    await assert.rejects(
      async () => {
        await decryptFileChunk(keyBytes, iv, ciphertext, tamperedAAD);
      },
      (err) => err instanceof Error
    );
  });

  it("fails decryption when AAD payload bytes are corrupted", async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const plaintext = new TextEncoder().encode("Data to protect");
    const authenticAAD = fileAAD("transfer-corrupt", 0, 2);
    const tamperedAAD = new Uint8Array(authenticAAD);
    tamperedAAD[tamperedAAD.length - 1] ^= 0xff;

    const { iv, ciphertext } = await encryptFileChunk(keyBytes, plaintext, authenticAAD);

    await assert.rejects(
      async () => {
        await decryptFileChunk(keyBytes, iv, ciphertext, tamperedAAD);
      },
      (err) => err instanceof Error
    );
  });

  it("fails decryption when ciphertext is tampered", async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const plaintext = new TextEncoder().encode("Tamper-evident data");
    const aad = fileAAD("transfer-tamper", 0, 1);

    const { iv, ciphertext } = await encryptFileChunk(keyBytes, plaintext, aad);
    const tamperedCiphertext = new Uint8Array(ciphertext);
    tamperedCiphertext[0] ^= 0x01;

    await assert.rejects(
      async () => {
        await decryptFileChunk(keyBytes, iv, tamperedCiphertext.buffer, aad);
      },
      (err) => err instanceof Error
    );
  });

  it("fails decryption with wrong key", async () => {
    const keyBytes1 = crypto.getRandomValues(new Uint8Array(32));
    const keyBytes2 = crypto.getRandomValues(new Uint8Array(32));
    const plaintext = new TextEncoder().encode("Secret message");
    const aad = fileAAD("transfer-wrong-key", 0, 1);

    const { iv, ciphertext } = await encryptFileChunk(keyBytes1, plaintext, aad);

    await assert.rejects(
      async () => {
        await decryptFileChunk(keyBytes2, iv, ciphertext, aad);
      },
      (err) => err instanceof Error
    );
  });

  it("supports Uint8Array view buffers for iv and ciphertext", async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const originalText = "Buffer view compatibility check";
    const plaintext = new TextEncoder().encode(originalText);
    const aad = fileAAD("transfer-views", 0, 1);

    const { iv, ciphertext } = await encryptFileChunk(keyBytes, plaintext, aad);
    const ivView = new Uint8Array(iv);
    const ciphertextView = new Uint8Array(ciphertext);

    const decryptedBuffer = await decryptFileChunk(keyBytes, ivView, ciphertextView, aad);
    assert.equal(new TextDecoder().decode(decryptedBuffer), originalText);
  });
});

describe("bytesToB64 and b64ToBytes", () => {
  it("round-trips arbitrary byte sequences", () => {
    const sampleBytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    const b64 = bytesToB64(sampleBytes);
    const restored = b64ToBytes(b64);
    assert.deepEqual(restored, sampleBytes);
  });
});

describe("waitForWritableBuffer", () => {
  it("resolves immediately if dataChannel is null or bufferedAmount <= HIGH_WATER", async () => {
    await assert.doesNotReject(async () => {
      await waitForWritableBuffer(null);
      await waitForWritableBuffer(undefined);
      await waitForWritableBuffer({ bufferedAmount: 0 });
      await waitForWritableBuffer({ bufferedAmount: FILE_BUFFER_HIGH_WATER });
    });
  });

  it("waits for bufferedamountlow event when buffer exceeds high water", async () => {
    class MockDataChannel extends EventTarget {
      constructor() {
        super();
        this.bufferedAmount = FILE_BUFFER_HIGH_WATER + 1000;
        this.bufferedAmountLowThreshold = 0;
      }
    }

    const mock = new MockDataChannel();
    let resolved = false;

    const waitPromise = waitForWritableBuffer(mock).then(() => {
      resolved = true;
    });

    assert.equal(resolved, false);
    assert.equal(mock.bufferedAmountLowThreshold, 256 * 1024);

    mock.bufferedAmount = 100;
    mock.dispatchEvent(new Event("bufferedamountlow"));

    await waitPromise;
    assert.equal(resolved, true);
  });

  it("rejects if dataChannel fires close or error while waiting", async () => {
    class MockDataChannel extends EventTarget {
      constructor() {
        super();
        this.bufferedAmount = FILE_BUFFER_HIGH_WATER + 1000;
      }
    }

    const mock = new MockDataChannel();
    const waitPromise = waitForWritableBuffer(mock);

    mock.dispatchEvent(new Event("close"));

    await assert.rejects(
      async () => await waitPromise,
      (err) => err.message === "File connection closed"
    );
  });
});

describe("in-memory multi-chunk transfer and blob reconstruction", () => {
  it("streams and reconstructs binary file across multiple chunks", async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(32));
    const transferId = makeTransferId();

    // 40 KB file across 3 chunks (16KB, 16KB, 8KB)
    const originalFileBytes = crypto.getRandomValues(new Uint8Array(40 * 1024));
    const totalChunks = Math.ceil(originalFileBytes.byteLength / FILE_CHUNK_SIZE);
    assert.equal(totalChunks, 3);

    // Sender encrypts chunks
    const encryptedPackets = [];
    for (let index = 0; index < totalChunks; index++) {
      const start = index * FILE_CHUNK_SIZE;
      const end = Math.min(start + FILE_CHUNK_SIZE, originalFileBytes.byteLength);
      const plaintext = originalFileBytes.subarray(start, end);
      const aad = fileAAD(transferId, index, totalChunks);
      const { iv, ciphertext } = await encryptFileChunk(keyBytes, plaintext, aad);
      encryptedPackets.push({ index, iv, ciphertext });
    }

    // Receiver decrypts and collects into in-memory chunks
    const receivedChunks = [];
    let receivedBytes = 0;
    for (const packet of encryptedPackets) {
      const aad = fileAAD(transferId, packet.index, totalChunks);
      const plaintext = await decryptFileChunk(keyBytes, packet.iv, packet.ciphertext, aad);
      receivedChunks.push(plaintext);
      receivedBytes += plaintext.byteLength;
    }

    assert.equal(receivedBytes, originalFileBytes.byteLength);

    // Reconstruct via Blob
    const blob = new Blob(receivedChunks, { type: "application/octet-stream" });
    const reconstructedBuffer = await blob.arrayBuffer();
    assert.deepEqual(new Uint8Array(reconstructedBuffer), originalFileBytes);
  });
});

