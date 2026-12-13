// A development identity is copied into request headers (x-atlas-user and x-atlas-email).
// A value Headers refuses (a code point above 255, a line break, a carriage return or NUL) makes the local edge throw
// and never answer. Ask Headers itself, so the check is exactly the platform's rule. Latin-1 addresses stay allowed.

export function devIdentityHeaderError(email) {
  try {
    new Headers([['x-atlas-user', String(email ?? '')]]);
    return '';
  } catch {
    return 'This development identity cannot be used as a request header.';
  }
}
