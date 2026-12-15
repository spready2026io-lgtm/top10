import type { Metadata, Viewport } from "next";
import ScrollToTop from "./components/ScrollToTop";
import GoogleAnalytics from "./components/GoogleAnalytics";
import AskTonyButton from "./components/AskTonyButton";
import localFont from "next/font/local";
import "./globals.css";

// Brand fonts (2026-07 redesign): Plus Jakarta Sans for UI/display, JetBrains
// Mono for all numerics (prices, %, tickers, ranks, axis labels). The files are
// Google Fonts' own Latin variable files, byte for byte what the site served
// before. They live here because next/font/google downloads them on every build,
// and one unanswered request failed the 2026-12-15 deploy. The weight ranges
// match the weights the site was designed with.
const jakarta = localFont({
  src: "./fonts/plus-jakarta-sans-latin.woff2",
  variable: "--font-jakarta",
  weight: "400 800",
  style: "normal",
});

const jetbrainsMono = localFont({
  src: "./fonts/jetbrains-mono-latin.woff2",
  variable: "--font-mono-brand",
  weight: "500 700",
  style: "normal",
});

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
};

const SHARE_TITLE = "Stockscout: Top 10 stocks per theme, ranked by ETF consensus";
const SHARE_DESC =
  "See which names active ETF managers actually back. Top 10 equities per theme, ranked by consensus and portfolio weight. Free, no login, updated daily.";

export const metadata: Metadata = {
  metadataBase: new URL("https://stockscout.io"),
  title: "Stockscout, ETF Holdings Analyser",
  description: "Discover the top 10 equities per sector, ranked by ETF consensus and portfolio weight. Updated daily.",
  openGraph: {
    type: "website",
    url: "https://stockscout.io",
    siteName: "Stockscout",
    title: SHARE_TITLE,
    description: SHARE_DESC,
  },
  twitter: {
    card: "summary_large_image",
    title: SHARE_TITLE,
    description: SHARE_DESC,
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${jakarta.variable} ${jetbrainsMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <script dangerouslySetInnerHTML={{ __html: "try{if(localStorage.getItem('ss-theme')==='dark')document.documentElement.dataset.theme='dark'}catch(e){}" }} />
        {children}
        <ScrollToTop />
        <AskTonyButton />
        <GoogleAnalytics />
      </body>
    </html>
  );
}
