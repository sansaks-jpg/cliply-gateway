import fs from "fs";
import path from "path";

export class LocalKV {
  private filepath: string;
  private data: Record<string, string>;

  constructor(filepath = "./kv.json") {
    this.filepath = path.resolve(filepath);
    this.data = {};
    this.load();
  }

  private load() {
    try {
      if (fs.existsSync(this.filepath)) {
        this.data = JSON.parse(fs.readFileSync(this.filepath, "utf8"));
      }
    } catch (e) {
      console.error("Failed to load local KV:", e);
    }
  }

  private save() {
    try {
      fs.writeFileSync(this.filepath, JSON.stringify(this.data, null, 2), "utf8");
    } catch (e) {
      console.error("Failed to save local KV:", e);
    }
  }

  async get(key: string): Promise<string | null> {
    this.load();
    const entry = this.data[key];
    if (!entry) return null;

    try {
      const parsed = JSON.parse(entry);
      if (parsed && typeof parsed === "object" && parsed._expiresAt) {
        if (Date.now() > parsed._expiresAt) {
          delete this.data[key];
          this.save();
          return null;
        }
        return JSON.stringify(parsed.val);
      }
    } catch {}

    return entry;
  }

  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    this.load();
    if (options?.expirationTtl) {
      const entry = {
        val: JSON.parse(value),
        _expiresAt: Date.now() + options.expirationTtl * 1000
      };
      this.data[key] = JSON.stringify(entry);
    } else {
      this.data[key] = value;
    }
    this.save();
  }

  async delete(key: string): Promise<void> {
    this.load();
    delete this.data[key];
    this.save();
  }

  async list(options?: { prefix?: string; limit?: number }): Promise<{ keys: Array<{ name: string }> }> {
    this.load();
    let keys = Object.keys(this.data).map(name => ({ name }));
    if (options?.prefix) {
      keys = keys.filter(k => k.name.startsWith(options.prefix!));
    }
    const validKeys = [];
    for (const k of keys) {
      const val = await this.get(k.name);
      if (val !== null) {
        validKeys.push(k);
      }
    }
    if (options?.limit) {
      return { keys: validKeys.slice(0, options.limit) };
    }
    return { keys: validKeys };
  }
}
