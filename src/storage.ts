import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Inject, Injectable, type OnModuleInit, PayloadTooLargeException } from '@nestjs/common';
import { DRIVE_CONFIG, type DriveConfig } from './config';

/** Server-side encryption at rest, asked of the object store on every write (SSE-S3). */
const SSE = { ServerSideEncryption: 'AES256' } as const;

export interface Stored {
  size: number;
  versionId: string | undefined;
}

/** Passes the bytes through and fails the stream when more than `max` arrive. */
export function limited(max: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length;
      if (seen > max) return done(new PayloadTooLargeException('file is over the size limit'));
      done(null, chunk);
    },
  });
}

/**
 * The only place that speaks S3. Bytes are always streamed: an upload part goes from the request to the
 * store, a download from the store to the response, nothing is held whole in memory. The bucket is
 * versioned: Drive never overwrites a key (every version has its own), and a key it deletes stays
 * recoverable as a noncurrent S3 version, which is what an emergency restore reads.
 */
@Injectable()
export class Storage implements OnModuleInit {
  readonly s3: S3Client;
  readonly bucket: string;

  constructor(@Inject(DRIVE_CONFIG) cfg: DriveConfig) {
    this.bucket = cfg.s3.bucket;
    this.s3 = new S3Client({
      endpoint: cfg.s3.endpoint,
      region: cfg.s3.region,
      forcePathStyle: true,
      credentials: { accessKeyId: cfg.s3.accessKey, secretAccessKey: cfg.s3.secretKey },
      // Stream bodies are sent as they are (no checksum trailer): the store is S3-compatible, not S3.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async onModuleInit(): Promise<void> {
    await this.s3.send(new CreateBucketCommand({ Bucket: this.bucket })).catch((e: { name?: string }) => {
      if (e.name !== 'BucketAlreadyOwnedByYou' && e.name !== 'BucketAlreadyExists') throw e;
    });
    await this.s3.send(
      new PutBucketVersioningCommand({
        Bucket: this.bucket,
        VersioningConfiguration: { Status: 'Enabled' },
      }),
    );
  }

  /** Streams `body` into `key`, whatever its length (parts of 8 MiB in flight at most). */
  async putStream(key: string, body: Readable, maxBytes: number): Promise<Stored> {
    const counted = body.pipe(limited(maxBytes));
    body.on('error', (e) => counted.destroy(e));
    let size = 0;
    counted.on('data', (c: Buffer) => {
      size += c.length;
    });
    const upload = new Upload({
      client: this.s3,
      params: { Bucket: this.bucket, Key: key, Body: counted, ...SSE },
      queueSize: 1,
      partSize: 8 * 1024 * 1024,
    });
    try {
      const out = await upload.done();
      return { size, versionId: (out as { VersionId?: string }).VersionId };
    } catch (err) {
      await upload.abort().catch(() => undefined);
      throw counted.errored ?? err;
    }
  }

  async putBuffer(key: string, body: Buffer): Promise<Stored> {
    const out = await this.s3.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ...SSE }),
    );
    return { size: body.length, versionId: out.VersionId };
  }

  async get(key: string, opts: { versionId?: string; range?: string } = {}) {
    const out = await this.s3.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key, VersionId: opts.versionId, Range: opts.range }),
    );
    return {
      body: out.Body as Readable,
      length: out.ContentLength ?? 0,
      contentRange: out.ContentRange,
    };
  }

  /** Hex SHA-256 of a whole object, streamed. */
  async sha256(key: string): Promise<string> {
    const { body } = await this.get(key);
    const hash = createHash('sha256');
    for await (const chunk of body) hash.update(chunk as Buffer);
    return hash.digest('hex');
  }

  /** The first `bytes` bytes of an object (a ranged read), for text indexing and type sniffing. */
  async head(key: string, bytes: number): Promise<Buffer> {
    const { body } = await this.get(key, { range: `bytes=0-${bytes - 1}` });
    const chunks: Buffer[] = [];
    for await (const c of body) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  async copy(from: string, to: string, fromVersionId?: string): Promise<Stored> {
    const source = `${this.bucket}/${encodeURIComponent(from).replace(/%2F/g, '/')}${fromVersionId ? `?versionId=${fromVersionId}` : ''}`;
    const out = await this.s3.send(
      new CopyObjectCommand({ Bucket: this.bucket, Key: to, CopySource: source, ...SSE }),
    );
    return { size: 0, versionId: out.VersionId };
  }

  async remove(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  // Resumable uploads: one S3 multipart upload, one part per chunk.
  async startMultipart(key: string): Promise<string> {
    const out = await this.s3.send(
      new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ...SSE }),
    );
    return out.UploadId as string;
  }

  async uploadPart(key: string, uploadId: string, part: number, body: Readable, length: number) {
    const out = await this.s3.send(
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: part,
        Body: body,
        ContentLength: length,
        ...SSE,
      }),
    );
    return out.ETag as string;
  }

  async completeMultipart(key: string, uploadId: string, parts: Array<{ ETag: string; PartNumber: number }>) {
    const out = await this.s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: parts },
      }),
    );
    return out.VersionId;
  }

  async abortMultipart(key: string, uploadId: string): Promise<void> {
    await this.s3
      .send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }))
      .catch(() => undefined);
  }
}
