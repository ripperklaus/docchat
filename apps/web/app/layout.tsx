import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "DocChat: answers from your documents, with sources",
  description: "Upload your documents and ask questions. Every answer is quoted from your files.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
