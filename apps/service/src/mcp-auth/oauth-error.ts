import { Catch, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';

/** The error codes an authorization server answers with (RFC 6749 §5.2, RFC 7009, RFC 7591 §3.2.2, RFC 8707). */
export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unauthorized_client'
  | 'unsupported_grant_type'
  | 'unsupported_token_type'
  | 'invalid_scope'
  | 'invalid_target'
  | 'invalid_redirect_uri'
  | 'invalid_client_metadata'
  | 'temporarily_unavailable';

/** A refusal in the OAuth wire format, `{ error, error_description }`, rather than the API's `{ detail }`. */
export class OAuthError extends Error {
  constructor(
    readonly error: OAuthErrorCode,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
    this.name = 'OAuthError';
  }
}

/** Answers an {@link OAuthError} as RFC 6749 §5.2 shapes it, never cached; a failed client authentication says how to authenticate. */
@Catch(OAuthError)
export class OAuthErrorFilter implements ExceptionFilter {
  catch(err: OAuthError, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (err.status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="sarati"');
    res
      .status(err.status)
      .setHeader('Cache-Control', 'no-store')
      .json({ error: err.error, error_description: err.description });
  }
}
