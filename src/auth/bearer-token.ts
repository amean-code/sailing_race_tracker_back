import type { Request } from 'express';

/** Reject ambiguous/malformed credentials; cookie selection stays with the caller. */
export function extractBearerToken(req: Request): string | null {
  const header = req?.headers?.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+([^\s,]+)[ \t]*$/i.exec(header);
  return match?.[1] ?? null;
}
