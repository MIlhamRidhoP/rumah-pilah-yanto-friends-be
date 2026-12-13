import { hashPassword, prisma } from '@green-community/database';

async function main() {
  const [email, newPassword] = process.argv.slice(2);

  if (!email || !newPassword) {
    console.error('Usage: pnpm reset:password <email> <new-password>');
    process.exit(1);
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    console.error(`No user found with email ${email}`);
    process.exit(1);
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash: hashPassword(newPassword), tokenVersion: { increment: 1 } }
  });

  console.log(`Password updated for ${email}. Existing sessions/tokens for this user are now invalidated.`);
}

main()
  .catch((error) => {
    console.error('Password reset failed:', error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
