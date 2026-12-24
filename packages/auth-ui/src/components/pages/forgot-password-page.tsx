"use client";

import * as React from "react";
import { notFound } from "next/navigation";
import { useAuthContext } from "../auth-provider";
import { ForgotPassword, type ForgotPasswordProps } from "../forgot-password";
import { PageLayout } from "./page-layout";

export type ForgotPasswordPageProps = ForgotPasswordProps & {
  className?: string;
};

export function ForgotPasswordPage({ className, ...props }: ForgotPasswordPageProps) {
  const { disablePasswordReset } = useAuthContext();
  if (disablePasswordReset) notFound();

  return (
    <PageLayout className={className}>
      <ForgotPassword {...props} />
    </PageLayout>
  );
}
ForgotPasswordPage.displayName = "ForgotPasswordPage";
