'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import { Button } from '@repo/ui/components/button';
import { EmptyState } from '@repo/ui/components/states';
import { Container, Section } from '@repo/ui/layout/container';
import { PageBand } from '@repo/ui/layout/page-band';
import { Lock } from 'lucide-react';
import Link from 'next/link';

import { PasswordCard } from '../components/password-card';
import { ProfileCard } from '../components/profile-card';
import { SessionsCard } from '../components/sessions-card';

export function AccountView() {
  const auth = useAuth();
  return (
    <>
      <PageBand
        title="Account"
        description="Your profile, password and signed-in devices."
        actions={
          auth.session ? (
            <Button asChild variant="outline" arrow>
              <Link href="/account/orders">Your orders</Link>
            </Button>
          ) : null
        }
      />
      <Section spacing="compact">
        <Container size="reading" className="flex flex-col gap-6">
          {auth.session ? (
            <>
              <ProfileCard
                name={auth.session.user.name}
                email={auth.session.user.email}
              />
              <PasswordCard />
              <SessionsCard currentSessionId={auth.session.session.id} />
            </>
          ) : (
            <EmptyState
              icon={Lock}
              title="Sign in to manage your account"
              action={
                <Button onClick={() => auth.openAuth({ returnTo: '/account' })}>
                  Sign in
                </Button>
              }
            />
          )}
        </Container>
      </Section>
    </>
  );
}
