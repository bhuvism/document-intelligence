export type ObjectRef =
  | { store: 'r2' | 's3'; bucket: string; key: string }
  | { store: 'file'; path: string };

/**
 * Accepts r2://bucket/key, s3://bucket/key, an R2 S3-API URL
 * (https://<account>.r2.cloudflarestorage.com/bucket/key), file:<path>, or a
 * bare key in the default R2 bucket.
 */
export function parseObjectPath(input: string, defaultBucket?: string): ObjectRef {
  const raw = input.trim();
  if (raw.startsWith('file:')) return { store: 'file', path: raw.slice('file:'.length) };

  const scheme = /^(r2|s3):\/\/([^/]+)\/(.+)$/.exec(raw);
  if (scheme) return { store: scheme[1] as 'r2' | 's3', bucket: scheme[2]!, key: scheme[3]! };

  if (/^https?:\/\//.test(raw)) {
    const url = new URL(raw);
    const [bucket, ...rest] = url.pathname.slice(1).split('/');
    if (!url.hostname.endsWith('.r2.cloudflarestorage.com') || !bucket || rest.length === 0) {
      throw new Error(`Only R2 S3-API URLs are supported, got host "${url.hostname}". Use r2://bucket/key.`);
    }
    return { store: 'r2', bucket, key: decodeURIComponent(rest.join('/')) };
  }

  if (raw.includes('://') || !raw || !defaultBucket) {
    throw new Error(`Cannot read path "${input}". Use r2://bucket/key, or set R2_BUCKET and pass the key.`);
  }
  return { store: 'r2', bucket: defaultBucket, key: raw.replace(/^\/+/, '') };
}
