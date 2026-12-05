import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Ping", template: "%s — Ping" },
  description:
    "Voice-first walkie-talkie messaging: hold to talk, and your friend hears you instantly — even on a locked phone with the app closed.",
};

export const viewport: Viewport = {
  themeColor: "#171310",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
