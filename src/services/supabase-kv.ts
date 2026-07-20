export class SupabaseKV {
  private url: string;
  private key: string;

  constructor(url: string, key: string) {
    this.url = url.replace(/\/+$/, "");
    this.key = key;
  }

  private getHeaders() {
    return {
      "apikey": this.key,
      "Authorization": `Bearer ${this.key}`,
      "Content-Type": "application/json",
    };
  }

  async get(key: string): Promise<string | null> {
    try {
      const response = await fetch(`${this.url}/rest/v1/cliply_kv?key=eq.${encodeURIComponent(key)}&select=value,expires_at`, {
        method: "GET",
        headers: this.getHeaders(),
      });
      if (!response.ok) {
        if (response.status === 404) return null;
        console.error("SupabaseKV.get failed:", await response.text());
        return null;
      }
      const data: any[] = await response.json();
      if (!data || data.length === 0) return null;

      const entry = data[0];
      if (entry.expires_at && Date.now() > new Date(entry.expires_at).getTime()) {
        // Lazy delete expired key in the background
        this.delete(key).catch(e => console.error("Lazy delete expired key failed:", e));
        return null;
      }

      return entry.value;
    } catch (e) {
      console.error("SupabaseKV.get exception:", e);
      return null;
    }
  }

  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    try {
      let expiresAt: string | null = null;
      if (options?.expirationTtl) {
        expiresAt = new Date(Date.now() + options.expirationTtl * 1000).toISOString();
      }

      const response = await fetch(`${this.url}/rest/v1/cliply_kv`, {
        method: "POST",
        headers: {
          ...this.getHeaders(),
          "Prefer": "resolution=merge-duplicates",
        },
        body: JSON.stringify({
          key,
          value,
          expires_at: expiresAt,
        }),
      });

      if (!response.ok) {
        const err = await response.text();
        console.error("SupabaseKV.put failed:", err);
        throw new Error(`Failed to save to SupabaseKV: ${err}`);
      }
    } catch (e) {
      console.error("SupabaseKV.put exception:", e);
      throw e;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      const response = await fetch(`${this.url}/rest/v1/cliply_kv?key=eq.${encodeURIComponent(key)}`, {
        method: "DELETE",
        headers: this.getHeaders(),
      });
      if (!response.ok) {
        console.error("SupabaseKV.delete failed:", await response.text());
      }
    } catch (e) {
      console.error("SupabaseKV.delete exception:", e);
    }
  }

  async list(options?: { prefix?: string; limit?: number }): Promise<{ keys: Array<{ name: string }> }> {
    try {
      let query = `${this.url}/rest/v1/cliply_kv?select=key,expires_at`;
      if (options?.prefix) {
        query += `&key=like.${options.prefix}*`;
      }
      query += `&order=key.desc`;
      if (options?.limit) {
        query += `&limit=${options.limit}`;
      }

      const response = await fetch(query, {
        method: "GET",
        headers: this.getHeaders(),
      });

      if (!response.ok) {
        console.error("SupabaseKV.list failed:", await response.text());
        return { keys: [] };
      }

      const data: any[] = await response.json();
      const now = Date.now();
      const keys = data
        .filter(item => !item.expires_at || new Date(item.expires_at).getTime() > now)
        .map(item => ({ name: item.key }));

      return { keys };
    } catch (e) {
      console.error("SupabaseKV.list exception:", e);
      return { keys: [] };
    }
  }
}
