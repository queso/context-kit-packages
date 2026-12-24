"use client";

import * as React from "react";
import { notFound } from "next/navigation";
import { useAuthContext } from "../auth-provider";
import { ResetPassword, type ResetPasswordProps } from "../reset-password";
import { PageLayout } from "./page-layout";

export type ResetPasswordPageProps = ResetPasswordProps & {
  className?: string;
};

export function ResetPasswordPage({ className, ...props }: ResetPasswordPageProps) {
  const { disablePasswordReset } = useAuthContext();
  if (disablePasswordReset) notFound();

  return (
    <PageLayout className={className}>
      <ResetPassword {...props} />
    </PageLayout>
  );
}
ResetPasswordPage.displayName = "ResetPasswordPage";
