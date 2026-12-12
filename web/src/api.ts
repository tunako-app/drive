import { ApiError, useApi } from '@tunako/react';
import { useMemo } from 'react';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Drive's own API with the user's token: JSON in, JSON out, `ApiError` on a non-2xx answer. */
export function useDrive() {
  const api = useApi('drive');
  return useMemo(() => {
    const call = async <T>(method: Method, path: string, body?: unknown): Promise<T> => {
      const res = await api.request(path, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      const parsed = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined;
      if (!res.ok) throw new ApiError(res.status, parsed);
      return parsed as T;
    };
    return {
      baseUrl: api.baseUrl,
      request: api.request,
      get: <T>(p: string) => call<T>('GET', p),
      post: <T>(p: string, b?: unknown) => call<T>('POST', p, b ?? {}),
      put: <T>(p: string, b?: unknown) => call<T>('PUT', p, b ?? {}),
      patch: <T>(p: string, b?: unknown) => call<T>('PATCH', p, b ?? {}),
      del: <T>(p: string) => call<T>('DELETE', p),
      /** The bytes of a file (or one version) as a blob URL, for the preview: the browser cannot send the token itself. */
      async blobUrl(path: string): Promise<string> {
        const res = await api.request(path);
        if (!res.ok) throw new ApiError(res.status, undefined);
        return URL.createObjectURL(await res.blob());
      },
      /** Saves a download (single file or ZIP) through a blob. */
      async save(path: string, name: string): Promise<void> {
        const url = await this.blobUrl(path);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      },
    };
  }, [api]);
}

export type Drive = ReturnType<typeof useDrive>;
