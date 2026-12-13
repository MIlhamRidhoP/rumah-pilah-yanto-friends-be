import { prisma } from '@green-community/database';

/**
 * Last-resort recovery: clears a user's TOTP enrollment and recovery codes so they can
 * set up 2FA again from scratch. An admin is then forced to re-enroll on next login; a
 * regular user simply has 2FA switched off.
 *
 * Usage: pnpm reset:mfa <email>
 */
async function main() {
  const [email] = process.argv.slice(2);
  if (!email) {
    console.error('Usage: pnpm reset:mfa <email>');
    process.exit(1);
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    console.error(`No user found with email ${email}`);
    process.exit(1);
  }

  await prisma.$transaction([
    prisma.mfaRecoveryCode.deleteMany({ where: { userId: user.id } }),
    prisma.user.update({
      where: { id: user.id },
      data: { totpSecret: null, totpEnabledAt: null, mfaFailedAttempts: 0, mfaLockedUntil: null }
    })
  ]);

  console.log(`MFA reset for ${email}. Admins re-enroll on next login; regular users can re-enable it from settings.`);
}

main()
  .catch((error) => {
    console.error('MFA reset failed:', error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
