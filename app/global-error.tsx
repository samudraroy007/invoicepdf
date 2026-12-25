"use client";
import "./globals.css";
import PageError from "./error";

/** Only when the root layout itself fails, so it brings its own html and body. */
export default function GlobalError(props: { error: unknown; retry: () => void }) {
  return <html lang="en"><body><title>Something went wrong</title><PageError {...props} /></body></html>;
}
