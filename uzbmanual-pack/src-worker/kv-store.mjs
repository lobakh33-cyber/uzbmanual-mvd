// ── KV-хранилище (замена @vercel/blob на Cloudflare KV) ───────────────────
// KV_FILES — бинарные реквизиты (jpg/pdf), KV — JSON-записи.
// Префикс z: — пространство ключей.

const PREFIX = "z:";

export function kvKey(key) {
  return `${PREFIX}${key}`;
}

export class KVStore {
  constructor({ kv, kvFiles }) {
    this.kv = kv;
    this.kvFiles = kvFiles;
  }

  async get(key) {
    const value = await this.kv.get(kvKey(key), "json");
    return value ?? null;
  }

  async put(key, data) {
    await this.kv.put(kvKey(key), JSON.stringify(data));
  }

  async delete(key) {
    await this.kv.delete(kvKey(key));
  }

  // read-modify-write для инвойсов (аналог blobRecords.update)
  async update(key, mutator) {
    const current = await this.get(key);
    if (current == null) return null;
    const updated = mutator(current);
    await this.put(key, updated);
    return updated;
  }

  async countKeys(prefix) {
    const list = await this.kv.list({ prefix: kvKey(prefix) });
    return list.keys.length;
  }

  // ── Бинарные файлы (реквизиты) ──
  async putFile(name, buffer, contentType) {
    const bytes = new Uint8Array(buffer);
    await this.kvFiles.put(kvKey(name), bytes.buffer, { type: contentType });
  }

  async getFile(name) {
    const value = await this.kvFiles.get(kvKey(name), "arrayBuffer");
    return value ? new Uint8Array(value) : null;
  }
}
