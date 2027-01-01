import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { BRAND } from "@/lib/brand";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

const site = process.env.NEXT_PUBLIC_SITE_URL;

export const metadata: Metadata = {
  ...(site && { metadataBase: new URL(site), alternates: { canonical: "./" } }), // "./": each page's own address
  title: { default: `${BRAND.name}: ${BRAND.tagline}`, template: `%s · ${BRAND.name}` },
  description: BRAND.description,
  openGraph: { type: "website", siteName: BRAND.name, title: `${BRAND.name}: ${BRAND.tagline}`, description: BRAND.description },
};

export default async function RootLayout({ children }: LayoutProps<"/">) {
  await connection(); // rendered per request: a prerendered page can't carry the CSP nonce (proxy.ts), so its scripts would be blocked
  const theme = (await cookies()).get("theme")?.value; // unset: follow the system
  return (
    <html lang="en" data-theme={theme === "dark" || theme === "light" ? theme : undefined} className={`${geistSans.variable} ${geistMono.variable} antialiased`}>
      <body className="min-h-screen bg-canvas font-sans text-ink">{children}</body>
    </html>
  );
}
