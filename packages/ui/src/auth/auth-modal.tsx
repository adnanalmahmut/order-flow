'use client';

import { ArrowLeft } from 'lucide-react';
import { useId, useState } from 'react';

import { Button } from '../components/button';
import { Logo } from '../components/logo';
import {
  ModalBlock,
  ModalBlockBody,
  ModalBlockDescription,
  ModalBlockFooter,
  ModalBlockHeader,
  ModalBlockTitle,
} from '../components/modal-block';
import { AUTH_STEPS } from './auth-steps';
import type { AuthModalProps } from './auth-types';

export type { AuthModalProps, AuthView } from './auth-types';

/**
 * Modal-based authentication in the KAF AuthModalBlock layout: an XL,
 * viewport-high dialog (bottom sheet on phones) with Back and Close in the
 * header, a narrow start-aligned body led by the logo, and a full-width
 * action in the footer. Presentational: every network call is a handler
 * supplied by the application.
 */
export function AuthModal(props: AuthModalProps) {
  const { open, onOpenChange, view, onViewChange } = props;
  const [pending, setPending] = useState(false);
  const formId = `auth-${useId()}-${view}`;
  const step = AUTH_STEPS[view]({ ...props, formId, pending, setPending });
  const back = step.back;
  return (
    <ModalBlock
      open={open}
      onOpenChange={onOpenChange}
      size="xl"
      height="viewport"
      preventClose={pending}
    >
      <ModalBlockHeader
        leadingAction={
          back ? (
            <button
              type="button"
              aria-label="Back"
              disabled={pending}
              onClick={() => onViewChange(back)}
              className="inline-flex size-8 flex-none cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-secondary-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
            </button>
          ) : undefined
        }
      />
      <ModalBlockBody contentMaxWidth="md" className="py-2">
        <div className="mb-6 flex flex-col items-start gap-2 text-start">
          <Logo size="lg" className="mb-1 w-24 md:w-24" alt="OrderFlow" />
          <ModalBlockTitle>{step.title}</ModalBlockTitle>
          <ModalBlockDescription>{step.description}</ModalBlockDescription>
        </div>
        {step.body}
      </ModalBlockBody>
      {back && step.footerBack ? (
        <ModalBlockFooter actionsLayout="equal">
          <Button
            variant="outline"
            disabled={pending}
            onClick={() => onViewChange(back)}
          >
            Back
          </Button>
          {step.footer}
        </ModalBlockFooter>
      ) : (
        <ModalBlockFooter actionsLayout="full">{step.footer}</ModalBlockFooter>
      )}
    </ModalBlock>
  );
}
