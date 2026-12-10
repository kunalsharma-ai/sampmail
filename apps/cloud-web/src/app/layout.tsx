import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "SampMail",
  description: "SampMail — Intelligent Communication Operating System. Phase 1 interactive prototype with simulated data.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#080C18" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-sm-theme="aurora" suppressHydrationWarning>
      <head>
        <link rel="manifest" href="./manifest.webmanifest" />
        <link rel="icon" href="./icons/icon.svg" type="image/svg+xml" />
        <link rel="apple-touch-icon" href="./icons/apple-touch-icon.png" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-title" content="SampMail" />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&family=JetBrains+Mono:wght@500&display=swap" />
      </head>
      <body>{children}</body>
    </html>
  );
}
