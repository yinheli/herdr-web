import type { DetailResponse, ListResponse, ReadResponse } from "./types";

export class AuthError extends Error {}

let onUnauthorized: (() => void) | null = null;

export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const response = await fetch(path, {
    ...init,
    headers,
    credentials: "same-origin",
  });
  return await apiResponse<T>(response);
}

// Upload form data: the browser sets the multipart boundary, so no explicit
// content-type header here.
export async function apiUpload<T>(path: string, form: FormData): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    body: form,
    credentials: "same-origin",
  });
  return await apiResponse<T>(response);
}

async function apiResponse<T>(response: Response): Promise<T> {
  if (response.status === 401) {
    onUnauthorized?.();
    throw new AuthError("unauthorized");
  }

  if (!response.ok) {
    let message = response.statusText;
    try {
      const data: unknown = await response.json();
      if (
        data &&
        typeof data === "object" &&
        "error" in data &&
        typeof data.error === "string"
      ) {
        message = data.error;
      }
    } catch {}
    throw new Error(message);
  }

  return (await response.json()) as T;
}

export type { DetailResponse, ListResponse, ReadResponse };
