export const MFA_ISSUER = 'Rumah Pilah';

/** Google Authenticator defaults — SHA1 / 6 digits / 30s. `window` accepts the adjacent
 * step on each side (±30s) to tolerate device clock drift. */
export const TOTP_CONFIG = {
  algorithm: 'SHA1' as const,
  digits: 6,
  period: 30,
  window: 1
};

export const MFA_RECOVERY_CODE_COUNT = 10;

/** Short-lived token that bridges the password step and the MFA step of login. */
export const MFA_TOKEN_TTL = '10m';

export const MFA_SCOPE_ENROLL = 'mfa_enroll';
export const MFA_SCOPE_CHALLENGE = 'mfa_challenge';

/** Failed challenge verifications before the account is temporarily locked out. */
export const MFA_MAX_FAILED_ATTEMPTS = 5;
export const MFA_LOCK_MINUTES = 15;
