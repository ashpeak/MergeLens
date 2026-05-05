import type { Metadata } from "next";
import type { ReactNode } from "react";

import { REVIEWFORGE_APP_NAME } from "@reviewforge/shared";

import "./globals.css";

export const metadata: Metadata = {
  title: `${REVIEWFORGE_APP_NAME} Dashboard`,
  description: "Pull request risk analysis dashboard"
};

export default function RootLayout({
  children
}: Readonly<{
  children: ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
