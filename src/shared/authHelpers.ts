export interface AuthErrorInfo {
  code: string;
  message: string;
  canRetryWithRedirect: boolean;
  isCancellation?: boolean;
}

export interface AuthSignInResult {
  ok: boolean;
  error?: AuthErrorInfo;
  redirected?: boolean;
}

/**
 * Maps Firebase Authentication error codes into clear, actionable messages
 * without leaking internal stack traces, tokens, or raw API keys.
 */
export function classifyAuthError(err: unknown, currentHost = ''): AuthErrorInfo {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const rawMessage = err instanceof Error ? err.message : String(err || '');
  const cleanHost = String(currentHost || '')
    .trim()
    .replace(/[^a-zA-Z0-9.:-]/g, '')
    .slice(0, 120);

  if (code === 'auth/popup-closed-by-user') {
    return {
      code,
      message: 'Sign-in window was closed before completing. Tap Continue with Google to try again.',
      canRetryWithRedirect: true,
      isCancellation: true,
    };
  }

  if (code === 'auth/cancelled-popup-request') {
    return {
      code,
      message: 'Another Google Sign-In window was already open or cancelled. Tap Continue with Google to try again.',
      canRetryWithRedirect: false,
      isCancellation: true,
    };
  }

  if (code === 'auth/popup-blocked') {
    return {
      code,
      message:
        'Your browser blocked the Google Sign-In popup. Allow popups for this site, or tap "Use Redirect Sign-In" below.',
      canRetryWithRedirect: true,
    };
  }

  if (code === 'auth/unauthorized-domain' || /unauthorized-domain/i.test(rawMessage)) {
    const hostHint = cleanHost ? ` ("${cleanHost}")` : '';
    return {
      code: 'auth/unauthorized-domain',
      message: `This domain${hostHint} is not authorized for Google Sign-In yet. Add it in Firebase Console → Authentication → Settings → Authorized domains.`,
      canRetryWithRedirect: false,
    };
  }

  if (code === 'auth/operation-not-allowed') {
    return {
      code,
      message: 'Google Sign-In is currently disabled in Firebase Authentication. Enable the Google provider in Firebase Console.',
      canRetryWithRedirect: false,
    };
  }

  if (code === 'auth/network-request-failed' || /network-request-failed|failed to fetch/i.test(rawMessage)) {
    return {
      code: 'auth/network-request-failed',
      message: 'Could not reach Google Sign-In. Check your internet connection, VPN, or ad blocker and try again.',
      canRetryWithRedirect: false,
    };
  }

  if (code === 'auth/web-storage-unsupported') {
    return {
      code,
      message: 'Browser storage or cookies are blocked (often private mode or strict tracking protection). Enable site storage or try another browser.',
      canRetryWithRedirect: false,
    };
  }

  if (code === 'auth/account-exists-with-different-credential') {
    return {
      code,
      message: 'An account with this email already exists using a different sign-in method.',
      canRetryWithRedirect: false,
    };
  }

  if (code === 'auth/user-disabled') {
    return {
      code,
      message: 'This Google account has been disabled for this app. Contact the trip organizer.',
      canRetryWithRedirect: false,
    };
  }

  if (code === 'auth/invalid-api-key' || code === 'auth/app-not-authorized') {
    return {
      code,
      message: 'Firebase configuration for Google Sign-In is invalid or restricted. Check the Firebase API key referrer restrictions.',
      canRetryWithRedirect: false,
    };
  }

  return {
    code: code || 'auth/unknown',
    message:
      'Google Sign-In could not complete right now. Check popups and ad blockers, or tap "Use Redirect Sign-In" below.',
    canRetryWithRedirect: true,
  };
}
