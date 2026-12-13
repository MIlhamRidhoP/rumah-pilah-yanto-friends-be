import { prisma } from '@green-community/database';

/**
 * Grants (or revokes) a global admin role on an existing user account.
 *
 * Usage:
 *   pnpm grant:role <email> <SUPER_ADMIN|REGIONAL_ADMIN> [regionScope]
 *   pnpm grant:role <email> --revoke <SUPER_ADMIN|REGIONAL_ADMIN>
 *
 * Note: any account with a global role must complete TOTP (2FA) enrollment on its next
 * login — that is by design.
 */
const ROLES = ['SUPER_ADMIN', 'REGIONAL_ADMIN'] as const;
type GlobalRole = (typeof ROLES)[number];

function isRole(value: string): value is GlobalRole {
  return (ROLES as readonly string[]).includes(value);
}

async function main() {
  const args = process.argv.slice(2);
  const revoke = args.includes('--revoke');
  const [email, roleArg, regionScope] = args.filter((a) => a !== '--revoke');

  if (!email || !roleArg || !isRole(roleArg)) {
    console.error('Usage: pnpm grant:role <email> <SUPER_ADMIN|REGIONAL_ADMIN> [regionScope]');
    console.error('       pnpm grant:role <email> --revoke <SUPER_ADMIN|REGIONAL_ADMIN>');
    process.exit(1);
  }
  const role = roleArg;

  const user = await prisma.user.findUnique({
    where: { email },
    include: { globalRoles: true }
  });
  if (!user) {
    console.error(`No user found with email ${email}. Register the account through the app first.`);
    process.exit(1);
  }

  if (revoke) {
    await prisma.globalRoleAssignment.deleteMany({ where: { userId: user.id, role } });
    console.log(`Revoked ${role} from ${email}.`);
    return;
  }

  await prisma.globalRoleAssignment.upsert({
    where: { userId_role: { userId: user.id, role } },
    update: { regionScope: regionScope ?? null },
    create: { userId: user.id, role, regionScope: regionScope ?? null }
  });

  const roles = await prisma.globalRoleAssignment.findMany({ where: { userId: user.id }, select: { role: true } });
  console.log(`Granted ${role} to ${email}. Global roles now: ${roles.map((r) => r.role).join(', ')}.`);
  console.log('On next login this account must set up an authenticator app (2FA is mandatory for admins).');
}

main()
  .catch((error) => {
    console.error('grant-global-role failed:', error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
