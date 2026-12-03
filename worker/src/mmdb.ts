import { Buffer } from 'node:buffer';
import { isIP } from 'node:net';
import { Reader, type AsnResponse, type CountryResponse, type Response as RecordData } from 'mmdb-lib';

type Lookup = {
  geoip(ip: string): string | undefined;
  ipaso(ip: string): string | undefined;
  ipasn(ip: string): number | undefined;
};

const MAX_DATABASE_BYTES = 16 * 1024 * 1024;
const REFRESH_MS = 15 * 60 * 1000;
const RETRY_MS = 60 * 1000;

class Database<T extends RecordData> {
  private reader?: Reader<T>;
  private etag?: string;
  private nextCheck = 0;
  private reload?: Promise<void>;

  constructor(private readonly bucket: R2Bucket, private readonly key: string) {}

  async refresh() {
    if (Date.now() < this.nextCheck) return;
    const reload = this.reload ??= this.load();
    try { await reload; } finally { this.reload = undefined; }
  }

  private async load() {
    try {
      const metadata = await this.bucket.head(this.key);
      if (!metadata) {
        this.reader = undefined;
        this.etag = undefined;
        this.nextCheck = Date.now() + RETRY_MS;
        return;
      }
      if (metadata.size > MAX_DATABASE_BYTES) throw new Error('MMDB is too large');
      if (metadata.etag !== this.etag) {
        const object = await this.bucket.get(this.key, { onlyIf: { etagMatches: metadata.etag } });
        if (!object || !('body' in object)) throw new Error('MMDB changed while loading');
        if (object.size > MAX_DATABASE_BYTES) throw new Error('MMDB is too large');
        const reader = new Reader<T>(Buffer.from(await object.arrayBuffer()));
        if (!Number.isSafeInteger(reader.metadata.nodeCount) || reader.metadata.nodeCount <= 0 ||
            ![4, 6].includes(reader.metadata.ipVersion) || reader.metadata.searchTreeSize + 16 >= object.size) {
          throw new Error('Invalid MMDB search tree');
        }
        this.reader = reader;
        this.etag = metadata.etag;
      }
      this.nextCheck = Date.now() + REFRESH_MS;
    } catch {
      // Preserve the last good reader during a failed refresh.
      this.nextCheck = Date.now() + RETRY_MS;
    }
  }

  get(ip: string): T | undefined {
    if (!this.reader) throw new Error(`MMDB unavailable: ${this.key}`);
    if (typeof ip !== 'string' || ip.length > 64 || !isIP(ip)) return;
    return this.reader.get(ip) ?? undefined;
  }
}

export class Mmdb {
  private readonly country: Database<CountryResponse>;
  private readonly asn: Database<AsnResponse>;

  constructor(bucket: R2Bucket) {
    this.country = new Database(bucket, 'country.mmdb');
    this.asn = new Database(bucket, 'asn.mmdb');
  }

  async prepare(): Promise<Lookup> {
    await this.country.refresh();
    await this.asn.refresh();
    return {
      geoip: ip => this.country.get(ip)?.country?.iso_code,
      ipaso: ip => this.asn.get(ip)?.autonomous_system_organization,
      ipasn: ip => this.asn.get(ip)?.autonomous_system_number,
    };
  }
}
