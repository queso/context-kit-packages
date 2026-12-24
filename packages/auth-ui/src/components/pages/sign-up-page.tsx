"use client";

import * as React from "react";
import { notFound } from "next/navigation";
import { useAuthContext } from "../auth-provider";
import { SignUp, type SignUpProps } from "../sign-up";
import { PageLayout } from "./page-layout";

export type SignUpPageProps = SignUpProps & {
  className?: string;
};

export function SignUpPage({ className, ...props }: SignUpPageProps) {
  const { disableSignUp } = useAuthContext();
  if (disableSignUp) notFound();

  return (
    <PageLayout className={className}>
      <SignUp {...props} />
    </PageLayout>
  );
}
SignUpPage.displayName = "SignUpPage";
